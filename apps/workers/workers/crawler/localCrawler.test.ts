import { Response as FetchResponse } from "node-fetch";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../network", () => ({
  fetchWithProxy: vi.fn(),
  validateUrl: vi.fn(async (url: string) => ({ ok: true, url: new URL(url) })),
}));
vi.mock("../utils/browser", () => ({ getGlobalBrowser: () => undefined }));
vi.mock("../utils/html/parseSubprocess", () => ({
  runParseSubprocess: vi.fn(),
}));
vi.mock("@karakeep/shared/config", async (importOriginal) => {
  const { default: config } =
    await importOriginal<typeof import("@karakeep/shared/config")>();
  return {
    default: {
      ...config,
      crawler: {
        ...config.crawler,
        browserlessToken: "test-token",
        browserConnectOnDemand: false,
        storeScreenshot: false,
        storePdf: false,
      },
    },
  };
});

import type { CrawlContext } from "./common";
import { fetchWithProxy } from "../../network";
import { runParseSubprocess } from "../utils/html/parseSubprocess";
import { localCrawler } from "./localCrawler";

const url = "https://example.com/article";
const challenge = "<title>Just a moment...</title>";
const article = "<title>Article</title><p>Readable content</p>";
const ctx: CrawlContext = {
  jobId: "job:0",
  bookmarkId: "bookmark",
  userId: "user",
  url,
  abortSignal: new AbortController().signal,
  runProxy: { httpProxy: undefined, httpsProxy: undefined, noProxy: undefined },
  browserCrawlingEnabled: true,
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
};
const opts = { forceStorePdf: false, skipParseOnRetryableStatus: true };

describe("Browserless through the local crawler", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetchWithProxy).mockResolvedValue(
      new FetchResponse(challenge, {
        status: 200,
        headers: { "cf-mitigated": "challenge", "content-type": "text/html" },
      }),
    );
    vi.mocked(runParseSubprocess).mockResolvedValue({
      metadata: { title: "Article" },
      readableContent: { content: "<p>Readable content</p>" },
      readerViewAssessment: null,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            content: article,
            solved: true,
            browserWSEndpoint: null,
            cookies: null,
            screenshot: null,
            ttl: 0,
          }),
          { headers: { "x-response-code": "200", "x-response-url": url } },
        ),
      ),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it("keeps a 200 challenge hint without treating its metadata as a clean fallback", async () => {
    vi.mocked(fetchWithProxy).mockResolvedValueOnce(
      new FetchResponse("<title>Example</title>", {
        status: 200,
        headers: { "cf-mitigated": "challenge", "content-type": "text/html" },
      }),
    );
    const probe = await localCrawler.getContentTypeAndMetadata(ctx);
    expect(probe.cloudflareChallenge).toBe(true);
    await expect(probe.metadata).resolves.toBeNull();
    expect(runParseSubprocess).not.toHaveBeenCalled();
  });

  it("parses the unblocked page through the normal fetch-and-parse path", async () => {
    const result = await localCrawler.fetchPage(ctx, opts);
    expect(result).toMatchObject({
      htmlContent: article,
      source: "browserless",
      cloudflareChallenge: false,
    });
    await expect(result.parsed).resolves.toMatchObject({
      metadata: { title: "Article" },
    });
    expect(runParseSubprocess).toHaveBeenCalledWith(
      article,
      url,
      ctx.jobId,
      ctx.abortSignal,
      ctx.runProxy,
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps a 200 challenge retryable without paying again on a retry run", async () => {
    const result = await localCrawler.fetchPage(ctx, {
      ...opts,
      allowBrowserlessFallback: false,
    });
    expect(result).toMatchObject({
      htmlContent: challenge,
      statusCode: 200,
      source: "http",
      cloudflareChallenge: true,
    });
    await expect(result.parsed).resolves.toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    expect(runParseSubprocess).not.toHaveBeenCalled();
  });

  it("keeps the original challenge when the provider is unavailable", async () => {
    vi.mocked(fetch).mockRejectedValue(new Error("provider unavailable"));
    const result = await localCrawler.fetchPage(ctx, opts);
    expect(result).toMatchObject({
      htmlContent: challenge,
      cloudflareChallenge: true,
    });
    await expect(result.parsed).resolves.toBeNull();
  });

  it("never sends a URL to Browserless when browser crawling is disabled", async () => {
    await localCrawler.fetchPage(
      { ...ctx, browserCrawlingEnabled: false },
      opts,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps a clean primary page even when the probe saw a challenge", async () => {
    vi.mocked(fetchWithProxy).mockResolvedValue(
      new FetchResponse(article, { status: 200 }),
    );
    const result = await localCrawler.fetchPage(ctx, {
      ...opts,
      cloudflareChallengeHint: true,
    });
    expect(result).toMatchObject({
      htmlContent: article,
      source: "http",
      cloudflareChallenge: false,
    });
    expect(fetch).not.toHaveBeenCalled();
  });
});
