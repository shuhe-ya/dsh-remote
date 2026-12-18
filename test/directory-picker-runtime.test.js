import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { tmpdir } from "node:os";
import { runInNewContext } from "node:vm";

// Opt in to an installed CLI, not its operator profile. The normal test suite
// skips these integration checks; CI supplies each supported runtime anchor.
const anchor = process.env.DSH_COMPAT_INSTALL;
const runtime = anchor ? createRequire(join(anchor, "package.json")) : null;
const root = anchor ? mkdtempSync(join(tmpdir(), "dsh-remote-picker-test-")) : null;
if (root) process.env.DSH_HOME = root;
const load = name => import(pathToFileURL(runtime.resolve(name)).href);
const include = anchor ? await load("@deepseek-ai/cordis-plugin-include") : null;
const cordis = anchor ? await load("@deepseek-ai/cordis") : null;
const WebServer = anchor ? (await load("@deepseek-ai/dsh-host-webserver")).default : null;
const connection = anchor ? await load("@deepseek-ai/dsh-client-connection") : null;
const Loader = anchor ? (await load("@deepseek-ai/cordis-plugin-loader")).default : null;
const autoName = "@deepseek-ai/dsh-host-directory-picker-auto";
const browseName = "@deepseek-ai/dsh-client-ui-directory-picker-browse";
const nativeName = "@deepseek-ai/dsh-client-ui-directory-picker-native";
const auto = anchor ? await load(autoName) : null;
const remote = anchor ? await import("../lib/index.js") : null;
const runtimeTest = (name, fn) => test(name, { skip: !anchor, timeout: 10000 }, fn);

after(() => {
  if (!root) return;
  const target = realpathSync(root);
  assert.equal(dirname(target), realpathSync(tmpdir()));
  assert.ok(target.startsWith(realpathSync(tmpdir()) + sep + "dsh-remote-picker-test-"));
  rmSync(target, { recursive: true, force: true });
});

function composition(extra = [], warnings = []) {
  const webDir = dirname(runtime.resolve("@deepseek-ai/dsh-web-app/package.json"));
  const webPatch = include.parseEntryYaml(readFileSync(join(webDir, "cordis.patch.yml"), "utf8"));
  // Compose the actual web-app layer. Its base-only overrides are irrelevant
  // here; every picker row is supplied directly by this shipped layer.
  const stock = include.applyEntryPatches([], webPatch).data;
  const patch = include.parseEntryYaml(readFileSync(new URL("../cordis.patch.yml", import.meta.url), "utf8"));
  const data = include.applyEntryPatches(stock, [...patch, ...extra],
    (...warning) => warnings.push(warning)).data;
  return { stock, data };
}

const pickerRows = rows => rows.filter(row => row.name?.includes("directory-picker"));

// Execute the real, already-built browser half. This is a registration
// contract check with recording seams, not a rendered React/DOM preview.
function browserHalf(advertisement) {
  let declaration;
  const filename = runtime.resolve(autoName + "/client");
  runInNewContext(readFileSync(filename, "utf8"), {
    window: { __ModuleLoader__: { load(row) { declaration = row; } } },
    __DSH_DIRECTORY_PICKER_BACKEND__: advertisement,
  }, { filename, timeout: 1000 });
  assert.equal(declaration.id, autoName);
  return declaration.factory(name => { throw new Error("unexpected browser dependency: " + name); });
}

function recordingClient() {
  const factories = [], holes = [], grants = [];
  const ctx = {
    slots: {
      registerFactory(definition) { factories.push(definition.name); return () => {}; },
      inject(name, callback) { callback(); return () => {}; },
      register(definition) { holes.push(definition.name); return () => {}; },
    },
    remoteAccess: { whenAccess(endpoint, callback) { grants.push({ endpoint, callback }); } },
  };
  return { ctx, factories, holes, grants };
}

const directoryHoles = [
  "conversation.hero.workspace.directoryFlow",
  "sidebar.workspaces.directoryFlow",
  "workspace.picker.directoryFlow",
];

runtimeTest("published web-app retains one adaptive picker and one of each browser provider", t => {
  const cli = JSON.parse(readFileSync(join(anchor, "package.json"), "utf8"));
  assert.equal(cli.name, "@deepseek-ai/dsh");
  t.diagnostic("actual DSH runtime: " + cli.version);
  const warnings = [];
  const { stock, data } = composition([], warnings);
  assert.deepEqual(warnings, []);
  assert.deepEqual(pickerRows(data), pickerRows(stock));
  for (const name of [autoName, browseName, nativeName]) {
    const rows = data.filter(row => row.name === name);
    assert.equal(rows.length, 1, name);
    assert.ok(!rows[0].disabled, name);
  }
  assert.ok(!data.some(row => row.name === "@deepseek-ai/dsh-host-directory-picker-browse"));
  assert.ok(!data.some(row => row.name === "@deepseek-ai/dsh-host-directory-picker-native"));
});

runtimeTest("later deployment overrides keep control of authentication and adaptive picking", () => {
  const config = { enabled: false, session: { secure: true } };
  const { data } = composition([
    { id: "remote", config }, { id: "directory-picker", disabled: true },
  ]);
  assert.deepEqual(data.find(row => row.id === "remote").config, config);
  assert.equal(data.find(row => row.id === "directory-picker").disabled, true);
  assert.equal(data.filter(row => row.name === browseName).length, 1);
});

