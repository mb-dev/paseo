import { isWeb } from "@/constants/platform";

/**
 * A web sign-in host sits behind an HTTPS gateway that admits a browser only
 * after an identity-provider sign-in, and keeps that sign-in in a cookie. The
 * app signs in once in a WebView that shares the app's cookie store; React
 * Native's WebSocket then sends the gateway cookie with every handshake
 * (iOS reads `NSHTTPCookieStorage`, Android the WebView `CookieManager`), so
 * the daemon connection needs no extra headers.
 *
 * Pairing is `https://host[:port]/#paseo-sign-in`, for example from a QR code.
 * The daemon must not require a password on such a host: the client would also
 * send it as an `Authorization` header, which the gateway reads as its own.
 */

export interface WebSignInAddress {
  /** `host:port` for the daemon connection. */
  endpoint: string;
  /** `https://host[:port]`, where the sign-in page and health check live. */
  origin: string;
}

/**
 * Marks an address as a web sign-in host, so a QR code for some other web page
 * never starts a host sign-in: `https://host[:port]/#paseo-sign-in`.
 */
export const WEB_SIGN_IN_LINK_FRAGMENT = "#paseo-sign-in";

/** An `https://` address ending in `#paseo-sign-in`, or null. */
export function parseWebSignInLink(input: string): WebSignInAddress | null {
  const trimmed = input.trim();
  if (!/^https:\/\//i.test(trimmed)) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.hash !== WEB_SIGN_IN_LINK_FRAGMENT) return null;
  if (!url.hostname || url.username || url.password) return null;
  const port = url.port || "443";
  const host = url.hostname.includes(":") ? `[${url.hostname}]` : url.hostname;
  return { endpoint: `${host}:${port}`, origin: url.origin };
}

export function webSignInOrigin(endpoint: string): string {
  const port = endpoint.slice(endpoint.lastIndexOf(":") + 1);
  const host = endpoint.slice(0, endpoint.lastIndexOf(":"));
  return port === "443" ? `https://${host}` : `https://${host}:${port}`;
}

export type WebSignInState = "signedIn" | "signedOut" | "unreachable";

export interface WebSignInProbeResponse {
  status: number;
  /** The URL the response came from, after redirects. */
  url: string;
  body: unknown;
}

/**
 * Reads the daemon health check fetched through the gateway. Only the daemon's
 * own `{"status":"ok"}` means the cookie got through. A 401/403, a redirect to
 * another origin (the identity provider), or a 200 page that is not the health
 * JSON means the gateway wants a sign-in. Anything else is a network problem.
 */
export function classifyWebSignInProbe(
  origin: string,
  response: WebSignInProbeResponse,
): WebSignInState {
  const healthy =
    response.status === 200 &&
    typeof response.body === "object" &&
    response.body !== null &&
    (response.body as { status?: unknown }).status === "ok";
  if (healthy) return "signedIn";
  if (response.status === 401 || response.status === 403) return "signedOut";
  if (response.url && sameOrigin(response.url, origin) === false) return "signedOut";
  if (response.status >= 200 && response.status < 400) return "signedOut";
  return "unreachable";
}

function sameOrigin(url: string, origin: string): boolean | null {
  try {
    return new URL(url).origin === new URL(origin).origin;
  } catch {
    return null;
  }
}

export async function checkWebSignIn(
  origin: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 8000,
): Promise<WebSignInState> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${origin}/api/health`, {
      credentials: "include",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return classifyWebSignInProbe(origin, { status: response.status, url: response.url, body });
  } catch {
    return "unreachable";
  } finally {
    clearTimeout(timer);
  }
}

export const WEB_SIGN_IN_REQUIRED_REASON = "web_sign_in_required";

export interface WebSignInRequest {
  id: number;
  origin: string;
}

/**
 * The one sign-in the app is showing. The runtime asks through `request`; the
 * sheet mounted at the app root reads `getPending` and replies with `answer`.
 */
export class WebSignInRequests {
  private pending: { request: WebSignInRequest; resolve: (signedIn: boolean) => void } | null =
    null;
  private nextId = 1;
  private listeners = new Set<() => void>();

  getPending(): WebSignInRequest | null {
    return this.pending?.request ?? null;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Resolves true once the gateway admits the app, false when the user closes the sheet. */
  request(origin: string): Promise<boolean> {
    // Web has no WebView sharing the WebSocket's cookie jar.
    if (isWeb) return Promise.resolve(false);
    this.pending?.resolve(false);
    return new Promise<boolean>((resolve) => {
      this.pending = { request: { id: this.nextId++, origin }, resolve };
      this.emit();
    });
  }

  answer(id: number, signedIn: boolean): void {
    const current = this.pending;
    if (!current || current.request.id !== id) return;
    this.pending = null;
    this.emit();
    current.resolve(signedIn);
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}

export const webSignInRequests = new WebSignInRequests();
