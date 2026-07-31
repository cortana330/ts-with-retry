/**
 * ts-with-retry — TypeScript retry utility with exponential backoff, jitter,
 * Retry-After header parsing, and rate-limit detection.
 *
 * Licensed MIT. See LICENSE for details.
 *
 * @packageDocumentation
 */

/** Options for withRetry */
export interface WithRetryOptions {
  /** Max retry attempts (default: 3). Set to 0 for no retry. */
  maxRetries?: number
  /** Base delay in ms (default: 1000). Actual = min(base * 2^attempt + jitter, maxDelayMs) */
  baseDelayMs?: number
  /** Max delay in ms (default: 30000 = 30s). Caps exponential growth. */
  maxDelayMs?: number
  /** Optional AbortSignal — retries abort if signal fires during backoff */
  signal?: AbortSignal
  /** Custom retryable-error predicate. Default uses status codes + error patterns. */
  isRetryable?: (error: unknown) => boolean
  /** Label for structured log messages (e.g. 'tavily', 'aliexpress-api') */
  label?: string
  /** Optional logger — defaults to console.log. Set to null to suppress logging. */
  logger?: ((msg: string) => void) | null
}

// ─── Default retryable HTTP status codes ──────────────────────────────────

const RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504])

// ─── Default retryable error code patterns ─────────────────────────────────

const RETRYABLE_ERROR_CODES = new Set([
  'ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'ENOTFOUND',
  'EPIPE', 'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
  'FetchError',
])

// ─── Default retryable error message patterns ──────────────────────────────

const RETRYABLE_MSG_PATTERNS = [
  /api.?call.?limit/i,
  /rate.?limit/i,
  /too many requests/i,
  /service unavailable/i,
  /temporarily unavailable/i,
  /try again later/i,
  /server error/i,
  /internal server error/i,
  /ETIMEDOUT/i,
  /ECONNRESET/i,
  /ECONNREFUSED/i,
  /ENOTFOUND/i,
  /socket hang up/i,
  /network error/i,
  /timeout/i,
] as RegExp[]

// ─── Default error-shape checks ───────────────────────────────────────────

const DEFAULT_TIMEOUT_MS = 30_000

/**
 * Default retryable-error predicate.
 * Returns true for:
 *  - HTTP 408, 425, 429, 5xx
 *  - Network error codes (ECONNRESET, ETIMEDOUT, etc.)
 *  - Error messages matching common rate-limit/transient patterns
 *  - TypeError (typically a network/CORS error)
 *  - DOMException AbortError is NOT retryable (intentional cancellation)
 */
export function isRetryableError(err: unknown): boolean {
  // Intentional cancellation — never retry
  if (err instanceof DOMException && err.name === 'AbortError') return false
  if (err && typeof err === 'object' && (err as any).name === 'AbortError') return false

  // HTTP status code via Response-like object
  if (err && typeof err === 'object' && 'status' in err) {
    const status = (err as { status: number }).status
    if (typeof status === 'number' && RETRYABLE_STATUSES.has(status)) return true
  }

  // Network error codes
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code: string }).code
    if (typeof code === 'string' && RETRYABLE_ERROR_CODES.has(code)) return true
  }

  // Error message patterns
  if (err instanceof Error) {
    const msg = err.message
    if (RETRYABLE_MSG_PATTERNS.some(p => p.test(msg))) return true
  }

  // TypeError is typically a network error in fetch
  if (err instanceof TypeError) return true

  return false
}

/**
 * Parse Retry-After header from a Response-like error object.
 * Returns delay in milliseconds, or null if not available.
 */
export function parseRetryAfter(err: unknown): number | null {
  if (!err || typeof err !== 'object') return null

  // Try headers object
  const headers = (err as Record<string, unknown>).headers
  if (headers && typeof headers === 'object') {
    // Headers may be a Headers instance or a plain object
    const get = (h: Record<string, unknown>, name: string): string | undefined => {
      if (typeof (h as any).get === 'function') return (h as any).get(name)
      return (h as Record<string, string>)[name] || (h as Record<string, string>)[name.toLowerCase()]
    }

    const val = get(headers as Record<string, unknown>, 'retry-after') || get(headers as Record<string, unknown>, 'Retry-After')
    if (val) {
      const seconds = parseInt(val, 10)
      if (!isNaN(seconds) && seconds > 0) return seconds * 1000
    }
  }

  return null
}

// ─── Sleep with AbortSignal support ───────────────────────────────────────

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      cleanup()
      reject(signal!.reason)
    }
    const cleanup = () => signal?.removeEventListener('abort', onAbort)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

// ─── Core retry function ──────────────────────────────────────────────────

/**
 * Wrap an async operation with retry logic.
 *
 * The wrapped function `fn` should throw on any error it considers transient.
 * Return a value to succeed. Errors that are not retryable are re-thrown immediately.
 *
 * @example
 * // Simple fetch with retry
 * const res = await withRetry(() => fetch(url), { label: 'api' })
 * if (!res.ok) throw Object.assign(new Error('HTTP ' + res.status), { status: res.status, headers: res.headers })
 * const data = await res.json()
 *
 * @example
 * // DB operation
 * await withRetry(() => db`UPDATE ...`, { maxRetries: 3, label: 'neon' })
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  options: WithRetryOptions = {},
): Promise<T> {
  const {
    maxRetries = 3,
    baseDelayMs = 1000,
    maxDelayMs = DEFAULT_TIMEOUT_MS,
    signal,
    isRetryable: isRetryableOverride,
    label = '',
    logger,
  } = options

  const log = logger === undefined
    ? (msg: string) => console.log(label ? `[${label}] ${msg}` : msg)
    : logger

  let lastErr: unknown

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn()
    } catch (err) {
      lastErr = err

      // Check if this is the last attempt before computing delay
      const isLastAttempt = attempt >= maxRetries
      if (isLastAttempt) break

      // Check retryability
      const retryable = isRetryableOverride
        ? isRetryableOverride(err)
        : isRetryableError(err)

      if (!retryable) throw err

      // Compute delay: prefer Retry-After, otherwise exponential backoff + jitter
      const retryAfterMs = parseRetryAfter(err)
      const delay = retryAfterMs !== null
        ? Math.min(retryAfterMs, maxDelayMs)
        : Math.min(baseDelayMs * Math.pow(2, attempt) + Math.random() * 200, maxDelayMs)

      if (log) {
        const reason = retryAfterMs !== null ? 'rate-limited (Retry-After)' : `attempt ${attempt + 1} failed`
        log(`${reason}, retrying in ${delay}ms...`)
      }

      await sleep(delay, signal)
    }
  }

  // All retries exhausted
  throw lastErr
}
