import { describe, expect, it } from "vitest";
import { classifyWebSignInProbe, parseWebSignInLink, webSignInOrigin } from "./web-sign-in";

describe("parseWebSignInLink", () => {
  it("reads a plain https address as a TLS endpoint on 443", () => {
    expect(parseWebSignInLink(" https://paseo.example.test/#paseo-sign-in ")).toEqual({
      endpoint: "paseo.example.test:443",
      origin: "https://paseo.example.test",
    });
  });

  it("keeps an explicit port and ignores the path", () => {
    expect(parseWebSignInLink("https://paseo.example.test:8443/pair?x=1#paseo-sign-in")).toEqual({
      endpoint: "paseo.example.test:8443",
      origin: "https://paseo.example.test:8443",
    });
  });

  it.each([
    "https://paseo.example.test/",
    "https://paseo.example.test/#other",
    "http://paseo.example.test/#paseo-sign-in",
    "https://app.paseo.sh/#offer=abc",
    "https://paseo.example.test/#connect=abc",
    "https://user:secret@paseo.example.test/#paseo-sign-in",
    "relay://abc",
    "not a link",
  ])("rejects %s", (input) => {
    expect(parseWebSignInLink(input)).toBeNull();
  });
});

describe("webSignInOrigin", () => {
  it("drops the default port and keeps any other", () => {
    expect(webSignInOrigin("paseo.example.test:443")).toBe("https://paseo.example.test");
    expect(webSignInOrigin("paseo.example.test:8443")).toBe("https://paseo.example.test:8443");
  });
});

describe("classifyWebSignInProbe", () => {
  const origin = "https://paseo.example.test";

  it("is signed in only when the daemon health JSON comes back", () => {
    expect(
      classifyWebSignInProbe(origin, {
        status: 200,
        url: `${origin}/api/health`,
        body: { status: "ok" },
      }),
    ).toBe("signedIn");
  });

  it("is signed out on 401 and 403", () => {
    for (const status of [401, 403]) {
      expect(classifyWebSignInProbe(origin, { status, url: "", body: null })).toBe("signedOut");
    }
  });

  it("is signed out when the gateway redirects to the identity provider", () => {
    expect(
      classifyWebSignInProbe(origin, {
        status: 200,
        url: "https://login.idp.example.test/authorize",
        body: null,
      }),
    ).toBe("signedOut");
  });

  it("is signed out when the gateway answers with its own login page", () => {
    expect(
      classifyWebSignInProbe(origin, { status: 200, url: `${origin}/api/health`, body: null }),
    ).toBe("signedOut");
  });

  it("is unreachable on a server error", () => {
    expect(classifyWebSignInProbe(origin, { status: 502, url: "", body: null })).toBe(
      "unreachable",
    );
  });
});
