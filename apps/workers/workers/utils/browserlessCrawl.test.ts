// Covers the Browserless fallback attempt end to end, stubbing only its two
// real external boundaries: the Unblock HTTP endpoint and the CDP connection
// used to capture assets from the cleared session. Which crawls are *allowed*
// to reach the provider is decided by shouldAttemptBrowserlessFallback and
// covered in browserless.test.ts.
import { chromium } from "patchright";
import { beforeEach, describe, expect, it, vi } from "vitest";

const TARGET_URL = "https://example.com/article";
const WS_ENDPOINT = "wss://production.example/devtools/browser/test";
const UNBLOCKED_HTML = "<html><title>Unblocked article</title></html>";

// The token lives here because the config factory below is hoisted above the
// module's own top-level declarations.
const mocks = vi.hoisted(() => ({
  token: "browserless-orchestration-test-token",
  storePdf: false,
  storeScreenshot: false,
  validateUrl: vi.fn(),
}));

vi.mock("../../network", () => ({
  validateUrl: mocks.validateUrl,
}));

vi.mock("patchright", () => ({
  chromium: { connectOverCDP: vi.fn() },
}));

vi.mock("@karakeep/shared-server", () => ({
  setSpanAttributes: vi.fn(),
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
        browserlessToken: mocks.token,
        get storePdf() {
          return mocks.storePdf;
        },
        get storeScreenshot() {
          return mocks.storeScreenshot;
        },
      },
    },
  };
});

import { crawlPageWithBrowserless } from "./browserless";

function unblockResponse(
  overrides: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Response {
  return new Response(
    JSON.stringify({
      browserWSEndpoint: null,
      content: UNBLOCKED_HTML,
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
        "x-response-code": "200",
        "x-response-url": TARGET_URL,
        ...headers,
      },
    },
  );
}

function mockLiveSession(
  screenshot = Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
  pdf = Buffer.from("%PDF-test"),
) {
  const page = {
    emulateMedia: vi.fn().mockResolvedValue(undefined),
    evaluate: vi.fn().mockResolvedValue(undefined),
    pdf: vi.fn().mockResolvedValue(pdf),
    screenshot: vi.fn().mockResolvedValue(screenshot),
  };
  vi.mocked(chromium.connectOverCDP).mockResolvedValue({
    close: vi.fn().mockResolvedValue(undefined),
    contexts: () => [{ pages: () => [page] }],
  } as never);
  return page;
}

const log = {
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
};

function run(forceStorePdf = false) {
  return crawlPageWithBrowserless(
    TARGET_URL,
    forceStorePdf,
    new AbortController().signal,
    log,
  );
}

describe("crawlPageWithBrowserless", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.storePdf = false;
    mocks.storeScreenshot = false;
    mocks.validateUrl.mockImplementation(async (url: string) => ({
      ok: true,
      url: new URL(url),
    }));
    fetchMock = vi.fn().mockResolvedValue(unblockResponse());
    vi.stubGlobal("fetch", fetchMock);
  });

  it("returns the unblocked page and its final url", async () => {
    const result = await run();

    expect(result).toEqual({
      htmlContent: UNBLOCKED_HTML,
      pdf: undefined,
      screenshot: undefined,
      statusCode: 200,
      url: TARGET_URL,
    });
    // Nothing to capture, so no live session is paid for.
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      body: expect.stringContaining('"browserWSEndpoint":false'),
    });
  });

  it("never sends a target that is not publicly routable", async () => {
    mocks.validateUrl.mockResolvedValue({
      ok: false,
      reason: "private address",
    });

    expect(await run()).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps the local result when the provider fails", async () => {
    fetchMock.mockRejectedValue(new Error("provider unavailable"));

    expect(await run()).toBeUndefined();
  });

  it("keeps the local result when the provider returns another challenge", async () => {
    fetchMock.mockResolvedValue(
      unblockResponse({ content: "<title>Just a moment...</title>" }),
    );

    expect(await run()).toBeUndefined();
  });

  it("keeps the local result when the provider's target is still blocked", async () => {
    fetchMock.mockResolvedValue(
      unblockResponse({}, { "x-response-code": "403" }),
    );

    expect(await run()).toBeUndefined();
  });

  it("rejects a disallowed provider final url", async () => {
    fetchMock.mockResolvedValue(
      unblockResponse({}, { "x-response-url": "http://127.0.0.1/private" }),
    );
    mocks.validateUrl.mockImplementation(async (url: string) =>
      url.includes("127.0.0.1")
        ? { ok: false, reason: "private address" }
        : { ok: true, url: new URL(url) },
    );

    expect(await run()).toBeUndefined();
  });

  it("captures configured assets from the cleared live session", async () => {
    mocks.storeScreenshot = true;
    const page = mockLiveSession();
    fetchMock.mockResolvedValue(
      unblockResponse({ browserWSEndpoint: WS_ENDPOINT }),
    );

    const result = await run();

    expect(result?.screenshot).toEqual(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    expect(result?.pdf).toBeUndefined();
    expect(page.pdf).not.toHaveBeenCalled();
    // A live session is only requested when there is something to capture.
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      body: expect.stringContaining('"browserWSEndpoint":true'),
    });
    expect(vi.mocked(chromium.connectOverCDP).mock.calls[0]?.[0]).toContain(
      `token=${mocks.token}`,
    );
  });

  it("captures a pdf when the job forces one", async () => {
    mockLiveSession();
    fetchMock.mockResolvedValue(
      unblockResponse({ browserWSEndpoint: WS_ENDPOINT }),
    );

    const result = await run(true);

    expect(result?.pdf).toEqual(Buffer.from("%PDF-test"));
  });

  it("honors offline-copy capture exclusions without paying for a live session", async () => {
    mocks.storeScreenshot = true;
    mocks.storePdf = true;
    const result = await crawlPageWithBrowserless(
      TARGET_URL,
      true,
      new AbortController().signal,
      log,
      { skipScreenshot: true, skipPdf: true },
    );
    expect(result).toMatchObject({
      htmlContent: UNBLOCKED_HTML,
      screenshot: undefined,
      pdf: undefined,
    });
    expect(chromium.connectOverCDP).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      body: expect.stringContaining('"browserWSEndpoint":false'),
    });
  });

  it("keeps valid html when the provider withholds the live session", async () => {
    mocks.storeScreenshot = true;

    const result = await run();

    expect(result?.htmlContent).toBe(UNBLOCKED_HTML);
    expect(result?.screenshot).toBeUndefined();
    expect(chromium.connectOverCDP).not.toHaveBeenCalled();
  });

  it("keeps valid html when asset capture fails", async () => {
    mocks.storeScreenshot = true;
    vi.mocked(chromium.connectOverCDP).mockRejectedValue(
      new Error(`cannot connect ${mocks.token}`),
    );
    fetchMock.mockResolvedValue(
      unblockResponse({ browserWSEndpoint: WS_ENDPOINT }),
    );

    const result = await run();

    expect(result?.htmlContent).toBe(UNBLOCKED_HTML);
    expect(result?.screenshot).toBeUndefined();
    expect(log.warn).toHaveBeenCalled();
    expect(log.warn.mock.calls.flat().join(" ")).not.toContain(mocks.token);
  });
});
