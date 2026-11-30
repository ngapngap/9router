import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { copyStandaloneAssets } from "../../scripts/copy-standalone-assets.mjs";

const tempDirs = [];

afterEach(() => {
  for (const projectRoot of tempDirs.splice(0)) {
    rmSync(projectRoot, { recursive: true, force: true });
  }
});

function writeFixture(root, relativePath, contents) {
  const target = join(root, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, contents);
}

function createWreqFixture(projectRoot) {
  writeFixture(projectRoot, "node_modules/wreq-js/package.json", JSON.stringify({
    name: "wreq-js",
    version: "3.2.0",
    main: "dist/index.cjs",
  }));
  writeFixture(projectRoot, "node_modules/wreq-js/dist/index.cjs",
    'module.exports = require("@wreq-js/binding-linux-arm64-musl");');
  writeFixture(projectRoot, "node_modules/@wreq-js/binding-linux-arm64-musl/package.json", JSON.stringify({
    name: "@wreq-js/binding-linux-arm64-musl",
    main: "index.cjs",
  }));
  writeFixture(projectRoot, "node_modules/@wreq-js/binding-linux-arm64-musl/index.cjs",
    'module.exports = "musl fixture binding";');
  writeFixture(projectRoot, "node_modules/@wreq-js/binding-linux-arm64-musl/wreq-js.linux-arm64-musl.node",
    "native fixture bytes");
  writeFixture(projectRoot, "node_modules/@wreq-js/binding-darwin-x64/wreq-js.darwin-x64.node",
    "second installed target");
}

function createBuildFixture(distDir) {
  const projectRoot = mkdtempSync(join(tmpdir(), "9router-standalone-assets-"));
  tempDirs.push(projectRoot);
  const buildRoot = join(projectRoot, distDir);
  mkdirSync(join(buildRoot, "standalone"), { recursive: true });
  mkdirSync(join(buildRoot, "static", "chunks"), { recursive: true });
  mkdirSync(join(projectRoot, "public"), { recursive: true });
  writeFileSync(join(buildRoot, "static", "chunks", "app.js"), "static asset");
  writeFileSync(join(projectRoot, "public", "favicon.svg"), "public asset");
  return projectRoot;
}

describe("standalone build assets", () => {
  it("copies static and public assets into the default standalone layout", () => {
    const projectRoot = createBuildFixture(".next");

    copyStandaloneAssets({ projectRoot, distDir: ".next" });

    expect(readFileSync(join(projectRoot, ".next", "standalone", ".next", "static", "chunks", "app.js"), "utf8"))
      .toBe("static asset");
    expect(readFileSync(join(projectRoot, ".next", "standalone", "public", "favicon.svg"), "utf8"))
      .toBe("public asset");
  });

  it("uses a custom Next dist directory", () => {
    const projectRoot = createBuildFixture(".next-cli-build");

    copyStandaloneAssets({ projectRoot, distDir: ".next-cli-build" });

    expect(readFileSync(join(projectRoot, ".next-cli-build", "standalone", ".next-cli-build", "static", "chunks", "app.js"), "utf8"))
      .toBe("static asset");
  });

  // Without the wrapper beside server.js nothing can prove a request is local.
  it("copies the request-sanitizing server wrapper into the standalone output", () => {
    const projectRoot = createBuildFixture(".next");
    writeFileSync(join(projectRoot, "custom-server.js"), "wrapper");

    copyStandaloneAssets({ projectRoot, distDir: ".next" });

    expect(readFileSync(join(projectRoot, ".next", "standalone", "custom-server.js"), "utf8"))
      .toBe("wrapper");
  });

  it.each([".next", ".next-custom"])("copies installed wreq and binding packages into %s standalone", (distDir) => {
    const projectRoot = createBuildFixture(distDir);
    createWreqFixture(projectRoot);
    const standaloneDir = join(projectRoot, distDir, "standalone");
    writeFixture(standaloneDir, "node_modules/traced-dependency/index.js", "keep traced module");

    copyStandaloneAssets({ projectRoot, distDir });
    copyStandaloneAssets({ projectRoot, distDir });

    const standaloneRequire = createRequire(join(standaloneDir, "server.js"));
    expect(standaloneRequire.resolve("wreq-js"))
      .toBe(join(standaloneDir, "node_modules/wreq-js/dist/index.cjs"));
    expect(standaloneRequire("wreq-js")).toBe("musl fixture binding");
    expect(readFileSync(join(standaloneDir,
      "node_modules/@wreq-js/binding-linux-arm64-musl/wreq-js.linux-arm64-musl.node"), "utf8"))
      .toBe("native fixture bytes");
    expect(readFileSync(join(standaloneDir,
      "node_modules/@wreq-js/binding-darwin-x64/wreq-js.darwin-x64.node"), "utf8"))
      .toBe("second installed target");
    expect(readFileSync(join(standaloneDir, "node_modules/traced-dependency/index.js"), "utf8"))
      .toBe("keep traced module");
  });

  it("skips optional wreq packages when they are not installed", () => {
    const projectRoot = createBuildFixture(".next");

    copyStandaloneAssets({ projectRoot });

    const standaloneDir = join(projectRoot, ".next", "standalone");
    expect(existsSync(join(standaloneDir, "node_modules/wreq-js"))).toBe(false);
    expect(existsSync(join(standaloneDir, "node_modules/@wreq-js"))).toBe(false);
    expect(existsSync(join(projectRoot, "node_modules"))).toBe(false);
  });

  it("does not require a native binding scope when the optional binding is absent", () => {
    const projectRoot = createBuildFixture(".next");
    writeFixture(projectRoot, "node_modules/wreq-js/package.json", '{"name":"wreq-js"}');
    writeFixture(projectRoot, "node_modules/wreq-js/dist/index.cjs", "fixture package");

    expect(() => copyStandaloneAssets({ projectRoot })).not.toThrow();

    const standaloneDir = join(projectRoot, ".next", "standalone");
    expect(readFileSync(join(standaloneDir, "node_modules/wreq-js/dist/index.cjs"), "utf8"))
      .toBe("fixture package");
    expect(existsSync(join(standaloneDir, "node_modules/@wreq-js"))).toBe(false);
  });

  it("does not modify workspace-traced CLI builds", () => {
    const projectRoot = createBuildFixture(".next-cli-build");
    createWreqFixture(projectRoot);
    const previousMode = process.env.NEXT_TRACING_ROOT_MODE;
    process.env.NEXT_TRACING_ROOT_MODE = "workspace";

    try {
      copyStandaloneAssets({ projectRoot, distDir: ".next-cli-build" });
    } finally {
      if (previousMode === undefined) delete process.env.NEXT_TRACING_ROOT_MODE;
      else process.env.NEXT_TRACING_ROOT_MODE = previousMode;
    }

    expect(() => readFileSync(join(projectRoot, ".next-cli-build", "standalone", ".next-cli-build", "static", "chunks", "app.js")))
      .toThrow();
    expect(existsSync(join(projectRoot, ".next-cli-build", "standalone", "node_modules/wreq-js")))
      .toBe(false);
    expect(existsSync(join(projectRoot, ".next-cli-build", "standalone", "node_modules/@wreq-js")))
      .toBe(false);
  });
});
