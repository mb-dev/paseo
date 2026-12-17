import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { readFile } from "node:fs/promises";
import { connect, constants, type ClientHttp2Session } from "node:http2";
import type pino from "pino";

import type { PushPayload } from "./push-service.js";

/**
 * Direct Apple push for an app built under your own Apple team. The app
 * registers `apns:<bundle id>:<hex device token>` instead of an Expo token, and
 * the daemon signs requests with the team's .p8 key, so nothing goes through
 * Expo's push service.
 */
export const APNS_TOKEN_PREFIX = "apns:";

const HOSTS = {
  production: "https://api.push.apple.com",
  development: "https://api.sandbox.push.apple.com",
} as const;
type ApnsEnvironment = keyof typeof HOSTS;

// Apple rejects provider tokens older than an hour and throttles refreshes
// more often than every 20 minutes.
const JWT_LIFETIME_MS = 50 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 15_000;

export interface ApnsConfig {
  keyId: string;
  teamId: string;
  key: KeyObject;
}

export interface ApnsDeviceToken {
  topic: string;
  device: string;
}

export function parseApnsToken(token: string): ApnsDeviceToken | null {
  if (!token.startsWith(APNS_TOKEN_PREFIX)) return null;
  const [topic, device] = token.slice(APNS_TOKEN_PREFIX.length).split(":");
  if (!topic || !/^[A-Za-z0-9.-]+$/.test(topic)) return null;
  if (!device || !/^[0-9a-f]{64,200}$/i.test(device)) return null;
  return { topic, device: device.toLowerCase() };
}

export function isApnsToken(token: string): boolean {
  return token.startsWith(APNS_TOKEN_PREFIX);
}

export interface ApnsKeySource {
  keyId: string;
  teamId: string;
  file: string;
}

/** PASEO_APNS_KEY_FILE, PASEO_APNS_KEY_ID and PASEO_APNS_TEAM_ID. */
export function readApnsKeySource(
  env: NodeJS.ProcessEnv,
  logger: pino.Logger,
): ApnsKeySource | undefined {
  const file = env.PASEO_APNS_KEY_FILE?.trim();
  const keyId = env.PASEO_APNS_KEY_ID?.trim();
  const teamId = env.PASEO_APNS_TEAM_ID?.trim();
  if (!file && !keyId && !teamId) return undefined;
  if (!file || !keyId || !teamId) {
    logger.warn("Apple push needs PASEO_APNS_KEY_FILE, PASEO_APNS_KEY_ID and PASEO_APNS_TEAM_ID");
    return undefined;
  }
  return { file, keyId, teamId };
}

export async function loadApnsConfig(source: ApnsKeySource): Promise<ApnsConfig> {
  const pem = await readFile(source.file, "utf8");
  return { keyId: source.keyId, teamId: source.teamId, key: createPrivateKey(pem) };
}

export function signApnsJwt(config: ApnsConfig, nowMs: number): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const input = `${encode({ alg: "ES256", kid: config.keyId })}.${encode({
    iss: config.teamId,
    iat: Math.floor(nowMs / 1000),
  })}`;
  const signature = sign("sha256", Buffer.from(input), {
    key: config.key,
    dsaEncoding: "ieee-p1363",
  });
  return `${input}.${signature.toString("base64url")}`;
}

export function apnsBody(payload: PushPayload): string {
  // expo-notifications reads custom data from `body` in userInfo, so taps
  // route exactly as they do for Expo pushes.
  return JSON.stringify({
    aps: { alert: { title: payload.title, body: payload.body }, sound: "default" },
    ...(payload.data ? { body: payload.data } : {}),
  });
}

interface ApnsResponse {
  status: number;
  reason?: string;
}

export type ApnsRequest = (
  environment: ApnsEnvironment,
  device: ApnsDeviceToken,
  headers: Record<string, string>,
  body: string,
) => Promise<ApnsResponse>;

function isDeadToken(response: ApnsResponse): boolean {
  return (
    response.status === 410 ||
    response.reason === "BadDeviceToken" ||
    response.reason === "DeviceTokenNotForTopic"
  );
}