runtimeTest("obsolete profile workaround rows only warn and never restore duplicate packages", () => {
  const warnings = [];
  const { data } = composition([
    { id: "directory-picker", disabled: false },
    { id: "directory-picker-browse", disabled: true },
    { id: "directory-picker-browse-ui", disabled: true },
  ], warnings);
  assert.deepEqual(warnings.map(warning => warning[1]), ["directory-picker-browse", "directory-picker-browse-ui"]);
  assert.equal(data.find(row => row.id === "directory-picker").disabled, false);
  assert.equal(data.filter(row => row.name === browseName).length, 1);
  assert.ok(!data.some(row => row.id === "directory-picker-browse" || row.id === "directory-picker-browse-ui"));
  assert.equal(data.find(row => row.id === "remote").config.enabled, true);
});

runtimeTest("actual resolver chooses browse from remote Host facts, not forwarding alone", () => {
  const local = {
    bindHost: "127.0.0.1", allowsRemoteAuthorities: false, platform: "darwin",
    ssh: false, env: {}, linuxChooser: false,
  };
  assert.equal(auto.resolveDirectoryPickerBackend(local), "native");
  for (const facts of [
    { allowsRemoteAuthorities: true }, { bindHost: "192.0.2.10" },
    { ssh: true }, { platform: "linux", env: {}, linuxChooser: false },
  ]) {
    assert.equal(auto.resolveDirectoryPickerBackend({ ...local, ...facts }), "browse");
  }
  assert.equal(auto.resolveDirectoryPickerBackend({ ...local,
    platform: "linux", linuxChooser: true, env: { DISPLAY: ":0" },
  }), "native");
});

runtimeTest("adaptive Host mounts one browse backend, creates/lists directories, and supplies all browser flows", async t => {
  const ctx = new cordis.Context();
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin(WebServer, { host: "127.0.0.1", port: 0 });
  await ctx.plugin(connection, { trustedHosts: ["remote.example:8443"] });
  await ctx.plugin(Loader, { baseUrl: pathToFileURL(join(anchor, "package.json")).href });
  const { data } = composition();
  const picker = data.find(row => row.id === "directory-picker");
  const id = await ctx.loader.create(picker);
  const entry = ctx.loader.resolve(id);
  assert.ok(entry.fiber, "adaptive picker imported successfully");
  await entry.fiber.await();
  await ctx.loader.await();
  assert.ok(ctx.get("directoryPicker"), "adaptive picker published its backend service");
  const backends = [...ctx.loader.entries()].filter(row =>
    row.options.name === "@deepseek-ai/dsh-host-directory-picker-browse" ||
    row.options.name === "@deepseek-ai/dsh-host-directory-picker-native");
  assert.equal(backends.length, 1);
  assert.equal(backends[0].options.name, "@deepseek-ai/dsh-host-directory-picker-browse");
  const capability = ctx.directoryPicker.capability();
  assert.equal(capability.kind, "browse");
  assert.equal(ctx.directoryPicker.capability(), capability);
  const workspace = mkdtempSync(join(root, "workspace-"));
  const created = await capability.createDirectory(workspace, "new-workspace");
  assert.equal(created, join(workspace, "new-workspace"));
  const listed = await capability.list(workspace);
  assert.ok(listed.entries.some(row => row.path === created));
  assert.equal(listed.truncated, false);
  await assert.rejects(capability.createDirectory(workspace, "new-workspace"), { code: "directory-exists" });

  // Include the unchanged authentication plugin in this isolated composition.
  await ctx.plugin(remote, data.find(row => row.id === "remote").config);
  const table = [];
  ctx.emit("webserver/index-inject", table);
  const advertisement = table.find(row => row.name === "__DSH_DIRECTORY_PICKER_BACKEND__");
  assert.ok(advertisement);
  assert.equal(advertisement.value.kind, "browse");
  const client = recordingClient();
  browserHalf(advertisement.value).apply(client.ctx);
  assert.deepEqual(client.factories, ["directory.browser"]);
  assert.deepEqual(client.holes, directoryHoles);
  assert.deepEqual(client.grants, []);
});

runtimeTest("native browser flows retain DSH's picker-access gate", () => {
  const client = recordingClient();
  browserHalf({ kind: "native" }).apply(client.ctx);
  assert.deepEqual(client.holes, []);
  assert.equal(client.grants.length, 1);
  assert.equal(client.grants[0].endpoint, "directoryPicker/pick");
  // A granted capability runs the actual registration generator.
  for (const _dispose of client.grants[0].callback()) { /* registration owns the effect */ }
  assert.deepEqual(client.factories, ["directory.browser"]);
  assert.deepEqual(client.holes, directoryHoles);
});

runtimeTest("unknown or absent backend advertisements do not invent browser directory flows", () => {
  for (const advertisement of [undefined, { kind: "unknown" }]) {
    const client = recordingClient();
    browserHalf(advertisement).apply(client.ctx);
    assert.deepEqual(client.factories, []);
    assert.deepEqual(client.holes, []);
    assert.deepEqual(client.grants, []);
  }
});
