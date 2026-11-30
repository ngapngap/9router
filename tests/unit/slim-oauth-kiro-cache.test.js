import { beforeEach, describe, expect, it, vi } from "vitest";
import { constants } from "node:fs";
const mocks = vi.hoisted(() => ({ open: vi.fn(), readdir: vi.fn() }));
vi.mock("node:fs/promises", () => ({ open: mocks.open, readdir: mocks.readdir }));
vi.mock("node:os", () => ({ homedir: () => "/mock-home" }));
import { detectKiroToken } from "../../src/lib/oauth/kiroCache.js";
function handle(data, stat = { isFile: () => true, size: 100 }) {
  return { stat: vi.fn().mockResolvedValue(stat), readFile: vi.fn().mockResolvedValue(JSON.stringify(data)), close: vi.fn().mockResolvedValue(undefined) };
}
beforeEach(() => vi.resetAllMocks());
describe("Kiro cache isolation", () => {
  it("reads linked registration only by bounded filename without following symlinks", async () => {
    mocks.readdir.mockResolvedValue(["kiro-auth-token.json", "registration.json"]);
    const token = handle({ refreshToken: "aorAAAAAG-refresh", clientIdHash: "registration", region: "us-west-2", authMethod: "builder-id" });
    const registration = handle({ clientId: "client", clientSecret: "secret" });
    mocks.open.mockResolvedValueOnce(token).mockResolvedValueOnce(registration);
    expect(await detectKiroToken()).toEqual({ refreshToken: "aorAAAAAG-refresh", clientId: "client", clientSecret: "secret", region: "us-west-2", authMethod: "builder-id" });
    expect(mocks.open.mock.calls).toEqual([
      ["/mock-home/.aws/sso/cache/kiro-auth-token.json", constants.O_RDONLY | constants.O_NOFOLLOW],
      ["/mock-home/.aws/sso/cache/registration.json", constants.O_RDONLY | constants.O_NOFOLLOW],
    ]);
    expect(token.close).toHaveBeenCalledOnce(); expect(registration.close).toHaveBeenCalledOnce();
  });
  it("never opens traversal filenames or a traversal registration link", async () => {
    mocks.readdir.mockResolvedValue(["../outside.json", "nested/file.json", "kiro-auth-token.json"]);
    mocks.open.mockResolvedValue(handle({ refreshToken: "aorAAAAAG-refresh", clientIdHash: "../../secret" }));
    expect(await detectKiroToken()).toMatchObject({ refreshToken: "aorAAAAAG-refresh" });
    expect(mocks.open).toHaveBeenCalledTimes(1);
    expect(mocks.open.mock.calls[0][0]).toBe("/mock-home/.aws/sso/cache/kiro-auth-token.json");
  });
  it("ignores symlink rejection and oversized files without reading contents", async () => {
    mocks.readdir.mockResolvedValue(["link.json", "large.json"]);
    const large = handle({}, { isFile: () => true, size: 1024 * 1024 + 1 });
    mocks.open.mockRejectedValueOnce(new Error("ELOOP")).mockResolvedValueOnce(large);
    expect(await detectKiroToken()).toBeNull();
    expect(large.readFile).not.toHaveBeenCalled(); expect(large.close).toHaveBeenCalledOnce();
  });
  it("bounds inspected files and returns null for absent cache", async () => {
    mocks.readdir.mockRejectedValueOnce(new Error("ENOENT"));
    expect(await detectKiroToken()).toBeNull();
    mocks.readdir.mockResolvedValue(Array.from({ length: 300 }, (_, index) => `entry-${index}.json`));
    mocks.open.mockRejectedValue(new Error("ENOENT"));
    expect(await detectKiroToken()).toBeNull(); expect(mocks.open).toHaveBeenCalledTimes(256);
  });
});
