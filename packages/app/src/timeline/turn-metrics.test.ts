import { describe, expect, it } from "vitest";
import type { StreamItem } from "@/types/stream";
import { stampCompletedTurnMetrics } from "./turn-metrics";

const at = new Date("2026-01-01T00:00:00.000Z");
const metrics = [{ label: "Cost", value: "$0.01" }];

function trailingCaptionItems(turnId: string | undefined): StreamItem[] {
  const tag = turnId ? { turnId } : {};
  return [
    { kind: "user_message", id: "prompt", text: "Go", timestamp: at, ...tag },
    { kind: "assistant_message", id: "reply", text: "Done", timestamp: at, ...tag },
    {
      kind: "voice_turn",
      id: "voice-transcript:one",
      speaker: "assistant",
      text: "All done.",
      voiceTurnId: "one",
      timestamp: at,
    },
  ];
}

describe("stampCompletedTurnMetrics with a trailing voice caption that has no turn id", () => {
  it.each(["t1", undefined])("stamps the assistant reply of turn %s", (turnId) => {
    const stamped = stampCompletedTurnMetrics(trailingCaptionItems(turnId), metrics, turnId);
    expect(
      stamped.map((item) => (item.kind === "assistant_message" ? item.turnMetrics : null)),
    ).toEqual([null, metrics, null]);
    expect(stamped[2].kind).toBe("voice_turn");
  });
});
