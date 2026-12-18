import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { request as httpRequest } from "node:http";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { tmpdir } from "node:os";

// Opt in with the installed CLI package directory, never its operator home.
const anchor = process.env.DSH_COMPAT_INSTALL;
const root = mkdtempSync(join(tmpdir(), "dsh-remote-native-test-"));
process.env.DSH_HOME = root;
const plugin = await import(process.env.DSH_REMOTE_COMPAT_ENTRY
  ? pathToFileURL(process.env.DSH_REMOTE_COMPAT_ENTRY).href : "../lib/index.js");
const runtime = anchor ? createRequire(join(anchor, "package.json")) : null;
const load = async name => import(pathToFileURL(runtime.resolve(name)).href);
const Context = anchor ? (await load("@deepseek-ai/cordis")).Context : null;
const WebServer = anchor ? (await load("@deepseek-ai/dsh-host-webserver")).default : null;
const connection = anchor ? await load("@deepseek-ai/dsh-client-connection") : null;
const ws = anchor ? runtime("ws") : null;
const frontend = anchor ? await load("@deepseek-ai/dsh-host-frontend-static") : null;
const gateway = anchor ? (await load("@deepseek-ai/dsh-api-gateway")).default : null;
const typert = anchor ? (await load("@deepseek-ai/dsh-typert-registry")).default : null;
const access = anchor ? (await load("@deepseek-ai/dsh-api-remote-access")).default : null;
const remotes = anchor ? await load("@deepseek-ai/dsh-api-remotes") : null;
const nativeTest = (name, fn) => test(name, { skip: !anchor, timeout: 10000 }, fn);
after(() => {
  const target = realpathSync(root);
  assert.equal(dirname(target), realpathSync(tmpdir()));
  assert.ok(target.startsWith(realpathSync(tmpdir()) + sep + "dsh-remote-native-test-"));
  rmSync(target, { recursive: true, force: true });
});

