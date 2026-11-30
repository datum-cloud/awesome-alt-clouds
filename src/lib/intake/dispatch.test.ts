import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatch, dispatchTarget } from "./dispatch";

const KEYS = ["DATA_ENV", "TURSO_DATABASE_URL", "TURSO_ORG", "GITHUB_DISPATCH_TOKEN"] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of KEYS) saved[k] = process.env[k];
  process.env.GITHUB_DISPATCH_TOKEN = "tok";
  process.env.DATA_ENV = "production";
  process.env.TURSO_ORG = "datum";
  process.env.TURSO_DATABASE_URL = "libsql://alt-clouds-datum.turso.io";
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function preview() {
  process.env.DATA_ENV = "preview";
  process.env.TURSO_DATABASE_URL = "libsql://alt-clouds-pv-feat-x-datum.turso.io";
}

describe("dispatch", () => {
  it("sends event_type and client_payload with target production", async () => {
    const f = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", f);
    expect(await dispatch("evaluate-submission", { batch_id: 7 })).toBe(true);
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("https://api.github.com/repos/datum-cloud/awesome-alt-clouds/dispatches");
    expect(init.method).toBe("POST");
    expect(init.headers.Authorization).toBe("Bearer tok");
    expect(JSON.parse(init.body)).toEqual({
      event_type: "evaluate-submission",
      client_payload: { batch_id: 7, target: "production" },
    });
  });

  it("passes an abort signal and returns false on timeout", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const f = vi.fn(
      (_u: string, init: RequestInit) =>
        new Promise<Response>((_res, rej) => {
          if (init.signal?.aborted) rej(init.signal.reason);
          else init.signal?.addEventListener("abort", () => rej(init.signal?.reason));
        })
    );
    vi.stubGlobal("fetch", f);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      expect(ms).toBe(5000);
      return AbortSignal.abort(new DOMException("timed out", "TimeoutError"));
    });
    expect(await dispatch("evaluate-submission", { batch_id: 1 })).toBe(false);
    expect(f.mock.calls[0][1].signal).toBeDefined();
  });

  it("returns false and does not throw on 500", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("boom", { status: 500 })));
    expect(await dispatch("evaluate-submission", { batch_id: 1 })).toBe(false);
  });

  it("returns false when fetch rejects or the token is missing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("net")));
    expect(await dispatch("evaluate-submission", {})).toBe(false);
    delete process.env.GITHUB_DISPATCH_TOKEN;
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    expect(await dispatch("evaluate-submission", {})).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });

  it("adds preview target and db on preview", async () => {
    preview();
    expect(dispatchTarget()).toEqual({ target: "preview", db: "alt-clouds-pv-feat-x" });
    const f = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", f);
    await dispatch("approve-submission", { id: 3, target: "production", db: "evil" });
    expect(JSON.parse(f.mock.calls[0][1].body).client_payload).toEqual({
      id: 3,
      target: "preview",
      db: "alt-clouds-pv-feat-x",
    });
  });

  it("drops data-changed on preview", async () => {
    preview();
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    expect(await dispatch("data-changed", {})).toBe(true);
    expect(f).not.toHaveBeenCalled();
  });

  it("sends data-changed on production", async () => {
    const f = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", f);
    expect(await dispatch("data-changed", {})).toBe(true);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("never throws even when the env is unusable on preview", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    process.env.DATA_ENV = "preview";
    process.env.TURSO_DATABASE_URL = "libsql://something-else.turso.io";
    vi.stubGlobal("fetch", vi.fn());
    expect(await dispatch("evaluate-submission", {})).toBe(false);
  });
});

describe("dispatch fail-closed target", () => {
  const PV = "libsql://alt-clouds-pv-feat-x-datum.turso.io";
  const PROD = "libsql://alt-clouds-datum.turso.io";
  let f: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    f = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", f);
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("DATA_ENV unset + pv host -> false, nothing sent", async () => {
    delete process.env.DATA_ENV;
    process.env.TURSO_DATABASE_URL = PV;
    expect(await dispatch("evaluate-submission", {})).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });

  it("Preview / PREVIEW with pv host -> preview target", async () => {
    for (const env of ["Preview", "PREVIEW"]) {
      process.env.DATA_ENV = env;
      process.env.TURSO_DATABASE_URL = PV;
      expect(dispatchTarget()).toEqual({ target: "preview", db: "alt-clouds-pv-feat-x" });
    }
  });

  it("production env + pv host -> false", async () => {
    process.env.TURSO_DATABASE_URL = PV;
    expect(await dispatch("evaluate-submission", {})).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });

  it("preview env + prod host -> false", async () => {
    process.env.DATA_ENV = "preview";
    process.env.TURSO_DATABASE_URL = PROD;
    expect(await dispatch("evaluate-submission", {})).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });

  it("data-changed is not reported sent for a bad host", async () => {
    process.env.DATA_ENV = "preview";
    process.env.TURSO_DATABASE_URL = PROD;
    expect(await dispatch("data-changed", {})).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });

  it("strips caller-supplied target and db on production", async () => {
    await dispatch("approve-submission", { id: 1, db: "evil", target: "preview" });
    expect(JSON.parse(f.mock.calls[0][1].body).client_payload).toEqual({
      id: 1,
      target: "production",
    });
  });
});
