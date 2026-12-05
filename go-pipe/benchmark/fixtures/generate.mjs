import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkPrivatePath, inspectSSE, json, manifestVersion, promptBytes, readChecked, readLocalFile, requestBody, sha256, syntheticCases, syntheticClockMs } from "./workload.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const [destination, intakePath, ...extra] = process.argv.slice(2);
if (!destination || extra.length) throw new Error("usage: node generate.mjs <fresh-absolute-output-dir> [authorized-redacted-intake-dir]");
const parent = checkPrivatePath(dirname(destination), root);
const output = join(parent, basename(destination));
if (output === parent || dirname(output) !== parent) throw new Error("use a new directory basename");

function approvedIntake(dir) {
  const privateDir = checkPrivatePath(dir, root);
  const receiptFile = readLocalFile(privateDir, "approved-redacted.json");
  const receipt = JSON.parse(receiptFile);
  if (receipt.schemaVersion !== 1 || receipt.origin !== "authorized-redacted" || receipt.effectiveEgress !== "direct"
    || receipt.redactionReviewed !== true || typeof receipt.approvalRef !== "string" || !/^[A-Za-z0-9._-]{1,120}$/.test(receipt.approvalRef)
    || !/^[a-f0-9]{64}$/.test(receipt.egressEvidenceSha256 ?? "") || receipt.usageSource !== "reported") {
    throw new Error("redacted intake requires an operator approval reference, reviewed redaction, and evidence of actual direct egress");
  }
  const upstream = readChecked(privateDir, receipt.upstream);
  const chunks = readChecked(privateDir, receipt.chunks);
  const sizes = JSON.parse(chunks);
  const observed = inspectSSE(upstream);
  if (!Array.isArray(sizes) || sizes.length < 2700 || sizes.length > 3300 || sizes.some((n) => !Number.isSafeInteger(n) || n < 1)
    || sizes.reduce((a, n) => a + n, 0) !== upstream.length || observed.outputTokens === null || observed.queue
    || observed.doneCount !== 1 || observed.dataAfterDone || observed.malformedData || observed.contentFrames < 1) {
    throw new Error("redacted intake is not a completed ~3,000-chunk SSE replay with reported output usage before DONE");
  }
  const id = "autoclaw-direct-redacted-3000";
  const route = "autoclaw-direct";
  return {
    meta: { id, route, origin: receipt.origin, purpose: "measure", usageSource: receipt.usageSource,
      outputTokens: observed.outputTokens, promptBytes, contentFrames: observed.contentFrames, upstreamChunks: sizes.length, expectedStatus: 200,
      provenance: { approvalRef: receipt.approvalRef, effectiveEgress: receipt.effectiveEgress,
        approvalSha256: sha256(receiptFile), egressEvidenceSha256: receipt.egressEvidenceSha256,
        requestOrigin: "synthetic", chunkBoundaries: "operator-reviewed-after-redaction" } },
    request: json(requestBody(route, id, promptBytes)), upstream, chunks,
  };
}

const cases = syntheticCases();
if (intakePath) cases.push(approvedIntake(intakePath));
mkdirSync(output, { mode: 0o700 });
function emit(file, bytes) {
  writeFileSync(join(output, file), bytes, { flag: "wx", mode: 0o600 });
  return { file, sha256: sha256(bytes), bytes: bytes.length };
}
const manifest = {
  schemaVersion: manifestVersion, generator: "#70 replay v1", syntheticClockMs,
  cases: cases.map(({ meta, request, upstream, chunks }) => ({ ...meta,
    request: emit(`${meta.id}.request.json`, request), upstream: emit(`${meta.id}.upstream.sse`, upstream),
    chunks: emit(`${meta.id}.chunk-bytes.json`, chunks),
  })),
};
const artifact = emit("manifest.json", json(manifest));
process.stdout.write(`${artifact.sha256}  ${artifact.file}\n`);
