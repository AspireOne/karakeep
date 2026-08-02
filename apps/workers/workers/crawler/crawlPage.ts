// The browser-based page fetch: navigates to the URL in a Playwright context
// (with redirect/sub-request SSRF guards, adblocking, and proxy auth) and
// captures the page's HTML, an optional screenshot, and an optional PDF.
// Falls back to a plain HTTP fetch when no browser is available or the user
// has browser crawling disabled.
import { eq } from "drizzle-orm";
import {
  fetchWithProxy,
  getBookmarkDomain,
  matchesNoProxy,
  validateUrl,
} from "network";
import type { RunProxyConfig } from "network";
import {
  Browser,
  BrowserContext,
  BrowserContextOptions,
  CDPSession,
  Page,
  Response as PlaywrightResponse,
} from "playwright";
import { abortRace, abortRaceResolve, raceWith, timeoutRace } from "utils";

import { db } from "@karakeep/db";
import { users } from "@karakeep/db/schema";
import {
  getTracer,
  setSpanAttributes,
  withSpan,
} from "@karakeep/shared-server";
import serverConfig from "@karakeep/shared/config";
import logger from "@karakeep/shared/logger";
import { tryCatch } from "@karakeep/shared/tryCatch";

import type { AutoconsentHandle } from "./autoconsent";
import {
  installAutoconsent,
  waitForPageLoadAndAutoconsent,
} from "./autoconsent";
import {
  CONTEXT_CLOSE_TIMEOUT_MS,
  PAGE_CLOSE_TIMEOUT_MS,
  getGlobalBlocker,
  getGlobalBrowser,
  getGlobalCookies,
  getPlaywrightProxyConfig,
  startBrowserInstance,
  trackContext,
  untrackContext,
} from "./browser";
import {
  captureBrowserlessAssets,
  isCloudflareChallenge,
  requestBrowserlessUnblock,
  sanitizeBrowserlessError,
  shouldAttemptBrowserlessFallback,
} from "./browserless";
import { isLikelyChallengePage } from "../utils/metadataResolver";
import { shouldRetryCrawlStatusCode, truncateUrl } from "./utils";

const tracer = getTracer("@karakeep/workers");

export interface CrawlPageResult {
  cloudflareChallenge: boolean;
  htmlContent: string;
  screenshot: Buffer | undefined;
  pdf: Buffer | undefined;
  statusCode: number;
  url: string;
  source: "browser" | "browserless" | "http";
  responseHeaders: Record<string, string>;
}

function getHeaderValue(
  headers: { name: string; value: string }[] | undefined,
  name: string,
): string | undefined {
  return headers?.find((header) => header.name.toLowerCase() === name)?.value;
}

async function plainHttpCrawlPage(
  jobId: string,
  url: string,
  abortSignal: AbortSignal,
  runProxy: RunProxyConfig,
): Promise<CrawlPageResult> {
  return await withSpan(
    tracer,
    "crawlerWorker.plainHttpCrawlPage",
    {
      attributes: {
        "bookmark.url": url,
        "bookmark.domain": getBookmarkDomain(url),
        "job.id": jobId,
      },
    },
    async () => {
      logger.info(
        `[Crawler][${jobId}] No browser render is available. Will do a plain HTTP request to "${truncateUrl(url)}". Screenshots will be disabled.`,
      );
      const response = await fetchWithProxy(
        url,
        {
          signal: AbortSignal.any([AbortSignal.timeout(5000), abortSignal]),
        },
        runProxy,
      );
      logger.info(
        `[Crawler][${jobId}] Successfully fetched the content of "${truncateUrl(url)}". Status: ${response.status}, Size: ${response.size}`,
      );
      const htmlContent = await response.text();
      const responseHeaders = Object.fromEntries(response.headers.entries());
      return {
        cloudflareChallenge: isCloudflareChallenge({
          htmlContent,
          responseHeaders,
        }),
        htmlContent,
        statusCode: response.status,
        screenshot: undefined,
        pdf: undefined,
        url: response.url,
        source: "http",
        responseHeaders,
      };
    },
  );
}

