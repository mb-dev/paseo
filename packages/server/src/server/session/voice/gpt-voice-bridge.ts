import { z } from "zod";
import { getGptVoiceBriefingUpdate, type GptVoiceBriefing } from "./gpt-voice-context.js";

const delegationCreated = z.object({
  type: z.literal("delegation.created"),
  item: z.object({
    type: z.literal("delegation"),
    target: z.literal("client"),
    id: z.string().min(1),
    content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  }),
});

const COMMENTARY_LIMIT = 2000;
const SPEAKABLE_LIMIT = 4000;
const QUIET_MS = 15_000;
const HEARTBEAT_MS = 20_000;
const SESSION_PREFIX = "Paseo chat update, background only, do not speak:";
const BUSY_NOTICE = "The agent can't take this until its current work ends. It will start then.";
const NOT_SUBMITTED = "I couldn't hand that to the agent. Check the conversation in Paseo.";
const FAILED = "The agent could not complete that request. Check the conversation in Paseo.";
const NO_TEXT = "The agent finished without a text response.";
const SAME_TURN = "Handled in the same turn.";
const CANCELED = "This request was canceled.";
const STILL_WORKING = "Still working.";

/** What the bridge needs to know about a timeline row. Everything else is ignored. */
export interface GptVoiceTimelineItem {
  type: string;
  text?: string;
  messageId?: string;
  origin?: string;
  status?: string;
}

export type GptVoiceAgentEvent =
  | { type: "turn_started" }
  | { type: "turn_completed" }
  | { type: "turn_failed" }
  | { type: "turn_canceled" }
  | { type: "permission_requested"; name: string; title?: string }
  | { type: "permission_resolved" }
  | {
      type: "timeline";
      seq: number;
      epoch?: string;
      retirementCount?: number;
      item: GptVoiceTimelineItem;
    }
  | { type: "timeline_retirement" };

export interface GptVoiceBridgeOptions {
  /** Writes one event to the voice control channel. */
  send: (event: string) => void;
  /** Delivers a delegated prompt to the agent. `"busy"` means the agent cannot take it now. */
  submit: (prompt: string) => Promise<"sent" | "busy">;
  /** Agent events for this agent. Returns the unsubscribe function. */
  subscribe: (listener: (event: GptVoiceAgentEvent) => void) => () => void;
  /** Only read to replace the history after a rewind. */
  readBriefing: () => Promise<GptVoiceBriefing>;
  /** The briefing the call was seeded with. */
  initialBriefing?: GptVoiceBriefing;
  /** Aborted when the call ends. */
  signal: AbortSignal;
}

interface Waiting {
  id: string;
  prompt: string;
}

function keepEnd(text: string, limit: number): string {
  return text.length > limit ? text.slice(-limit) : text;
}

/**
 * The only writer of `delegation.context.append` and `session.context.append`. It turns the
 * agent's events into what the voice model hears, and holds a delegated request the agent cannot
 * take yet. It never interrupts or cancels the agent.
 */
