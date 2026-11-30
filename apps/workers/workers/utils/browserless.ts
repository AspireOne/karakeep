// The Browserless Cloud "Unblock" fallback: a single metered attempt at a page
// the local crawler could not get past, used only for high-confidence
// Cloudflare challenges (see isCloudflareChallenge) so ordinary 403/429/5xx
// responses never spend units.
import { validateUrl } from "../../network";
// patchright is the Playwright fork the rest of the crawler drives Chrome with.
import { chromium } from "patchright";
import { abortRace, raceWith, timeoutRace } from "../../utils";
import { z } from "zod";

import { setSpanAttributes } from "@karakeep/shared-server";
import serverConfig from "@karakeep/shared/config";

import { shouldRetryCrawlStatusCode, truncateUrl } from "./crawlerUtils";
import { isLikelyChallengePage } from "./html/interstitials";

const UNBLOCK_TIMEOUT_MS = 45_000;
const UNBLOCK_NAVIGATION_TIMEOUT_MS = 30_000;
const UNBLOCK_WAIT_MS = 1_000;
const LIVE_SESSION_TTL_MS = 15_000;
const CLOUDFLARE_INTERSTITIAL_MAX_BYTES = 100_000;

// Deliberately narrower than metadataResolver's CHALLENGE_PAGE_BODY_MARKERS:
// Browserless units are metered and its Unblock endpoint targets Cloudflare, so
// only Cloudflare's own interstitials are worth paying for. The <title> forms
// are matched here because this runs on raw html, with no parsed title.
const CLOUDFLARE_INTERSTITIAL_MARKERS = [
  "cf_chl_opt",
  "cf-browser-verification",
  "cf-challenge-running",
  "checking your browser before accessing",
  "enable javascript and cookies to continue",
  "<title>just a moment...</title>",
  "attention required! | cloudflare",
];

const unblockResponseSchema = z.object({
  browserWSEndpoint: z.string().nullable(),
  content: z.string().min(1),
  cookies: z.array(z.unknown()).nullable(),
  screenshot: z.string().nullable(),
  solved: z.boolean(),
  ttl: z.number(),
});

export type BrowserlessProxy = "datacenter" | "residential";

export interface BrowserlessRequestOptions {
  apiUrl: string;
  token: string;
  proxy?: BrowserlessProxy;
  keepBrowserSession: boolean;
}

export interface BrowserlessUnblockResult {
  browserWSEndpoint: string | undefined;
  content: string;
  finalUrl: string | undefined;
  solved: boolean;
  statusCode: number | undefined;
}

export interface BrowserlessAssetCaptureOptions {
  capturePdf: boolean;
  captureScreenshot: boolean;
  fullPageScreenshot: boolean;
  maxScreenshotBytes: number;
  timeoutMs: number;
}

export interface BrowserlessAssetCaptureResult {
  errors: string[];
  pdf: Buffer | undefined;
  screenshot: Buffer | undefined;
}

/**
 * Whether a crawl has earned the one metered Browserless attempt it may get.
 *
 * A challenge the preflight probe saw is only a hint — the probe runs no JS, so
 * Cloudflare challenges it indiscriminately. It counts only when the render
 * also came back failed or blocked; a clean local render always wins. A user
 * with browser crawling disabled never has their urls sent to the provider.
 */
export function shouldAttemptBrowserlessFallback({
  allowFallback,
  browserCrawlingEnabled,
  cloudflareChallengeHint,
  primaryChallengeDetected,
  primaryFailedOrRetryable,
  tokenConfigured,
}: {
  allowFallback: boolean;
  browserCrawlingEnabled: boolean;
  cloudflareChallengeHint: boolean;
  primaryChallengeDetected: boolean;
  primaryFailedOrRetryable: boolean;
  tokenConfigured: boolean;
}): boolean {
  const challengeDetected =
    primaryChallengeDetected ||
    (cloudflareChallengeHint && primaryFailedOrRetryable);
  return (
    browserCrawlingEnabled &&
    allowFallback &&
    tokenConfigured &&
    challengeDetected
  );
}

