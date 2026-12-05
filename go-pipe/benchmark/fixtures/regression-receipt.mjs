import { readChecked, readLocalFile, sha256, syntheticClockMs } from "./workload.mjs";

export const captureClockMs = syntheticClockMs;
export const requiredPolicy = Object.freeze({
  "tests/unit/autoclaw-queue-refusal.test.js": [
    "turns a 200 queue stream into a 429 rate limit",
    "replays the outstanding first read exactly once when it resolves just after the deadline",
    "inspects only 16 KiB, replaying a UTF-8 code point across the cap and every suffix byte",
    "replays the prefix and surfaces a peek read failure instead of successful EOF",
  ],
  "tests/unit/autoclaw-attempt-refresh.test.js": [
    "refreshes B's 401 exactly once even when concurrent account A is queued",
    "does not refresh a pay-view 403 on the current attempt",
  ],
  "tests/unit/passthrough-single-done.test.js": [
    "drops a duplicate [DONE] in the same upstream chunk",
    "drops a duplicate [DONE] split across upstream chunks",
    "keeps trailing usage and other frames in order after duplicate [DONE]",
    "drops a duplicate [DONE] left in the EOF buffer",
    "emits the sentinel itself when upstream never sent one",
  ],
  "tests/unit/stream-raw-accounting-53.test.js": [
    "reports provider counts, bills raw cache-inclusive counts, and buffers only the finish frame",
    "stores and bills a labelled raw estimate while the wire carries its own buffered copy",
    "uses a late reported trailer rather than folding it into an earlier wire estimate",
  ],
});

export function verifyRegressions(dir, sourceRef) {
  const bytes = readLocalFile(dir, "regression-receipt.json");
  const receipt = JSON.parse(bytes);
  if (receipt.schemaVersion !== 1 || receipt.sourceRef !== sourceRef || receipt.exitCode !== 0
    || typeof receipt.approvalRef !== "string" || !/^[A-Za-z0-9._-]{1,120}$/.test(receipt.approvalRef)) {
    throw new Error("an operator-reviewed passing P1 receipt is required for the exact Node source ref");
  }
  const report = JSON.parse(readChecked(dir, receipt.vitestReport));
  if (report.success !== true || report.numFailedTests !== 0 || report.numFailedTestSuites !== 0 || !Array.isArray(report.testResults)) {
    throw new Error("P1 Vitest report is missing or failed");
  }
  for (const [path, titles] of Object.entries(requiredPolicy)) {
    const matches = report.testResults.filter((file) => {
      const name = file.name?.replaceAll("\\", "/");
      return name === path || name?.endsWith(`/${path}`);
    });
    if (matches.length !== 1 || matches[0].status !== "passed" || !titles.every((title) =>
      matches[0].assertionResults?.some((entry) => entry.title === title && entry.status === "passed"))) {
      throw new Error(`missing required P1 regression evidence: ${path}`);
    }
  }
  return { approvalRef: receipt.approvalRef, receiptSha256: sha256(bytes), vitestReportSha256: receipt.vitestReport.sha256 };
}