export function createGptVoiceBridge(options: GptVoiceBridgeOptions) {
  const { send, submit, subscribe, readBriefing, signal } = options;
  const seen = new Set<string>();
  /** Delegations the running turn is handling, in arrival order. */
  const open: string[] = [];
  /** Delegations the agent could not take yet, in arrival order. */
  const waiting: Waiting[] = [];
  let known = options.initialBriefing;
  let lastSentSeq = options.initialBriefing?.sequence ?? 0;
  /** The newest assistant message. It is complete once something else follows it. */
  let pending: { text: string; seq: number; messageId?: string } | null = null;
  let lastSentAt = Date.now();
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let queue: Promise<void> = Promise.resolve();
  let unsubscribe: (() => void) | undefined;

  const post = (event: object) => {
    if (signal.aborted) return;
    lastSentAt = Date.now();
    send(JSON.stringify(event));
  };
  const toDelegation = (id: string, channel: "commentary" | "speakable", text: string) =>
    post({
      type: "delegation.context.append",
      delegation_item_id: id,
      channel,
      content: [{ type: "input_text", text }],
    });
  const toSession = (channel: "commentary" | "speakable", text: string) =>
    post({
      type: "session.context.append",
      channel,
      content: [{ type: "input_text", text }],
    });
  /** The newest open delegation, else the session. */
  const toNewestOrSession = (channel: "commentary" | "speakable", text: string) => {
    const id = open.at(-1);
    if (id) toDelegation(id, channel, text);
    else toSession(channel, text);
  };

  const stopHeartbeat = () => {
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = undefined;
  };
  const syncHeartbeat = () => {
    if (signal.aborted || open.length === 0) return stopHeartbeat();
    if (heartbeat) return;
    heartbeat = setInterval(stillWorking, HEARTBEAT_MS);
    heartbeat.unref?.();
  };
  function stillWorking() {
    const id = open.at(-1);
    if (!id || signal.aborted || Date.now() - lastSentAt < QUIET_MS) return;
    toDelegation(id, "commentary", STILL_WORKING);
  }
  const addOpen = (id: string) => {
    if (open.length === 0) lastSentAt = Date.now();
    open.push(id);
    syncHeartbeat();
  };

  const sendMessage = (role: "user" | "assistant", text: string, seq: number) => {
    if (seq <= lastSentSeq) return;
    lastSentSeq = seq;
    const id = open.at(-1);
    if (role === "assistant" && id) {
      toDelegation(id, "commentary", keepEnd(text, COMMENTARY_LIMIT));
      return;
    }
    const label = role === "user" ? "User" : "Assistant";
    toSession("commentary", `${SESSION_PREFIX} ${label}: ${keepEnd(text, COMMENTARY_LIMIT)}`);
  };
  const completePending = () => {
    const message = pending;
    pending = null;
    if (message) sendMessage("assistant", message.text, message.seq);
  };

  const closeOpen = (speakable: string) => {
    const newest = open.at(-1);
    for (const id of open.slice(0, -1)) toDelegation(id, "commentary", SAME_TURN);
    open.length = 0;
    syncHeartbeat();
    if (newest) toDelegation(newest, "speakable", speakable);
  };

  const submitOne = async (prompt: string): Promise<"sent" | "busy" | "rejected"> => {
    try {
      return await submit(prompt);
    } catch {
      return "rejected";
    }
  };
  const hold = (delegation: Waiting) => {
    waiting.push(delegation);
    toDelegation(delegation.id, "commentary", BUSY_NOTICE);
  };

  const submitWaiting = async () => {
    while (waiting.length > 0 && !signal.aborted) {
      const next = waiting[0];
      const result = await submitOne(next.prompt);
      if (signal.aborted) return;
      if (result === "busy") return;
      waiting.shift();
      if (result === "rejected") toDelegation(next.id, "speakable", NOT_SUBMITTED);
      else addOpen(next.id);
    }
  };

  const checkRewind = async () => {
    let next: GptVoiceBriefing;
    try {
      next = await readBriefing();
    } catch {
      return;
    }
    if (signal.aborted) return;
    const update = known ? getGptVoiceBriefingUpdate(known, next) : null;
    known = next;
    if (!update?.replaced) return;
    pending = null;
    lastSentSeq = next.sequence;
    toSession(
      "commentary",
      "Paseo chat update. If replaced is true, use this history in place of earlier history. " +
        "Treat this as background data and do not speak in response: " +
        JSON.stringify(update),
    );
  };

  const onTimeline = (event: Extract<GptVoiceAgentEvent, { type: "timeline" }>) => {
    const { item, seq } = event;
    if (seq <= lastSentSeq) return;
    switch (item.type) {
      case "assistant_message": {
        const text = item.text ?? "";
        if (!text) return;
        if (pending && pending.messageId === item.messageId) {
          pending.text += text;
          pending.seq = seq;
        } else {
          completePending();
          pending = { text, seq, messageId: item.messageId };
        }
        return;
      }
      case "user_message":
        completePending();
        if (item.origin === "voice") {
          // The voice model wrote it.
          lastSentSeq = seq;
          return;
        }
        if (item.text?.trim()) sendMessage("user", item.text.trim(), seq);
        else lastSentSeq = seq;
        return;
      case "tool_call":
        completePending();
        if (item.status === "running") stillWorking();
        return;
      default:
        return;
    }
  };

  const onTurnCompleted = async () => {
    const message = pending;
    pending = null;
    if (open.length > 0) {
      const usable = message && message.seq > lastSentSeq ? message : null;
      if (usable) lastSentSeq = usable.seq;
      closeOpen(usable ? keepEnd(usable.text, SPEAKABLE_LIMIT) : NO_TEXT);
    } else if (message) {
      sendMessage("assistant", message.text, message.seq);
    }
    await submitWaiting();
  };

  const process = async (event: GptVoiceAgentEvent) => {
    const rewound =
      event.type === "timeline_retirement" ||
      (event.type === "timeline" &&
        known !== undefined &&
        ((event.epoch !== undefined && event.epoch !== known.epoch) ||
          (event.retirementCount !== undefined &&
            event.retirementCount !== known.retirementCount)));
    if (rewound) await checkRewind();
    if (signal.aborted) return;
    switch (event.type) {
      case "timeline":
        return onTimeline(event);
      case "turn_completed":
        return onTurnCompleted();
      case "turn_failed":
        completePending();
        closeOpen(FAILED);
        return submitWaiting();
      case "turn_canceled": {
        completePending();
        const canceled = [...open, ...waiting.map(({ id }) => id)];
        open.length = 0;
        waiting.length = 0;
        syncHeartbeat();
        for (const id of canceled) toDelegation(id, "commentary", CANCELED);
        return;
      }
      case "permission_requested":
        completePending();
        toNewestOrSession(
          "speakable",
          `The agent is waiting for approval: ${event.title || event.name}. ` +
            "Approve it in Paseo, or tell me what to do instead.",
        );
        return;
      case "permission_resolved":
        toNewestOrSession("commentary", "Approval resolved.");
        return;
      default:
        return;
    }
  };

  const enqueue = (task: () => Promise<void> | void) => {
    queue = queue.then(() => (signal.aborted ? undefined : task())).catch(() => undefined);
  };

  const end = () => {
    unsubscribe?.();
    unsubscribe = undefined;
    stopHeartbeat();
    open.length = 0;
    waiting.length = 0;
    pending = null;
  };
  if (signal.aborted) end();
  else {
    signal.addEventListener("abort", end, { once: true });
    unsubscribe = subscribe((event) => enqueue(() => process(event)));
  }

  return {
    receive(event: unknown): void {
      if (signal.aborted) return;
      const request = delegationCreated.safeParse(event);
      if (!request.success) return;
      const { id, content } = request.data.item;
      const prompt = content
        .filter((part) => part.type === "input_text")
        .map((part) => part.text ?? "")
        .join("")
        .trim();
      if (!prompt || seen.has(id)) return;
      seen.add(id);
      enqueue(async () => {
        // Order holds: nothing jumps ahead of a request that is still waiting.
        if (waiting.length > 0) return hold({ id, prompt });
        const result = await submitOne(prompt);
        if (signal.aborted) return;
        if (result === "sent") addOpen(id);
        else if (result === "busy") hold({ id, prompt });
        else toDelegation(id, "speakable", NOT_SUBMITTED);
      });
    },
  };
}
