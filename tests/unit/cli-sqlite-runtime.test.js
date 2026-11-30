import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

let testApi;
try {
  testApi = await import("vitest");
} catch (error) {
  if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
  testApi = await import("node:test");
}
const { afterEach, describe, it } = testApi;
const require = createRequire(import.meta.url);

const here = path.dirname(fileURLToPath(import.meta.url));
const runtimePath = path.resolve(here, "../../cli/hooks/sqliteRuntime.js");
const runtimeSource = fs.readFileSync(runtimePath, "utf8");
const tempDirs = [];

function createTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-cli-sqlite-"));
  tempDirs.push(dir);
  return dir;
}

function loadRuntime({ dataDir, nodeVersion = "22.17.0", spawnSync = () => { throw new Error("unexpected npm install"); } }) {
  const runtimeModule = { exports: {} };
  const runtimeProcess = {
    versions: { node: nodeVersion },
    env: { DATA_DIR: dataDir, NODE_PATH: "existing-node-path" },
    platform: process.platform,
    report: process.report,
  };
  const runtimeRequire = (id) => {
    if (id === "child_process") {
      return { execSync: () => { throw new Error("unexpected execSync"); }, spawnSync };
    }
    return require(id);
  };
  vm.runInNewContext(runtimeSource, {
    Buffer,
    __dirname: path.dirname(runtimePath),
    console: { log() {}, warn() {} },
    module: runtimeModule,
    process: runtimeProcess,
    require: runtimeRequire,
  }, { filename: runtimePath });
  return runtimeModule.exports;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("CLI native SQLite runtime", () => {
  it("does not install SQL.js when the optional better-sqlite3 runtime is already available", () => {
    const dataDir = createTempDir();
    const nativeDir = path.join(dataDir, "runtime", "node_modules", "better-sqlite3");
    const binaryPath = path.join(nativeDir, "build", "Release", "better_sqlite3.node");
    fs.mkdirSync(path.dirname(binaryPath), { recursive: true });
    fs.writeFileSync(path.join(nativeDir, "package.json"), JSON.stringify({ name: "better-sqlite3" }));
    fs.writeFileSync(binaryPath, Buffer.from("7f454c46", "hex"));
    const spawnSync = (command, args) => {
      assert.fail(`Unexpected runtime install: ${command} ${args.join(" ")}`);
    };
    const runtime = loadRuntime({ dataDir, spawnSync });

    const result = runtime.ensureSqliteRuntime({ silent: true });
    assert.equal(result.betterSqlite, true);
    assert.deepEqual(Object.keys(result), ["betterSqlite"]);
    assert.equal(runtime.getRuntimeDir(), path.join(dataDir, "runtime"));
    assert.equal(runtime.getRuntimeNodeModules(), path.join(dataDir, "runtime", "node_modules"));
    assert.equal(
      runtime.buildEnvWithRuntime().NODE_PATH,
      [path.join(dataDir, "runtime", "node_modules"), path.resolve(path.dirname(runtimePath), "..", "app", "node_modules"), "existing-node-path"].join(path.delimiter),
    );
  });

  it("only attempts an optional supported native install when better-sqlite3 is absent", () => {
    const dataDir = createTempDir();
    const installs = [];
    const spawnSync = (command, args, options) => {
      installs.push({ command, args, options });
      return { status: 1, stderr: "simulated unavailable", stdout: "" };
    };
    const runtime = loadRuntime({ dataDir, nodeVersion: "24.22.1", spawnSync });

    const result = runtime.ensureSqliteRuntime({ silent: true });
    assert.equal(result.betterSqlite, false);
    assert.deepEqual(Object.keys(result), ["betterSqlite"]);
    assert.equal(installs.length, 1);
    assert.equal(installs[0].command, "npm");
    assert.equal(installs[0].args[0], "install");
    assert.equal(installs[0].args[1], "better-sqlite3@13.0.3");
    assert.ok(installs[0].args.includes("--no-save"));
    assert.ok(installs[0].args.includes("--ignore-scripts"));
    assert.ok(!installs[0].args.some((arg) => arg.includes("sql.js")));
    assert.equal(installs[0].options.cwd, path.join(dataDir, "runtime"));
  });
});
