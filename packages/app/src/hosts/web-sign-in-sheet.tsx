import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Modal, Text, View } from "react-native";
import { WebView, type WebViewNavigation } from "react-native-webview";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { isWeb } from "@/constants/platform";
import { checkWebSignIn, webSignInRequests, type WebSignInRequest } from "@/runtime/web-sign-in";

const ORIGIN_WHITELIST = ["https://*"];
// WebKit hands new cookies to the app's cookie store a moment after the page
// loads, so the first health check after landing back on the host can miss them.
const CHECK_ATTEMPTS = 6;
const CHECK_INTERVAL_MS = 500;

/**
 * Shows the gateway sign-in the host runtime is waiting on. Mount once at the
 * app root. The WebView shares the app's cookie store, so once the identity
 * provider redirects back, the gateway cookie reaches the daemon WebSocket.
 */
export function WebSignInSheet() {
  const pending = useSyncExternalStore(
    (listener) => webSignInRequests.subscribe(listener),
    () => webSignInRequests.getPending(),
    () => webSignInRequests.getPending(),
  );
  if (isWeb || !pending) return null;
  return <WebSignInModal key={pending.id} request={pending} />;
}

function WebSignInModal({ request }: { request: WebSignInRequest }) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const [checking, setChecking] = useState(false);
  const checkingRef = useRef(false);
  const closedRef = useRef(false);

  const finish = useCallback(
    (signedIn: boolean) => {
      if (closedRef.current) return;
      closedRef.current = true;
      webSignInRequests.answer(request.id, signedIn);
    },
    [request.id],
  );
  useEffect(() => () => finish(false), [finish]);

  const close = useCallback(() => finish(false), [finish]);

  const handleNavigation = useCallback(
    (navigation: WebViewNavigation) => {
      if (navigation.loading || checkingRef.current) return;
      if (!isSameOrigin(navigation.url, request.origin)) return;
      checkingRef.current = true;
      setChecking(true);
      void (async () => {
        for (let attempt = 0; attempt < CHECK_ATTEMPTS && !closedRef.current; attempt += 1) {
          if ((await checkWebSignIn(request.origin)) === "signedIn") {
            finish(true);
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, CHECK_INTERVAL_MS));
        }
        checkingRef.current = false;
        setChecking(false);
      })();
    },
    [finish, request.origin],
  );

  const source = useMemo(() => ({ uri: `${request.origin}/api/health` }), [request.origin]);
  const headerStyle = useMemo(
    () => [styles.header, { paddingTop: insets.top > 0 ? 12 : 16 }],
    [insets.top],
  );

  return (
    <Modal visible animationType="slide" presentationStyle="pageSheet" onRequestClose={close}>
      <View style={styles.container} testID="web-sign-in-sheet">
        <View style={headerStyle}>
          <View style={styles.titleColumn}>
            <Text style={styles.title}>{t("pairing.webSignIn.title")}</Text>
            <Text style={styles.subtitle} numberOfLines={1}>
              {hostLabel(request.origin)}
            </Text>
          </View>
          <Button variant="secondary" size="sm" onPress={close} testID="web-sign-in-close">
            {t("pairing.webSignIn.close")}
          </Button>
        </View>
        <WebView
          style={styles.webview}
          source={source}
          originWhitelist={ORIGIN_WHITELIST}
          sharedCookiesEnabled
          thirdPartyCookiesEnabled
          onNavigationStateChange={handleNavigation}
          setSupportMultipleWindows={false}
        />
        {checking ? <View style={styles.checking} pointerEvents="none" /> : null}
      </View>
    </Modal>
  );
}

function isSameOrigin(url: string, origin: string): boolean {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

function hostLabel(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    backgroundColor: theme.colors.surface0,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    paddingHorizontal: theme.spacing[4],
    paddingBottom: theme.spacing[3],
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
  },
  titleColumn: {
    flex: 1,
    minWidth: 0,
  },
  title: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
  },
  subtitle: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  webview: {
    flex: 1,
  },
  checking: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: theme.colors.surface0,
    opacity: 0.4,
  },
}));