/**
 * Installs a CDP-level guard that validates every redirect target before the
 * browser follows it (blocking redirects into disallowed/internal addresses)
 * and answers proxy auth challenges with the run's proxy credentials.
 */
async function installRedirectGuard(
  context: BrowserContext,
  page: Page,
  jobId: string,
  proxyConfig: BrowserContextOptions["proxy"],
): Promise<CDPSession | undefined> {
  let cdpSession: CDPSession | undefined;

  try {
    cdpSession = await context.newCDPSession(page);
    const continuePausedRequest = async (requestId: string) => {
      await cdpSession
        ?.send("Fetch.continueRequest", { requestId })
        .catch(() => {
          // Ignore errors — the request may have been canceled.
        });
    };
    const failPausedRequest = async (requestId: string) => {
      await cdpSession
        ?.send("Fetch.failRequest", {
          requestId,
          errorReason: "BlockedByClient",
        })
        .catch(() => {
          // Ignore errors — the request may have been canceled.
        });
    };
    cdpSession.on("Fetch.authRequired", async (event) => {
      const authChallengeResponse =
        event.authChallenge.source === "Proxy" &&
        (proxyConfig?.username || proxyConfig?.password)
          ? {
              response: "ProvideCredentials" as const,
              username: proxyConfig.username ?? "",
              password: proxyConfig.password ?? "",
            }
          : { response: "Default" as const };
      await cdpSession
        ?.send("Fetch.continueWithAuth", {
          requestId: event.requestId,
          authChallengeResponse,
        })
        .catch(() => {
          // Ignore errors — the request may have been canceled.
        });
    });
    cdpSession.on("Fetch.requestPaused", async (event) => {
      try {
        const status = event.responseStatusCode;
        if (!status || status < 300 || status >= 400) {
          await continuePausedRequest(event.requestId);
          return;
        }

        const location = getHeaderValue(event.responseHeaders, "location");
        if (!location) {
          await continuePausedRequest(event.requestId);
          return;
        }

        const redirectUrl = new URL(location, event.request.url).toString();
        const redirectIsRunningInProxyContext =
          proxyConfig !== undefined &&
          !matchesNoProxy(redirectUrl, proxyConfig.bypass?.split(",") ?? []);
        const validation = await validateUrl(
          redirectUrl,
          redirectIsRunningInProxyContext,
        );

        if (validation.ok) {
          await continuePausedRequest(event.requestId);
          return;
        }

        logger.warn(
          `[Crawler][${jobId}] Blocking redirect to disallowed URL "${redirectUrl}": ${validation.reason}`,
        );
        await failPausedRequest(event.requestId);
      } catch (e) {
        logger.warn(
          `[Crawler][${jobId}] Blocking redirect after redirect guard failed: ${e}`,
        );
        await failPausedRequest(event.requestId);
      }
    });
    await cdpSession.send("Fetch.enable", {
      handleAuthRequests: true,
      patterns: [
        { urlPattern: "*", requestStage: "Request" },
        { urlPattern: "*", requestStage: "Response" },
      ],
    });
  } catch (e) {
    logger.warn(`[Crawler][${jobId}] Failed to install redirect guard: ${e}`);
  }

  return cdpSession;
}

/**
 * Creates and configures the page: redirect guard, adblocking, dialog
 * auto-dismissal, media/SSRF request blocking, and abort wiring.
 */
interface SetupPageResult {
  page: Page;
  autoconsent: AutoconsentHandle | undefined;
}

