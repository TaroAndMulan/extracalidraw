import {
  LoginRateLimiter,
  hashPassword,
  parseCookies,
  serializeSessionCookie,
  validatePassword,
  validateUsername,
  verifyPassword,
} from "./auth";
import { Router, clientIp } from "./http";
import { isValidId } from "./store";

describe("whiteboard-server auth", () => {
  it("hashes and verifies passwords", async () => {
    const hash = await hashPassword("correct horse");
    expect(hash.startsWith("scrypt$")).toBe(true);
    expect(hash).not.toContain("correct horse");
    expect(await verifyPassword("correct horse", hash)).toBe(true);
    expect(await verifyPassword("wrong", hash)).toBe(false);
    expect(await verifyPassword("x", "garbage")).toBe(false);
    // salted: same password, different hash
    expect(await hashPassword("correct horse")).not.toBe(hash);
  });

  it("validates usernames and passwords", () => {
    expect(validateUsername("maya.chen")).toBe(null);
    expect(validateUsername("a")).not.toBe(null);
    expect(validateUsername("bad name")).not.toBe(null);
    expect(validateUsername("../x")).not.toBe(null);
    expect(validatePassword("12345")).not.toBe(null);
    expect(validatePassword("123456")).toBe(null);
  });

  it("parses and writes session cookies", () => {
    expect(parseCookies("a=1; wb_session=abc%3D; b=2")).toEqual({
      a: "1",
      wb_session: "abc=",
      b: "2",
    });
    const cookie = serializeSessionCookie("tok", {
      maxAgeSeconds: 60,
      secure: true,
    });
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Secure");
    expect(
      serializeSessionCookie("tok", { maxAgeSeconds: 60, secure: false }),
    ).not.toContain("Secure");
  });

  it("blocks repeated failed logins", () => {
    const limiter = new LoginRateLimiter();
    for (let i = 0; i < 10; i++) {
      expect(limiter.blockedUntil("ip", "maya")).toBe(null);
      // returns the tries left
      expect(limiter.fail("ip", i % 2 ? " Maya " : "maya")).toBe(9 - i);
    }
    expect(limiter.blockedUntil("ip", "maya")).toBeGreaterThan(Date.now());
    expect(limiter.blockedUntil("ip", "other")).toBe(null);
    expect(limiter.blockedUntil("ip2", "maya")).toBe(null);
    limiter.reset("ip", "MAYA");
    expect(limiter.blockedUntil("ip", "maya")).toBe(null);
  });

  it("lets admins see and clear lockouts per username, from every IP", () => {
    const limiter = new LoginRateLimiter();
    for (let i = 0; i < 10; i++) {
      limiter.fail("ip1", "maya");
      limiter.fail("ip2", "maya");
      limiter.fail("ip1", "omar");
    }
    limiter.fail("ip1", "lee");
    const locked = limiter.lockedUsernames();
    expect([...locked.keys()].sort()).toEqual(["maya", "omar"]);
    limiter.unlock("Maya");
    expect(limiter.blockedUntil("ip1", "maya")).toBe(null);
    expect(limiter.blockedUntil("ip2", "maya")).toBe(null);
    expect(limiter.blockedUntil("ip1", "omar")).not.toBe(null);
    expect([...limiter.lockedUsernames().keys()]).toEqual(["omar"]);
  });

  it("takes the client address from the proxies' end of X-Forwarded-For", () => {
    // one proxy (nginx's $proxy_add_x_forwarded_for): the client made up "6.6.6.6"
    expect(clientIp("6.6.6.6, 203.0.113.9", "172.18.0.1", 1)).toBe(
      "203.0.113.9",
    );
    expect(clientIp("203.0.113.9", "172.18.0.1", 1)).toBe("203.0.113.9");
    // two proxies (a CDN in front of nginx)
    expect(clientIp("6.6.6.6, 203.0.113.9, 198.51.100.7", "x", 2)).toBe(
      "203.0.113.9",
    );
    // fewer entries than proxies: the farthest one there is
    expect(clientIp("203.0.113.9", "x", 2)).toBe("203.0.113.9");
    // several headers count as one list
    expect(clientIp(["6.6.6.6", "203.0.113.9"], "x", 1)).toBe("203.0.113.9");
    // no proxy, or no header: the socket's address
    expect(clientIp("6.6.6.6", "::ffff:192.0.2.4", 0)).toBe("192.0.2.4");
    expect(clientIp(undefined, "::1", 1)).toBe("::1");
    expect(clientIp(" , ", undefined, 1)).toBe("unknown");
  });

  it("only accepts safe ids (they end up in file paths)", () => {
    expect(isValidId("abc_DEF-123")).toBe(true);
    expect(isValidId("../../etc/passwd")).toBe(false);
    expect(isValidId("a/b")).toBe(false);
    expect(isValidId("")).toBe(false);
    expect(isValidId(42)).toBe(false);
  });

  it("routes with params", () => {
    const router = new Router<{}>();
    const handler = () => {};
    router.get("/api/papers/:id/files/:fileId", handler);
    const match = router.match("GET", "/api/papers/p1/files/f%201");
    expect(match).toMatchObject({ params: { id: "p1", fileId: "f 1" } });
    expect(router.match("POST", "/api/papers/p1/files/f1")).toBe(
      "method-not-allowed",
    );
    expect(router.match("GET", "/api/nope")).toBe(null);
  });
});
