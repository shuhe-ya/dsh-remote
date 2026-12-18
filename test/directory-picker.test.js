import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseDocument } from "yaml";

const document = parseDocument(readFileSync(new URL("../cordis.patch.yml", import.meta.url), "utf8"));
const patches = document.toJS();
const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

// These structural checks always run. Actual composition uses the target
// runtime's Include implementation in directory-picker-runtime.test.js.
test("bundle patch is valid YAML without unresolved tags", () => {
  assert.deepEqual(document.errors, []);
  assert.deepEqual(document.warnings, []);
});

test("bundle only inserts its authentication row, not a directory-picker replacement", () => {
  assert.ok(Array.isArray(patches));
  assert.equal(patches.length, 1);
  assert.deepEqual(patches[0].insert.map(row => row.id), ["remote"]);
  assert.equal(patches[0].insert[0].name, manifest.name);
});

test("bundle neither overrides the adaptive picker nor inserts host or browser picker rows", () => {
  for (const patch of patches) {
    assert.ok(!patch.id?.includes("directory-picker"));
    for (const row of patch.insert ?? []) {
      assert.ok(!row.id.includes("directory-picker"));
      assert.ok(!row.name.includes("directory-picker"));
    }
  }
});

test("directory-picker fix preserves authentication and session defaults", () => {
  const { config } = patches.flatMap(patch => patch.insert ?? []).find(row => row.id === "remote");
  assert.equal(config.enabled, true);
  assert.deepEqual(config.accounts, []);
  assert.equal(config.secret, "");
  assert.deepEqual(config.session, {
    cookieName: "dsh_session", ttlSeconds: 604800, secure: false, sameSite: "lax",
  });
  assert.equal(config.enforceRoles, true);
  assert.deepEqual(config.rateLimit, { maxAttempts: 5, windowMs: 900000 });
  assert.deepEqual(config.browserAuth, { enabled: true, cookieTtlSeconds: 0 });
});

test("published files still include the bundle patch and both plugin halves", () => {
  assert.equal(manifest.dsh.bundle.patch, "./cordis.patch.yml");
  assert.ok(manifest.files.includes("cordis.patch.yml"));
  assert.ok(manifest.files.includes("lib"));
  assert.equal(manifest.exports["."], "./lib/index.js");
  assert.equal(manifest.exports["./client"], "./lib/client.js");
});

test("release markers stay in sync while retaining the supported DSH version range", () => {
  const client = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  const host = readFileSync(new URL("../lib/index.js", import.meta.url), "utf8");
  assert.equal(client.match(/const PLUGIN_VERSION = "([^"]+)"/)[1], manifest.version);
  const build = manifest.version.split("-")[1];
  assert.ok(host.includes(`[build ${build}-hardened]`));
  assert.equal(manifest.engines.dsh, "^0.3.0-rc.3");
});
