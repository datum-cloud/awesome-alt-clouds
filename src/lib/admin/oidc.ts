/**
 * Admin login through JumpCloud (OpenID Connect, authorization code + PKCE).
 *
 * The protocol work (discovery, PKCE, state, nonce, ID token claims and
 * signature) is done by oauth4webapi; this module holds the configuration,
 * the authorization rule and a small discovery/JWKS cache.
 */
import * as oauth from "oauth4webapi";
import type { LoginTx } from "./session";

const HTTP_TIMEOUT_MS = 8000;
const DISCOVERY_TTL_MS = 60 * 60 * 1000;
const CLOCK_TOLERANCE_SECONDS = 60;
const DEFAULT_EMAIL_DOMAINS = ["datum.net"];
const DEFAULT_GROUPS_CLAIM = "groups";

export interface ClaimRules {
  emailDomains: string[];
  /** Empty: any user whose email domain matches. */
  allowedGroups: string[];
  groupsClaim: string;
}
export interface OidcConfig extends ClaimRules {
  issuer: URL;
  clientId: string;
  clientSecret: string;
}

export type DenyReason = "no-sub" | "no-email" | "email-unverified" | "domain" | "group";
export type ClaimsDecision =
  { ok: true; sub: string; email: string } | { ok: false; reason: DenyReason };

/** "state": the callback request itself is wrong (400). "verify": JumpCloud or the token failed (502). */
export class OidcLoginError extends Error {
  constructor(
    readonly kind: "state" | "verify",
    message: string
  ) {
    super(message);
    this.name = "OidcLoginError";
  }
}

