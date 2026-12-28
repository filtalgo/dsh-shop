import { isAuthError } from '../gateway/errors.js'
import { buildMobileCustomerServiceUrl, normalizeCustomerServiceUrl, rewriteToActiveMallOrigin } from '../env-origin.js'
import { identifier, intInRange } from './args.js'
import {
  authRequiredResult,
  failureResult,
  idempotencyKey,
  recordSample,
  withAuthToken,
} from './common.js'
import { decodeMachineBlock, encodeMachineBlock, machineSummary } from './machine.js'
import { customerServiceUrlFrom } from './customer-link.js'
import { buildCustomerServicePrompt, customerServiceCacheKeys } from './service-cache.js'

/**
 * Stamp the machine block with the operation that produced it.
 *
 * Readers (projection, client revalidation) need to tell a mutation — 售后申请/取消/退货运单 —
 * from a plain read, because only mutations invalidate the order list and detail.
 *
 * @param {string} text encoded machine block
 * @param {string} op executed service operation
 * @returns {string} the block, now carrying `op`
 */
function withServiceOp(text, op) {
  const block = decodeMachineBlock(text)
  if (!block) return text
  return encodeMachineBlock(machineSummary(text) || '完成', { ...block, op })
}


const OPS = [
  'logistics-get',
  'after-sale-list',
  'after-sale-get',
  'after-sale-reasons',
  'after-sale-apply-info',
  'after-sale-create',
  'after-sale-cancel',
  'after-sale-return-logistics',
  'after-sale-return-traces',
  'after-sale-return-address',
  'customer-service-open',
]

export function isServiceOp(op) {
  return OPS.includes(op)
}

export function serviceOpNames() {
  return OPS.slice()
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null
}

function text(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return ''
}

function numberValue(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string' && value.trim()) {
      const parsed = Number(value)
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return null
}

function payload(args) {
  let raw = args
  if (typeof args.payload === 'string' && args.payload) {
    try {
      const decoded = JSON.parse(decodeURIComponent(args.payload))
      if (decoded && typeof decoded === 'object') raw = { ...args, ...decoded }
    } catch {
      /* validation below reports the missing field */
    }
  }
  return raw
}

function rowOf(result, keys) {
  const root = object(result) || {}
  for (const key of keys) if (root[key] && typeof root[key] === 'object') return root[key]
  return root
}

function rewriteBuyerLinksMap(links) {
  const map = object(links)
  if (!map) return links
  const out = {}
  for (const [key, value] of Object.entries(map)) {
    out[key] = typeof value === 'string' ? rewriteToActiveMallOrigin(value) : value
  }
  return out
}

function normalizeAfterSale(value) {
  const row = object(value)
  if (!row) return null
  return {
    ...row,
    ...(row.buyer_links ? { buyer_links: rewriteBuyerLinksMap(row.buyer_links) } : {}),
    ...(row.selected_buyer_links ? { selected_buyer_links: rewriteBuyerLinksMap(row.selected_buyer_links) } : {}),
    ...(typeof row.url === 'string' ? { url: rewriteToActiveMallOrigin(row.url) } : {}),
    ...(typeof row.detail_url === 'string' ? { detail_url: rewriteToActiveMallOrigin(row.detail_url) } : {}),
    ...(typeof row.after_sale_detail_url === 'string' ? { after_sale_detail_url: rewriteToActiveMallOrigin(row.after_sale_detail_url) } : {}),
    afterSaleSn: text(row.after_sale_sn, row.afterSaleSn, row.sn),
    orderSn: text(row.order_sn, row.orderSn),
    serviceType: text(row.service_type, row.serviceType),
    serviceStatus: text(row.service_status, row.serviceStatus, row.status),
    amount: numberValue(row.amount, row.actual_refund_price, row.apply_refund_price),
    items: Array.isArray(row.items) ? row.items : [],
  }
}

function afterSaleList(result) {
  const root = object(result) || {}
  const rows = Array.isArray(root.after_sales)
    ? root.after_sales
    : (Array.isArray(root.items) ? root.items : (Array.isArray(root.list) ? root.list : []))
  const page = object(root.page) || { number: 1, size: 10, hasMore: false }
  return { afterSales: rows.map(normalizeAfterSale).filter(Boolean), page }
}