/**
 * TestFlight and App Store builds use production; a development-signed install
 * uses the sandbox. The token doesn't say which, so try production first and
 * remember a token that only the sandbox accepts.
 */
export class ApnsSender {
  private readonly logger: pino.Logger;
  private readonly config: ApnsConfig;
  private readonly revokeToken: (token: string) => void;
  private readonly request: ApnsRequest;
  private readonly now: () => number;
  private readonly sandboxTokens = new Set<string>();
  private jwt: { value: string; issuedAt: number } | null = null;

  constructor(options: {
    logger: pino.Logger;
    config: ApnsConfig;
    revokeToken: (token: string) => void;
    request?: ApnsRequest;
    now?: () => number;
  }) {
    this.logger = options.logger.child({ component: "apns" });
    this.config = options.config;
    this.revokeToken = options.revokeToken;
    this.now = options.now ?? Date.now;
    this.request = options.request ?? createHttp2Request();
  }

  async sendPush(tokens: string[], payload: PushPayload): Promise<void> {
    const body = apnsBody(payload);
    await Promise.all(tokens.map((token) => this.sendOne(token, body)));
  }

  private authorization(): string {
    const now = this.now();
    if (!this.jwt || now - this.jwt.issuedAt > JWT_LIFETIME_MS) {
      this.jwt = { value: signApnsJwt(this.config, now), issuedAt: now };
    }
    return `bearer ${this.jwt.value}`;
  }

  private async sendOne(token: string, body: string): Promise<void> {
    const device = parseApnsToken(token);
    if (!device) {
      this.revokeToken(token);
      return;
    }
    const headers = {
      authorization: this.authorization(),
      "apns-topic": device.topic,
      "apns-push-type": "alert",
      "apns-priority": "10",
    };
    try {
      const first: ApnsEnvironment = this.sandboxTokens.has(token) ? "development" : "production";
      let response = await this.request(first, device, headers, body);
      if (response.reason === "BadDeviceToken" && first === "production") {
        response = await this.request("development", device, headers, body);
        if (response.status === 200) this.sandboxTokens.add(token);
      }
      if (response.status === 200) return;
      this.logger.error({ status: response.status, reason: response.reason }, "Apple push failed");
      if (response.reason === "ExpiredProviderToken") this.jwt = null;
      if (isDeadToken(response)) {
        this.sandboxTokens.delete(token);
        this.revokeToken(token);
      }
    } catch (error) {
      this.logger.error({ err: error }, "Failed to send Apple push");
    }
  }
}

function createHttp2Request(): ApnsRequest {
  const sessions = new Map<ApnsEnvironment, ClientHttp2Session>();
  const session = (environment: ApnsEnvironment) => {
    const existing = sessions.get(environment);
    if (existing && !existing.closed && !existing.destroyed) return existing;
    const created = connect(HOSTS[environment]);
    created.on("error", () => sessions.delete(environment));
    created.on("close", () => sessions.delete(environment));
    // Don't hold the daemon open for an idle push connection.
    created.unref();
    sessions.set(environment, created);
    return created;
  };
  return (environment, device, headers, body) =>
    new Promise((resolve, reject) => {
      const stream = session(environment).request({
        [constants.HTTP2_HEADER_METHOD]: "POST",
        [constants.HTTP2_HEADER_PATH]: `/3/device/${device.device}`,
        "content-type": "application/json",
        ...headers,
      });
      stream.setTimeout(REQUEST_TIMEOUT_MS, () => stream.close(constants.NGHTTP2_CANCEL));
      let status = 0;
      let text = "";
      stream.setEncoding("utf8");
      stream.on("response", (responseHeaders) => {
        status = Number(responseHeaders[constants.HTTP2_HEADER_STATUS]);
      });
      stream.on("data", (chunk: string) => {
        text += chunk;
      });
      stream.on("error", reject);
      stream.on("close", () => {
        if (!status) {
          reject(new Error("Apple push request ended without a response"));
          return;
        }
        let reason: string | undefined;
        try {
          reason = text ? (JSON.parse(text) as { reason?: string }).reason : undefined;
        } catch {
          reason = undefined;
        }
        resolve({ status, reason });
      });
      stream.end(body);
    });
}
