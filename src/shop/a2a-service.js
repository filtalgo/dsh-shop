import { normalizeCustomerServiceUrl, rewriteToActiveMallOrigin } from '../env-origin.js'
import { encodeMachineBlock } from './machine.js'
import { customerServiceCacheKeys } from './service-cache.js'
import { timing } from './timing.js'

/**
 * Customer-service entry through the hosted A2A shopping agent.
 *
 * The gateway's member-token path requires the `customer_service:open` OAuth scope,
 * which the authorization service does not register. The hosted agent has its own
 * delegation flow and can resolve the store-owned customer-service entry after the user
 * authorizes that delegation. This adapter keeps that fallback inside the plugin: the
 * browser still talks to the local `/shop` command, while the Control client owns the
 * separate guest + delegation authorization.
 */
const OPS = [
  'customer-service-a2a-open',
  'customer-service-a2a-authorize',
]

export function isA2AServiceOp(op) {
  return OPS.includes(op)
}

export function a2aServiceOpNames() {
  return OPS.slice()
}

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** The command form carries the scene fields in one percent-encoded payload token. */
function inputOf(args) {
  let input = args && typeof args === 'object' ? args : {}
  if (typeof input.payload === 'string' && input.payload) {
    try {
      const decoded = JSON.parse(decodeURIComponent(input.payload))
      if (decoded && typeof decoded === 'object') input = { ...input, ...decoded }
    } catch {
      /* execution reports an empty scene as general */
    }
  }
  return input
}

function customerServiceUrl(answer) {
  const matches = String(answer || '').match(/https:\/\/[^\s)\]>"']+/gu) || []
  return matches.find((url) => /(customer|service|chat|\bim\b)/iu.test(url)) || matches[0] || ''
}

function payloadOf(result) {
  const answer = text(result && result.answer)
  const authorization = result && result.authorization && typeof result.authorization === 'object'
    ? {
        url: rewriteToActiveMallOrigin(text(result.authorization.url)),
        expiresAt: Number.isFinite(result.authorization.expiresAt) ? result.authorization.expiresAt : 0,
      }
    : null
  // The hosted agent publishes the link as a `filtalgo.commerce.customer_service` document;
  // the answer text leaves a blank where the card goes, so text parsing alone finds nothing.
  const document = result && result.customerService && typeof result.customerService === 'object'
    ? result.customerService
    : null
  const documentUrl = document && typeof document.url === 'string' ? text(document.url) : ''
  const url = normalizeCustomerServiceUrl(documentUrl || customerServiceUrl(answer))
  const rawChannel = document && typeof document.channel === 'string' ? document.channel : ''
  const isMobileUrl = (() => {
    if (!url) return false
    try {
      const parsed = new URL(url)
      return /^(pre-|dev-)?m\.filtalgo\.com$/i.test(parsed.hostname)
        && parsed.pathname === '/pages/im/index'
    } catch {
      return false
    }
  })()
  const channel = isMobileUrl ? 'mobile_h5' : rawChannel
  const storeName = document && typeof document.storeName === 'string' ? document.storeName : ''
  return { answer, authorization, url, channel, storeName }
}

function blockFor(result, scene, at) {
  const { answer, authorization, url, channel, storeName } = payloadOf(result)
  const status = authorization ? 'waiting' : url ? 'ready' : 'answer'
  const summary = status === 'waiting'
    ? '客服入口需要先在筛电完成授权'
    : status === 'ready'
      ? '已获取商家客服入口'
      : '已完成客服查询'
  return encodeMachineBlock(summary, {
    kind: 'customer-service',
    source: 'a2a',
    scene,
    status,
    url,
    ...(channel ? { channel } : {}),
    ...(storeName ? { storeName } : {}),
    answer: answer.slice(0, 1200),
    authorization,
    at,
  })
}

