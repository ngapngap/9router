import { describe, expect, it } from "vitest";
import { parseQuotaData } from "../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js";

describe("parseQuotaData shared quota-row mapping", () => {
  it("forwards used, total, and resetAt for a retained provider", () => {
    const rows = parseQuotaData("kiro", {
      quotas: {
        Requests: { used: 30, total: 14400, resetAt: "2026-01-01T00:03:00.000Z" },
        Tokens: { used: 3, total: 18000, resetAt: "2026-01-01T00:00:08.000Z" },
      },
    });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ name: "Requests", used: 30, total: 14400 });
    expect(rows[1]).toMatchObject({ name: "Tokens", used: 3, total: 18000 });
  });
});
