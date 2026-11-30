import { createHash, randomBytes } from "node:crypto";

/** 32 random bytes, base64url: the public status-page key. */
export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

/** sha256(ip + IP_HASH_SALT), for rate limiting and abuse only. Salt read at call time. */
export function hashIp(ip: string): string {
  const salt = process.env.IP_HASH_SALT;
  if (!salt) throw new Error("IP_HASH_SALT is not set");
  return createHash("sha256")
    .update(ip + salt)
    .digest("hex");
}
