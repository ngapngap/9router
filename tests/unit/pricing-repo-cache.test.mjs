import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { calculateCostFromTokens, getPricingForModel as resolveConst } from "../../open-sse/providers/pricing.js";

const alias = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) specifier = new URL(`../../src/${specifier.slice(2)}`, import.meta.url).href;
    return nextResolve(specifier, context);
  },
});

test("pricing reuses override reads and invalidates on edits, resets and full import", async () => {
  const temp = mkdtempSync(join(tmpdir(), "9router-pricing-"));
  const originalDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = temp;
  try {
    const { getAdapter } = await import("../../src/lib/db/driver.js");
    const pricing = await import("../../src/lib/db/repos/pricingRepo.js");
    const { importDb } = await import("../../src/lib/db/index.js");
    const db = await getAdapter();
    const all = db.all;
    let reads = 0;
    db.all = (sql, params) => {
      if (params?.[0] === "pricing") reads++;
      return all(sql, params);
    };
    const provider = "gh";
    const model = "gpt-5.3-codex";
    const fallback = resolveConst(provider, model);
    const override = { input: 2.5, output: 5 };
    const tokens = { prompt_tokens: 1000, completion_tokens: 1000 };
    const lookup = () => pricing.getPricingForModel(provider, model);
    assert.ok(fallback);
    assert.deepEqual(await Promise.all([lookup(), lookup()]), [fallback, fallback]);
    assert.equal(reads, 1);

    await pricing.updatePricing({ [provider]: { [model]: override } });
    const first = await lookup();
    assert.deepEqual(first, override, "partial billing override must not inherit fields from defaults");
    assert.equal(calculateCostFromTokens(tokens, first), 0.0075);
    first.input = 1000;
    assert.deepEqual(await lookup(), override);
    assert.deepEqual((await pricing.getPricing())[provider][model], { ...fallback, ...override });

    await pricing.resetPricing(provider, model);
    assert.deepEqual(await lookup(), fallback);
    await importDb({ pricing: { [provider]: { [model]: override } } });
    assert.deepEqual(await lookup(), override);
    await pricing.resetAllPricing();
    assert.deepEqual(await lookup(), fallback);
  } finally {
    globalThis._dbAdapter?.instance?.close();
    alias.deregister();
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
    rmSync(temp, { recursive: true, force: true });
  }
});
