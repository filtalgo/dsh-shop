import { randomUUID } from 'node:crypto'

import { GatewayError } from './errors.js'

/**
 * MCP protocol revision this client speaks. The deployed gateway negotiates the same
 * revision; a mismatch surfaces as an ordinary gateway error, never as silent success.
 */
export const GATEWAY_PROTOCOL_VERSION = '2026-07-28'

/** Client identity reported in `_meta`, so gateway traces can separate callers. */
const CLIENT_NAME = 'dsh-shop'

/** First text item of a tool result, the only place the gateway puts its JSON payload. */
function textContentOf(result) {
  const content = Array.isArray(result?.content) ? result.content : []
  return content.find((item) => item && item.type === 'text' && typeof item.text === 'string') || null
}

/**
 * Unwrap the gateway's tool result envelope.
 *
 * The gateway answers `content: [{type:'text', text:'<json>'}]`; the CLI and the hosted
 * agent both `JSON.parse` that first text item and fall back to the raw envelope when the
 * payload is not JSON. Keeping the same rule means one fixture serves both readers.
 */
export function unwrapToolResult(result) {
  const item = textContentOf(result)
  if (!item) return result
  try {
    const parsed = JSON.parse(item.text)
    return parsed && typeof parsed === 'object' ? parsed : result
  } catch {
    return result
  }
}

/** Best readable message from a failed tool result, without leaking payloads. */
function toolErrorMessage(result) {
  const item = textContentOf(result)
  if (item) return item.text.slice(0, 300)
  return '网关工具执行失败'
}

/**
 * The shopping gateway client: JSON-RPC over HTTP, member bearer only.
 *
 * It owns transport concerns (headers, envelope validation, timeout, error mapping) and
 * nothing else; business arguments and idempotency keys belong to the caller.
 */
export function createGatewayClient({
  origin = 'https://filtalgo.com',
  fetchImpl = globalThis.fetch,
  timeoutMs = 8_000,
  clientVersion = '0.0.0',
} = {}) {
  if (!origin) throw new GatewayError('BAD_CONFIG', '缺少网关地址')
  const endpoint = new URL('/gateway/mcp', origin).toString()

  async function post(request, { accessToken, signal, timeoutMs: override, anonymous = false } = {}) {
    if ((typeof accessToken !== 'string' || !accessToken) && !anonymous) {
      throw new GatewayError('MISSING_TOKEN', '缺少会员凭据，需要先完成筛电商城授权')
    }
    const headers = {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'mcp-protocol-version': GATEWAY_PROTOCOL_VERSION,
      'mcp-method': request.method,
    }
    if (accessToken) headers.authorization = `Bearer ${accessToken}`
    if (request.method === 'tools/call') headers['mcp-name'] = request.params.name

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('gateway timeout')), override ?? timeoutMs)
    const onAbort = () => controller.abort(signal.reason)
    if (signal) {
      if (signal.aborted) controller.abort(signal.reason)
      else signal.addEventListener('abort', onAbort, { once: true })
    }

    let response
    try {
      response = await fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(request),
        signal: controller.signal,
      })
    } catch (error) {
      if (signal && signal.aborted) {
        throw new GatewayError('GATEWAY_CANCELLED', '请求已取消', { cause: error })
      }
      if (controller.signal.aborted) {
        throw new GatewayError('GATEWAY_TIMEOUT', '网关超时', { retryable: true, cause: error })
      }
      throw new GatewayError('GATEWAY_NETWORK', '无法连接筛电网关', { retryable: true, cause: error })
    } finally {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
    }

    const text = await response.text()
    let payload
    try {
      payload = text ? JSON.parse(text) : null
    } catch {
      throw new GatewayError('INVALID_GATEWAY_RESPONSE', '网关返回了无法解析的内容', {
        status: response.status,
        retryable: response.status >= 500,
      })
    }

    if (payload && payload.error && typeof payload.error === 'object') {
      const data = payload.error.data && typeof payload.error.data === 'object' ? payload.error.data : {}
      const code = typeof data.code === 'string' && data.code ? data.code : 'MCP_ERROR'
      const message = typeof payload.error.message === 'string' && payload.error.message
        ? payload.error.message
        : '网关返回错误'
      throw new GatewayError(code, message, { status: response.status, details: data })
    }
    if (!response.ok) {
      throw new GatewayError('GATEWAY_HTTP_ERROR', `网关请求失败（${response.status}）`, {
        status: response.status,
        retryable: response.status >= 500,
      })
    }
    if (!payload || payload.jsonrpc !== '2.0' || payload.id !== request.id
      || payload.result === null || typeof payload.result !== 'object' || Array.isArray(payload.result)) {
      throw new GatewayError('INVALID_GATEWAY_RESPONSE', '网关返回的信封不合法')
    }
    return payload.result
  }

  /** Call one gateway tool and return its unwrapped result. */
  async function callTool(name, args = {}, options = {}) {
    const request = {
      jsonrpc: '2.0',
      id: randomUUID(),
      method: 'tools/call',
      params: {
        name,
        arguments: args,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': GATEWAY_PROTOCOL_VERSION,
          'io.modelcontextprotocol/clientCapabilities': {},
          'io.modelcontextprotocol/clientInfo': { name: CLIENT_NAME, version: clientVersion },
        },
      },
    }
    const result = await post(request, options)
    if (result && result.isError === true) {
      throw new GatewayError('MCP_TOOL_ERROR', toolErrorMessage(result), { details: result })
    }
    return unwrapToolResult(result)
  }

  /** List the tools the current bearer may use. */
  async function listTools(options = {}) {
    const request = { jsonrpc: '2.0', id: randomUUID(), method: 'tools/list', params: {} }
    const result = await post(request, options)
    return Array.isArray(result && result.tools) ? result.tools : []
  }

  return { callTool, listTools, endpoint }
}
