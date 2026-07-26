import { chromium } from "playwright";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { captureBrowserlessAssets } from "./browserless";

vi.mock("playwright", () => ({
  chromium: {
    connectOverCDP: vi.fn(),
  },
}));

const TOKEN = "browserless-test-token";
const ENDPOINT = "wss://production-ams.browserless.io/devtools/browser/test";

function mockLiveSession({
  pdf = Buffer.from("%PDF-test"),
  screenshot = Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
  screenshotError,
}: {
  pdf?: Buffer;
  screenshot?: Buffer;
  screenshotError?: Error;
} = {}) {
  const page = {
    emulateMedia: vi.fn().mockResolvedValue(undefined),
    evaluate: vi.fn().mockResolvedValue(undefined),
    pdf: vi.fn().mockResolvedValue(pdf),
    screenshot: screenshotError
      ? vi.fn().mockRejectedValue(screenshotError)
      : vi.fn().mockResolvedValue(screenshot),
  };
  const browser = {
    close: vi.fn().mockResolvedValue(undefined),
    contexts: () => [{ pages: () => [page] }],
  };
  vi.mocked(chromium.connectOverCDP).mockResolvedValue(browser as never);
  return { browser, page };
}

describe("captureBrowserlessAssets", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("captures a viewport JPEG and PDF from the same cleared session", async () => {
    const { browser, page } = mockLiveSession();

    const result = await captureBrowserlessAssets(
      ENDPOINT,
      TOKEN,
      new AbortController().signal,
      {
        capturePdf: true,
        captureScreenshot: true,
        fullPageScreenshot: false,
        maxScreenshotBytes: 1024,
        timeoutMs: 1000,
      },
    );

    expect(result.errors).toEqual([]);
    expect(result.screenshot?.subarray(0, 3)).toEqual(
      Buffer.from([0xff, 0xd8, 0xff]),
    );
    expect(result.pdf?.subarray(0, 5).toString()).toBe("%PDF-");
    expect(page.screenshot).toHaveBeenCalledWith({
      type: "jpeg",
      fullPage: false,
      quality: 80,
    });
    expect(browser.close).toHaveBeenCalledOnce();
  });

  it("keeps other assets when screenshot capture fails", async () => {
    const { page } = mockLiveSession({
      screenshotError: new Error(`capture failed ${TOKEN}`),
    });

    const result = await captureBrowserlessAssets(
      ENDPOINT,
      TOKEN,
      new AbortController().signal,
      {
        capturePdf: true,
        captureScreenshot: true,
        fullPageScreenshot: true,
        maxScreenshotBytes: 1024,
        timeoutMs: 1000,
      },
    );

    expect(result.screenshot).toBeUndefined();
    expect(result.pdf?.subarray(0, 5).toString()).toBe("%PDF-");
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).not.toContain(TOKEN);
    expect(page.pdf).toHaveBeenCalledOnce();
  });

  it("degrades an oversized screenshot to an asset error", async () => {
    mockLiveSession({
      screenshot: Buffer.concat([
        Buffer.from([0xff, 0xd8, 0xff]),
        Buffer.alloc(1024),
      ]),
    });

    const result = await captureBrowserlessAssets(
      ENDPOINT,
      TOKEN,
      new AbortController().signal,
      {
        capturePdf: false,
        captureScreenshot: true,
        fullPageScreenshot: false,
        maxScreenshotBytes: 100,
        timeoutMs: 1000,
      },
    );

    expect(result.screenshot).toBeUndefined();
    expect(result.errors[0]).toContain("larger than allowed");
  });
});