async function fixture(t, options = {}) {
  const dir = options.dir ?? mkdtempSync(join(root, "fixture-"));
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin(WebServer, { host: "127.0.0.1", port: 0 });
  await ctx.plugin(connection, { trustedHosts: ["remote.example:8443"] });
  const web = ctx.webServer;
  const password = options.password ?? randomBytes(24).toString("hex");
  const cfg = plugin.Config({
    accounts: [{ username: "fixture-admin", password, role: "admin" }],
    gzip: { enabled: false }, session: { ttlSeconds: options.ttlSeconds ?? 604800 },
  });
  cfg.storePath = join(dir, "auth", "store.json");
  cfg.filesRootsPath = join(dir, "roots.json");
  const calls = [];
  const protectedResource = async (request, peer) => {
    calls.push({ request, peer });
    assert.ok(peer);
    return Response.json({ kind: peer.principal.kind, peerId: peer.id });
  };
  web.register({ kind: "exact", path: "/resource", resource: protectedResource });
  const fallback = options.handlerFallback
    ? { handler(_req, res, peer) { res.end("APP:" + peer?.principal.kind); } }
    : { resource: async (_request, peer) => new Response("APP:" + peer?.principal.kind) };
  const mountFallback = async () => {
    if (options.frontend) {
      const distIndex = join(dir, "index.html");
      writeFileSync(distIndex, "<html><head></head><body>REAL_STATIC_APP</body></html>");
      await ctx.plugin(frontend, { distIndex });
    } else web.registerFallback(fallback);
  };
  if (!options.lateFallback) await mountFallback();
  // Match remote-connection.readRoot: anonymous admission authenticates before an internal index read.
  const mountRoot = () => web.register({ kind: "exact", path: "/", auth: options.rootAuth ?? "anonymous",
    resource(request, peer) {
      const admission = peer === undefined ? ctx.connection.authentication.authenticate({
        headers: request.headers, method: request.method, url: new URL(request.url), signal: request.signal,
      }) : { peer };
      if ("rejection" in admission) return new Response(null, { status: admission.rejection });
      return web.readResource(new Request(new URL("index.html", request.url), {
        method: request.method, headers: request.headers, signal: request.signal,
      }), admission.peer);
    } });
  if (options.rootRoute && !options.lateRoot) mountRoot();
  let nativePeer;
  if (options.otherProvider) {
    await ctx.plugin(Object.assign(scope => {
      nativePeer = scope.connection.createPeer({ principal: { kind: "owner" } });
      scope.connection.authentication.register({ authenticate(request) {
        const cookie = request.headers instanceof Headers
          ? request.headers.get("cookie") : request.headers.cookie;
        return cookie?.includes("other-provider=yes") ? nativePeer : undefined;
      } });
    }, { inject: ["connection", "connection.authentication"] }));
  }
  const gateFiber = await ctx.plugin(Object.assign(scope => plugin.apply(scope, cfg), { inject: ["webServer"] }));
  if (options.lateFallback) await mountFallback();
  if (options.rootRoute && options.lateRoot) mountRoot();
  if (options.gateway) {
    await ctx.plugin(typert);
    await ctx.plugin(access);
    await ctx.plugin(gateway);
    await ctx.plugin(remotes);
  }
  await ctx.plugin(Object.assign(scope => {
    scope.connection.fetch.register({ path: "/api/native-probe", methods: ["GET"], requestBody: "buffered",
      fetch: async request => Response.json({ ok: true, host: request.headers.get("host") }) });
  }, { inject: ["connection"] }));
  const wss = new ws.WebSocketServer({ noServer: true });
  t.after(() => new Promise(resolve => wss.close(resolve)));
  web.registerUpgrade({ path: "/probe-ws", handler(req, socket, head, peer) {
    assert.ok(peer);
    wss.handleUpgrade(req, socket, head, client => client.send(JSON.stringify({ peerId: peer.id })));
  } });
  const base = web.getOrigin();
  const authority = options.remote ? "remote.example:8443" : new URL(base).host;
  function cookie(jar) { return [...jar].map(([k, v]) => k + "=" + v).join("; "); }
  async function request(path, { body, jar = new Map(), headers = {}, method } = {}) {
    const result = await new Promise((resolve, reject) => {
      const req = httpRequest(base + path, { method: method ?? (body === undefined ? "GET" : "POST"),
        headers: { host: authority, cookie: cookie(jar), ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers } }, res => {
        const chunks = [];
        res.on("data", chunk => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let data; try { data = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode, text, data, cookies: res.headers["set-cookie"] ?? [] });
        });
      });
      req.on("error", reject);
      req.setTimeout(2000, () => req.destroy(new Error("isolated runtime request timeout: " + path)));
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
    for (const line of result.cookies) {
      const pair = line.split(";")[0], at = pair.indexOf("=");
      jar.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return result;
  }
  async function login() {
    const jar = new Map();
    const r = await request("/auth/login", { body: { username: "fixture-admin", password }, jar });
    assert.equal(r.status, 200, r.text); assert.equal(r.data.ok, true);
    assert.ok(jar.has(cfg.session.cookieName));
    return jar;
  }
  async function socket(jar) {
    const client = new ws.WebSocket(base.replace("http:", "ws:") + "/probe-ws", { headers: { host: authority, cookie: cookie(jar) } });
    t.after(() => client.terminate());
    const ready = once(client, "message", { signal: AbortSignal.timeout(2500) });
    const [message] = await ready;
    return { client, message: JSON.parse(message.toString()) };
  }
  return { ctx, web, cfg, request, login, socket, calls, nativePeer, authority, dir, password, gateFiber, base };
}

for (const remote of [false, true]) {
  nativeTest("native admission permits login page and plugin-only API authentication: " + (remote ? "proxy" : "SSH forwarding"), async t => {
    const f = await fixture(t, { remote });
    const index = await f.request("/");
    assert.equal(index.status, 200); assert.ok(index.text.includes('id="password"'));
    assert.equal((await f.request("/auth/me")).data.authenticated, false);
    assert.equal((await f.request("/api/native-probe")).status, 401);
    const jar = await f.login();
    assert.deepEqual([...jar.keys()], [f.cfg.session.cookieName]);
    assert.equal((await f.request("/", { jar })).text, "APP:owner");
    const api = await f.request("/api/native-probe", { jar });
    assert.equal(api.status, 200); assert.equal(api.data.host, f.authority);
    assert.equal((await f.request("/resource", { jar })).data.kind, "owner");
    assert.equal((await f.socket(jar)).message.peerId, f.calls.at(-1).peer.id);
  });
}
nativeTest("source rejection still precedes anonymous login and authenticated API", async t => {
  const f = await fixture(t, { remote: true });
  for (const path of ["/", "/auth/me"]) {
    assert.equal((await f.request(path, { headers: { host: "untrusted.example" } })).status, 403);
    assert.equal((await f.request(path, { headers: { origin: "https://attacker.example" } })).status, 403);
  }
  const jar = await f.login();
  assert.equal((await f.request("/api/native-probe", { jar, headers: { "sec-fetch-site": "cross-site" } })).status, 403);
});
nativeTest("an unrelated authenticated HTTP Peer cannot bypass the plugin resource gate", async t => {
  const f = await fixture(t, { otherProvider: true });
  const jar = new Map([["other-provider", "yes"]]);
  assert.equal((await f.request("/resource", { jar })).status, 403);
  assert.equal(f.calls.length, 0);
  assert.ok((await f.request("/", { jar })).text.includes('id="password"'));
  const internal = await f.web.readResource(new Request("http://internal/resource"), f.nativePeer);
  assert.equal(internal.status, 200);
  assert.equal(f.calls.at(-1).peer, f.nativePeer);
});
nativeTest("revoking one native session closes its WebSocket and Peer, preserving the other device", async t => {
  const f = await fixture(t); const admin = await f.login(); const other = await f.login();
  await f.request("/resource", { jar: other }); const peer = f.calls.at(-1).peer;
  const { client } = await f.socket(other);
  const closed = once(client, "close", { signal: AbortSignal.timeout(2500) });
  const listed = await f.request("/auth/sessions", { jar: admin, body: { action: "list" } });
  const sid = listed.data.sessions.find(row => row.sid !== listed.data.current).sid;
  const r = await f.request("/auth/sessions", { jar: admin, body: { action: "revoke", sid } });
  assert.equal(r.data.revoked, true); await closed;
  assert.equal(peer.signal.aborted, true);
  assert.equal((await f.request("/resource", { jar: other })).status, 401);
  assert.equal((await f.request("/api/native-probe", { jar: admin })).status, 200);
});
for (const lateFallback of [false, true]) {
  nativeTest("object handler fallback receives Peer and keeps login gate: " + lateFallback, async t => {
    const f = await fixture(t, { lateFallback, handlerFallback: true });
    assert.ok((await f.request("/")).text.includes('id="password"'));
    assert.equal((await f.request("/", { jar: await f.login() })).text, "APP:owner");
  });
}
nativeTest("actual frontend-static renders the authenticated Peer and survives the plugin reload", async t => {
  const f = await fixture(t, { frontend: true });
  assert.ok((await f.request("/")).text.includes('id="password"'));
  const jar = await f.login();
  const result = await f.request("/", { jar });
  assert.equal(result.status, 200); assert.ok(result.text.includes("REAL_STATIC_APP"));
  const next = await fixture(t, { frontend: true, lateFallback: true, dir: f.dir, password: f.password });
  assert.ok((await next.request("/", { jar })).text.includes("REAL_STATIC_APP"));
});
for (const lateRoot of [false, true]) {
  nativeTest("exact root proxy shows plugin login and preserves authenticated index: " + lateRoot, async t => {
    const f = await fixture(t, { frontend: true, rootRoute: true, lateRoot, remote: true });
    for (const path of ["/", "/?next=workspace"]) {
      const result = await f.request(path);
      assert.equal(result.status, 200);
      assert.ok(result.text.includes('id="password"'));
      assert.ok(!result.text.includes("REAL_STATIC_APP"));
    }
    const head = await f.request("/", { method: "HEAD" });
    assert.equal(head.status, 200); assert.equal(head.text, "");
    assert.equal((await f.request("/resource")).status, 401);
    assert.equal((await f.request("/api/native-probe")).status, 401);
    assert.equal((await f.request("/", { headers: { origin: "https://attacker.example" } })).status, 403);
    const jar = await f.login();
    const index = await f.request("/", { jar });
    assert.equal(index.status, 200, index.text); assert.ok(index.text.includes("REAL_STATIC_APP"));
    await f.request("/auth/logout", { jar, body: {} });
    assert.ok((await f.request("/", { jar })).text.includes('id="password"'));
  });
}
nativeTest("exact root proxy preserves an explicit deny policy", async t => {
  const f = await fixture(t, { frontend: true, rootRoute: true, rootAuth: "deny" });
  assert.equal((await f.request("/")).status, 403);
  assert.equal((await f.request("/", { jar: await f.login() })).status, 403);
});
nativeTest("real Gateway mux completes the browser event readiness handshake", async t => {
  const f = await fixture(t, { gateway: true });
  const jar = await f.login();
  const cookie = [...jar].map(([k, v]) => k + "=" + v).join("; ");
  const client = new ws.WebSocket(f.base.replace("http:", "ws:") + "/api/remote.mux", { headers: { cookie } });
  t.after(() => client.terminate());
  await once(client, "open", { signal: AbortSignal.timeout(2500) });
  const ready = once(client, "message", { signal: AbortSignal.timeout(2500) });
  client.send(JSON.stringify({ type: "open", streamId: "events", endpoint: "$events", payload: { args: {} } }));
  const [message] = await ready; const frame = JSON.parse(message.toString());
  assert.equal(frame.type, "item", JSON.stringify(frame));
  assert.equal(frame.value.type, "ready");
  assert.ok(frame.value.clientId);
  const closed = once(client, "close", { signal: AbortSignal.timeout(2500) });
  await f.request("/auth/logout", { jar, body: {} });
  await closed;
});
nativeTest("disposing the plugin releases its Peer and restores original resource reads", async t => {
  const f = await fixture(t); const jar = await f.login();
  await f.request("/resource", { jar }); const peer = f.calls.at(-1).peer;
  await f.gateFiber.dispose();
  assert.equal(peer.signal.aborted, true);
  assert.equal((await f.request("/api/native-probe", { jar })).status, 401);
});
