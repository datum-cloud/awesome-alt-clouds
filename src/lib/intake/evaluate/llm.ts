/**
 * Minimal Anthropic Messages API client over `fetch` (no SDK, to keep the SSR bundle small).
 * Errors never contain the API key: every message is built from the status and a truncated
 * body with the key redacted.
 */
export class LlmError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LlmError";
  }
}

export interface ClaudeRequest {
  model: string;
  system?: string;
  prompt: string;
  maxTokens: number;
  /**
   * `"disabled"` sends `thinking: {type: "disabled"}`. Omitted, the model's default applies
   * (adaptive thinking on claude-sonnet-5). Only for models that accept it: Claude Sonnet 5.5
   * and Opus 5.5 reject `disabled` with a 400.
   */
  thinking?: "disabled";
  signal?: AbortSignal;
}

export interface ClaudeResult {
  text: string;
  stopReason: string;
}

export interface ClaudeDeps {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

const ENDPOINT = "https://api.anthropic.com/v1/messages";
const RETRIES = 2;
const TIMEOUT_MS = 60_000;
const MAX_ERROR_BODY = 200;

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function redact(text: string, key: string): string {
  return key ? text.split(key).join("[redacted]") : text;
}

function retryable(status: number): boolean {
  return status === 429 || status >= 500;
}

export async function callClaude(req: ClaudeRequest, deps: ClaudeDeps = {}): Promise<ClaudeResult> {
  const key = process.env.ANTHROPIC_API_KEY ?? "";
  if (!key) throw new LlmError("ANTHROPIC_API_KEY is not set");
  const doFetch = deps.fetchImpl ?? fetch;
  const sleep = deps.sleep ?? defaultSleep;
  const body = JSON.stringify({
    model: req.model,
    max_tokens: req.maxTokens,
    ...(req.system ? { system: req.system } : {}),
    ...(req.thinking ? { thinking: { type: req.thinking } } : {}),
    messages: [{ role: "user", content: req.prompt }],
  });

  let lastError = "no attempt made";
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    if (attempt > 0) await sleep(500 * 2 ** (attempt - 1));
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    const signal = req.signal ? AbortSignal.any([req.signal, timeout]) : timeout;
    let res: Response;
    try {
      res = await doFetch(ENDPOINT, {
        method: "POST",
        signal,
        headers: {
          "x-api-key": key,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        body,
      });
    } catch (e) {
      if (req.signal?.aborted) throw new LlmError("Claude request was cancelled");
      lastError = redact(e instanceof Error ? e.message : "network error", key).slice(
        0,
        MAX_ERROR_BODY
      );
      continue;
    }
    if (res.ok) {
      const data = (await res.json()) as {
        content?: { type: string; text?: string }[];
        stop_reason?: string;
      };
      const text = (data.content ?? [])
        .filter((b) => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .join("");
      return { text, stopReason: data.stop_reason ?? "" };
    }
    const detail = redact(await res.text().catch(() => ""), key).slice(0, MAX_ERROR_BODY);
    lastError = `Claude API returned ${res.status}${detail ? `: ${detail}` : ""}`;
    if (!retryable(res.status)) throw new LlmError(lastError);
  }
  throw new LlmError(lastError);
}

/** The first JSON object in a model answer: bare, fenced, or wrapped in prose. */
/**
 * The first JSON object in `text`, like scripts/lib/llm_json.py::extract_json_object:
 * tries every `{` in turn, so prose, code fences and stray braces before or after
 * the object don't matter. Throws LlmError when no object decodes.
 */
export function extractJsonObject(text: string): Record<string, unknown> {
  for (let start = text.indexOf("{"); start !== -1; start = text.indexOf("{", start + 1)) {
    const end = matchingBrace(text, start);
    if (end === -1) continue;
    try {
      const value: unknown = JSON.parse(text.slice(start, end + 1));
      if (value && typeof value === "object" && !Array.isArray(value)) {
        return value as Record<string, unknown>;
      }
    } catch {
      /* not JSON from this brace: try the next one */
    }
  }
  throw new LlmError("no JSON object in the model answer");
}

/** Index of the `}` closing the `{` at `start` (strings respected), or -1. */
function matchingBrace(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return i;
  }
  return -1;
}

export function extractJson(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    /* fall through to the object scan */
  }
  const match = /\{[\s\S]*\}/.exec(trimmed);
  if (!match) throw new LlmError("no JSON object in the model answer");
  try {
    return JSON.parse(match[0]);
  } catch {
    throw new LlmError("the model answer is not valid JSON");
  }
}
