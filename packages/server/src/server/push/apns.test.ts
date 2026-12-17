import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import pino from "pino";
import { describe, expect, test } from "vitest";

import {
  ApnsSender,
  apnsBody,
  parseApnsToken,
  signApnsJwt,
  type ApnsConfig,
  type ApnsRequest,
} from "./apns.js";

const DEVICE = "a".repeat(64);
const TOKEN = `apns:com.example.app:${DEVICE}`;

function config(): ApnsConfig {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return { keyId: "KEY123", teamId: "TEAM123", key: privateKey };
}

function sender(request: ApnsRequest, revoked: string[] = [], now = () => 0) {
  return new ApnsSender({
    logger: pino({ level: "silent" }),
    config: config(),
    revokeToken: (token) => revoked.push(token),
    request,
    now,
  });
}

describe("Apple push", () => {
  test("accepts only a bundle topic and a hex device token", () => {
    expect(parseApnsToken(TOKEN)).toEqual({ topic: "com.example.app", device: DEVICE });
    expect(parseApnsToken(`apns:com.example.app:${"A".repeat(64)}`)?.device).toBe(DEVICE);
    expect(parseApnsToken("ExponentPushToken[x]")).toBeNull();
    expect(parseApnsToken(`apns:com/evil:${DEVICE}`)).toBeNull();
    expect(parseApnsToken("apns:com.example.app:not-hex")).toBeNull();
    expect(parseApnsToken(`apns:com.example.app:${DEVICE}/../x`)).toBeNull();
  });

  test("signs an ES256 provider token Apple can verify", () => {
    const c = config();
    const jwt = signApnsJwt(c, Date.parse("2026-12-17T00:00:00Z"));
    const [header, claims, signature] = jwt.split(".");
    expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({
      alg: "ES256",
      kid: "KEY123",
    });
    expect(JSON.parse(Buffer.from(claims, "base64url").toString())).toEqual({
      iss: "TEAM123",
      iat: Date.parse("2026-12-17T00:00:00Z") / 1000,
    });
    const ok = verify(
      "sha256",
      Buffer.from(`${header}.${claims}`),
      { key: createPublicKey(c.key), dsaEncoding: "ieee-p1363" },
      Buffer.from(signature, "base64url"),
    );
    expect(ok).toBe(true);
  });

  test("puts tap data where expo-notifications reads it", () => {
    expect(JSON.parse(apnsBody({ title: "Done", body: "Agent", data: { agentId: "a" } }))).toEqual({
      aps: { alert: { title: "Done", body: "Agent" }, sound: "default" },
      body: { agentId: "a" },
    });
  });

  test("sends to production with the bundle topic", async () => {
    const calls: Array<[string, string, Record<string, string>]> = [];
    await sender(async (environment, device, headers) => {
      calls.push([environment, device.device, headers]);
      return { status: 200 };
    }).sendPush([TOKEN], { title: "t", body: "b" });
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe("production");
    expect(calls[0][1]).toBe(DEVICE);
    expect(calls[0][2]["apns-topic"]).toBe("com.example.app");
    expect(calls[0][2]["apns-push-type"]).toBe("alert");
    expect(calls[0][2].authorization).toMatch(/^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  });

  test("falls back to the sandbox for a development install and remembers it", async () => {
    const environments: string[] = [];
    const s = sender(async (environment) => {
      environments.push(environment);
      return environment === "production"
        ? { status: 400, reason: "BadDeviceToken" }
        : { status: 200 };
    });
    await s.sendPush([TOKEN], { title: "t", body: "b" });
    await s.sendPush([TOKEN], { title: "t", body: "b" });
    expect(environments).toEqual(["production", "development", "development"]);
  });

  test("drops a token Apple says is gone, and one that isn't an Apple token", async () => {
    const revoked: string[] = [];
    await sender(async () => ({ status: 410, reason: "Unregistered" }), revoked).sendPush(
      [TOKEN, "apns:bad"],
      { title: "t", body: "b" },
    );
    expect(revoked.sort()).toEqual(["apns:bad", TOKEN].sort());
  });

  test("keeps the token on a transient failure", async () => {
    const revoked: string[] = [];
    await sender(async () => {
      throw new Error("network down");
    }, revoked).sendPush([TOKEN], { title: "t", body: "b" });
    expect(revoked).toEqual([]);
  });

  test("reuses the provider token for 50 minutes", async () => {
    let now = 0;
    const auth: string[] = [];
    const s = sender(
      async (_e, _d, headers) => {
        auth.push(headers.authorization);
        return { status: 200 };
      },
      [],
      () => now,
    );
    await s.sendPush([TOKEN], { title: "t", body: "b" });
    now = 49 * 60_000;
    await s.sendPush([TOKEN], { title: "t", body: "b" });
    now = 51 * 60_000;
    await s.sendPush([TOKEN], { title: "t", body: "b" });
    expect(auth[0]).toBe(auth[1]);
    expect(auth[2]).not.toBe(auth[1]);
  });
});