export function isCloudflareChallenge({
  htmlContent,
  responseHeaders,
}: {
  htmlContent: string;
  responseHeaders: Record<string, string>;
}): boolean {
  const cfMitigated = Object.entries(responseHeaders).find(
    ([name]) => name.toLowerCase() === "cf-mitigated",
  )?.[1];
  if (cfMitigated?.toLowerCase() === "challenge") {
    return true;
  }

  if (htmlContent.length > CLOUDFLARE_INTERSTITIAL_MAX_BYTES) {
    return false;
  }
  const lowered = htmlContent.toLowerCase();
  return CLOUDFLARE_INTERSTITIAL_MARKERS.some((marker) =>
    lowered.includes(marker),
  );
}

export function sanitizeBrowserlessError(
  error: unknown,
  token: string,
): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replaceAll(token, "REDACTED")
    .replace(/wss?:\/\/[^\s"'<>]+/gi, "REDACTED_BROWSERLESS_WEBSOCKET")
    .replace(/([?&]token=)[^&\s"'<>]+/gi, "$1REDACTED");
}

function buildUnblockUrl({
  apiUrl,
  token,
  proxy,
}: Pick<BrowserlessRequestOptions, "apiUrl" | "proxy" | "token">): URL {
  const endpoint = new URL("/unblock", apiUrl);
  endpoint.searchParams.set("token", token);
  endpoint.searchParams.set("timeout", UNBLOCK_TIMEOUT_MS.toString());
  endpoint.searchParams.set("blockAds", "true");
  if (proxy) {
    endpoint.searchParams.set("proxy", proxy);
  }
  return endpoint;
}

function validateScreenshot(
  screenshot: Buffer,
  maxScreenshotBytes: number,
): Buffer {
  if (
    screenshot.byteLength < 3 ||
    screenshot[0] !== 0xff ||
    screenshot[1] !== 0xd8 ||
    screenshot[2] !== 0xff
  ) {
    throw new Error("Browserless captured a screenshot that is not JPEG");
  }
  if (screenshot.byteLength > maxScreenshotBytes) {
    throw new Error("Browserless captured a screenshot larger than allowed");
  }
  return screenshot;
}

export async function requestBrowserlessUnblock(
  url: string,
  options: BrowserlessRequestOptions,
  abortSignal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<BrowserlessUnblockResult> {
  const endpoint = buildUnblockUrl(options);
  let response: Response;
  try {
    response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url,
        content: true,
        cookies: false,
        screenshot: false,
        browserWSEndpoint: options.keepBrowserSession,
        ...(options.keepBrowserSession ? { ttl: LIVE_SESSION_TTL_MS } : {}),
        gotoOptions: {
          waitUntil: "domcontentloaded",
          timeout: UNBLOCK_NAVIGATION_TIMEOUT_MS,
        },
        waitForTimeout: UNBLOCK_WAIT_MS,
      }),
      signal: AbortSignal.any([
        abortSignal,
        AbortSignal.timeout(UNBLOCK_TIMEOUT_MS),
      ]),
    });
  } catch (error) {
    throw new Error(
      `Browserless request failed: ${sanitizeBrowserlessError(error, options.token)}`,
    );
  }

  if (!response.ok) {
    throw new Error(`Browserless request failed with HTTP ${response.status}`);
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error("Browserless returned invalid JSON");
  }
  const parsed = unblockResponseSchema.safeParse(payload);
  if (!parsed.success) {
    throw new Error("Browserless returned an invalid response");
  }

  const statusHeader = response.headers.get("x-response-code");
  const statusCode =
    statusHeader && /^\d{3}$/.test(statusHeader)
      ? Number.parseInt(statusHeader, 10)
      : undefined;

  return {
    browserWSEndpoint: parsed.data.browserWSEndpoint ?? undefined,
    content: parsed.data.content,
    finalUrl: response.headers.get("x-response-url") ?? undefined,
    solved: parsed.data.solved,
    statusCode,
  };
}