async function setupPage(
  context: BrowserContext,
  jobId: string,
  proxyConfig: BrowserContextOptions["proxy"],
  abortSignal: AbortSignal,
): Promise<SetupPageResult> {
  return await withSpan(
    tracer,
    "crawlerWorker.crawlPage.setupPage",
    {
      attributes: {
        "job.id": jobId,
      },
    },
    async () => {
      // Create a new page in the context
      const nextPage = await context.newPage();
      const cdpSession = await installRedirectGuard(
        context,
        nextPage,
        jobId,
        proxyConfig,
      );

      // Apply ad blocking
      const globalBlocker = getGlobalBlocker();
      if (globalBlocker) {
        await globalBlocker.enableBlockingInPage(nextPage);
      }

      // Auto-dismiss JavaScript dialogs (alert, confirm, prompt)
      // to prevent pages from hanging during crawl.
      nextPage.on("dialog", (dialog) => {
        dialog.dismiss().catch(() => {
          // Ignore errors — the dialog may have already been closed.
        });
      });

      // Block audio/video resources and disallowed sub-requests
      await nextPage.route("**/*", async (route) => {
        if (abortSignal.aborted) {
          await route.abort("aborted");
          return;
        }
        const request = route.request();
        const resourceType = request.resourceType();

        // Block audio/video resources
        if (
          resourceType === "media" ||
          request.headers()["content-type"]?.includes("video/") ||
          request.headers()["content-type"]?.includes("audio/")
        ) {
          await route.abort("aborted");
          return;
        }

        const requestUrl = request.url();
        const requestIsRunningInProxyContext =
          proxyConfig !== undefined &&
          !matchesNoProxy(requestUrl, proxyConfig.bypass?.split(",") ?? []);
        if (
          requestUrl.startsWith("http://") ||
          requestUrl.startsWith("https://")
        ) {
          const validation = await validateUrl(
            requestUrl,
            requestIsRunningInProxyContext,
          );
          if (!validation.ok) {
            logger.warn(
              `[Crawler][${jobId}] Blocking sub-request to disallowed URL "${requestUrl}": ${validation.reason}`,
            );
            await route.abort("blockedbyclient");
            return;
          }
        }

        // Continue with other requests
        await route.fallback();
      });

      // Install autoconsent AFTER the redirect guard and SSRF request router
      // are in place (conservative ordering; it injects scripts). No-op unless
      // enabled and the bundle loaded.
      const autoconsent = await installAutoconsent(nextPage, jobId);

      // On abort, immediately stop intercepting requests so that
      // in-flight route handlers don't block page/context closure.
      abortSignal.addEventListener(
        "abort",
        () => {
          cdpSession?.detach().catch(() => {
            // Ignore errors — the session may already be detached.
          });
          nextPage.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {
            // Ignore errors — the page may already be closed.
          });
        },
        { once: true },
      );

      return { page: nextPage, autoconsent };
    },
  );
}

/**
 * Extracts the page HTML and (depending on config) captures a screenshot and
 * a PDF, all in parallel.
 */
