import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hashIp, rateLimitIdentity } from "./tokens";

describe("rateLimitIdentity", () => {
  it("leaves IPv4 and non-IP strings unchanged", () => {
    for (const v of ["1.2.3.4", "203.0.113.9", "unknown", "not an ip"]) {
      expect(rateLimitIdentity(v)).toBe(v);
    }
  });
  it("collapses IPv6 to the /64 prefix across spellings", () => {
    const want = "2001:db8:1:2::/64";
    for (const v of [
      "2001:db8:1:2:aaaa:bbbb:cccc:dddd",
      "2001:0db8:0001:0002::1",
      "2001:DB8:1:2::",
      "[2001:db8:1:2::ffff]",
      "2001:db8:1:2::1%eth0",
    ]) {
      expect(rateLimitIdentity(v)).toBe(want);
    }
    expect(rateLimitIdentity("2001:db8:1:3::1")).not.toBe(want);
    expect(rateLimitIdentity("::1")).toBe("0:0:0:0::/64");
  });
  it("maps IPv4-mapped IPv6 back to IPv4", () => {
    expect(rateLimitIdentity("::ffff:1.2.3.4")).toBe("1.2.3.4");
    expect(rateLimitIdentity("::ffff:0102:0304")).toBe("1.2.3.4");
  });
  it("returns the raw string for malformed IPv6", () => {
    for (const v of [
      "1::2::3",
      "2001:db8:::1",
      "gggg::1",
      "1:2:3:4:5:6:7:8:9",
      "1:2:3",
      "::ffff:1.2.3.999",
    ]) {
      expect(rateLimitIdentity(v)).toBe(v);
    }
  });
});

describe("hashIp", () => {
  const saved = process.env.IP_HASH_SALT;
  beforeEach(() => {
    process.env.IP_HASH_SALT = "salt";
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.IP_HASH_SALT;
    else process.env.IP_HASH_SALT = saved;
  });
  it("two addresses in one /64 share a bucket; different /64s and IPv4s do not", () => {
    expect(hashIp("2001:db8:1:2::1")).toBe(hashIp("2001:db8:1:2:ffff::9"));
    expect(hashIp("2001:db8:1:2::1")).not.toBe(hashIp("2001:db8:1:3::1"));
    expect(hashIp("1.2.3.4")).not.toBe(hashIp("1.2.3.5"));
    expect(hashIp("1.2.3.4")).toBe(hashIp("::ffff:1.2.3.4"));
  });
  it("throws without a salt", () => {
    delete process.env.IP_HASH_SALT;
    expect(() => hashIp("1.2.3.4")).toThrow();
  });
});
