import { createHash, randomBytes } from "node:crypto";

/** 32 random bytes, base64url: the public status-page key. */
export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

/**
 * The rate-limit identity of a client address. IPv4 is unchanged; an IPv6 address collapses to
 * its /64 prefix (one subscriber normally owns a whole /64, so rotating addresses inside it
 * must not mint fresh buckets); an IPv4-mapped IPv6 address (`::ffff:1.2.3.4`) is the IPv4
 * address. Zone ids and brackets are stripped. Anything that does not parse is returned as is.
 */
export function rateLimitIdentity(ip: string): string {
  let a = ip.trim();
  if (a.startsWith("[") && a.endsWith("]")) a = a.slice(1, -1);
  const zone = a.indexOf("%");
  if (zone >= 0) a = a.slice(0, zone);
  if (!a.includes(":")) return ip; // IPv4, a hostname or "unknown": unchanged

  // A trailing dotted quad is two 16-bit groups.
  const quad = a.match(/^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (quad) {
    const o = quad.slice(2).map(Number);
    if (o.some((n) => n > 255)) return ip;
    a = quad[1] + ((o[0] << 8) | o[1]).toString(16) + ":" + ((o[2] << 8) | o[3]).toString(16);
  }
  const halves = a.split("::");
  if (halves.length > 2) return ip;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return ip;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return ip;
  const g = groups.map((x) => parseInt(x, 16));
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
  }
  return (
    g
      .slice(0, 4)
      .map((x) => x.toString(16))
      .join(":") + "::/64"
  );
}

/**
 * sha256(rateLimitIdentity(ip) + IP_HASH_SALT), for rate limiting and abuse only (submissions,
 * graduation requests and evidence all key their limits on it). Salt read at call time.
 */
export function hashIp(ip: string): string {
  const salt = process.env.IP_HASH_SALT;
  if (!salt) throw new Error("IP_HASH_SALT is not set");
  return createHash("sha256")
    .update(rateLimitIdentity(ip) + salt)
    .digest("hex");
}
