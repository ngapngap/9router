import { describe, expect, it } from "vitest";
import { parseQuotaData } from "../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js";

describe("parseQuotaData shared dashboard mapping", () => {
  it("forwards used, total, resetAt, and remaining percentage for a retained provider", () => {
    const rows = parseQuotaData("kimi", {
      plan: "Allegro",
      quotas: {
        Weekly: {
          used: 35,
          total: 100,
          remainingPercentage: 65,
          resetAt: "2026-08-01T00:00:00.000Z",
        },
      },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      name: "Weekly",
      used: 35,
      total: 100,
      remainingPercentage: 65,
      resetAt: "2026-08-01T00:00:00.000Z",
    });
  });
});
