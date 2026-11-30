import { describe, expect, it } from "vitest";
import { parseQuotaData } from "../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js";

describe("parseQuotaData shared credit-balance mapping", () => {
  it("forwards remaining percentage and credit metadata for a retained provider", () => {
    const rows = parseQuotaData("autoclaw", {
      quotas: {
        "Balance (USD)": {
          used: 0,
          total: 12.5,
          remainingPercentage: 100,
          isCreditBalance: true,
          currency: "USD",
        },
      },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      name: "Balance (USD)",
      total: 12.5,
      remainingPercentage: 100,
      isCreditBalance: true,
      currency: "USD",
    });
  });
});
