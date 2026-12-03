import { ControlError } from './errors.js'

const DEFAULT_RETRY_AFTER_MS = 2_000
const MAX_RETRY_AFTER_MS = 30_000

/** `Retry-After` is either delta seconds or an HTTP date; both collapse to a bounded delay. */
function parseRetryAfter(headerValue) {
  if (!headerValue) return DEFAULT_RETRY_AFTER_MS
  const seconds = Number(headerValue)
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS)
  }
  const at = Date.parse(headerValue)
  if (Number.isFinite(at)) {
    return Math.min(Math.max(at - Date.now(), 0), MAX_RETRY_AFTER_MS)
  }
  return DEFAULT_RETRY_AFTER_MS
}

function isRetryableStatus(status) {
  return status === 429 || status === 408 || (status >= 500 && status <= 599)
}

/**
 * Thin JSON transport for the Control public API.
 *
 * Redirects are refused: the protocol never allows the client to follow a redirect with a
 * bearer token. Only 429 is retried automatically, because it carries an explicit interval;
 * everything else is surfaced so the caller can decide between `resume` and failure.
 */
export function createTransport({
  origin,
  fetchImpl = globalThis.fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  maxRateLimitRetries = 2,
} = {}) {
  if (!origin) throw new ControlError('BAD_CONFIG', 'Control origin 未配置')
  if (typeof fetchImpl !== 'function') throw new ControlError('BAD_CONFIG', '当前运行环境没有 fetch')
  const base = String(origin).replace(/\/+$/, '')

  async function sendOnce(method, path, options) {
    const { body, token, headers = {}, signal } = options
    const init = {
      method,
      redirect: 'error',
      signal,
      headers: { accept: 'application/json', ...headers },
    }
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    if (token) init.headers.authorization = `Bearer ${token}`

    let response
    try {
      response = await fetchImpl(`${base}${path}`, init)
    } catch (error) {
      if (error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
        throw new ControlError('ABORTED', '请求已取消', { retryable: true, cause: error })
      }
      throw new ControlError('NETWORK', '无法连接筛电服务，请检查网络后重试', { retryable: true, cause: error })
    }

    const text = await response.text().catch(() => '')
    let json = null
    if (text) {
      try {
        json = JSON.parse(text)
      } catch {
        json = null
      }
    }

    if (!response.ok) {
      const status = response.status
      const detail =
        (json && (json.message || json.error || json.detail)) ||
        (text ? text.slice(0, 200) : '')
      const retryable = isRetryableStatus(status)
      throw new ControlError(`HTTP_${status}`, detail || `筛电服务返回 ${status}`, {
        status,
        retryable,
        retryAfterMs: status === 429 ? parseRetryAfter(response.headers.get('retry-after')) : 0,
      })
    }

    return json
  }

  async function request(method, path, options = {}) {
    let attempt = 0
    for (;;) {
      try {
        return await sendOnce(method, path, options)
      } catch (error) {
        const retryableRateLimit = error instanceof ControlError && error.code === 'HTTP_429'
        if (!retryableRateLimit || attempt >= maxRateLimitRetries) throw error
        attempt += 1
        await sleep(error.retryAfterMs || DEFAULT_RETRY_AFTER_MS)
      }
    }
  }

  return {
    request,
    get: (path, options) => request('GET', path, options),
    post: (path, options) => request('POST', path, options),
    delete: (path, options) => request('DELETE', path, options),
    origin: base,
  }
}
