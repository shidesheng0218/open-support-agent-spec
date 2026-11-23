import { describe, expect, it, vi } from "vitest";

const { buildAppMock, listenMock } = vi.hoisted(() => ({
  buildAppMock: vi.fn(),
  listenMock: vi.fn(async () => undefined),
}));

vi.mock("./app.js", () => ({ buildApp: buildAppMock }));
vi.mock("./preflight.js", () => ({ runPreflightChecks: vi.fn() }));
vi.mock("./seed.js", () => ({
  createEmptyAdapter: vi.fn(() => ({})),
  createSeededAdapter: vi.fn(() => ({})),
}));

describe("runtime entrypoint", () => {
  it("leaves adapter selection to buildApp", async () => {
    buildAppMock.mockReturnValue({ listen: listenMock, log: { error: vi.fn() } });

    await import("./index.js");

    expect(buildAppMock).toHaveBeenCalledTimes(1);
    const options = buildAppMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(options).not.toHaveProperty("adapter");
    expect(options.env).toBe(process.env);
  });
});
