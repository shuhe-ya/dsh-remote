import test from "node:test";
import assert from "node:assert/strict";
import { installNativeAuth } from "../lib/native-auth.js";

function fixture(t) {
  const cleanups = [], created = [];
  const valid = new Map();
  let provider;
  const ctx = {
    logger: { warn() {} },
    effect(fn) { cleanups.push(fn()); },
    connection: {
      authentication: { register(value) { provider = value; } },
      createPeer(options) {
        const controller = new AbortController();
        const peer = { ...options, signal: controller.signal, dispose() { controller.abort(); return Promise.resolve(); } };
        created.push(peer); return peer;
      }
    }
  };
  const adapter = installNativeAuth(ctx, req => valid.get(req.headers.cookie) ?? { ok: false });
  const authenticate = (cookie, extra = {}) => provider.authenticate({ headers: { cookie }, ...extra });
  function add(cookie, username = "admin", role = "admin", expiresAt = Date.now() + 60000) {
    valid.set(cookie, { ok: true, sid: cookie, user: { username, role }, expiresAt });
  }
  const dispose = async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); };
  t.after(dispose);
  return { adapter, authenticate, add, dispose, created };
}
test("native Provider reuses the session Peer and accepts Fetch Headers", async t => {
  const f = fixture(t); f.add("a");
  const first = f.authenticate("a");
  assert.equal(first.principal.kind, "owner");
  assert.equal(f.authenticate("a", { headers: new Headers({ cookie: "a" }) }), first);
  assert.equal(f.created.length, 1);
});
test("native Provider never promotes an anonymous or non-admin session", t => {
  const f = fixture(t); f.add("user", "member", "user"); f.add("admin");
  assert.equal(f.authenticate("unknown"), undefined);
  assert.equal(f.authenticate("user"), undefined);
  assert.equal(f.authenticate("admin", { signal: AbortSignal.abort() }), undefined);
  assert.equal(f.authenticate("admin", { socket: { destroyed: true } }), undefined);
  assert.equal(f.created.length, 0);
});
test("native Peer invalidation targets one device or account and disposal disables admission", async t => {
  const f = fixture(t); f.add("a"); f.add("b"); f.add("c", "second-admin");
  const a = f.authenticate("a"), b = f.authenticate("b"), c = f.authenticate("c");
  f.adapter.invalidate(null, "a");
  assert.equal(a.signal.aborted, true); assert.equal(b.signal.aborted, false);
  f.adapter.invalidate("admin");
  assert.equal(b.signal.aborted, true); assert.equal(c.signal.aborted, false);
  await f.dispose();
  assert.equal(c.signal.aborted, true); assert.equal(f.authenticate("c"), undefined);
});
test("native Peer expires at its signed deadline without an idle timeout", async t => {
  const f = fixture(t); f.add("short", "admin", "admin", Date.now() + 30);
  const peer = f.authenticate("short");
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("native Peer did not expire")), 1000);
    peer.signal.addEventListener("abort", () => { clearTimeout(timeout); resolve(); }, { once: true });
  });
  assert.equal(peer.signal.aborted, true);
});
