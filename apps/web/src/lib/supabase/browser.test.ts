import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * FR-029: the browser client must come from @supabase/ssr's cookie-backed
 * createBrowserClient (session survives restarts; middleware can refresh it),
 * stay a singleton, and keep returning null in demo mode.
 */

const createBrowserClientMock = vi.fn();

vi.mock("@supabase/ssr", () => ({
  createBrowserClient: (...args: unknown[]) => {
    createBrowserClientMock(...args);
    return { from: vi.fn(), auth: {} };
  },
}));

vi.mock("./config", () => ({
  getSupabaseConfig: vi.fn(),
}));

import { getSupabaseConfig } from "./config";

async function freshModule() {
  vi.resetModules();
  return import("./browser");
}

describe("createSupabaseBrowserClient", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns null in demo mode and caches the null", async () => {
    vi.mocked(getSupabaseConfig).mockReturnValue(null);
    const { createSupabaseBrowserClient } = await freshModule();

    expect(createSupabaseBrowserClient()).toBeNull();
    expect(createSupabaseBrowserClient()).toBeNull();
    expect(getSupabaseConfig).toHaveBeenCalledTimes(1);
    expect(createBrowserClientMock).not.toHaveBeenCalled();
  });

  it("builds one cookie-backed client and reuses it", async () => {
    vi.mocked(getSupabaseConfig).mockReturnValue({
      url: "http://127.0.0.1:15431",
      anonKey: "local-anon-key",
    });
    const { createSupabaseBrowserClient } = await freshModule();

    const first = createSupabaseBrowserClient();
    const second = createSupabaseBrowserClient();

    expect(first).not.toBeNull();
    expect(second).toBe(first);
    expect(createBrowserClientMock).toHaveBeenCalledTimes(1);
    expect(createBrowserClientMock).toHaveBeenCalledWith(
      "http://127.0.0.1:15431",
      "local-anon-key",
      { global: { fetch: expect.any(Function) } },
    );
  });

  it("leaves authentication requests under the original client's control", async () => {
    vi.mocked(getSupabaseConfig).mockReturnValue({
      url: window.location.origin,
      anonKey: "local-anon-key",
    });
    const { createSupabaseBrowserClient } = await freshModule();
    createSupabaseBrowserClient();
    const request = createBrowserClientMock.mock.calls[0][2].global.fetch;
    const send = vi.fn<typeof fetch>(async () => new Response());
    vi.stubGlobal("fetch", send);
    try {
      const url = "/auth/v1/fixture";
      const init = { method: "POST", signal: new AbortController().signal };
      await request(url, init);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][1]).toBe(init);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("allows a slow read body after timely headers", async () => {
    vi.mocked(getSupabaseConfig).mockReturnValue({
      url: "http://127.0.0.1:15431",
      anonKey: "local-anon-key",
    });
    const { createSupabaseBrowserClient } = await freshModule();
    createSupabaseBrowserClient();
    const request = createBrowserClientMock.mock.calls[0][2].global.fetch;
    vi.useFakeTimers();
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms) => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), ms);
        return controller.signal;
      });
    vi.stubGlobal(
      "fetch",
      (_input: unknown, init: RequestInit) =>
        new Promise((resolve) =>
          setTimeout(
            () =>
              resolve({
                text: () =>
                  new Promise((done) =>
                    setTimeout(
                      () => done(init.signal?.aborted ? "cut" : "complete"),
                      39000,
                    ),
                  ),
              }),
            1000,
          ),
        ),
    );
    try {
      const response = request("/fixture");
      await vi.advanceTimersByTimeAsync(1000);
      const body = (await response).text();
      await vi.advanceTimersByTimeAsync(39000);
      expect(await body).toBe("complete");
    } finally {
      timeout.mockRestore();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
  it("limits pending requests and respects cancellation from the caller", async () => {
    vi.mocked(getSupabaseConfig).mockReturnValue({
      url: "http://127.0.0.1:15431",
      anonKey: "local-anon-key",
    });
    const { createSupabaseBrowserClient } = await freshModule();
    createSupabaseBrowserClient();
    const request = createBrowserClientMock.mock.calls[0][2].global.fetch;
    const signals: AbortSignal[] = [];
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
      const signal = init.signal!;
      signals.push(signal);
      return new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    });
    vi.useFakeTimers();
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms) => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), ms);
        return controller.signal;
      });
    try {
      const slow = request("/fixture");
      const stop = new AbortController();
      const cancelled = request("/fixture", { signal: stop.signal });
      stop.abort();
      expect(signals[1].aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(signals[0].aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signals[0].aborted).toBe(true);
      await Promise.all([slow, cancelled]);
    } finally {
      timeout.mockRestore();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});