async function capturePageAssets(
  activePage: Page,
  jobId: string,
  forceStorePdf: boolean,
  abortSignal: AbortSignal,
): Promise<[string, Buffer | undefined, Buffer | undefined]> {
  return await withSpan(
    tracer,
    "crawlerWorker.crawlPage.captureAssets",
    {
      attributes: {
        "job.id": jobId,
      },
    },
    async () => {
      const htmlPromise = withSpan(
        tracer,
        "crawlerWorker.crawlPage.extractHtml",
        {
          attributes: {
            "job.id": jobId,
          },
        },
        async () => {
          const content = await activePage.content();
          abortSignal.throwIfAborted();
          logger.info(
            `[Crawler][${jobId}] Successfully fetched the page content.`,
          );
          return content;
        },
      );

      const screenshotPromise: Promise<Buffer | undefined> = serverConfig
        .crawler.storeScreenshot
        ? withSpan(
            tracer,
            "crawlerWorker.crawlPage.captureScreenshot",
            {
              attributes: {
                "job.id": jobId,
                "asset.type": "image",
              },
            },
            async () => {
              const { data: screenshotData, error: screenshotError } =
                await tryCatch(
                  raceWith<Buffer>(
                    activePage.screenshot({
                      // If you change this, you need to change the asset type in the store function.
                      type: "jpeg",
                      fullPage: serverConfig.crawler.fullPageScreenshot,
                      quality: 80,
                    }),
                    timeoutRace<Buffer>(
                      serverConfig.crawler.screenshotTimeoutSec * 1000,
                      () => {
                        throw new Error(
                          "TIMED_OUT, consider increasing CRAWLER_SCREENSHOT_TIMEOUT_SEC",
                        );
                      },
                    ),
                    abortRaceResolve(abortSignal, Buffer.from("")),
                  ),
                );
              abortSignal.throwIfAborted();
              if (screenshotError) {
                logger.warn(
                  `[Crawler][${jobId}] Failed to capture the screenshot. Reason: ${screenshotError}`,
                );
                return undefined;
              }
              setSpanAttributes({
                "asset.size": screenshotData.byteLength,
              });
              logger.info(
                `[Crawler][${jobId}] Finished capturing page content and a screenshot. FullPageScreenshot: ${serverConfig.crawler.fullPageScreenshot}`,
              );
              return screenshotData;
            },
          )
        : Promise.resolve(undefined);

      const pdfPromise: Promise<Buffer | undefined> =
        serverConfig.crawler.storePdf || forceStorePdf
          ? withSpan(
              tracer,
              "crawlerWorker.crawlPage.capturePdf",
              {
                attributes: {
                  "job.id": jobId,
                  "asset.type": "pdf",
                },
              },
              async () => {
                const { data: pdfData, error: pdfError } = await tryCatch(
                  raceWith<Buffer>(
                    activePage.pdf({
                      format: "A4",
                      printBackground: true,
                    }),
                    timeoutRace<Buffer>(
                      serverConfig.crawler.screenshotTimeoutSec * 1000,
                      () => {
                        throw new Error(
                          "TIMED_OUT, consider increasing CRAWLER_SCREENSHOT_TIMEOUT_SEC",
                        );
                      },
                    ),
                    abortRaceResolve(abortSignal, Buffer.from("")),
                  ),
                );
                abortSignal.throwIfAborted();
                if (pdfError) {
                  logger.warn(
                    `[Crawler][${jobId}] Failed to capture the PDF. Reason: ${pdfError}`,
                  );
                  return undefined;
                }
                setSpanAttributes({
                  "asset.size": pdfData.byteLength,
                });
                logger.info(
                  `[Crawler][${jobId}] Finished capturing page content as PDF`,
                );
                return pdfData;
              },
            )
          : Promise.resolve(undefined);

      const captureResults = await Promise.all([
        htmlPromise,
        screenshotPromise,
        pdfPromise,
      ] as const);
      abortSignal.throwIfAborted();
      return captureResults;
    },
  );
}

/**
 * Closes the page and its context with timeouts so a hung close can't wedge
 * the job; contexts that fail to close stay tracked for the reaper. Also
 * closes the browser itself when it was connected on demand.
 */
async function closePageAndContext(
  page: Page | undefined,
  context: BrowserContext,
  browser: Browser,
  jobId: string,
): Promise<void> {
  await withSpan(
    tracer,
    "crawlerWorker.crawlPage.cleanup",
    {
      attributes: {
        "job.id": jobId,
        "crawler.cleanup.hasPage": !!page,
      },
    },
    async () => {
      // Explicitly close the page first (with timeout) to release resources
      // even if context.close() later hangs.
      if (page) {
        const pageToClose = page;
        const pageClosed = await withSpan(
          tracer,
          "crawlerWorker.crawlPage.cleanup.closePage",
          { attributes: { "job.id": jobId } },
          async () =>
            raceWith<boolean>(
              pageToClose
                .close()
                .then(() => true)
                .catch((e: unknown) => {
                  logger.warn(`[Crawler][${jobId}] page.close() failed: ${e}`);
                  return true;
                }),
              timeoutRace<boolean>(PAGE_CLOSE_TIMEOUT_MS, () => false),
            ),
        );
        setSpanAttributes({ "crawler.cleanup.pageClosed": pageClosed });
        if (!pageClosed) {
          logger.warn(`[Crawler][${jobId}] page.close() timed out`);
        }
      }

      // Close the context (with timeout) to avoid hanging on in-flight ops.
      // Only remove from tracking if close actually succeeded; otherwise
      // the reaper will retry the close later.
      const contextClosed = await withSpan(
        tracer,
        "crawlerWorker.crawlPage.cleanup.closeContext",
        { attributes: { "job.id": jobId } },
        async () =>
          raceWith<boolean>(
            context
              .close()
              .then(() => true)
              .catch((e: unknown) => {
                logger.warn(`[Crawler][${jobId}] context.close() failed: ${e}`);
                return true; // Error means it's likely already closed
              }),
            timeoutRace<boolean>(CONTEXT_CLOSE_TIMEOUT_MS, () => false),
          ),
      );
      setSpanAttributes({
        "crawler.cleanup.contextClosed": contextClosed,
      });

      if (contextClosed) {
        untrackContext(jobId);
      } else {
        logger.warn(
          `[Crawler][${jobId}] context.close() timed out — leaving in active set for reaper`,
        );
      }

      // Only close the browser if it was created on demand
      if (serverConfig.crawler.browserConnectOnDemand) {
        await withSpan(
          tracer,
          "crawlerWorker.crawlPage.cleanup.closeBrowser",
          { attributes: { "job.id": jobId } },
          async () =>
            browser
              .close()
              .then(() => {
                untrackContext(jobId);
              })
              .catch((e: unknown) => {
                logger.warn(`[Crawler][${jobId}] browser.close() failed: ${e}`);
              }),
        );
      }
    },
  );
}

