import { describe, expect, it } from "vitest";
import { parseQuotaData } from "../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js";

describe("parseQuotaData shared balance and window mapping", () => {
  it("forwards credit metadata and remaining percentages for a retained provider", () => {
    const rows = parseQuotaData("autoclaw", {
      quotas: {
        Credits: { used: 0, total: 1234.5, isCreditBalance: true, currency: "credits" },
        Weekly: { used: 50, total: 100, remaining: 50, remainingPercentage: 50 },
      },
    });
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.name === "Credits")).toMatchObject({
      isCreditBalance: true,
      currency: "credits",
    });
    expect(rows.find((row) => row.name === "Weekly")).toMatchObject({
      remainingPercentage: 50,
      isCreditBalance: true,
      currency: "points",
    });
  });
});
