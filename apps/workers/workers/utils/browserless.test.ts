import { describe, expect, it, vi } from "vitest";

import {
  isCloudflareChallenge,
  requestBrowserlessUnblock,
  sanitizeBrowserlessError,
  shouldAttemptBrowserlessFallback,
} from "./browserless";

const TOKEN = "browserless-test-token";
const TARGET_URL = "https://example.com/article";

function browserlessResponse(
  overrides: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Response {
  return new Response(
    JSON.stringify({
      browserWSEndpoint: null,
      content: "<!doctype html><html><title>Article</title></html>",
      cookies: null,
      screenshot: null,
      solved: true,
      ttl: 0,
      ...overrides,
    }),
    {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "X-Response-Code": "200",
        "X-Response-URL": TARGET_URL,
        ...headers,
      },
    },
  );
}

function requestOptions() {
  return {
    apiUrl: "https://production-ams.browserless.io",
    token: TOKEN,
    keepBrowserSession: false,
  };
}

describe("isCloudflareChallenge", () => {
  it("detects the definitive cf-mitigated response header", () => {
    expect(
      isCloudflareChallenge({
        htmlContent: "<html></html>",
        responseHeaders: { "Cf-Mitigated": "challenge" },
      }),
    ).toBe(true);
  });

  it("detects Cloudflare interstitial markup on small pages", () => {
    expect(
      isCloudflareChallenge({
        htmlContent: "<html><script>window._cf_chl_opt = {};</script></html>",
        responseHeaders: {},
      }),
    ).toBe(true);
  });

  it("does not treat an ordinary forbidden page as Cloudflare", () => {
    expect(
      isCloudflareChallenge({
        htmlContent:
          "<html><title>Forbidden</title><p>Access denied</p></html>",
        responseHeaders: { server: "cloudflare" },
      }),
    ).toBe(false);
  });

  it("ignores marker text inside a large real document", () => {
    expect(
      isCloudflareChallenge({
        htmlContent:
          "<html><p>cf_chl_opt</p>" + "ordinary article ".repeat(10_000),
        responseHeaders: {},
      }),
    ).toBe(false);
  });
});

describe("requestBrowserlessUnblock", () => {
  it("constructs a bandwidth-conscious direct request", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => browserlessResponse());

    const result = await requestBrowserlessUnblock(
      TARGET_URL,
      requestOptions(),
      new AbortController().signal,
      fetchMock as typeof fetch,
    );

    const [requestUrl, init] = fetchMock.mock.calls[0]!;
    const endpoint = new URL(requestUrl.toString());
    const body = JSON.parse(String(init?.body));
    expect(endpoint.origin).toBe("https://production-ams.browserless.io");
    expect(endpoint.pathname).toBe("/unblock");
    expect(endpoint.searchParams.get("token")).toBe(TOKEN);
    expect(endpoint.searchParams.get("blockAds")).toBe("true");
    expect(endpoint.searchParams.has("proxy")).toBe(false);
    expect(body).toMatchObject({
      url: TARGET_URL,
      content: true,
      cookies: false,
      screenshot: false,
      browserWSEndpoint: false,
      waitForTimeout: 1000,
    });
    expect(body).not.toHaveProperty("rejectResourceTypes");
    expect(result).toMatchObject({
      content: expect.stringContaining("Article"),
      finalUrl: TARGET_URL,
      statusCode: 200,
      solved: true,
    });
  });

  it("adds residential routing only when configured", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => browserlessResponse());

    await requestBrowserlessUnblock(
      TARGET_URL,
      { ...requestOptions(), proxy: "residential" },
      new AbortController().signal,
      fetchMock as typeof fetch,
    );

    const endpoint = new URL(fetchMock.mock.calls[0]![0].toString());
    expect(endpoint.searchParams.get("proxy")).toBe("residential");
  });

  it("requests a cleared live session with a 15-second TTL for asset capture", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => browserlessResponse());

    await requestBrowserlessUnblock(
      TARGET_URL,
      { ...requestOptions(), keepBrowserSession: true },
      new AbortController().signal,
      fetchMock as typeof fetch,
    );

    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body));
    expect(body).toMatchObject({
      browserWSEndpoint: true,
      screenshot: false,
      ttl: 15_000,
    });
  });

  it("rejects malformed provider responses", async () => {
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ content: "<html></html>" }), {
          headers: { "Content-Type": "application/json" },
        }),
    );

    await expect(
      requestBrowserlessUnblock(
        TARGET_URL,
        requestOptions(),
        new AbortController().signal,
        fetchMock as typeof fetch,
      ),
    ).rejects.toThrow("invalid response");
  });

  it("handles aborts without leaking the token", async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn<typeof fetch>(
      async (_url, init) =>
        await new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new Error(`aborted ${TOKEN}`)),
            { once: true },
          );
        }),
    );
    const request = requestBrowserlessUnblock(
      TARGET_URL,
      requestOptions(),
      controller.signal,
      fetchMock as typeof fetch,
    );
    controller.abort();

    await expect(request).rejects.not.toThrow(TOKEN);
  });
});

describe("shouldAttemptBrowserlessFallback", () => {
  const base = {
    allowFallback: true,
    browserCrawlingEnabled: true,
    cloudflareChallengeHint: true,
    primaryChallengeDetected: false,
    primaryFailedOrRetryable: true,
    tokenConfigured: true,
  };

  it("ignores a probe-only challenge when the browser crawl succeeded", () => {
    expect(
      shouldAttemptBrowserlessFallback({
        ...base,
        primaryFailedOrRetryable: false,
      }),
    ).toBe(false);
  });

  it("uses the probe hint when the primary crawl failed", () => {
    expect(shouldAttemptBrowserlessFallback(base)).toBe(true);
  });

  it("uses a challenge detected in the primary result", () => {
    expect(
      shouldAttemptBrowserlessFallback({
        ...base,
        cloudflareChallengeHint: false,
        primaryChallengeDetected: true,
        primaryFailedOrRetryable: false,
      }),
    ).toBe(true);
  });

  it("respects a disabled browser-crawling entitlement", () => {
    expect(
      shouldAttemptBrowserlessFallback({
        ...base,
        browserCrawlingEnabled: false,
      }),
    ).toBe(false);
  });

  it("makes no paid attempt on later queue runs", () => {
    expect(
      shouldAttemptBrowserlessFallback({
        ...base,
        primaryChallengeDetected: true,
        allowFallback: false,
      }),
    ).toBe(false);
  });

  it("makes no attempt without a configured token", () => {
    expect(
      shouldAttemptBrowserlessFallback({
        ...base,
        primaryChallengeDetected: true,
        tokenConfigured: false,
      }),
    ).toBe(false);
  });
});

describe("sanitizeBrowserlessError", () => {
  it("redacts tokens and authenticated WebSocket URLs", () => {
    const sanitized = sanitizeBrowserlessError(
      new Error(
        `failed ${TOKEN} wss://production.example/p/secret/devtools?token=${TOKEN}`,
      ),
      TOKEN,
    );
    expect(sanitized).not.toContain(TOKEN);
    expect(sanitized).not.toContain("/p/secret/");
  });
});
