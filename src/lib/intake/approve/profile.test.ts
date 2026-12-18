import { describe, expect, it, vi } from "vitest";
import type { ClaudeRequest, ClaudeResult } from "../evaluate/llm";
import { PROFILE_MAX_TOKENS, PROFILE_MODEL, buildProfile } from "./profile";

describe("buildProfile", () => {
  it("asks the profile model with thinking disabled (fixed-format output, 2048-token budget)", async () => {
    const callClaude = vi.fn<(req: ClaudeRequest) => Promise<ClaudeResult>>(async () => ({
      text: "---\ntagline: Fast GPUs\n---\n## About\n",
      stopReason: "end_turn",
    }));
    const row = await buildProfile(
      {
        name: "Turbo",
        url: "https://turbo.example/",
        score: 2,
        category: "Infrastructure Clouds",
        description: "d",
      },
      { callClaude, fetchPage: async () => null }
    );
    expect(row?.tagline).toBe("Fast GPUs");
    const [sent] = callClaude.mock.calls[0];
    expect(sent).toMatchObject({
      model: PROFILE_MODEL,
      maxTokens: PROFILE_MAX_TOKENS,
      thinking: "disabled",
    });
  });
});
