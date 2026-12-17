import type pino from "pino";
import {
  normalizeNotificationPreferences,
  shouldDeliverNotification,
  type NotificationKind,
  type NotificationPreferences,
  type NotificationPreferencesInput,
} from "@getpaseo/protocol/notification-preferences";

import {
  ApnsSender,
  isApnsToken,
  loadApnsConfig,
  readApnsKeySource,
  type ApnsConfig,
  type ApnsRequest,
} from "./apns.js";
import { PushService, type PushPayload } from "./push-service.js";
import { PushTokenStore } from "./token-store.js";

export type { PushPayload };

const PUSH_TOKEN_LEASE_MS = 48 * 60 * 60 * 1000;

// COMPAT(pushNotificationPreferences): added in v0.18.0, remove after 2027-06-01.
// Mobile apps predating notification preferences cannot opt back into finished pushes, so
// tokens registered without explicit preferences retain the pre-v0.18 push filter.
const LEGACY_PUSH_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  enabled: true,
  events: {
    agentPermission: true,
    agentError: false,
    agentFinished: true,
    terminalNeedsInput: true,
    terminalFinished: true,
  },
  plugins: {
    enabled: true,
    muted: [],
  },
};

export interface PushNotifications {
  renew(token: string, preferences?: NotificationPreferencesInput): void;
  revoke(token: string): void;
  send(payload: PushPayload, kind?: NotificationKind): Promise<void>;
}

export type PushNotificationSender = Pick<PushNotifications, "send">;

export function createPushNotifications(options: {
  logger: pino.Logger;
  filePath: string;
  now?: () => number;
  deliver?: (tokens: string[], payload: PushPayload) => Promise<void>;
  apns?: ApnsConfig;
  apnsRequest?: ApnsRequest;
  expoRequest?: typeof fetch;
}): PushNotifications {
  const now = options.now ?? Date.now;
  const store = new PushTokenStore(options.logger, options.filePath, now, PUSH_TOKEN_LEASE_MS);
  const service = new PushService({
    logger: options.logger,
    revokeToken: (token) => store.revokeToken(token),
    sendRequest: options.expoRequest,
  });
  const keySource = options.apns ? undefined : readApnsKeySource(process.env, options.logger);
  let apns: Promise<ApnsSender | undefined> | undefined;
  const apnsSender = (): Promise<ApnsSender | undefined> => {
    apns ??= (async () => {
      const config = options.apns ?? (keySource ? await loadApnsConfig(keySource) : undefined);
      return config
        ? new ApnsSender({
            logger: options.logger,
            config,
            revokeToken: (token) => store.revokeToken(token),
            request: options.apnsRequest,
          })
        : undefined;
    })().catch((error: unknown) => {
      options.logger.error({ err: error }, "Could not read the Apple push key");
      apns = undefined;
      return undefined;
    });
    return apns;
  };
  const deliver =
    options.deliver ??
    (async (tokens: string[], payload: PushPayload) => {
      const direct = tokens.filter(isApnsToken);
      const expo = tokens.filter((token) => !isApnsToken(token));
      const sender = direct.length > 0 ? await apnsSender() : undefined;
      if (direct.length > 0 && !sender) {
        options.logger.warn(
          { tokenCount: direct.length },
          "Skipping Apple push tokens: no Apple push key configured",
        );
      }
      await Promise.all([
        expo.length > 0 ? service.sendPush(expo, payload) : undefined,
        sender ? sender.sendPush(direct, payload) : undefined,
      ]);
    });

  return {
    renew(token, preferences) {
      store.renewToken(token, preferences);
    },
    revoke(token) {
      store.revokeToken(token);
    },
    async send(payload, kind) {
      const subscriptions = store.getActiveSubscriptions();
      const tokens = subscriptions
        .filter((entry) => {
          const preferences =
            entry.preferences !== undefined
              ? normalizeNotificationPreferences(entry.preferences)
              : LEGACY_PUSH_NOTIFICATION_PREFERENCES;
          return kind ? shouldDeliverNotification(preferences, kind) : preferences.enabled;
        })
        .map((entry) => entry.token);
      options.logger.info(
        { tokenCount: tokens.length, activeTokenCount: subscriptions.length, kind },
        "Sending push notification",
      );
      if (tokens.length === 0) return;
      await deliver(tokens, payload);
    },
  };
}
