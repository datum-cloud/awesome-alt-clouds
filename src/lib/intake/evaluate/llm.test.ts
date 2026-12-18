import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callClaude, extractJson, extractJsonObject, LlmError } from "./llm";

const KEY = "sk-test-123";
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = KEY;
});
afterEach(() => {
  if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = saved;
});

const reply = (blocks: unknown[], stop = "end_turn", status = 200) =>
  new Response(JSON.stringify({ content: blocks, stop_reason: stop }), { status });
const req = { model: "claude-haiku-4-5-20251001", prompt: "hi", maxTokens: 1024 };
const noSleep = vi.fn(async () => {});

describe("callClaude", () => {
  it("posts the Messages API request and returns the concatenated text and stop reason", async () => {
    const fetchImpl = vi.fn(async () =>
      reply([
        { type: "text", text: "Hello " },
        { type: "tool_use", id: "x" },
        { type: "text", text: "world" },
      ])
    );
    const r = await callClaude({ ...req, system: "be brief" }, { fetchImpl, sleep: noSleep });
    expect(r).toEqual({ text: "Hello world", stopReason: "end_turn" });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    const headers = init.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe(KEY);
    expect(headers["anthropic-version"]).toBe("2023-06-01");
    expect(JSON.parse(String(init.body))).toEqual({
      model: "claude-haiku-4-5-20251001",
      max_tokens: 1024,
      system: "be brief",
      messages: [{ role: "user", content: "hi" }],
    });
  });

  it("sends thinking: disabled only when asked", async () => {
    const fetchImpl = vi.fn(async () => reply([{ type: "text", text: "ok" }]));
    await callClaude(
      { ...req, model: "claude-sonnet-5", thinking: "disabled" },
      { fetchImpl, sleep: noSleep }
    );
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body)).thinking).toEqual({ type: "disabled" });
  });

  it("ignores thinking blocks in the reply", async () => {
    const fetchImpl = vi.fn(async () =>
      reply([
        { type: "thinking", thinking: "", signature: "s" },
        { type: "text", text: "answer" },
      ])
    );
    expect((await callClaude(req, { fetchImpl, sleep: noSleep })).text).toBe("answer");
  });

  it("retries a 429 once and then succeeds", async () => {
    const sleep = vi.fn(async () => {});
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response("slow down", { status: 429 }))
      .mockResolvedValueOnce(reply([{ type: "text", text: "ok" }]));
    const r = await callClaude(req, { fetchImpl, sleep });
    expect(r.text).toBe("ok");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it("gives up after two retries on a 5xx and reports the status", async () => {
    const fetchImpl = vi.fn(async () => new Response("overloaded", { status: 529 }));
    await expect(callClaude(req, { fetchImpl, sleep: noSleep })).rejects.toThrow(/529/);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("does not retry a 400", async () => {
    const fetchImpl = vi.fn(async () => new Response("bad request", { status: 400 }));
    await expect(callClaude(req, { fetchImpl, sleep: noSleep })).rejects.toBeInstanceOf(LlmError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("never puts the key in an error, even when the API echoes it", async () => {
    const fetchImpl = vi.fn(async () => new Response(`invalid x-api-key: ${KEY}`, { status: 401 }));
    const err = await callClaude(req, { fetchImpl, sleep: noSleep }).catch((e) => e);
    expect(err).toBeInstanceOf(LlmError);
    expect(String(err.message)).not.toContain(KEY);
    expect(String(err.message)).toMatch(/401/);
  });

  it("retries a network failure and never leaks the key in the final error", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError(`connect failed for key ${KEY}`);
    });
    const err = await callClaude(req, { fetchImpl, sleep: noSleep }).catch((e) => e);
    expect(err).toBeInstanceOf(LlmError);
    expect(String(err.message)).not.toContain(KEY);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("refuses to call without ANTHROPIC_API_KEY", async () => {
    delete process.env.ANTHROPIC_API_KEY;
    const fetchImpl = vi.fn();
    await expect(callClaude(req, { fetchImpl, sleep: noSleep })).rejects.toThrow(
      /ANTHROPIC_API_KEY/
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns empty text when the answer has no text block", async () => {
    const fetchImpl = vi.fn(async () => reply([{ type: "tool_use", id: "x" }], "max_tokens"));
    const r = await callClaude(req, { fetchImpl, sleep: noSleep });
    expect(r).toEqual({ text: "", stopReason: "max_tokens" });
  });
});

describe("extractJson", () => {
  it("parses a bare object", () => {
    expect(extractJson('{"a": 1}')).toEqual({ a: 1 });
  });
  it("parses an object inside a fenced block", () => {
    expect(extractJson('```json\n{"name": "X", "tags": ["a"]}\n```')).toEqual({
      name: "X",
      tags: ["a"],
    });
  });
  it("finds a nested object wrapped in prose", () => {
    const text = 'Here you go: {"criteria": [{"passed": true}], "name": "N"} Thanks!';
    expect(extractJson(text)).toEqual({ criteria: [{ passed: true }], name: "N" });
  });
  it("rejects prose without an object", () => {
    expect(() => extractJson("I cannot help with that.")).toThrow(LlmError);
  });
  it("rejects invalid JSON", () => {
    expect(() => extractJson('{"a": }')).toThrow(LlmError);
  });
});

// Same cases as tests/test_llm_json.py (scripts/lib/llm_json.py).
describe("extractJsonObject", () => {
  it("parses plain JSON", () => {
    expect(extractJsonObject('{"name": "A"}')).toEqual({ name: "A" });
  });
  it("parses a fenced object", () => {
    expect(extractJsonObject('```json\n{"name": "A"}\n```')).toEqual({ name: "A" });
  });
  it("ignores prose around the object", () => {
    const text = 'Here is the metadata:\n{"name": "A", "tags": ["gpu"]}\nHope that helps!';
    expect(extractJsonObject(text)).toEqual({ name: "A", tags: ["gpu"] });
  });
  it("handles nested objects and braces inside strings", () => {
    const text = 'x {"name": "A {b}", "meta": {"k": 1}} y';
    expect(extractJsonObject(text)).toEqual({ name: "A {b}", meta: { k: 1 } });
  });
  it("skips braces that are not JSON before the real object", () => {
    expect(extractJsonObject('use {braces} then {"name": "A"}')).toEqual({ name: "A" });
  });
  it("handles escaped quotes in strings", () => {
    expect(extractJsonObject('{"name": "say \\"hi\\" {"}')).toEqual({ name: 'say "hi" {' });
  });
  it.each(["", "   ", "no json here", "[1, 2]"])("throws for %j", (text) => {
    expect(() => extractJsonObject(text)).toThrow(LlmError);
  });
});
