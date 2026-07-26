import { beforeEach, describe, expect, it, vi } from "vitest";

const TARGET_URL = "https://example.com/article";

const mocks = vi.hoisted(() => ({
  browser: undefined as unknown,
  captureBrowserlessAssets: vi.fn(),
  fetchWithProxy: vi.fn(),
  requestBrowserlessUnblock: vi.fn(),
  storeScreenshot: false,
  token: "browserless-orchestration-test-token",
  validateUrl: vi.fn(),
}));

vi.mock("network", () => ({
  fetchWithProxy: mocks.fetchWithProxy,
  getBookmarkDomain: (url: string) => new URL(url).hostname,
  matchesNoProxy: () => false,
  validateUrl: mocks.validateUrl,
}));

vi.mock("@karakeep/db", () => ({
  db: { query: { users: { findFirst: vi.fn() } } },
}));

vi.mock("@karakeep/shared-server", () => ({
  getTracer: () => ({}),
  setSpanAttributes: vi.fn(),
  withSpan: async (
    _tracer: unknown,
    _name: string,
    _options: unknown,
    callback: () => Promise<unknown>,
  ) => await callback(),
}));

vi.mock("@karakeep/shared/config", async () => {
  const actual = await vi.importActual<
    typeof import("@karakeep/shared/config")
  >("@karakeep/shared/config");
  return {
    default: {
      ...actual.default,
      crawler: {
        ...actual.default.crawler,
        browserConnectOnDemand: false,
        browserlessToken: mocks.token,
        storePdf: false,
        get storeScreenshot() {
          return mocks.storeScreenshot;
        },
      },
    },
  };
});

vi.mock("@karakeep/shared/logger", () => ({
  default: {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  },
}));

vi.mock("./browser", () => ({
  CONTEXT_CLOSE_TIMEOUT_MS: 1_000,
  PAGE_CLOSE_TIMEOUT_MS: 1_000,
  getGlobalBlocker: () => undefined,
  getGlobalBrowser: () => mocks.browser,
  getGlobalCookies: () => [],
  getPlaywrightProxyConfig: () => undefined,
  startBrowserInstance: () => undefined,
  trackContext: vi.fn(),
  untrackContext: vi.fn(),
}));

vi.mock("./browserless", async () => {
  const actual =
    await vi.importActual<typeof import("./browserless")>("./browserless");
  return {
    ...actual,
    captureBrowserlessAssets: mocks.captureBrowserlessAssets,
    requestBrowserlessUnblock: mocks.requestBrowserlessUnblock,
  };
});

import { crawlPage } from "./crawlPage";

function response(
  htmlContent: string,
  {
    headers = {},
    status = 200,
  }: { headers?: Record<string, string>; status?: number } = {},
): Response {
  const result = new Response(htmlContent, { headers, status });
  Object.defineProperty(result, "url", { value: TARGET_URL });
  return result;
}

function browserlessSuccess(overrides: Record<string, unknown> = {}) {
  return {
    browserWSEndpoint: undefined,
    content: "<html><title>Unblocked article</title></html>",
    finalUrl: TARGET_URL,
    solved: true,
    statusCode: 200,
    ...overrides,
  };
}

function browserNavigationResponse(
  page: { mainFrame: () => unknown },
  status: number,
  headers: Record<string, string>,
) {
  return {
    headers: () => headers,
    request: () => ({
      frame: () => page.mainFrame(),
      isNavigationRequest: () => true,
    }),
    status: () => status,
  };
}

async function runCrawl({
  allowBrowserlessFallback = true,
  browserCrawlingEnabled = true,
  cloudflareChallengeHint = false,
}: {
  allowBrowserlessFallback?: boolean;
  browserCrawlingEnabled?: boolean;
  cloudflareChallengeHint?: boolean;
} = {}) {
  return await crawlPage(
    "job-id",
    TARGET_URL,
    "user-id",
    false,
    new AbortController().signal,
    { httpProxy: undefined, httpsProxy: undefined, noProxy: undefined },
    browserCrawlingEnabled,
    allowBrowserlessFallback,
    cloudflareChallengeHint,
  );
}

