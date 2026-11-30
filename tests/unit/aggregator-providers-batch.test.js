import { describe, expect, it } from "vitest";
import REGISTRY from "../../open-sse/providers/registry/index.js";

describe("provider registry invariants", () => {
  it("keeps every registry id unique", () => {
    const ids = REGISTRY.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
