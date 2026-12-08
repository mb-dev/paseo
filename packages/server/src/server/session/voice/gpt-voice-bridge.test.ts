import { afterEach, expect, test, vi } from "vitest";
import {
  createGptVoiceBridge,
  type GptVoiceAgentEvent,
  type GptVoiceTimelineItem,
} from "./gpt-voice-bridge.js";
import type { GptVoiceBriefing } from "./gpt-voice-context.js";

afterEach(() => {
  vi.useRealTimers();
});

const emptyBriefing: GptVoiceBriefing = {
  history: [],
  state: "idle",
  epoch: "e1",
  sequence: 0,
  retirementCount: 0,
};

function delegation(id: string, text: string) {
  return {
    type: "delegation.created",
    item: { type: "delegation", target: "client", id, content: [{ type: "input_text", text }] },
  };
}

async function flush() {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

function setup(options: { submit?: (prompt: string) => Promise<"sent" | "busy"> } = {}) {
  const controller = new AbortController();
  const sent: Array<Record<string, unknown> & { content: Array<{ text: string }> }> = [];
  let listener: (event: GptVoiceAgentEvent) => void = () => {};
  const unsubscribe = vi.fn();
  const submit = vi.fn(options.submit ?? (async () => "sent" as const));
  const readBriefing = vi.fn<() => Promise<GptVoiceBriefing>>().mockResolvedValue(emptyBriefing);
  const bridge = createGptVoiceBridge({
    send: (event) => sent.push(JSON.parse(event)),
    submit,
    subscribe: (next) => {
      listener = next;
      return unsubscribe;
    },
    readBriefing,
    initialBriefing: emptyBriefing,
    signal: controller.signal,
  });
  let seq = 0;
  const emit = (event: GptVoiceAgentEvent) => {
    listener(event);
    return flush();
  };
  const timeline = (item: GptVoiceTimelineItem) => emit({ type: "timeline", seq: ++seq, item });
  const texts = () => sent.map((event) => event.content[0].text);
  const to = (id: string) => sent.filter((event) => event.delegation_item_id === id);
  return { bridge, controller, sent, submit, readBriefing, unsubscribe, emit, timeline, texts, to };
}

test("sends one agent message once, to the open delegation, and speaks the last one only at the turn end", async () => {
  const t = setup();
  t.bridge.receive(delegation("d1", "fix it"));
  await flush();
  await t.emit({ type: "turn_started" });
  await t.timeline({ type: "assistant_message", text: "Looking at the code.", messageId: "m1" });
  await t.timeline({ type: "tool_call", status: "completed" });
  await t.timeline({ type: "assistant_message", text: "Fixed it.", messageId: "m2" });
  await t.emit({ type: "turn_completed" });

  expect(t.sent.map((event) => [event.type, event.delegation_item_id, event.channel])).toEqual([
    ["delegation.context.append", "d1", "commentary"],
    ["delegation.context.append", "d1", "speakable"],
  ]);
  expect(t.texts()).toEqual(["Looking at the code.", "Fixed it."]);
});

test("a message with no open delegation goes to the session as background, once", async () => {
  const t = setup();
  await t.timeline({ type: "user_message", text: "typed in the chat" });
  await t.timeline({ type: "assistant_message", text: "Typed answer.", messageId: "m1" });
  await t.emit({ type: "turn_completed" });
  await t.emit({ type: "turn_completed" });
  expect(t.sent.map((event) => [event.type, event.channel])).toEqual([
    ["session.context.append", "commentary"],
    ["session.context.append", "commentary"],
  ]);
  expect(t.texts()[0]).toBe(
    "Paseo chat update, background only, do not speak: User: typed in the chat",
  );
  expect(t.texts()[1]).toContain("Typed answer.");
});

test("a prompt the voice model wrote is not sent back", async () => {
  const t = setup();
  await t.timeline({ type: "user_message", text: "fix it", origin: "voice" });
  expect(t.sent).toEqual([]);
});

test("a second delegation during a turn is submitted at once and both close at the turn end", async () => {
  const t = setup();
  t.bridge.receive(delegation("d1", "first"));
  await flush();
  t.bridge.receive(delegation("d2", "second"));
  await flush();
  expect(t.submit.mock.calls.map(([prompt]) => prompt)).toEqual(["first", "second"]);
  await t.timeline({ type: "assistant_message", text: "Both done.", messageId: "m1" });
  await t.emit({ type: "turn_completed" });
  expect(t.to("d2").map((event) => [event.channel, event.content[0].text])).toEqual([
    ["speakable", "Both done."],
  ]);
  expect(t.to("d1").map((event) => [event.channel, event.content[0].text])).toEqual([
    ["commentary", "Handled in the same turn."],
  ]);
  expect(t.texts().filter((text) => text === "Both done.")).toHaveLength(1);
});

test("ignores a repeated or empty delegation", async () => {
  const t = setup();
  t.bridge.receive(delegation("d1", "go"));
  t.bridge.receive(delegation("d1", "go"));
  t.bridge.receive(delegation("d2", "   "));
  await flush();
  expect(t.submit).toHaveBeenCalledTimes(1);
});

test("a turn with no text closes the delegation with the fallback line", async () => {
  const t = setup();
  t.bridge.receive(delegation("d1", "go"));
  await flush();
  await t.emit({ type: "turn_completed" });
  expect(t.texts()).toEqual(["The agent finished without a text response."]);
});

test("a failed turn tells the newest delegation to send the user to the chat", async () => {
  const t = setup();
  t.bridge.receive(delegation("d1", "one"));
  t.bridge.receive(delegation("d2", "two"));
  await flush();
  await t.emit({ type: "turn_failed" });
  expect(t.to("d2")[0]).toMatchObject({
    channel: "speakable",
    content: [
      { text: "The agent could not complete that request. Check the conversation in Paseo." },
    ],
  });
  expect(t.to("d1")[0].content[0].text).toBe("Handled in the same turn.");
});

test("a canceled turn cancels every open delegation", async () => {
  const t = setup();
  t.bridge.receive(delegation("d1", "one"));
  t.bridge.receive(delegation("d2", "two"));
  await flush();
  await t.emit({ type: "turn_canceled" });
  expect(
    t.sent.map((event) => [event.delegation_item_id, event.channel, event.content[0].text]),
  ).toEqual([
    ["d1", "commentary", "This request was canceled."],
    ["d2", "commentary", "This request was canceled."],
  ]);
});

test("a permission request is spoken on the newest delegation, or the session when none is open", async () => {
  const t = setup();
  await t.emit({ type: "permission_requested", name: "Bash", title: "Run npm test" });
  expect(t.sent[0]).toMatchObject({ type: "session.context.append", channel: "speakable" });
  expect(t.texts()[0]).toBe(
    "The agent is waiting for approval: Run npm test. Approve it in Paseo, or tell me what to do instead.",
  );
  t.bridge.receive(delegation("d1", "go"));
  await flush();
  await t.emit({ type: "permission_requested", name: "Bash" });
  expect(t.sent[1]).toMatchObject({ delegation_item_id: "d1", channel: "speakable" });
  expect(t.texts()[1]).toContain("approval: Bash.");
  await t.emit({ type: "permission_resolved" });
  expect(t.sent[2]).toMatchObject({ delegation_item_id: "d1", channel: "commentary" });
  expect(t.texts()[2]).toBe("Approval resolved.");
});

test("says it is still working after 15 quiet seconds of tool use, and every 20 seconds", async () => {
  vi.useFakeTimers();
  const t = setup();
  t.bridge.receive(delegation("d1", "go"));
  await vi.advanceTimersByTimeAsync(0);
  await t.timeline({ type: "tool_call", status: "running" });
  expect(t.sent).toEqual([]);
  await vi.advanceTimersByTimeAsync(14_000);
  await t.timeline({ type: "tool_call", status: "running" });
  expect(t.sent).toEqual([]);
  await vi.advanceTimersByTimeAsync(1_000);
  await t.timeline({ type: "tool_call", status: "running" });
  expect(t.texts()).toEqual(["Still working."]);
  // The 20 s timer fires at 20 s (5 s after the last line: skipped) and at 40 s (sends).
  await vi.advanceTimersByTimeAsync(5_000);
  expect(t.texts()).toEqual(["Still working."]);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(t.texts()).toEqual(["Still working.", "Still working."]);
  await t.emit({ type: "turn_completed" });
  const count = t.sent.length;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(t.sent).toHaveLength(count);
});

test("busy: the request waits, is told so, and starts when the turn ends", async () => {
  const results: Array<"sent" | "busy"> = ["busy", "sent"];
  const t = setup({ submit: async () => results.shift() ?? "sent" });
  t.bridge.receive(delegation("d1", "later please"));
  await flush();
  expect(t.sent).toHaveLength(1);
  expect(t.sent[0]).toMatchObject({ delegation_item_id: "d1", channel: "commentary" });
  expect(t.texts()[0]).toBe(
    "The agent can't take this until its current work ends. It will start then.",
  );
  await t.emit({ type: "turn_completed" });
  expect(t.submit).toHaveBeenCalledTimes(2);
  // The waiting request is now open: the next turn closes it.
  await t.timeline({ type: "assistant_message", text: "Done later.", messageId: "m1" });
  await t.emit({ type: "turn_completed" });
  expect(t.to("d1").at(-1)).toMatchObject({
    channel: "speakable",
    content: [{ text: "Done later." }],
  });
});

test("waiting requests keep their order, and a new request while one waits is not submitted", async () => {
  const results: Array<"sent" | "busy"> = ["busy"];
  const t = setup({ submit: async () => results.shift() ?? "sent" });
  t.bridge.receive(delegation("d1", "first"));
  await flush();
  t.bridge.receive(delegation("d2", "second"));
  t.bridge.receive(delegation("d3", "third"));
  await flush();
  expect(t.submit).toHaveBeenCalledTimes(1);
  expect(t.to("d2")[0].content[0].text).toContain("can't take this");
  await t.emit({ type: "turn_completed" });
  expect(t.submit.mock.calls.map(([prompt]) => prompt)).toEqual([
    "first",
    "first",
    "second",
    "third",
  ]);
});

test("stops submitting at the first busy answer and keeps the rest for the next turn end", async () => {
  const results: Array<"sent" | "busy"> = ["busy", "sent", "busy", "sent", "sent"];
  const t = setup({ submit: async () => results.shift() ?? "sent" });
  t.bridge.receive(delegation("d1", "first"));
  await flush();
  t.bridge.receive(delegation("d2", "second"));
  await flush();
  await t.emit({ type: "turn_completed" });
  expect(t.submit.mock.calls.map(([prompt]) => prompt)).toEqual(["first", "first", "second"]);
  await t.emit({ type: "turn_completed" });
  expect(t.submit.mock.calls.map(([prompt]) => prompt)).toEqual([
    "first",
    "first",
    "second",
    "second",
  ]);
});

test("a canceled turn drops waiting requests without submitting them", async () => {
  const t = setup({ submit: async () => "busy" });
  t.bridge.receive(delegation("d1", "first"));
  await flush();
  await t.emit({ type: "turn_canceled" });
  expect(t.to("d1").map((event) => event.content[0].text)).toEqual([
    "The agent can't take this until its current work ends. It will start then.",
    "This request was canceled.",
  ]);
  await t.emit({ type: "turn_completed" });
  expect(t.submit).toHaveBeenCalledTimes(1);
});

test("a rejected submit is spoken about and joins neither list", async () => {
  const t = setup({
    submit: vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValue("sent"),
  });
  t.bridge.receive(delegation("d1", "first"));
  await flush();
  expect(t.to("d1")[0]).toMatchObject({
    channel: "speakable",
    content: [{ text: "I couldn't hand that to the agent. Check the conversation in Paseo." }],
  });
  await t.emit({ type: "turn_completed" });
  expect(t.sent).toHaveLength(1);
  t.bridge.receive(delegation("d2", "second"));
  await flush();
  expect(t.submit).toHaveBeenCalledTimes(2);
});

test("after abort nothing is sent or submitted and the subscription is released", async () => {
  vi.useFakeTimers();
  const t = setup({ submit: async () => "busy" });
  t.bridge.receive(delegation("d1", "wait"));
  await vi.advanceTimersByTimeAsync(0);
  const count = t.sent.length;
  t.controller.abort();
  expect(t.unsubscribe).toHaveBeenCalledOnce();
  t.bridge.receive(delegation("d2", "late"));
  await t.emit({ type: "turn_completed" });
  await t.timeline({ type: "assistant_message", text: "ignored", messageId: "m" });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(t.sent).toHaveLength(count);
  expect(t.submit).toHaveBeenCalledTimes(1);
});

test("a rewind sends one replacement history and resets what was already sent", async () => {
  const t = setup();
  await t.timeline({ type: "assistant_message", text: "Old answer.", messageId: "m1" });
  await t.emit({ type: "turn_completed" });
  expect(t.sent).toHaveLength(1);
  t.readBriefing.mockResolvedValue({
    ...emptyBriefing,
    epoch: "e1",
    retirementCount: 1,
    sequence: 1,
    history: [{ role: "user", text: "First prompt", sequence: 1, fromCall: false }],
  });
  await t.emit({ type: "timeline_retirement" });
  expect(t.sent).toHaveLength(2);
  expect(t.sent[1]).toMatchObject({ type: "session.context.append", channel: "commentary" });
  const update = JSON.parse(t.texts()[1].slice(t.texts()[1].indexOf("{")));
  expect(update).toEqual({
    state: "idle",
    replaced: true,
    history: [{ role: "user", text: "First prompt" }],
  });
});