function authenticatedWebSocketUrl(endpoint: string, token: string): string {
  const url = new URL(endpoint);
  url.searchParams.set("token", token);
  return url.toString();
}

export async function captureBrowserlessAssets(
  browserWSEndpoint: string,
  token: string,
  abortSignal: AbortSignal,
  options: BrowserlessAssetCaptureOptions,
): Promise<BrowserlessAssetCaptureResult> {
  try {
    const browser = await chromium.connectOverCDP(
      authenticatedWebSocketUrl(browserWSEndpoint, token),
      { timeout: 5_000 },
    );
    try {
      const page = browser.contexts()[0]?.pages()[0];
      if (!page) {
        throw new Error("Browserless live session did not contain a page");
      }
      await page.evaluate(() => window.stop()).catch(() => undefined);
      await page.emulateMedia({ media: "screen" }).catch(() => undefined);

      const errors: string[] = [];
      const captureOptionalAsset = async (
        kind: "PDF" | "screenshot",
        capture: () => Promise<Buffer>,
      ): Promise<Buffer | undefined> => {
        try {
          return await raceWith<Buffer>(
            capture(),
            timeoutRace<Buffer>(options.timeoutMs, () => {
              throw new Error(`Browserless ${kind} capture timed out`);
            }),
            abortRace(abortSignal),
          );
        } catch (error) {
          abortSignal.throwIfAborted();
          errors.push(`${kind}: ${sanitizeBrowserlessError(error, token)}`);
          return undefined;
        }
      };

      const [screenshot, pdf] = await Promise.all([
        options.captureScreenshot
          ? captureOptionalAsset("screenshot", async () =>
              validateScreenshot(
                await page.screenshot({
                  type: "jpeg",
                  fullPage: options.fullPageScreenshot,
                  quality: 80,
                }),
                options.maxScreenshotBytes,
              ),
            )
          : undefined,
        options.capturePdf
          ? captureOptionalAsset("PDF", () =>
              page.pdf({ format: "A4", printBackground: true }),
            )
          : undefined,
      ]);
      return { errors, pdf, screenshot };
    } finally {
      await raceWith<void>(
        browser.close(),
        timeoutRace<void>(2_000, () => undefined),
      ).catch(() => undefined);
    }
  } catch (error) {
    throw new Error(
      `Browserless asset capture failed: ${sanitizeBrowserlessError(error, token)}`,
    );
  }
}

export interface BrowserlessCrawlResult {
  htmlContent: string;
  screenshot: Buffer | undefined;
  pdf: Buffer | undefined;
  statusCode: number;
  url: string;
}

type BrowserlessCrawlLogger = Record<
  "info" | "warn" | "error",
  (message: string) => void
>;

/**
 * Makes the single Browserless Unblock attempt the fallback is allowed, and —
 * when screenshots or PDFs are enabled — captures those assets from the same
 * cleared browser session.
 *
 * Returns undefined whenever the provider fails to deliver a usable page, so
 * the caller can keep whatever the local crawl managed; a failed fallback must
 * never make the crawl worse. Asset-capture failures degrade to a missing
 * asset rather than discarding valid rendered html. Only aborts propagate.
 */