/**
 * Stable cache keys for one customer-service target.
 *
 * Order/after-sale keys are the document number itself. Product keys prefer the goods id (that
 * is what product cards and the model tool usually carry) and add the SKU as an alias, so a
 * prefetched product page and a chat-tool call that only knows the SKU share one entry. Anything
 * without an identity returns no keys (never a wildcard).
 */
function cacheKeysOf(input) {
  return customerServiceCacheKeys({
    scene: text(input && input.scene) || 'general',
    orderSn: text(input && input.orderSn),
    afterSaleSn: text(input && input.afterSaleSn),
    goodsId: text(input && input.goodsId),
    skuId: text(input && input.skuId),
    storeId: text(input && input.storeId),
  })
}

/** The A2A service polls faster than discovery: the agent answers a link lookup quickly. */
const SERVICE_POLL_INTERVAL_MS = 600

export function createA2AServiceOps({ client, cache = null, now = () => Date.now() } = {}) {
  /** A conversation may already have an unfinished request (for example shop_chat). */
  async function requestService(conversation, message) {
    const options = { timeoutMs: 30_000, kind: 'customer-service', pollIntervalMs: SERVICE_POLL_INTERVAL_MS }
    try {
      return await client.send(conversation, message, options)
    } catch (error) {
      const code = error && typeof error.code === 'string' ? error.code : ''
      if (/PENDING|RESUME|IN[_ ]?PROGRESS/iu.test(code)) {
        return client.resume(conversation, options)
      }
      throw error
    }
  }

  async function execute({ op, args = {}, sessionId = 'default' }) {
    if (!isA2AServiceOp(op)) return { kind: 'error', text: `未知操作「${op}」` }
    if (!client) return { kind: 'error', text: 'A2A 客服通道未配置' }
    const conversation = sessionId || 'default'
    const startedAt = now()
    const at = startedAt
    try {
      if (op === 'customer-service-a2a-open') {
        const input = inputOf(args)
        const scene = text(input.scene) || 'general'
        const cacheKeys = cacheKeysOf(input)
        // A pending device authorization owns this conversation's Control session; settle it
        // first so an already-approved browser grant transitions directly to customer service
        // instead of re-opening the same "authorization confirmed" URL forever.
        const pending = typeof client.serviceAuthorizationState === 'function'
          ? await client.serviceAuthorizationState(conversation).catch(() => null)
          : null
        if (pending && pending.pending) {
          const settled = typeof client.completeAuthorization === 'function'
            ? await client.completeAuthorization(conversation, { timeoutMs: 6_000, maxPolls: 1 }).catch(() => null)
            : null
          if (settled && settled.status === 'authorized') {
            const settledPayload = settled.result ? payloadOf(settled.result) : null
            if (settledPayload && settledPayload.url) {
              if (cache && !settledPayload.authorization) {
                for (const cacheKey of cacheKeys) {
                  await cache.put(cacheKey, {
                    url: settledPayload.url,
                    channel: settledPayload.channel,
                    storeName: settledPayload.storeName,
                  }).catch(() => null)
                }
              }
              return { kind: 'success', text: blockFor(settled.result, scene, at) }
            }
            // Grant is now active without a replayed CS result; fall through to requestService.
          } else if (settled && (settled.status === 'expired' || settled.status === 'failed' || settled.status === 'none')) {
            // Pending challenge is no longer valid; fall through to start a fresh lookup/grant.
          } else {
            return {
              kind: 'success',
              text: blockFor({
                status: 'waiting',
                answer: '服务授权还没有完成，请先在账号页完成授权后再获取客服入口。',
                authorization: {
                  url: (settled && settled.url) || pending.pending.url,
                  expiresAt: (settled && settled.expiresAt) || pending.pending.expiresAt,
                },
              }, scene, at),
            }
          }
        }
        const title = text(input.title)
        const orderSn = text(input.orderSn)
        const goodsId = text(input.goodsId)
        const skuId = text(input.skuId)
        const afterSaleSn = text(input.afterSaleSn)
        // A previously resolved entry is a pure cache hit: no hosted-agent round trip at all.
        if (cache) {
          for (const cacheKey of cacheKeys) {
            const cached = await cache.get(cacheKey).catch(() => null)
            if (!cached) continue
            timing('a2a.customer_service', { cacheHit: true, ms: now() - startedAt })
            return {
              kind: 'success',
              text: blockFor({
                status: 'completed',
                answer: '',
                customerService: { url: cached.url, channel: cached.channel, storeName: cached.storeName },
                authorization: null,
              }, scene, at),
            }
          }
        }
        const detail = [
          title ? `商品：${title}` : '',
          orderSn ? `订单号：${orderSn}` : '',
          goodsId ? `商品编号：${goodsId}` : '',
          skuId ? `规格编号：${skuId}` : '',
          afterSaleSn ? `售后单号：${afterSaleSn}` : '',
        ].filter(Boolean).join('；')
        const result = await requestService(conversation, `请获取商家客服入口。场景：${scene}${detail ? `；${detail}` : ''}。只返回商城官方客服入口链接，不要创建聊天。`)
        const payload = payloadOf(result)
        timing('a2a.customer_service', {
          cacheHit: false,
          ms: now() - startedAt,
          ready: Boolean(payload.url),
          waiting: Boolean(payload.authorization),
        })
        if (cache) {
          if (payload.url && !payload.authorization) {
            // Write every alias so a later caller that only knows the SKU still hits the entry.
            for (const cacheKey of cacheKeys) {
              await cache.put(cacheKey, { url: payload.url, channel: payload.channel, storeName: payload.storeName }).catch(() => null)
            }
          }
        }
        return {
          kind: 'success',
          text: blockFor(result, scene, at),
        }
      }
      // Complete the hosted-agent delegation, then return the resumed result if it exists.
      const result = await client.completeAuthorization(conversation)
      if (result && result.status === 'authorized' && result.result) {
        const settledPayload = payloadOf(result.result)
        if (cache && settledPayload.url && !settledPayload.authorization) {
          const input = inputOf(args)
          const doc = result.result.customerService && typeof result.result.customerService === 'object'
            ? result.result.customerService
            : {}
          const authCacheKeys = customerServiceCacheKeys({
            scene: text(doc.scene) || text(input.scene) || 'general',
            orderSn: text(doc.orderSn) || text(input.orderSn),
            afterSaleSn: text(doc.afterSaleSn) || text(input.afterSaleSn),
            goodsId: text(doc.goodsId) || text(input.goodsId),
            skuId: text(doc.skuId) || text(input.skuId),
            storeId: text(doc.storeId) || text(input.storeId),
          })
          for (const cacheKey of authCacheKeys) {
            await cache.put(cacheKey, {
              url: settledPayload.url,
              channel: settledPayload.channel,
              storeName: settledPayload.storeName,
            }).catch(() => null)
          }
        }
        return { kind: 'success', text: blockFor(result.result, 'customer-service', at) }
      }
      return {
        kind: 'success',
        text: encodeMachineBlock(
          result && result.status === 'authorized' ? '授权完成，请重新获取客服入口' : '客服授权尚未完成',
          {
            kind: 'customer-service',
            source: 'a2a',
            status: result && result.status === 'authorized' ? 'authorized' : 'waiting',
            url: '',
            authorization: null,
            at,
          },
        ),
      }
    } catch (error) {
      return {
        kind: 'error',
        text: `客服通道请求失败：${error instanceof Error ? error.message : String(error)}`,
      }
    }  }

  /**
   * Cache-only lookup for callers that have a cheaper gateway path on a miss.
   * Never sends an A2A request, so a miss costs nothing.
   */
  async function cached(args = {}) {
    if (!cache) return null
    const input = inputOf(args)
    for (const key of cacheKeysOf(input)) {
      const hit = await cache.get(key).catch(() => null)
      if (hit) return hit
    }
    return null
  }

  return { execute, ops: OPS, cached }
}
