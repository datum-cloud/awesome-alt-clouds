/**
 * SSRF-safe fetch for the server-side evaluation of submitter-chosen URLs. Mirrors
 * scripts/lib/fetcher.py (`assert_public_url`, `safe_get`): public addresses only, every
 * redirect hop re-checked, at most 5 redirects, size and time caps. The IP classification is
 * asserted against tests/fixtures/intake/ip_addresses.json from both languages.
 *
 * Datum networks are IPv6 only: IPv4-only sites resolve into the NAT64 prefix 64:ff9b::/96,
 * so such an address is judged by the IPv4 it embeds, never refused as "reserved".
 *
 * Residual risk (phase 0 measured that connecting to an IPv4 literal fails on Datum, so the
 * resolved address cannot be pinned the way a classic client would): a DNS answer could change
 * between this check and the connection. Ports are limited to 80/443 and the response is
 * only read as text, which bounds what a rebind can reach.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { checkPublicUrl } from "../guard";

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeUrlError";
  }
}

export const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

function parseIPv4(ip: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((n) => n > 255)) return null;
  return parts as [number, number, number, number];
}

/** Eight 16-bit groups, or null. Accepts `::` compression and an embedded dotted quad. */
function parseIPv6(ip: string): number[] | null {
  let s = ip.split("%", 1)[0].toLowerCase();
  const dotted = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (dotted) {
    const v4 = parseIPv4(dotted[1]);
    if (!v4) return null;
    s =
      s.slice(0, -dotted[1].length) +
      ((v4[0] << 8) | v4[1]).toString(16) +
      ":" +
      ((v4[2] << 8) | v4[3]).toString(16);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = 8 - head.length - tail.length;
  if (halves.length === 1 ? head.length !== 8 : fill < 1) return null;
  const groups = [...head, ...Array(halves.length === 2 ? fill : 0).fill("0"), ...tail];
  if (groups.length !== 8) return null;
  const out = groups.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return out.some(Number.isNaN) ? null : out;
}

function isPublicIPv4([a, b, c]: [number, number, number, number]): boolean {
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && (b & 0xc0) === 64) return false; // 100.64.0.0/10 shared address space
  if (a === 169 && b === 254) return false;
  if (a === 172 && (b & 0xf0) === 16) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // IETF protocol, TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b & 0xfe) === 18) return false; // benchmarking
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return a < 224; // multicast, reserved and broadcast
}

/** True only for a globally routable address. Unparseable input is not public. */
export function isPublicIp(ip: string): boolean {
  const v4 = parseIPv4(ip);
  if (v4) return isPublicIPv4(v4);
  const g = parseIPv6(ip);
  if (!g) return false;
  const embedded = (hi: number, lo: number): [number, number, number, number] => [
    hi >> 8,
    hi & 255,
    lo >> 8,
    lo & 255,
  ];
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff)
    return isPublicIPv4(embedded(g[6], g[7]));
  // NAT64 well-known prefix 64:ff9b::/96: judged by the embedded IPv4.
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) {
    return isPublicIPv4(embedded(g[6], g[7]));
  }
  if (g[0] === 0x2002) return isPublicIPv4(embedded(g[1], g[2])); // 6to4
  if ((g[0] & 0xe000) !== 0x2000) return false; // only 2000::/3 is global unicast
  if (g[0] === 0x2001 && (g[1] === 0x0db8 || g[1] === 0)) return false; // documentation, Teredo
  if (g[0] === 0x3fff) return false; // documentation
  return true;
}

export interface SafeFetchOptions {
  method?: "GET" | "HEAD";
  timeoutMs?: number;
  maxBytes?: number;
  headers?: Record<string, string>;
  /** Test seams. */
  lookup?: (host: string) => Promise<string[]>;
  fetchImpl?: typeof fetch;
}

export interface SafeFetchResult {
  status: number;
  url: string;
  headers: Headers;
  body: string;
}

async function resolveAll(host: string): Promise<string[]> {
  const rows = await dnsLookup(host, { all: true });
  return rows.map((r) => r.address);
}

/** Refuses a non-public URL (or host) before anything is sent to it or to a third party. */
export async function assertPublicUrl(
  raw: string,
  lookup: (host: string) => Promise<string[]> = resolveAll
): Promise<URL> {
  const check = checkPublicUrl(raw);
  if (!check.ok) throw new UnsafeUrlError(check.reason);
  const url = new URL(check.url);
  let addresses: string[];
  try {
    addresses = await lookup(url.hostname);
  } catch {
    throw new UnsafeUrlError(`cannot resolve ${url.hostname}`);
  }
  if (addresses.length === 0) throw new UnsafeUrlError(`${url.hostname} resolved to no addresses`);
  for (const addr of addresses) {
    if (!isPublicIp(addr)) {
      throw new UnsafeUrlError(`${url.hostname} resolves to a non-public address`);
    }
  }
  return url;
}

async function readCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total < maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    const room = maxBytes - total;
    const part = value.length > room ? value.subarray(0, room) : value;
    chunks.push(part);
    total += part.length;
  }
  await reader.cancel().catch(() => {});
  const all = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.length;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(all);
}

export async function safeFetch(
  rawUrl: string,
  opts: SafeFetchOptions = {}
): Promise<SafeFetchResult> {
  const lookup = opts.lookup ?? resolveAll;
  const doFetch = opts.fetchImpl ?? fetch;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  let current = rawUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const url = await assertPublicUrl(current, lookup);
    const res = await doFetch(url.toString(), {
      method: opts.method ?? "GET",
      redirect: "manual",
      headers: opts.headers,
      signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
    const location = res.headers.get("location");
    if (REDIRECT_STATUSES.has(res.status) && location) {
      await res.body?.cancel().catch(() => {});
      if (hop === MAX_REDIRECTS) throw new UnsafeUrlError("too many redirects");
      current = new URL(location, url).toString();
      continue;
    }
    const body = opts.method === "HEAD" ? "" : await readCapped(res, maxBytes);
    return { status: res.status, url: url.toString(), headers: res.headers, body };
  }
  throw new UnsafeUrlError("too many redirects");
}
