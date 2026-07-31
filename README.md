# ts-with-retry

[![npm version](https://img.shields.io/npm/v/ts-with-retry)](https://www.npmjs.com/package/ts-with-retry)
[![MIT License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

A TypeScript retry utility with exponential backoff, jitter, **Retry-After header parsing**, and rate-limit detection.

> Built for [**TweakDeals**](https://tweakdeals.com) — tracking 2,300+ AliExpress tech deals with expert-validated scores. We use this in production for all our external API integrations.

## Why another retry library?

Most retry libs handle the happy path — retry N times with fixed delay. They fall apart when:

- **Servers send `Retry-After` headers** to tell you how long to wait (rate limit, 503 maintenance). Your code shouldn't hammer the server you're recovering.
- **Network errors come in many shapes** — `ECONNRESET`, `ETIMEDOUT`, `socket hang up`, `FetchError`. You want to retry all of them.
- **Rate limits are detected by message content**, not just status codes. Some APIs return 200 with a "rate limit exceeded" body.
- **You need to cancel mid-backoff** — an `AbortSignal` should stop waiting immediately, not after the current delay.

`ts-with-retry` handles all of these out of the box.

## Features

- **Exponential backoff with jitter** — spreads retries to avoid thundering herd
- **Retry-After header parsing** — respects server rate-limit directives
- **Rate-limit detection** — by HTTP status code (429, 502, 503, 504), error code (ECONNRESET, ETIMEDOUT, etc.), and message patterns
- **AbortSignal support** — cancel mid-retry with standard `AbortController`
- **Custom retry predicate** — override what counts as retryable
- **Chainable config** — `maxRetries`, `baseDelayMs`, `maxDelayMs`
- **Zero dependencies** — pure Node.js, no npm baggage
- **Full TypeScript** — types included

## Installation

```bash
npm install ts-with-retry
# or
pnpm add ts-with-retry
```

## Quick Start

```typescript
import { withRetry } from 'ts-with-retry'

// Basic fetch with retry
const response = await withRetry(() => fetch('https://api.example.com/data'), {
  label: 'example-api',
})

// With custom config
const data = await withRetry(
  () => fetch('https://api.example.com/data').then((r) => r.json()),
  { maxRetries: 5, baseDelayMs: 2000, label: 'slow-api' },
)
```

## API

### `withRetry<T>(fn, options?): Promise<T>`

Wrap any async function with retry logic. The function `fn` should throw on transient errors; return a value to succeed.

| Option | Default | Description |
|--------|---------|-------------|
| `maxRetries` | `3` | Max retry attempts. Set to `0` for no retry. |
| `baseDelayMs` | `1000` | Base delay in ms. Actual delay = `min(base * 2^attempt + jitter, maxDelayMs)` |
| `maxDelayMs` | `30000` | Caps exponential growth at 30 seconds. |
| `signal` | — | Optional `AbortSignal` — retries abort if signal fires during backoff. |
| `isRetryable` | — | Custom retryable-error predicate. Default uses status codes + error patterns. |
| `label` | `''` | Label for log messages (e.g. `'tavily'`, `'aliexpress-api'`). |
| `logger` | `console.log` | Optional logger. Set to `null` to suppress all logging. |

### `isRetryableError(err): boolean`

The default retryable-error predicate. Returns `true` for:

- HTTP 408, 425, 429, 500, 502, 503, 504
- Network error codes (`ECONNRESET`, `ETIMEDOUT`, `ECONNREFUSED`, `ENOTFOUND`, `EPIPE`, `EAI_AGAIN`)
- Undici error codes (`UND_ERR_CONNECT_TIMEOUT`, `UND_ERR_HEADERS_TIMEOUT`, `UND_ERR_SOCKET`)
- Error messages matching rate-limit and transient-failure patterns
- `TypeError` (typical fetch network error)
- **NOT** `AbortError` (intentional cancellation never retries)

### `parseRetryAfter(err): number | null`

Parse `Retry-After` header from a Response-like error object. Returns delay in milliseconds, or `null` if not available. Handles both `Headers` instances and plain-object headers.

## Advanced Usage

### Custom retry predicate

```typescript
const data = await withRetry(() => fetch(url).then((r) => r.json()), {
  maxRetries: 3,
  isRetryable: (err) => {
    if (err instanceof MyApiError && err.code === 'RATE_LIMITED') return true
    return isRetryableError(err) // fall back to defaults
  },
})
```

### Suppress logging

```typescript
await withRetry(() => fetch(url), { logger: null })
```

### Controlled cancellation

```typescript
const controller = new AbortController()
setTimeout(() => controller.abort(), 5000)

try {
  await withRetry(() => fetch(url), { signal: controller.signal })
} catch (err) {
  if (err instanceof DOMException && err.name === 'AbortError') {
    console.log('Operation cancelled after 5 seconds')
  }
}
```

## Real-world use

At [**TweakDeals**](https://tweakdeals.com), we integrate with 10+ external APIs (AliExpress, Tavily, Brave, YouTube, Reddit). This retry utility handles all our production traffic — it's been battle-tested against real rate limits, transient network failures, and API downtime across thousands of daily requests.

## License

MIT © [TweakDeals](https://tweakdeals.com)