async function resolveBrowserCrawlingEnabled(
  jobId: string,
  userId: string,
  override?: boolean,
): Promise<boolean | null> {
  if (override !== undefined) {
    return override;
  }
  const userData = await db.query.users.findFirst({
    where: eq(users.id, userId),
    columns: { browserCrawlingEnabled: true },
  });
  if (!userData) {
    logger.error(`[Crawler][${jobId}] User ${userId} not found`);
    throw new Error(`User ${userId} not found`);
  }
  return userData.browserCrawlingEnabled;
}

async function crawlPagePrimary(
  jobId: string,
  url: string,
  userId: string,
  forceStorePdf: boolean,
  abortSignal: AbortSignal,
  runProxy: RunProxyConfig,
  browserCrawlingEnabled: boolean | null,
): Promise<CrawlPageResult> {
  return await withSpan(
    tracer,
    "crawlerWorker.crawlPage",
    {
      attributes: {
        "bookmark.url": url,
        "bookmark.domain": getBookmarkDomain(url),
        "job.id": jobId,
        "user.id": userId,
        "crawler.forceStorePdf": forceStorePdf,
      },
    },
    async () => {
      if (browserCrawlingEnabled !== null && !browserCrawlingEnabled) {
        return plainHttpCrawlPage(jobId, url, abortSignal, runProxy);
      }

      const browser = await withSpan(
        tracer,
        "crawlerWorker.crawlPage.getBrowserInstance",
        {
          attributes: {
            "job.id": jobId,
          },
        },
        async () => {
          if (serverConfig.crawler.browserConnectOnDemand) {
            return startBrowserInstance();
          }
          return getGlobalBrowser();
        },
      );
      if (!browser) {
        return plainHttpCrawlPage(jobId, url, abortSignal, runProxy);
      }

      const proxyConfig = getPlaywrightProxyConfig(runProxy);
      const isRunningInProxyContext =
        proxyConfig !== undefined &&
        !matchesNoProxy(url, proxyConfig.bypass?.split(",") ?? []);
      const context = await withSpan(
        tracer,
        "crawlerWorker.crawlPage.createContext",
        {
          attributes: {
            "job.id": jobId,
          },
        },
        async () =>
          browser.newContext({
            viewport: { width: 1440, height: 900 },
            userAgent:
              "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
            proxy: proxyConfig,
            serviceWorkers: "block",
          }),
      );

      trackContext(jobId, context);
      let page: Page | undefined;
      try {
        const globalCookies = getGlobalCookies();
        if (globalCookies.length > 0) {
          await context.addCookies(globalCookies);
          logger.info(
            `[Crawler][${jobId}] Cookies successfully loaded into browser context`,
          );
        }

        const setup = await setupPage(context, jobId, proxyConfig, abortSignal);
        page = setup.page;
        const autoconsentHandle = setup.autoconsent;

        // page is guaranteed to be assigned here; alias to a const for
        // TypeScript narrowing so the rest of the try block sees `Page`.
        const activePage = page;

        // Navigate to the target URL
        const navigationValidation = await withSpan(
          tracer,
          "crawlerWorker.crawlPage.validateNavigationTarget",
          {
            attributes: {
              "job.id": jobId,
              "bookmark.url": url,
              "bookmark.domain": getBookmarkDomain(url),
            },
          },
          async () => validateUrl(url, isRunningInProxyContext),
        );
        if (!navigationValidation.ok) {
          throw new Error(
            `Disallowed navigation target "${truncateUrl(url)}": ${navigationValidation.reason}`,
          );
        }
        const targetUrl = navigationValidation.url.toString();
        logger.info(`[Crawler][${jobId}] Navigating to "${targetUrl}"`);
        let latestMainFrameResponse: PlaywrightResponse | undefined;
        activePage.on("response", (nextResponse) => {
          const request = nextResponse.request();
          if (
            request.isNavigationRequest() &&
            request.frame() === activePage.mainFrame()
          ) {
            latestMainFrameResponse = nextResponse;
          }
        });
        const initialResponse = await withSpan(
          tracer,
          "crawlerWorker.crawlPage.navigate",
          {
            attributes: {
              "job.id": jobId,
              "bookmark.url": targetUrl,
              "bookmark.domain": getBookmarkDomain(targetUrl),
            },
          },
          async () =>
            raceWith(
              activePage.goto(targetUrl, {
                timeout: serverConfig.crawler.navigateTimeoutSec * 1000,
                waitUntil: "domcontentloaded",
              }),
              abortRaceResolve(abortSignal, null),
            ),
        );
        setSpanAttributes({
          "crawler.statusCode": initialResponse?.status() ?? 0,
        });

        logger.info(
          `[Crawler][${jobId}] Successfully navigated to "${targetUrl}". Waiting for the page to load ...`,
        );

        // Wait until network is relatively idle or timeout after 5 seconds
        const pageLoad = withSpan(
          tracer,
          "crawlerWorker.crawlPage.waitForLoadState",
          {
            attributes: {
              "job.id": jobId,
              "bookmark.url": targetUrl,
              "bookmark.domain": getBookmarkDomain(targetUrl),
            },
          },
          async () => {
            await raceWith<unknown>(
              activePage
                .waitForLoadState("networkidle", { timeout: 5000 })
                .catch(() => ({})),
              timeoutRace<unknown>(5000, () => undefined),
              abortRace(abortSignal),
            );
          },
        );

        await waitForPageLoadAndAutoconsent(
          pageLoad,
          autoconsentHandle,
          abortSignal,
        );

        abortSignal.throwIfAborted();

        logger.info(
          `[Crawler][${jobId}] Finished waiting for the page to load.`,
        );

        const [htmlContent, screenshot, pdf] = await capturePageAssets(
          activePage,
          jobId,
          forceStorePdf,
          abortSignal,
        );
        const finalResponse = latestMainFrameResponse ?? initialResponse;
        const responseHeaders = finalResponse?.headers() ?? {};
        setSpanAttributes({
          "crawler.statusCode": finalResponse?.status() ?? 0,
        });

        return {
          cloudflareChallenge: isCloudflareChallenge({
            htmlContent,
            responseHeaders,
          }),
          htmlContent,
          statusCode: finalResponse?.status() ?? 0,
          screenshot,
          pdf,
          url: activePage.url(),
          source: "browser",
          responseHeaders,
        };
      } finally {
        await closePageAndContext(page, context, browser, jobId);
      }
    },
  );
}