const list = (raw: string | undefined): string[] =>
  (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

/** ADMIN_EMAIL_DOMAINS, lower-cased; defaults to datum.net when unset or empty. */
export function emailDomains(): string[] {
  const domains = list(process.env.ADMIN_EMAIL_DOMAINS).map((d) => d.toLowerCase());
  return domains.length > 0 ? domains : DEFAULT_EMAIL_DOMAINS;
}

/** Exact domain match after the last `@` (a subdomain does not match). */
export function emailInDomains(email: string, domains: string[]): boolean {
  const at = email.lastIndexOf("@");
  if (at <= 0) return false;
  return domains.includes(email.slice(at + 1).toLowerCase());
}

export function claimRules(): ClaimRules {
  return {
    emailDomains: emailDomains(),
    allowedGroups: list(process.env.ADMIN_OIDC_ALLOWED_GROUPS),
    groupsClaim: (process.env.ADMIN_OIDC_GROUPS_CLAIM ?? "").trim() || DEFAULT_GROUPS_CLAIM,
  };
}

/** The OIDC settings, or null when any is missing or the issuer is not an https URL (fail closed). */
export function oidcConfig(): OidcConfig | null {
  const clientId = (process.env.ADMIN_OIDC_CLIENT_ID ?? "").trim();
  const clientSecret = process.env.ADMIN_OIDC_CLIENT_SECRET ?? "";
  const rawIssuer = (process.env.ADMIN_OIDC_ISSUER ?? "").trim();
  if (!clientId || !clientSecret || !rawIssuer) return null;
  let issuer: URL;
  try {
    issuer = new URL(rawIssuer);
  } catch {
    return null;
  }
  if (issuer.protocol !== "https:" || issuer.username || issuer.password) return null;
  return { issuer, clientId, clientSecret, ...claimRules() };
}

/**
 * Who may enter the console, given validated ID token claims. JumpCloud's group
 * binding on the app is the real gate; this catches a misconfigured binding.
 */
export function authorizeClaims(
  claims: Record<string, unknown>,
  rules: ClaimRules
): ClaimsDecision {
  const { sub, email, email_verified: verified } = claims;
  if (typeof sub !== "string" || sub === "") return { ok: false, reason: "no-sub" };
  if (typeof email !== "string" || email === "") return { ok: false, reason: "no-email" };
  if (verified !== undefined && verified !== true) return { ok: false, reason: "email-unverified" };
  if (!emailInDomains(email, rules.emailDomains)) return { ok: false, reason: "domain" };
  if (rules.allowedGroups.length > 0) {
    const raw = claims[rules.groupsClaim];
    const groups = Array.isArray(raw) ? raw.filter((g): g is string => typeof g === "string") : [];
    if (!groups.some((g) => rules.allowedGroups.includes(g))) return { ok: false, reason: "group" };
  }
  return { ok: true, sub, email: email.toLowerCase() };
}

let discovery: { issuer: string; as: oauth.AuthorizationServer; at: number } | null = null;
let jwks: oauth.JWKSCacheInput = {};

/** Test hook: forget the cached discovery document and keys. */
export function resetOidcCache(): void {
  discovery = null;
  jwks = {};
}

const http = () => ({ signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });

/** Discovery on first use (never at startup), cached for an hour; a failure is not cached. */
async function authServer(cfg: OidcConfig): Promise<oauth.AuthorizationServer> {
  const key = cfg.issuer.href;
  if (discovery && discovery.issuer === key && Date.now() - discovery.at < DISCOVERY_TTL_MS) {
    return discovery.as;
  }
  try {
    const res = await oauth.discoveryRequest(cfg.issuer, { algorithm: "oidc", ...http() });
    const as = await oauth.processDiscoveryResponse(cfg.issuer, res);
    discovery = { issuer: key, as, at: Date.now() };
    return as;
  } catch {
    throw new OidcLoginError("verify", "discovery failed");
  }
}

function client(cfg: OidcConfig): oauth.Client {
  return { client_id: cfg.clientId, [oauth.clockTolerance]: CLOCK_TOLERANCE_SECONDS };
}

/** The JumpCloud authorize URL and the transaction to keep in the signed cookie. */
export async function beginLogin(
  cfg: OidcConfig,
  redirectUri: string
): Promise<{ url: URL; tx: LoginTx }> {
  const as = await authServer(cfg);
  if (!as.authorization_endpoint) throw new OidcLoginError("verify", "no authorization endpoint");
  const tx: LoginTx = {
    state: oauth.generateRandomState(),
    nonce: oauth.generateRandomNonce(),
    verifier: oauth.generateRandomCodeVerifier(),
  };
  const url = new URL(as.authorization_endpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", cfg.clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", "openid email profile");
  url.searchParams.set("state", tx.state);
  url.searchParams.set("nonce", tx.nonce);
  url.searchParams.set("code_challenge", await oauth.calculatePKCECodeChallenge(tx.verifier));
  url.searchParams.set("code_challenge_method", "S256");
  return { url, tx };
}

/** Validate the callback, redeem the code and return the ID token claims. Never logs tokens. */
export async function completeLogin(
  cfg: OidcConfig,
  callbackUrl: URL,
  tx: LoginTx,
  redirectUri: string
): Promise<Record<string, unknown>> {
  const as = await authServer(cfg);
  const c = client(cfg);
  let params: URLSearchParams;
  try {
    params = oauth.validateAuthResponse(as, c, callbackUrl, tx.state);
  } catch {
    throw new OidcLoginError("state", "invalid authorization response");
  }
  try {
    const res = await oauth.authorizationCodeGrantRequest(
      as,
      c,
      oauth.ClientSecretBasic(cfg.clientSecret),
      params,
      redirectUri,
      tx.verifier,
      http()
    );
    const result = await oauth.processAuthorizationCodeResponse(as, c, res, {
      expectedNonce: tx.nonce,
      requireIdToken: true,
    });
    // Also check the ID token signature against JumpCloud's keys (digital signatures only).
    await oauth.validateApplicationLevelSignature(as, res, { [oauth.jwksCache]: jwks, ...http() });
    const claims = oauth.getValidatedIdTokenClaims(result);
    if (!claims) throw new Error("no id token");
    return { ...claims };
  } catch {
    throw new OidcLoginError("verify", "token exchange or ID token validation failed");
  }
}