function context(args, sessionId, step, parts = []) {
  return {
    idempotency_key: idempotencyKey({ sessionId, op: `service:${step}`, parts, rev: args.rev }),
  }
}

function requireText(value, label) {
  const parsed = identifier(value)
  return parsed ? null : `缺少 ${label}`
}

function extractStoreInfo(payload) {
  const candidates = []
  if (Array.isArray(payload)) {
    if (payload[0]) candidates.push(payload[0])
  } else {
    const root = object(payload)
    if (root) {
      if (object(root.order)) candidates.push(root.order)
      if (object(root.after_sale)) candidates.push(root.after_sale)
      if (object(root.afterSale)) candidates.push(root.afterSale)
      if (object(root.spu)) candidates.push(root.spu)
      if (object(root.product)) candidates.push(root.product)
      if (Array.isArray(root.products) && object(root.products[0])) candidates.push(root.products[0])
      if (Array.isArray(root.items) && object(root.items[0])) candidates.push(root.items[0])
      if (Array.isArray(root.data) && object(root.data[0])) candidates.push(root.data[0])
      if (object(root.data)) candidates.push(root.data)
      if (object(root.trust) && object(root.trust.store)) candidates.push(root.trust.store)
      candidates.push(root)
    }
  }
  let storeId = ''
  let storeName = ''
  let goodsId = ''
  let skuId = ''
  let orderSn = ''
  for (const row of candidates) {
    if (!storeId) storeId = identifier(row.storeId) || identifier(row.store_id) || ''
    if (!storeName) storeName = text(row.storeName, row.store_name)
    if (!goodsId) goodsId = identifier(row.goodsId) || identifier(row.goods_id) || identifier(row.spuId) || identifier(row.spu_id) || ''
    if (!skuId) skuId = identifier(row.skuId) || identifier(row.sku_id) || ''
    if (!orderSn) orderSn = identifier(row.orderSn) || identifier(row.order_sn) || ''
  }
  return { storeId, storeName, goodsId, skuId, orderSn }
}

/**
 * @param {{ auth: object, gateway: object, metrics?: object, serviceCache?: object | null, orderStoreCache?: Map<string, object> | object | null, now?: () => number, timeoutMs?: number }} deps
 */
