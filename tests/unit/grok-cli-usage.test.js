import { describe, expect, it } from "vitest";
import { parseQuotaData } from "../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js";

describe("parseQuotaData shared remaining-percentage mapping", () => {
  it("forwards the percentage for retained provider quota bars", () => {
    const rows = parseQuotaData("kimi", {
      plan: "Allegro",
      quotas: {
        Weekly: {
          used: 35,
          total: 100,
          remaining: 65,
          remainingPercentage: 65,
          resetAt: "2026-07-15T00:00:00.000Z",
        },
      },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      name: "Weekly",
      used: 35,
      total: 100,
      remainingPercentage: 65,
      resetAt: "2026-07-15T00:00:00.000Z",
    });
    expect(rows[0]).not.toHaveProperty("remaining");
  });
});