export async function crawlPage(
  jobId: string,
  url: string,
  userId: string,
  forceStorePdf: boolean,
  abortSignal: AbortSignal,
  runProxy: RunProxyConfig,
  browserCrawlingEnabledOverride?: boolean,
  allowBrowserlessFallback = true,
  cloudflareChallengeHint = false,
): Promise<CrawlPageResult> {
  const browserCrawlingEnabled = await resolveBrowserCrawlingEnabled(
    jobId,
    userId,
    browserCrawlingEnabledOverride,
  );
  let primaryResult: CrawlPageResult | undefined;
  let primaryError: unknown;
  try {
    primaryResult = await crawlPagePrimary(
      jobId,
      url,
      userId,
      forceStorePdf,
      abortSignal,
      runProxy,
      browserCrawlingEnabled,
    );
    setSpanAttributes({
      "crawler.fetchSource": primaryResult.source,
    });
  } catch (error) {
    abortSignal.throwIfAborted();
    primaryError = error;
  }

  const token = serverConfig.crawler.browserlessToken;
  const shouldUseBrowserless = shouldAttemptBrowserlessFallback({
    allowFallback: allowBrowserlessFallback,
    browserCrawlingEnabled,
    cloudflareChallengeHint,
    primaryChallengeDetected: primaryResult?.cloudflareChallenge ?? false,
    primaryFailedOrRetryable:
      primaryResult === undefined ||
      shouldRetryCrawlStatusCode(primaryResult.statusCode),
    tokenConfigured: !!token,
  });
  if (!shouldUseBrowserless || !token) {
    if (primaryResult) {
      return primaryResult;
    }
    throw primaryError ?? new Error("Primary crawl failed");
  }

  const publicTarget = await validateUrl(url, false, false);
  if (!publicTarget.ok) {
    logger.warn(
      `[Crawler][${jobId}] Cloudflare challenge detected, but the target cannot be sent to Browserless: ${publicTarget.reason}`,
    );
    if (primaryResult) {
      return primaryResult;
    }
    throw primaryError ?? new Error("Primary crawl failed");
  }

  logger.info(
    `[Crawler][${jobId}] Cloudflare challenge detected. Trying the Browserless unblock fallback once.`,
  );

  try {
    const capturePdf = serverConfig.crawler.storePdf || forceStorePdf;
    const captureScreenshot = serverConfig.crawler.storeScreenshot;
    const captureAssets = capturePdf || captureScreenshot;
    const maxScreenshotBytes = serverConfig.maxAssetSizeMb * 1024 * 1024;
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
              maxScreenshotBytes,
              timeoutMs: serverConfig.crawler.screenshotTimeoutSec * 1000,
            },
          );
          screenshot = assets.screenshot;
          pdf = assets.pdf;
          for (const error of assets.errors) {
            logger.warn(
              `[Crawler][${jobId}] Browserless unblocked the page, but an asset capture failed: ${error}`,
            );
          }
        } catch (error) {
          abortSignal.throwIfAborted();
          logger.warn(
            `[Crawler][${jobId}] Browserless unblocked the page, but asset capture failed: ${sanitizeBrowserlessError(error, token)}`,
          );
        }
      } else {
        logger.warn(
          `[Crawler][${jobId}] Browserless unblocked the page, but did not return the requested live session for asset capture.`,
        );
      }
    }

    logger.info(
      `[Crawler][${jobId}] Browserless successfully fetched "${truncateUrl(finalTarget.url.toString())}" (status ${unblocked.statusCode}, challenge solved: ${unblocked.solved}).`,
    );
    setSpanAttributes({
      "crawler.fetchSource": "browserless",
      "crawler.statusCode": unblocked.statusCode,
    });
    return {
      cloudflareChallenge: false,
      htmlContent: unblocked.content,
      screenshot,
      pdf,
      statusCode: unblocked.statusCode,
      url: finalTarget.url.toString(),
      source: "browserless",
      responseHeaders: {},
    };
  } catch (error) {
    abortSignal.throwIfAborted();
    logger.warn(
      `[Crawler][${jobId}] Browserless fallback failed; keeping the original crawl result: ${sanitizeBrowserlessError(error, token)}`,
    );
    if (primaryResult) {
      return primaryResult;
    }
    throw primaryError ?? new Error("Primary crawl failed");
  }
}