export async function crawlPageWithBrowserless(
  url: string,
  forceStorePdf: boolean,
  abortSignal: AbortSignal,
  log: BrowserlessCrawlLogger,
  {
    skipScreenshot = false,
    skipPdf = false,
  }: { skipScreenshot?: boolean; skipPdf?: boolean } = {},
): Promise<BrowserlessCrawlResult | undefined> {
  const token = serverConfig.crawler.browserlessToken;
  if (!token) {
    return undefined;
  }

  // The provider is a third party, so the internal-hostname allow list that
  // applies to our own egress must not apply to what we hand it.
  const publicTarget = await validateUrl(url, false, false);
  if (!publicTarget.ok) {
    log.warn(
      `Cloudflare challenge detected, but the target cannot be sent to Browserless: ${publicTarget.reason}`,
    );
    return undefined;
  }

  log.info(
    `Cloudflare challenge detected. Trying the Browserless unblock fallback once.`,
  );

  try {
    const capturePdf =
      !skipPdf && (serverConfig.crawler.storePdf || forceStorePdf);
    const captureScreenshot =
      !skipScreenshot && serverConfig.crawler.storeScreenshot;
    const captureAssets = capturePdf || captureScreenshot;
    const unblocked = await requestBrowserlessUnblock(
      publicTarget.url.toString(),
      {
        apiUrl: serverConfig.crawler.browserlessApiUrl,
        token,
        proxy: serverConfig.crawler.browserlessProxy,
        keepBrowserSession: captureAssets,
      },
      abortSignal,
    );
    abortSignal.throwIfAborted();

    if (unblocked.statusCode === undefined) {
      throw new Error("Browserless did not report the target status code");
    }
    if (!unblocked.finalUrl) {
      throw new Error("Browserless did not report the final target URL");
    }
    if (shouldRetryCrawlStatusCode(unblocked.statusCode)) {
      throw new Error(
        `Browserless target returned status ${unblocked.statusCode}`,
      );
    }
    if (
      isCloudflareChallenge({
        htmlContent: unblocked.content,
        responseHeaders: {},
      }) ||
      isLikelyChallengePage({ htmlContent: unblocked.content })
    ) {
      throw new Error("Browserless returned another challenge page");
    }

    const finalTarget = await validateUrl(unblocked.finalUrl, false, false);
    if (!finalTarget.ok) {
      throw new Error(
        `Browserless returned a disallowed final URL: ${finalTarget.reason}`,
      );
    }

    let screenshot: Buffer | undefined;
    let pdf: Buffer | undefined;
    if (captureAssets) {
      if (unblocked.browserWSEndpoint) {
        try {
          const assets = await captureBrowserlessAssets(
            unblocked.browserWSEndpoint,
            token,
            abortSignal,
            {
              capturePdf,
              captureScreenshot,
              fullPageScreenshot: serverConfig.crawler.fullPageScreenshot,
              maxScreenshotBytes: serverConfig.maxAssetSizeMb * 1024 * 1024,
              timeoutMs: serverConfig.crawler.screenshotTimeoutSec * 1000,
            },
          );
          screenshot = assets.screenshot;
          pdf = assets.pdf;
          for (const error of assets.errors) {
            log.warn(
              `Browserless unblocked the page, but an asset capture failed: ${error}`,
            );
          }
        } catch (error) {
          abortSignal.throwIfAborted();
          log.warn(
            `Browserless unblocked the page, but asset capture failed: ${sanitizeBrowserlessError(error, token)}`,
          );
        }
      } else {
        log.warn(
          `Browserless unblocked the page, but did not return the requested live session for asset capture.`,
        );
      }
    }

    log.info(
      `Browserless successfully fetched "${truncateUrl(finalTarget.url.toString())}" (status ${unblocked.statusCode}, challenge solved: ${unblocked.solved}).`,
    );
    setSpanAttributes({
      "crawler.fetchSource": "browserless",
      "crawler.statusCode": unblocked.statusCode,
    });
    return {
      htmlContent: unblocked.content,
      screenshot,
      pdf,
      statusCode: unblocked.statusCode,
      url: finalTarget.url.toString(),
    };
  } catch (error) {
    abortSignal.throwIfAborted();
    log.warn(
      `Browserless fallback failed; keeping the original crawl result: ${sanitizeBrowserlessError(error, token)}`,
    );
    return undefined;
  }
}
