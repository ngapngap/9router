// Node's module.register() application loader. Only replace external side-effect
// seams; do not substitute the executor, stream transform, translator or usage logic.
import { pathToFileURL } from "node:url";
import { join } from "node:path";

let root, transport, sink;
export function initialize({ sourceRoot, transportURL, sinkURL }) {
  root = sourceRoot;
  transport = transportURL;
  sink = sinkURL;
}

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "@/lib/usageDb.js") return { url: sink, shortCircuit: true };
  if (specifier.startsWith("@/")) return nextResolve(pathToFileURL(join(root, "src", specifier.slice(2))).href, context);
  if (specifier.startsWith("open-sse/")) return nextResolve(pathToFileURL(join(root, specifier)).href, context);
  if (specifier.endsWith("/proxyFetch.js") && context.parentURL && new URL(specifier, context.parentURL).href === pathToFileURL(join(root, "open-sse", "utils", "proxyFetch.js")).href) {
    return { url: transport, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
