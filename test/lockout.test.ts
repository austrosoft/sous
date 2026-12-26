import { test } from "node:test";
import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { Lockout, LOCKOUT_MS, MAX_FAILURES, clientAddress, proxyTrust } from "../src/lockout.js";

const req = (forwarded: string | undefined, remoteAddress = "10.0.0.9") =>
  ({ headers: { "x-forwarded-for": forwarded }, socket: { remoteAddress } }) as unknown as IncomingMessage;

test("locks an address after too many failures and frees it later", () => {
  const l = new Lockout();
  for (let i = 0; i < MAX_FAILURES; i++) {
    assert.equal(l.locked("a", 0), false);
    l.fail("a", 0);
  }
  assert.equal(l.locked("a", LOCKOUT_MS), true);
  assert.equal(l.locked("b", 0), false);
  assert.equal(l.locked("a", LOCKOUT_MS + 1), false);
});

test("forgets expired addresses and never holds more than the cap", () => {
  const l = new Lockout(3);
  for (const a of ["a", "b", "c", "d"]) l.fail(a, 0);
  assert.equal(l.size, 3);
  l.fail("e", LOCKOUT_MS + 1);
  assert.equal(l.size, 1);
});

test("without a proxy the forwarded header is ignored", () => {
  assert.equal(clientAddress(req("1.1.1.1"), 0), "10.0.0.9");
});

test("on Railway the caller is the leftmost entry, not the shared CDN hop", () => {
  assert.equal(clientAddress(req("198.51.100.4, 152.233.40.1"), "railway"), "198.51.100.4");
  assert.equal(clientAddress(req(undefined), "railway"), "10.0.0.9");
});

test("behind appending proxies the caller is counted from the right", () => {
  assert.equal(clientAddress(req("6.6.6.6, 198.51.100.4"), 1), "198.51.100.4");
  assert.equal(clientAddress(req("6.6.6.6, 198.51.100.4, 10.0.0.1"), 2), "198.51.100.4");
  assert.equal(clientAddress(req("nonsense"), 1), "10.0.0.9");
  assert.equal(clientAddress(req("198.51.100.4"), 2), "10.0.0.9");
});

test("an IPv6 /64 counts as one address, a mapped IPv4 as itself", () => {
  const a = clientAddress(req(undefined, "2001:db8:1:2::1"), 0);
  assert.equal(a, clientAddress(req(undefined, "2001:0db8:1:2:aaaa:bbbb:cccc:dddd"), 0));
  assert.notEqual(a, clientAddress(req(undefined, "2001:db8:1:3::1"), 0));
  assert.equal(clientAddress(req(undefined, "::ffff:192.0.2.1"), 0), "192.0.2.1");
});

test("proxy trust comes from TRUST_PROXY, then Railway, then nothing", () => {
  assert.equal(proxyTrust({}), 0);
  assert.equal(proxyTrust({ RAILWAY_ENVIRONMENT: "production" }), "railway");
  assert.equal(proxyTrust({ TRUST_PROXY: "2", RAILWAY_ENVIRONMENT: "production" }), 2);
});