export function createServiceOps({
  auth,
  gateway,
  metrics,
  serviceCache = null,
  orderStoreCache = null,
  now = () => Date.now(),
  timeoutMs = 10_000,
}) {
  function record(op, startedAt, result) {
    recordSample({ metrics, now, op, startedAt, result })
  }

  async function authRequired(op) {
    return authRequiredResult({ auth, op, now })
  }

  async function execute({ op, args = {}, sessionId = 'default' }) {
    if (!isServiceOp(op)) return { kind: 'error', text: `未知服务操作「${op}」` }
    const startedAt = now()
    const at = startedAt
    const input = payload(args)
    const orderSn = identifier(input.order) || identifier(input.orderSn) || identifier(input.order_sn)
    const afterSaleSn = identifier(input.afterSale) || identifier(input.afterSaleSn) || identifier(input.after_sale_sn)
    const failures = {
      'logistics-get': requireText(orderSn, '--order'),
      'after-sale-get': requireText(afterSaleSn, '--after-sale'),
      'after-sale-cancel': requireText(afterSaleSn, '--after-sale'),
      'after-sale-return-traces': requireText(afterSaleSn, '--after-sale'),
      'after-sale-return-address': requireText(afterSaleSn, '--after-sale'),
    }
    if (failures[op]) {
      const result = { kind: 'error', text: failures[op] }
      record(op, startedAt, result)
      return result
    }

    if (op === 'customer-service-open') {
      const scene = identifier(input.scene) || 'general'
      const goodsId = identifier(input.goodsId) || identifier(input.goods_id) || ''
      const skuId = identifier(input.skuId) || identifier(input.sku_id) || ''
      const storeId = identifier(input.storeId) || identifier(input.store_id) || ''
      const storeName = text(input.storeName, input.store_name)
      const cacheKeys = customerServiceCacheKeys({ scene, orderSn, afterSaleSn, goodsId, skuId, storeId })

      // Step 1: 0ms local cache lookup
      if (serviceCache) {
        for (const cacheKey of cacheKeys) {
          const hit = await serviceCache.get(cacheKey).catch(() => null)
          if (!hit || typeof hit.url !== 'string') continue
          const url = normalizeCustomerServiceUrl(hit.url)
          if (!url) continue
          const result = {
            kind: 'success',
            text: withServiceOp(encodeMachineBlock('已获取客服入口（缓存）', {
              kind: 'customer-service',
              scene,
              source: 'cache',
              status: 'ready',
              orderSn: orderSn || null,
              url,
              ...(hit.channel ? { channel: hit.channel } : {}),
              ...(hit.storeName ? { storeName: hit.storeName } : {}),
              at,
            }), op),
          }
          record(op, startedAt, result)
          return result
        }
      }

      // Step 2: <1s MCP direct call only when authorized and grantedScope includes customer_service:open
      const authState = typeof auth?.state === 'function' ? await auth.state().catch(() => null) : null
      const grantedScope = typeof authState?.scope === 'string' ? authState.scope.trim() : ''
      const hasCustomerServiceScope = authState?.authorized === true
        && Boolean(grantedScope)
        && grantedScope.split(/[\s,]+/).includes('customer_service:open')

      if (hasCustomerServiceScope) {
        try {
          const outcome = await withAuthToken({ auth, now }, async (token) => {
            const result = await gateway.callTool('shopping.customer_service.open', {
              scene,
              ...(storeId ? { store_id: storeId } : {}),
              ...(goodsId ? { goods_id: goodsId } : {}),
              ...(skuId ? { sku_id: skuId } : {}),
              ...(orderSn ? { order_sn: orderSn } : {}),
              ...(afterSaleSn ? { after_sale_sn: afterSaleSn } : {}),
            }, { accessToken: token, timeoutMs })
            const url = normalizeCustomerServiceUrl(customerServiceUrlFrom(result))
            const resolvedStoreName = text(result?.store_name, result?.storeName, result?.entry?.store_name, storeName)
            if (url && serviceCache) {
              for (const cacheKey of cacheKeys) {
                await serviceCache.put(cacheKey, {
                  url,
                  channel: 'mobile_h5',
                  ...(resolvedStoreName ? { storeName: resolvedStoreName } : {}),
                }).catch(() => null)
              }
            }
            if (!url) return ''
            return encodeMachineBlock('已获取客服入口', {
              kind: 'customer-service',
              scene,
              source: 'gateway',
              status: 'ready',
              orderSn: orderSn || null,
              url,
              result,
              warning: false,
              at,
            })
          })
          if (!outcome.auth && outcome.value) {
            const result = { kind: 'success', text: withServiceOp(outcome.value, op) }
            record(op, startedAt, result)
            return result
          }
        } catch (error) {
          if (!(isAuthError(error) && error.code === 'AUTH_REQUIRED')) {
            const failed = failureResult(error)
            record(op, startedAt, failed)
            return failed
          }
        }
      }

      // Step 3: Resolve store_id directly from existing read APIs/cache and synthesize M-site H5 IM link (<300ms, never A2A).
      let resolvedStoreId = storeId
      let resolvedStoreName = storeName
      let resolvedGoodsId = goodsId
      let resolvedSkuId = skuId
      let resolvedOrderSn = orderSn

      const applyStoreInfo = (info) => {
        if (!info || typeof info !== 'object') return
        if (!resolvedStoreId && info.storeId) resolvedStoreId = info.storeId
        if (!resolvedStoreName && info.storeName) resolvedStoreName = info.storeName
        if (!resolvedGoodsId && info.goodsId) resolvedGoodsId = info.goodsId
        if (!resolvedSkuId && info.skuId) resolvedSkuId = info.skuId
        if (!resolvedOrderSn && info.orderSn) resolvedOrderSn = info.orderSn
      }

      const saveOrderStore = (sn, sId, sName) => {
        if (!orderStoreCache || typeof orderStoreCache.set !== 'function' || !sn || !sId) return
        if (typeof orderStoreCache.delete === 'function') orderStoreCache.delete(sn)
        orderStoreCache.set(sn, { storeId: sId, ...(sName ? { storeName: sName } : {}) })
        if (orderStoreCache.size > 200 && typeof orderStoreCache.keys === 'function' && typeof orderStoreCache.delete === 'function') {
          const oldest = orderStoreCache.keys().next().value
          if (oldest !== undefined) orderStoreCache.delete(oldest)
        }
      }

      const readCachedOrderStore = (sn) => {
        if (!sn || !orderStoreCache || typeof orderStoreCache.get !== 'function') return
        const hit = orderStoreCache.get(sn)
        if (hit && typeof hit === 'object') applyStoreInfo(hit)
      }

      const fetchOrderStore = async (sn) => {
        if (!sn || authState?.authorized !== true) return
        const outcome = await withAuthToken({ auth, now }, (token) => (
          gateway.callTool('shopping.order.get', { order_sn: sn }, { accessToken: token, timeoutMs })
        )).catch(() => null)
        if (!outcome || outcome.auth || !outcome.value) return
        const info = extractStoreInfo(outcome.value)
        applyStoreInfo(info)
        if (info.storeId) saveOrderStore(sn, info.storeId, info.storeName)
      }

      const fetchAfterSaleStore = async (sn) => {
        if (!sn || authState?.authorized !== true) return
        const outcome = await withAuthToken({ auth, now }, (token) => (
          gateway.callTool('shopping.after_sale.get', { after_sale_sn: sn }, { accessToken: token, timeoutMs })
        )).catch(() => null)
        if (!outcome || outcome.auth || !outcome.value) return
        const info = extractStoreInfo(outcome.value)
        applyStoreInfo(info)
        if (info.storeId && (info.orderSn || resolvedOrderSn)) {
          saveOrderStore(info.orderSn || resolvedOrderSn, info.storeId, info.storeName)
        }
      }

      if (!resolvedStoreId) {
        if (scene === 'order' || (resolvedOrderSn && !afterSaleSn)) {
          readCachedOrderStore(resolvedOrderSn)
          if (!resolvedStoreId) await fetchOrderStore(resolvedOrderSn)
        } else if (scene === 'after_sale' || afterSaleSn) {
          readCachedOrderStore(resolvedOrderSn)
          if (!resolvedStoreId && afterSaleSn) await fetchAfterSaleStore(afterSaleSn)
          if (!resolvedStoreId && resolvedOrderSn) {
            readCachedOrderStore(resolvedOrderSn)
            if (!resolvedStoreId) await fetchOrderStore(resolvedOrderSn)
          }
        } else if (scene === 'product' || resolvedGoodsId || resolvedSkuId) {
          if (resolvedGoodsId) {
            const spu = await gateway.callTool('get_spu_detail', { goods_id: resolvedGoodsId }, { anonymous: true, timeoutMs }).catch(() => null)
            if (spu) applyStoreInfo(extractStoreInfo(spu))
          }
          if (!resolvedStoreId && (resolvedSkuId || resolvedGoodsId)) {
            const details = await gateway.callTool('get_product_details', { productIds: [resolvedSkuId || resolvedGoodsId] }, { anonymous: true, timeoutMs }).catch(() => null)
            if (details) applyStoreInfo(extractStoreInfo(details))
          }
        }
      }

      if (resolvedStoreId) {
        const directUrl = buildMobileCustomerServiceUrl({
          storeId: resolvedStoreId,
          scene,
          goodsId: resolvedGoodsId,
          skuId: resolvedSkuId,
          orderSn: resolvedOrderSn,
          afterSaleSn,
        })
        if (directUrl) {
          const allKeys = [...new Set([
            ...cacheKeys,
            ...customerServiceCacheKeys({
              scene,
              orderSn: resolvedOrderSn,
              afterSaleSn,
              goodsId: resolvedGoodsId,
              skuId: resolvedSkuId,
              storeId: resolvedStoreId,
            }),
          ])]
          if (serviceCache) {
            for (const cacheKey of allKeys) {
              await serviceCache.put(cacheKey, {
                url: directUrl,
                channel: 'mobile_h5',
                ...(resolvedStoreName ? { storeName: resolvedStoreName } : {}),
              }).catch(() => null)
            }
          }
          const synthesized = {
            kind: 'success',
            text: withServiceOp(encodeMachineBlock('已获取客服入口', {
              kind: 'customer-service',
              scene,
              source: 'store-link',
              status: 'ready',
              orderSn: resolvedOrderSn || null,
              storeId: resolvedStoreId,
              ...(resolvedStoreName ? { storeName: resolvedStoreName } : {}),
              url: directUrl,
              at,
            }), op),
          }
          record(op, startedAt, synthesized)
          return synthesized
        }
      }

      // Only when store_id cannot be resolved at all, prompt the user to ask the assistant (still zero A2A calls).
      const prompt = buildCustomerServicePrompt({
        ...input,
        orderSn: resolvedOrderSn,
        afterSaleSn,
        ...(resolvedStoreName ? { storeName: resolvedStoreName } : {}),
      })
      const fastReturn = {
        kind: 'success',
        text: withServiceOp(encodeMachineBlock('请通过对话助手获取商家客服入口', {
          kind: 'customer-service',
          scene,
          source: 'fast-path',
          status: 'needs_agent_auth',
          needs_agent_auth: true,
          orderSn: resolvedOrderSn || null,
          url: '',
          prompt,
          at,
        }), op),
      }
      record(op, startedAt, fastReturn)
      return fastReturn
    }

    try {
      const outcome = await withAuthToken({ auth, now }, async (token) => {
        const call = (name, callArgs) => gateway.callTool(name, callArgs, { accessToken: token, timeoutMs })

        if (op === 'logistics-get') {
          const result = await call('shopping.logistics.get', {
            order_sn: orderSn,
            include_traces: true,
            include_items: true,
          })
          const customerServiceUrl = customerServiceUrlFrom(result)
          return encodeMachineBlock('已读取物流信息', {
            kind: 'logistics',
            orderSn,
            result,
            ...(customerServiceUrl ? { customerServiceUrl } : {}),
            at,
          })
        }
        if (op === 'after-sale-list') {
          const page = intInRange(input.page, 1, 50) || 1
          const result = await call('shopping.after_sale.list', {
            ...(orderSn ? { order_sn: orderSn } : {}),
            ...(identifier(input.status) ? { service_status: identifier(input.status) } : {}),
            ...(identifier(input.serviceType) ? { service_type: identifier(input.serviceType) } : {}),
            page_number: page,
            page_size: 10,
          })
          return encodeMachineBlock('已读取售后列表', {
            kind: 'after-sales',
            orderSn: orderSn || null,
            ...afterSaleList(result),
            at,
          })
        }
        if (op === 'after-sale-get') {
          const result = await call('shopping.after_sale.get', {
            after_sale_sn: afterSaleSn,
            include_logs: true,
            include_store_address: true,
          })
          const customerServiceUrl = customerServiceUrlFrom(result)
          return encodeMachineBlock('已读取售后详情', {
            kind: 'after-sale',
            afterSale: normalizeAfterSale(rowOf(result, ['after_sale'])),
            raw: result,
            ...(customerServiceUrl ? { customerServiceUrl } : {}),
            at,
          })
        }
        if (op === 'after-sale-reasons') {
          const serviceType = identifier(input.serviceType) || 'RETURN_MONEY'
          const result = await call('shopping.after_sale.list_reasons', { service_type: serviceType })
          return encodeMachineBlock('已加载售后原因', {
            kind: 'after-sale-reasons',
            serviceType,
            result,
            at,
          })
        }
        if (op === 'after-sale-apply-info') {
          const orderItemSn = identifier(input.orderItem) || identifier(input.orderItemSn)
          if (!orderItemSn) return { error: '缺少 --order-item' }
          const result = await call('shopping.after_sale.get_apply_info', { order_item_sn: orderItemSn })
          return encodeMachineBlock('已读取售后申请信息', {
            kind: 'after-sale-apply-info',
            result,
            at,
          })
        }
        if (op === 'after-sale-create') {
          const orderItemSn = identifier(input.orderItemSn) || identifier(input.orderItem)
          const goodsId = identifier(input.goodsId)
          const skuId = identifier(input.skuId)
          const serviceType = identifier(input.serviceType) || 'RETURN_MONEY'
          const num = intInRange(input.num, 1, 999)
          const reason = identifier(input.reason)
          if (!orderItemSn || !goodsId || !skuId || !num || !reason) {
            return { error: '创建售后需要 orderItemSn、goodsId、skuId、num、reason' }
          }
          const result = await call('shopping.after_sale.create', {
            order_item_sn: orderItemSn,
            goods_id: goodsId,
            sku_id: skuId,
            service_type: serviceType,
            num,
            reason,
            ...(identifier(input.problemDesc) ? { problem_desc: identifier(input.problemDesc) } : {}),
            ...(identifier(input.images) ? { images: identifier(input.images) } : {}),
            ...(numberValue(input.applyRefundPrice) !== null ? { apply_refund_price: String(numberValue(input.applyRefundPrice)) } : {}),
            ...(identifier(input.refundWay) ? { refund_way: identifier(input.refundWay) } : {}),
            ...(identifier(input.accountType) ? { account_type: identifier(input.accountType) } : {}),
            context: context(args, sessionId, 'after-sale-create', [orderItemSn, serviceType]),
          })
          return encodeMachineBlock('售后申请已提交', {
            kind: 'after-sale',
            afterSale: normalizeAfterSale(rowOf(result, ['after_sale'])),
            raw: result,
            at,
          })
        }
        if (op === 'after-sale-cancel') {
          await call('shopping.after_sale.cancel', {
            after_sale_sn: afterSaleSn,
            confirm: true,
            context: context(args, sessionId, 'after-sale-cancel', [afterSaleSn]),
          })
          return encodeMachineBlock('售后已取消', {
            kind: 'after-sale',
            afterSale: { afterSaleSn, serviceStatus: 'BUYER_CANCEL' },
            at,
          })
        }
        if (op === 'after-sale-return-logistics') {
          const logisticsNo = identifier(input.logisticsNo)
          const logisticsId = identifier(input.logisticsId)
          if (!logisticsNo || !logisticsId) return { error: '缺少 logisticsNo 或 logisticsId' }
          const result = await call('shopping.after_sale.submit_return_logistics', {
            after_sale_sn: afterSaleSn,
            logistics_no: logisticsNo,
            logistics_id: logisticsId,
            ...(identifier(input.deliverTime) ? { deliver_time: identifier(input.deliverTime) } : {}),
            context: context(args, sessionId, 'after-sale-return-logistics', [afterSaleSn, logisticsNo]),
          })
          return encodeMachineBlock('退货运单已提交', {
            kind: 'after-sale',
            afterSale: normalizeAfterSale(rowOf(result, ['after_sale'])),
            raw: result,
            at,
          })
        }
        if (op === 'after-sale-return-traces') {
          const result = await call('shopping.after_sale.get_return_traces', { after_sale_sn: afterSaleSn })
          return encodeMachineBlock('已读取退货物流', {
            kind: 'after-sale-return-traces',
            afterSaleSn,
            result,
            at,
          })
        }
        if (op === 'after-sale-return-address') {
          const result = await call('shopping.after_sale.get_store_return_address', { after_sale_sn: afterSaleSn })
          return encodeMachineBlock('已读取商家退货地址', {
            kind: 'after-sale-return-address',
            afterSaleSn,
            result,
            at,
          })
        }
        return { error: '未实现的服务操作' }
      })

      if (outcome.auth) {
        const pending = await authRequired(op)
        record(op, startedAt, pending)
        return pending
      }
      if (outcome.value && typeof outcome.value === 'object' && outcome.value.error) {
        const result = { kind: 'error', text: outcome.value.error }
        record(op, startedAt, result)
        return result
      }
      const result = { kind: 'success', text: withServiceOp(outcome.value, op) }
      record(op, startedAt, result)
      return result
    } catch (error) {
      if (isAuthError(error) && error.code === 'AUTH_REQUIRED') {
        const pending = await authRequired(op)
        record(op, startedAt, pending)
        return pending
      }
      const failed = failureResult(error)
      record(op, startedAt, failed)
      return failed
    }
  }

  return { execute, ops: OPS }
}
