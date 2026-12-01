import { PoolExhaustedError } from "@trawl/browser"
import { normalizeProxy, RequestBudget, RequestValidationError, scrape, validateSessionId } from "@trawl/tiers"
import type { FlareSolverrRequest, FlareSolverrResponse, FlareSolverrScrapeRequest } from "@trawl/types"
import { Elysia } from "elysia"
import {
  buildScrapeRequestFromFlareSolverr,
  flareSolverrError,
  scrapeWithCookieFallback,
} from "../adapters/flaresolverr"
import { FLARESOLVERR_COOKIE_FALLBACK, userCookiesForHost, withUserCookies } from "../config"
import { getDeps, getPool } from "../deps"
import { log, requestId, safeUrl } from "../logger"
import { type MetricsStore, metrics } from "../metrics"
import { runLoggedScrape } from "../requestLogging"
import { normalizeRequestCookies, requestUrl, validateFlareSolverrRequest } from "../validation"

// FlareSolverr v2 compat - always open (the v2 spec has no auth header)
interface V1RouteOptions {
  runScrape?: typeof scrape
  poolReady?: () => boolean
  orchestratorDeps?: typeof getDeps
  metricsStore?: MetricsStore
  cookieFallback?: boolean
}

export function v1Route({
  runScrape = scrape,
  poolReady = () => Boolean(getPool()),
  orchestratorDeps = getDeps,
  metricsStore = metrics,
  cookieFallback = FLARESOLVERR_COOKIE_FALLBACK,
}: V1RouteOptions = {}) {
  return new Elysia().post("/v1", async ({ body, set }) => {
    const startTimestamp = Date.now()
    let scraperStarted = false
    const command = typeof body === "object" && body !== null && "cmd" in body ? body.cmd : undefined
    const sessionCommand =
      command === "sessions.create" || command === "sessions.list" || command === "sessions.destroy"

    try {
      validateFlareSolverrRequest(body)
      const req: FlareSolverrRequest = body
      const cmd = req.cmd ?? "request.get"

      if (!["request.get", "request.post", "sessions.create", "sessions.list", "sessions.destroy"].includes(cmd)) {
        set.status = 400
        metricsStore.record({
          source: "flaresolverr",
          url: requestUrl(req),
          durationMs: Date.now() - startTimestamp,
          statusCode: 400,
        })
        return flareSolverrError(requestUrl(req), `Unknown cmd: ${cmd}`)
      }

      if (!poolReady()) {
        set.status = 503
        if (!sessionCommand)
          metricsStore.record({
            source: "flaresolverr",
            url: requestUrl(req),
            durationMs: Date.now() - startTimestamp,
            statusCode: 503,
          })
        return flareSolverrError(requestUrl(req), "Browser pool initializing, retry in a few seconds")
      }

      if (cmd.startsWith("sessions.")) {
        const sessions = orchestratorDeps().sessions
        if (!sessions) throw new RequestValidationError("Browser sessions are unavailable", 503)
        const envelope = { status: "ok", message: "", startTimestamp, endTimestamp: Date.now(), version: "2.0.0" }
        if (cmd === "sessions.create") {
          if (req.proxy !== undefined && !normalizeProxy(req.proxy))
            throw new RequestValidationError("Invalid session proxy", 400)
          const created = await sessions.create({ id: req.session, proxy: normalizeProxy(req.proxy) }, true)
          return { ...envelope, message: "Session is ready.", endTimestamp: Date.now(), session: created.id }
        }
        if (cmd === "sessions.list")
          return { ...envelope, sessions: (await sessions.list()).map((session) => session.id) }
        validateSessionId(req.session)
        await sessions.destroy(req.session)
        return { ...envelope, message: "The session has been removed.", endTimestamp: Date.now() }
      }

      const scrapeReq = req as FlareSolverrScrapeRequest
      // One debug line for proxy-integration issues (Prowlarr/ReLampa), with
      // URL credentials stripped like upstream's structured request logging.
      log.v1.info(
        {
          cmd,
          url: safeUrl(scrapeReq.url),
          proxy: scrapeReq.proxy
            ? safeUrl(
                typeof scrapeReq.proxy === "string"
                  ? scrapeReq.proxy
                  : (scrapeReq.proxy.url ?? scrapeReq.proxy.server ?? ""),
              )
            : null,
          ua: scrapeReq.headers?.["user-agent"] ?? null,
        },
        "incoming /v1 request",
      )
      const host = URL.parse(scrapeReq.url)?.hostname
      const callerCookies = normalizeRequestCookies(scrapeReq.cookies, host)
      scrapeReq.cookies = withUserCookies(host, callerCookies)
      const scrapeRequest = buildScrapeRequestFromFlareSolverr(scrapeReq)
      // The cookie set is static when every caller cookie matches the configured
      // per-domain set (USER_COOKIES_JSON): the flaresolverr-proxy re-sends the same
      // set through the `cookies` field on every request, and the session cache may
      // fingerprint it (ScrapeRequest.staticCookies).
      const staticByName = new Map((userCookiesForHost(host ?? "") ?? []).map((c) => [c.name, c.value] as const))
      scrapeRequest.staticCookies =
        (callerCookies ?? []).length === 0 || (callerCookies ?? []).every((c) => staticByName.get(c.name) === c.value)
      if (scrapeRequest.staticCookies) {
        // A static cookie set may use the tier-1 HTTP replay path: the cached
        // session's cookie jar (cf_clearance + the static set) is replayed over
        // plain HTTP without a browser (same-UA, proof-checked). Dynamic caller
        // cookies keep the builder's skipHttp (tier-2+ browser replay only).
        scrapeRequest.skipHttp = Boolean(scrapeReq.returnScreenshot || scrapeReq.returnOnlyCookies)
      }
      let deps = orchestratorDeps()
      const sessionId = scrapeReq.session
      if (!sessionId && !scrapeRequest.proxy && deps.minTier !== 4 && deps.proxyPool?.size) {
        scrapeRequest.proxy = deps.proxyPool.next(URL.parse(scrapeRequest.url)?.hostname)
        if (!scrapeRequest.proxy) throw new RequestValidationError("proxy-connection-failed", 503)
        deps = { ...deps, proxyFromPool: true }
      }
      if (sessionId) {
        const sessions = deps.sessions
        if (!sessions) throw new RequestValidationError("Browser sessions are unavailable", 503)
        const budget = new RequestBudget(scrapeRequest.maxTimeout ?? deps.defaultMaxTimeout ?? 60_000)
        try {
          await budget.run(() =>
            sessions.ensure(
              sessionId,
              scrapeReq.session_ttl_minutes ? scrapeReq.session_ttl_minutes * 60_000 : undefined,
              budget,
            ),
          )
          budget.check()
          scrapeRequest.maxTimeout = budget.remaining()
        } finally {
          budget.dispose()
        }
      }
      scraperStarted = true
      const id = requestId()
      const result = await runLoggedScrape(
        "flaresolverr",
        scrapeRequest,
        deps,
        cookieFallback ? (req, deps) => scrapeWithCookieFallback(req, deps, runScrape, id) : runScrape,
        id,
        metricsStore,
      )
      return {
        status: "ok",
        message: "",
        startTimestamp,
        endTimestamp: Date.now(),
        version: "2.0.0",
        solution: {
          url: result.url,
          status: result.statusCode,
          headers: {},
          ...(!scrapeReq.returnOnlyCookies ? { response: result.html } : {}),
          ...(scrapeReq.returnScreenshot ? { screenshot: result.screenshot } : {}),
          cookies: result.cookies,
          userAgent: result.userAgent,
        },
      } satisfies FlareSolverrResponse
    } catch (err) {
      if (err instanceof RequestValidationError) {
        set.status = err.statusCode
        if (!scraperStarted && !sessionCommand)
          metricsStore.record({
            source: "flaresolverr",
            url: requestUrl(body),
            durationMs: Date.now() - startTimestamp,
            statusCode: err.statusCode,
            error: err,
          })
        return flareSolverrError(requestUrl(body), err.message)
      }
      set.status = err instanceof PoolExhaustedError ? 429 : 500
      if (!scraperStarted && !sessionCommand)
        metricsStore.record({
          source: "flaresolverr",
          url: requestUrl(body),
          durationMs: Date.now() - startTimestamp,
          statusCode: err instanceof PoolExhaustedError ? 429 : 500,
          error: err,
        })
      return flareSolverrError(requestUrl(body), err instanceof Error ? err.message : String(err))
    }
  })
}
