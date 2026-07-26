import { chromium } from "playwright";
import { abortRace, raceWith, timeoutRace } from "utils";
import { z } from "zod";

const UNBLOCK_TIMEOUT_MS = 45_000;
const UNBLOCK_NAVIGATION_TIMEOUT_MS = 30_000;
const UNBLOCK_WAIT_MS = 1_000;
const LIVE_SESSION_TTL_MS = 15_000;
const CLOUDFLARE_INTERSTITIAL_MAX_BYTES = 100_000;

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

export function shouldAttemptBrowserlessFallback({
  allowFallback,
  browserCrawlingEnabled,
  cloudflareChallengeHint,
  primaryChallengeDetected,
  primaryFailedOrRetryable,
  tokenConfigured,
}: {
  allowFallback: boolean;
  browserCrawlingEnabled: boolean | null;
  cloudflareChallengeHint: boolean;
  primaryChallengeDetected: boolean;
  primaryFailedOrRetryable: boolean;
  tokenConfigured: boolean;
}): boolean {
  const challengeDetected =
    primaryChallengeDetected ||
    (cloudflareChallengeHint && primaryFailedOrRetryable);
  return (
    browserCrawlingEnabled !== false &&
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
