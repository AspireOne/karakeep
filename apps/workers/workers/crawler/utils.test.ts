import { describe, expect, it } from "vitest";

import {
  allowBrowserlessFallbackForRun,
  normalizeContentType,
  redactUrlCredentials,
  shouldRetryCrawlResult,
  shouldRetryCrawlStatusCode,
} from "./utils";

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
