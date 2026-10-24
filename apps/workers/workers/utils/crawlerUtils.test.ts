import { describe, expect, it } from "vitest";

import {
  allowBrowserlessFallbackForRun,
  normalizeBrowserUserAgent,
  normalizeContentType,
  redactUrlCredentials,
  shouldRetryCrawlResult,
  shouldRetryCrawlStatusCode,
} from "./crawlerUtils";

describe("normalizeBrowserUserAgent", () => {
  it("drops the headless marker and reduces the version", () => {
    expect(
      normalizeBrowserUserAgent(
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/154.0.8037.57 Safari/537.36",
      ),
    ).toBe(
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36",
    );
  });

  it("reduces the full version that headless-shell reports", () => {
    expect(
      normalizeBrowserUserAgent(
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.7922.47 Safari/537.36",
      ),
    ).toBe(
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36",
    );
  });

  it("keeps an already reduced user agent and its platform unchanged", () => {
    const ua =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36";
    expect(normalizeBrowserUserAgent(ua)).toBe(ua);
  });
});

describe("allowBrowserlessFallbackForRun", () => {
  it("allows only the first queue run to spend Browserless units", () => {
    expect(allowBrowserlessFallbackForRun(0)).toBe(true);
    expect(allowBrowserlessFallbackForRun(1)).toBe(false);
    expect(allowBrowserlessFallbackForRun(2)).toBe(false);
  });
});

describe("crawler utilities", () => {
  it("normalizes content types", () => {
    expect(normalizeContentType("Text/HTML; charset=utf-8")).toBe("text/html");
    expect(normalizeContentType(null)).toBeNull();
  });

  it("identifies retryable statuses", () => {
    expect(shouldRetryCrawlStatusCode(403)).toBe(true);
    expect(shouldRetryCrawlStatusCode(429)).toBe(true);
    expect(shouldRetryCrawlStatusCode(503)).toBe(true);
    expect(shouldRetryCrawlStatusCode(404)).toBe(false);
  });

  it("retries an HTTP 200 Cloudflare challenge without changing its status", () => {
    expect(shouldRetryCrawlResult(200, true)).toBe(true);
    expect(shouldRetryCrawlResult(200, false)).toBe(false);
  });

  it("redacts URL credentials", () => {
    expect(
      redactUrlCredentials("https://user:pass@example.com/?token=secret"),
    ).not.toContain("secret");
  });
});