describe("crawlPage Browserless orchestration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.browser = undefined;
    mocks.storeScreenshot = false;
    mocks.validateUrl.mockImplementation(async (url: string) => ({
      ok: true,
      url: new URL(url),
    }));
    mocks.requestBrowserlessUnblock.mockResolvedValue(browserlessSuccess());
    mocks.captureBrowserlessAssets.mockResolvedValue({
      errors: [],
      pdf: undefined,
      screenshot: undefined,
    });
  });

  it("never sends a browser-disabled user's challenged page to Browserless", async () => {
    mocks.fetchWithProxy.mockResolvedValue(
      response("<title>Just a moment...</title>", {
        headers: { "cf-mitigated": "challenge" },
      }),
    );

    const result = await runCrawl({ browserCrawlingEnabled: false });

    expect(result.source).toBe("http");
    expect(result.cloudflareChallenge).toBe(true);
    expect(mocks.requestBrowserlessUnblock).not.toHaveBeenCalled();
  });

  it("keeps a clean primary result despite a challenged preflight probe", async () => {
    mocks.fetchWithProxy.mockResolvedValue(
      response("<html><title>Clean article</title></html>"),
    );

    const result = await runCrawl({ cloudflareChallengeHint: true });

    expect(result.source).toBe("http");
    expect(result.cloudflareChallenge).toBe(false);
    expect(mocks.requestBrowserlessUnblock).not.toHaveBeenCalled();
  });

  it("uses the latest main-frame response when a local challenge self-clears", async () => {
    const listeners = new Map<string, (value: unknown) => void>();
    const mainFrame = {};
    const page = {
      close: vi.fn(async () => undefined),
      content: vi.fn(
        async () => "<html><title>Locally unblocked article</title></html>",
      ),
      goto: vi.fn(async () => {
        const initialResponse = browserNavigationResponse(page, 403, {
          "cf-mitigated": "challenge",
        });
        listeners.get("response")?.(initialResponse);
        return initialResponse;
      }),
      mainFrame: () => mainFrame,
      on: vi.fn((event: string, listener: (value: unknown) => void) => {
        listeners.set(event, listener);
      }),
      route: vi.fn(async () => undefined),
      url: () => TARGET_URL,
      waitForLoadState: vi.fn(async () => {
        listeners.get("response")?.(
          browserNavigationResponse(page, 200, {
            "content-type": "text/html",
          }),
        );
      }),
    };
    const cdpSession = {
      detach: vi.fn(async () => undefined),
      on: vi.fn(),
      send: vi.fn(async () => undefined),
    };
    const context = {
      addCookies: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      newCDPSession: vi.fn(async () => cdpSession),
      newPage: vi.fn(async () => page),
    };
    mocks.browser = {
      newContext: vi.fn(async () => context),
    };

    const result = await runCrawl();

    expect(result.source).toBe("browser");
    expect(result.statusCode).toBe(200);
    expect(result.cloudflareChallenge).toBe(false);
    expect(result.responseHeaders).toEqual({ "content-type": "text/html" });
    expect(mocks.requestBrowserlessUnblock).not.toHaveBeenCalled();
  });

  it("uses a definitive probe hint when the primary result is retryable", async () => {
    mocks.fetchWithProxy.mockResolvedValue(
      response("<html><title>Forbidden</title></html>", { status: 403 }),
    );

    const result = await runCrawl({ cloudflareChallengeHint: true });

    expect(result.source).toBe("browserless");
    expect(mocks.requestBrowserlessUnblock).toHaveBeenCalledTimes(1);
  });

  it("captures configured screenshots from the cleared live session", async () => {
    const screenshot = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    mocks.storeScreenshot = true;
    mocks.fetchWithProxy.mockResolvedValue(
      response("<title>Just a moment...</title>", {
        headers: { "cf-mitigated": "challenge" },
      }),
    );
    mocks.requestBrowserlessUnblock.mockResolvedValue(
      browserlessSuccess({
        browserWSEndpoint: "wss://production.example/devtools/browser/test",
      }),
    );
    mocks.captureBrowserlessAssets.mockResolvedValue({
      errors: [],
      pdf: undefined,
      screenshot,
    });

    const result = await runCrawl();

    expect(result.screenshot).toEqual(screenshot);
    expect(mocks.requestBrowserlessUnblock).toHaveBeenCalledWith(
      TARGET_URL,
      expect.objectContaining({ keepBrowserSession: true }),
      expect.any(AbortSignal),
    );
    expect(mocks.captureBrowserlessAssets).toHaveBeenCalledWith(
      expect.any(String),
      mocks.token,
      expect.any(AbortSignal),
      expect.objectContaining({
        capturePdf: false,
        captureScreenshot: true,
        fullPageScreenshot: false,
      }),
    );
  });

  it("preserves an HTTP 200 challenge when the provider fails", async () => {
    mocks.fetchWithProxy.mockResolvedValue(
      response("<title>Just a moment...</title>", {
        headers: { "cf-mitigated": "challenge" },
      }),
    );
    mocks.requestBrowserlessUnblock.mockRejectedValue(
      new Error("provider unavailable"),
    );

    const result = await runCrawl();

    expect(result.statusCode).toBe(200);
    expect(result.cloudflareChallenge).toBe(true);
    expect(result.source).toBe("http");
    expect(mocks.requestBrowserlessUnblock).toHaveBeenCalledTimes(1);
  });

  it("rejects a disallowed provider final URL and keeps the primary result", async () => {
    mocks.fetchWithProxy.mockResolvedValue(
      response("<title>Just a moment...</title>", {
        headers: { "cf-mitigated": "challenge" },
      }),
    );
    mocks.requestBrowserlessUnblock.mockResolvedValue(
      browserlessSuccess({ finalUrl: "http://127.0.0.1/private" }),
    );
    mocks.validateUrl.mockImplementation(async (url: string) =>
      url.includes("127.0.0.1")
        ? { ok: false, reason: "private address" }
        : { ok: true, url: new URL(url) },
    );

    const result = await runCrawl();

    expect(result.source).toBe("http");
    expect(result.cloudflareChallenge).toBe(true);
    expect(mocks.requestBrowserlessUnblock).toHaveBeenCalledTimes(1);
  });

  it("makes no paid call on later queue attempts", async () => {
    mocks.fetchWithProxy.mockResolvedValue(
      response("<title>Just a moment...</title>", {
        headers: { "cf-mitigated": "challenge" },
      }),
    );

    const result = await runCrawl({ allowBrowserlessFallback: false });

    expect(result.cloudflareChallenge).toBe(true);
    expect(mocks.requestBrowserlessUnblock).not.toHaveBeenCalled();
  });
});
