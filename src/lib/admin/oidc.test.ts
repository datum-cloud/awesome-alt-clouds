import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type ClaimRules,
  authorizeClaims,
  claimRules,
  emailDomains,
  emailInDomains,
  oidcConfig,
} from "./oidc";

afterEach(() => vi.unstubAllEnvs());

const rules = (over: Partial<ClaimRules> = {}): ClaimRules => ({
  emailDomains: ["datum.net"],
  allowedGroups: [],
  groupsClaim: "groups",
  ...over,
});
const base = { sub: "jc-1", email: "octo@datum.net", email_verified: true };

describe("authorizeClaims", () => {
  it.each([
    ["staff email", base, rules(), { ok: true, sub: "jc-1", email: "octo@datum.net" }],
    [
      "domain match is case-insensitive; email is lower-cased",
      { ...base, email: "Octo@DATUM.net" },
      rules(),
      { ok: true, sub: "jc-1", email: "octo@datum.net" },
    ],
    [
      "email_verified absent is accepted",
      { sub: "jc-1", email: "octo@datum.net" },
      rules(),
      { ok: true, sub: "jc-1", email: "octo@datum.net" },
    ],
    ["other domain", { ...base, email: "octo@evil.example" }, rules(), "domain"],
    ["subdomain is not the domain", { ...base, email: "octo@x.datum.net" }, rules(), "domain"],
    ["lookalike suffix", { ...base, email: "octo@notdatum.net" }, rules(), "domain"],
    [
      "domain smuggled before the last @",
      { ...base, email: "a@datum.net@evil.example" },
      rules(),
      "domain",
    ],
    ["no local part", { ...base, email: "@datum.net" }, rules(), "domain"],
    ["email_verified false", { ...base, email_verified: false }, rules(), "email-unverified"],
    [
      "email_verified as a string",
      { ...base, email_verified: "true" },
      rules(),
      "email-unverified",
    ],
    ["missing email", { sub: "jc-1" }, rules(), "no-email"],
    ["missing sub", { email: "octo@datum.net" }, rules(), "no-sub"],
    [
      "group required and present",
      { ...base, groups: ["eng", "alt-cloud-admins"] },
      rules({ allowedGroups: ["alt-cloud-admins"] }),
      { ok: true, sub: "jc-1", email: "octo@datum.net" },
    ],
    [
      "group required, claim missing",
      base,
      rules({ allowedGroups: ["alt-cloud-admins"] }),
      "group",
    ],
    [
      "group required, claim is a string not a list",
      { ...base, groups: "alt-cloud-admins" },
      rules({ allowedGroups: ["alt-cloud-admins"] }),
      "group",
    ],
    [
      "custom group claim name",
      { ...base, memberOf: ["alt-cloud-admins"] },
      rules({ allowedGroups: ["alt-cloud-admins"], groupsClaim: "memberOf" }),
      { ok: true, sub: "jc-1", email: "octo@datum.net" },
    ],
  ])("%s", (_name, claims, r, expected) => {
    const result = authorizeClaims(claims as Record<string, unknown>, r);
    if (typeof expected === "string") expect(result).toEqual({ ok: false, reason: expected });
    else expect(result).toEqual(expected);
  });
});

describe("configuration", () => {
  const full = () => {
    vi.stubEnv("ADMIN_OIDC_ISSUER", "https://oauth.id.jumpcloud.com/");
    vi.stubEnv("ADMIN_OIDC_CLIENT_ID", "cid");
    vi.stubEnv("ADMIN_OIDC_CLIENT_SECRET", "csecret");
  };
  it("reads a complete config with defaults", () => {
    full();
    const cfg = oidcConfig()!;
    expect(cfg.issuer.href).toBe("https://oauth.id.jumpcloud.com/");
    expect(cfg.clientId).toBe("cid");
    expect(cfg.emailDomains).toEqual(["datum.net"]);
    expect(cfg.allowedGroups).toEqual([]);
    expect(cfg.groupsClaim).toBe("groups");
  });
  it.each(["ADMIN_OIDC_ISSUER", "ADMIN_OIDC_CLIENT_ID", "ADMIN_OIDC_CLIENT_SECRET"])(
    "null without %s",
    (key) => {
      full();
      vi.stubEnv(key, "");
      expect(oidcConfig()).toBeNull();
    }
  );
  it.each(["http://oauth.id.jumpcloud.com/", "not a url", "https://u:p@idp.example/"])(
    "refuses issuer %s",
    (issuer) => {
      full();
      vi.stubEnv("ADMIN_OIDC_ISSUER", issuer);
      expect(oidcConfig()).toBeNull();
    }
  );
  it("parses domain and group lists", () => {
    vi.stubEnv("ADMIN_EMAIL_DOMAINS", " Datum.net , ,datum.io");
    vi.stubEnv("ADMIN_OIDC_ALLOWED_GROUPS", "a, b");
    vi.stubEnv("ADMIN_OIDC_GROUPS_CLAIM", "memberOf");
    expect(emailDomains()).toEqual(["datum.net", "datum.io"]);
    expect(claimRules()).toEqual({
      emailDomains: ["datum.net", "datum.io"],
      allowedGroups: ["a", "b"],
      groupsClaim: "memberOf",
    });
  });
  it("an empty domain list falls back to datum.net (never 'anyone')", () => {
    vi.stubEnv("ADMIN_EMAIL_DOMAINS", " , ");
    expect(emailDomains()).toEqual(["datum.net"]);
  });
  it("emailInDomains", () => {
    expect(emailInDomains("a@datum.net", ["datum.net"])).toBe(true);
    expect(emailInDomains("a@datum.net.evil", ["datum.net"])).toBe(false);
    expect(emailInDomains("datum.net", ["datum.net"])).toBe(false);
  });
});
