import { describe, expect, it } from "vitest";
import { parseQuotaData } from "../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js";

describe("parseQuotaData shared percentage and unlimited mapping", () => {
  it("normalizes remaining percentage for a retained provider", () => {
    const rows = parseQuotaData("kimi", {
      plan: "Allegro",
      quotas: {
        Weekly: { used: 10, total: 20, remainingPercentage: 50, unlimited: false },
      },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      name: "Weekly",
      used: 10,
      total: 20,
      remainingPercentage: 50,
    });
  });
});
