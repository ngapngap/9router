// Resolve the optional OpenCode TLS transport without downloading packages or
// loading browser runtimes. Deployments can package wreq-js, or an operator can
// install it in an existing <DATA_DIR>/runtime directory.

import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const RUNTIME_DEP_VERSIONS = {
  "wreq-js": "^3.2.0",
};

function isModuleMissing(error) {
  const code = String(error?.code || "");
  return code === "MODULE_NOT_FOUND" || code === "ERR_MODULE_NOT_FOUND";
}

// Resolve at runtime so standalone server bundlers do not stub createRequire.
let createRequirePromise;
function getCreateRequire() {
  createRequirePromise ??= import(/* webpackIgnore: true */ "node:module")
    .then((mod) => mod.createRequire);
  return createRequirePromise;
}

async function load(pkg) {
  try {
    return await import(/* webpackIgnore: true */ pkg);
  } catch (error) {
    if (!isModuleMissing(error)) throw error;
  }

  // Read an existing operator-managed runtime install; never create or modify it.
  const runtimeDir = path.join(process.env.DATA_DIR || path.join(os.homedir(), ".9router"), "runtime");
  const createRequire = await getCreateRequire();
  const runtimeRequire = createRequire(path.join(runtimeDir, "package.json"));
  try {
    return await import(/* webpackIgnore: true */ pathToFileURL(runtimeRequire.resolve(pkg)).href);
  } catch (error) {
    if (!isModuleMissing(error)) throw error;
    throw new Error(
      `${pkg} is not installed — install the optional ${pkg}@${RUNTIME_DEP_VERSIONS[pkg]} ` +
      `dependency with the application or in "${runtimeDir}". Runtime downloads are disabled.`,
      { cause: error }
    );
  }
}

const inflight = new Map();

export function loadRuntimeDep(pkg) {
  if (!Object.hasOwn(RUNTIME_DEP_VERSIONS, pkg)) {
    return Promise.reject(new Error(`Unsupported optional runtime dependency: ${String(pkg)}`));
  }
  if (!inflight.has(pkg)) {
    inflight.set(pkg, load(pkg).finally(() => inflight.delete(pkg)));
  }
  return inflight.get(pkg);
}
