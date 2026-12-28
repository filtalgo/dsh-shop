import { isAuthError } from '../gateway/errors.js'
import { getActiveMallOrigin, resolveMallOrigin, rewriteToActiveMallOrigin } from '../env-origin.js'
import { identifier, intInRange } from './args.js'
import {
  authRequiredResult,
  failureResult,
  idempotencyKey,
  recordSample,
  withAuthToken,
} from './common.js'
import { customerServiceUrlFrom } from './customer-link.js'
import { encodeMachineBlock } from './machine.js'

/** One page of orders is small enough to render whole; load-more fetches the next. */
export const ORDERS_PAGE_SIZE = 20

/** UI filter → gateway `order_status` values. `paid` needs three queries. */
export const ORDER_STATUS_GROUPS = Object.freeze({
  all: [],
  unpaid: ['UNPAID'],
  paid: ['PAID', 'WAIT_CONFIRM', 'UNDELIVERED'],
  delivered: ['DELIVERED'],
  completed: ['COMPLETED'],
  cancelled: ['CANCELLED'],
})

/** Gateway enum → user-facing label; unknown values keep their raw text. */
const STATUS_LABELS = Object.freeze({
  UNPAID: '待付款',
  PAID: '已付款',
  WAIT_CONFIRM: '待确认',
  UNDELIVERED: '待发货',
  DELIVERED: '已发货',
  COMPLETED: '已完成',
  STAY_PICKED_UP: '待取货',
  PARTS_DELIVERED: '部分发货',
  TAKE: '已收货',
  CANCELLED: '已取消',
  PROCURE_UNPAID: '采购待付款',
  AFTER_SALE: '售后中',
})

/** Operation names owned by this module. */
const OPS = ['order-list', 'order-get', 'order-cancel', 'order-pay']

/** True when `op` is an order operation. */
export function isOrderOp(op) {
  return OPS.includes(op)
}

/** Operation names, for usage copy. */
export function orderOpNames() {
  return OPS.slice()
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null
}

/** First non-empty scalar rendered as text. */
function text(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return ''
}

/** First safe absolute https URL. */
function https(...values) {
  for (const value of values) {
    if (typeof value !== 'string' || !value.trim()) continue
    try {
      const url = new URL(value.trim())
      if (url.protocol === 'https:' && !url.username && !url.password) return url.toString()
    } catch {
      // try the next candidate
    }
  }
  return ''
}

/** A channel target may be a string or `{channels:{mobile_h5:{url}}}`. */
function targetUrl(targets, name) {
  const target = object(targets) && object(object(targets)[name])
  if (!target) return ''
  const channels = object(target.channels)
  const mobile = channels && object(channels.mobile_h5)
  const pc = channels && object(channels.pc_web)
  return https(
    mobile && mobile.url,
    pc && pc.url,
    target.url,
  )
}

/** Money display: numbers get two decimals, strings keep an existing currency mark. */
export function formatOrderAmount(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return `¥${value.toFixed(2)}`
  const raw = text(value)
  if (!raw) return ''
  if (/^[¥￥]/u.test(raw)) return raw
  const number = Number(raw)
  return Number.isFinite(number) ? `¥${number.toFixed(2)}` : raw
}

/**
 * Normalize one gateway order.
 *
 * The gateway does not publish a response schema, so every field accepts the spellings the
 * official CLI skill uses (`sn`/`orderSn`, `flowPrice`/`amount`, …).
 */
export function normalizeOrder(value) {
  const order = object(value)
  if (!order) return null
  const items = Array.isArray(order.orderItems)
    ? order.orderItems
    : (Array.isArray(order.items) ? order.items : [])
  const orderSn = text(order.sn, order.orderSn, order.order_sn, order.id)
  const rawStatus = text(order.orderStatus, order.order_status, order.status)
  const normalizedItems = items.map((item) => {
    const entry = object(item)
    if (!entry) return null
    const quantity = Number(entry.num ?? entry.quantity)
    const normalized = {
      title: text(entry.name, entry.goodsName, entry.title) || '商品',
      spec: text(entry.skuName, entry.specification),
      quantity: Number.isFinite(quantity) && quantity > 0 ? quantity : 1,
    }
    // Display-only fields: the gateway may include them, they are never used for decisions.
    const image = https(entry.thumbnail, entry.image, entry.goodsImage, entry.goodsImageUrl, entry.picUrl, entry.skuImage)
    const price = formatOrderAmount(entry.price ?? entry.salePrice ?? entry.unitPrice ?? entry.goodsPrice)
    const orderItemSn = text(entry.orderItemSn, entry.order_item_sn, entry.itemSn)
    const goodsId = text(entry.goodsId, entry.goods_id)
    const skuId = text(entry.skuId, entry.sku_id)
    if (image) normalized.image = image
    if (price) normalized.price = price
    if (orderItemSn) normalized.orderItemSn = orderItemSn
    if (goodsId) normalized.goodsId = goodsId
    if (skuId) normalized.skuId = skuId
    return normalized
  }).filter(Boolean)
  const address = {
    name: text(order.consigneeName, order.receiverName, order.consignee),
    mobile: text(order.consigneeMobile, order.receiverMobile, order.consigneePhone),
    regionPath: text(order.consigneeAddressPath, order.addressPath, order.receiverRegion),
    detail: text(order.consigneeDetail, order.addressDetail, order.receiverAddress),
  }
  const hasAddress = Boolean(address.name || address.mobile || address.regionPath || address.detail)
  const activeMallOrigin = getActiveMallOrigin()
  const rawOrderDetailUrl = rewriteToActiveMallOrigin(https(
    order.buyer_links && order.buyer_links.order_detail,
    targetUrl(order.buyer_link_targets, 'order_detail'),
  ))
  const normalized = {
    orderSn,
    rawStatus,
    status: STATUS_LABELS[rawStatus] || rawStatus,
    createdAt: text(order.createTime, order.create_time, order.createdAt),
    amount: formatOrderAmount(order.flowPrice ?? order.amount ?? order.payAmount ?? order.pay_amount),
    items: normalizedItems,
    paymentUrl: rewriteToActiveMallOrigin(https(
      order.payment_url,
      order.buyer_links && order.buyer_links.payment,
      (order.selected_buyer_links && order.selected_buyer_links.payment) || '',
      targetUrl(order.buyer_link_targets, 'payment'),
    )),
    orderListUrl: rewriteToActiveMallOrigin(https(
      order.buyer_links && order.buyer_links.order_list,
      targetUrl(order.buyer_link_targets, 'order_list'),
    )),
    orderDetailUrl: rawOrderDetailUrl
      || (orderSn && activeMallOrigin !== 'https://m.filtalgo.com'
        ? `${activeMallOrigin}/pages/mine/order/detail?sn=${encodeURIComponent(orderSn)}`
        : ''),
  }
  if (hasAddress) normalized.address = address
  const payTime = text(order.payTime, order.pay_time, order.paymentTime)
  if (payTime) normalized.payTime = payTime
  const goodsPrice = formatOrderAmount(order.goodsPrice ?? order.goods_price)
  if (goodsPrice) normalized.goodsPrice = goodsPrice
  const freight = formatOrderAmount(order.freightPrice ?? order.freight ?? order.shippingFee)
  if (freight) normalized.freight = freight
  const discount = formatOrderAmount(order.discountPrice ?? order.discount ?? order.discountAmount)
  const discountNumber = Number(order.discountPrice ?? order.discount ?? order.discountAmount)
  if (discount && (!Number.isFinite(discountNumber) || discountNumber > 0)) normalized.discount = discount
  const paymentMethod = text(order.paymentMethodValue, order.paymentMethod, order.payment_method)
  if (paymentMethod) normalized.paymentMethod = paymentMethod
  const logisticsNo = text(order.logisticsNo, order.logistics_no, order.trackingNo)
  if (logisticsNo) normalized.logisticsNo = logisticsNo
  const logisticsName = text(order.logisticsName, order.logistics_name, order.logisticsCompany)
  if (logisticsName) normalized.logisticsName = logisticsName
  const storeId = text(order.storeId, order.store_id)
  if (storeId) normalized.storeId = storeId
  const storeName = text(order.storeName, order.store_name)
  if (storeName) normalized.storeName = storeName
  // The same result often carries the store-owned customer-service entry; keeping it on the
  // order lets the order page open the official page without a second gateway call.
  const customerServiceUrl = customerServiceUrlFrom(order)
  if (customerServiceUrl) normalized.customerServiceUrl = customerServiceUrl
  return normalized
}

/** Normalize one `order.list` answer into `{orders, page:{number,size,hasMore}}`. */
export function normalizeOrderList(result, { page = 1, size = ORDERS_PAGE_SIZE } = {}) {
  const root = object(result) || {}
  const rawOrders = Array.isArray(root.orders)
    ? root.orders
    : (Array.isArray(root.list) ? root.list : [])
  const orders = rawOrders.map(normalizeOrder).filter((order) => order && (order.orderSn || order.rawStatus))
  const meta = object(root.page) || object(root.pagination) || {}
  const total = Number(root.total ?? meta.total)
  const number = Number(meta.number ?? meta.page_number ?? meta.current ?? page)
  const explicitMore = root.has_more ?? meta.has_more ?? meta.hasMore
  const hasMore = typeof explicitMore === 'boolean'
    ? explicitMore
    : (Number.isFinite(total) ? number * size < total : orders.length >= size)
  return {
    orders,
    page: {
      number: Number.isFinite(number) && number > 0 ? Math.floor(number) : page,
      size,
      hasMore,
    },
  }
}

/** Deduplicate by order number while keeping first-seen order. */
export function mergeOrders(lists) {
  const seen = new Set()
  const merged = []
  for (const list of lists) {
    for (const order of list) {
      const key = order.orderSn || `${order.rawStatus}|${order.createdAt}|${order.amount}`
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(order)
    }
  }
  return merged
}

/**
 * Order operations against the shopping gateway.
 *
 * @param {{ auth: object, gateway: object, metrics?: object, mallOrigin?: string, orderStoreCache?: Map<string, object> | object | null, now?: () => number, timeoutMs?: number }} deps
 */
export function createOrderOps({ auth, gateway, metrics, mallOrigin, orderStoreCache = null, now = () => Date.now(), timeoutMs = 8_000 }) {
  const buyerBaseUrl = mallOrigin
    ? resolveMallOrigin(mallOrigin)
    : resolveMallOrigin(gateway?.endpoint, auth?.audience, getActiveMallOrigin())
  const ORDER_STORE_CACHE_MAX = 200
  function rememberOrderStore(order) {
    if (!orderStoreCache || typeof orderStoreCache.set !== 'function') return
    if (!order || !order.orderSn || !order.storeId) return
    if (typeof orderStoreCache.delete === 'function') orderStoreCache.delete(order.orderSn)
    orderStoreCache.set(order.orderSn, {
      storeId: order.storeId,
      ...(order.storeName ? { storeName: order.storeName } : {}),
    })
    if (orderStoreCache.size > ORDER_STORE_CACHE_MAX && typeof orderStoreCache.keys === 'function' && typeof orderStoreCache.delete === 'function') {
      const oldest = orderStoreCache.keys().next().value
      if (oldest !== undefined) orderStoreCache.delete(oldest)
    }
  }
  function record(op, startedAt, result) {
    recordSample({ metrics, now, op, startedAt, result })
  }

  function failure(error) {
    return failureResult(error)
  }

  async function authRequired(op) {
    return authRequiredResult({ auth, op, now })
  }

  function withToken(run) {
    return withAuthToken({ auth, now }, run)
  }

  async function listOrders(token, group, page) {
    const statuses = ORDER_STATUS_GROUPS[group] || []
    if (statuses.length === 0) {
      const result = await gateway.callTool('shopping.order.list', {
        page_number: page,
        page_size: ORDERS_PAGE_SIZE,
      }, { accessToken: token, timeoutMs })
      return normalizeOrderList(result, { page, size: ORDERS_PAGE_SIZE })
    }
    const results = await Promise.all(statuses.map((status) => gateway.callTool('shopping.order.list', {
      order_status: status,
      page_number: page,
      page_size: ORDERS_PAGE_SIZE,
    }, { accessToken: token, timeoutMs })))
    const lists = results.map((result) => normalizeOrderList(result, { page, size: ORDERS_PAGE_SIZE }))
    return {
      orders: mergeOrders(lists.map((list) => list.orders)),
      page: { number: page, size: ORDERS_PAGE_SIZE, hasMore: lists.some((list) => list.page.hasMore) },
    }
  }

  function paymentUrlOf(value) {
  const raw = value && typeof value === 'object' ? value : {}
  const links = raw.buyer_links || raw.selected_buyer_links || {}
  const action = raw.payment_action || {}
  const url = [raw.payment_url, links.payment, action.payment_url, action.url]
    .find((item) => typeof item === 'string' && /^https:\/\//u.test(item))
  return url ? rewriteToActiveMallOrigin(url, buyerBaseUrl) : null
}

function checkoutIdOf(value) {
  const raw = value && typeof value === 'object' ? value : {}
  return [raw.checkout_session_id, raw.checkoutSessionId, raw.checkout_id, raw.checkoutId]
    .find((item) => typeof item === 'string' && item) || null
}

  /** One key per order mutation step; `step` separates prepare/get/cancel. */
  function orderKey(sessionId, orderSn, step, rev) {
    return idempotencyKey({ sessionId, op: 'order', parts: [orderSn, step], rev })
  }

  async function execute({ op, args = {}, sessionId = 'default' }) {
  if (!isOrderOp(op)) return { kind: 'error', text: `未知操作「${op}」` }
  const startedAt = now()
  const at = startedAt
  const group = identifier(args.status) || 'all'
  const page = intInRange(args.page, 1, 50) || 1
  const orderSn = identifier(args.order)
  const reason = identifier(args.reason) || '用户取消'

  // Keys are built once, before the auth retry, so a refresh replay stays idempotent.
  const keys = {
    payCheckout: orderKey(sessionId, orderSn, 'pay-checkout', args.rev),
    pay: orderKey(sessionId, orderSn, 'pay', args.rev),
    cancel: orderKey(sessionId, orderSn, reason, args.rev),
  }

  try {
      if (op === 'order-list' && !Object.hasOwn(ORDER_STATUS_GROUPS, group)) {
        const result = { kind: 'error', text: `未知的状态筛选「${group}」` }
        record(op, startedAt, result)
        return result
      }
      if ((op === 'order-get' || op === 'order-cancel' || op === 'order-pay') && !orderSn) {
        const result = { kind: 'error', text: '缺少 --order' }
        record(op, startedAt, result)
        return result
      }

      const outcome = await withToken(async (token) => {
        if (op === 'order-get') {
          const value = await gateway.callTool('shopping.order.get', { order_sn: orderSn }, { accessToken: token, timeoutMs })
          // The gateway may wrap the order (`{order:{…}}`) or return it directly.
          const order = normalizeOrder(value && value.order) || normalizeOrder(value)
          if (order) rememberOrderStore(order)
          return encodeMachineBlock(`已读取订单 ${orderSn}`, { kind: 'order-detail', order: order || null, at })
        }
        if (op === 'order-pay') {
          // A known checkout session is the most reliable source: ask it for a payment link
          // first, before falling back to whatever the order detail carries.
          const knownCheckout = identifier(args.checkout)
          if (knownCheckout) {
            const paid = await gateway.callTool('shopping.checkout.prepare_payment', {
              checkout_session_id: knownCheckout,
              handler_id: 'wallet',
              buyer_base_url: buyerBaseUrl,
              context: { idempotency_key: keys.payCheckout },
            }, { accessToken: token, timeoutMs })
            const prepared = paymentUrlOf(paid) || paymentUrlOf((paid && paid.payment_action) || {})
            if (prepared) return encodeMachineBlock('已生成支付链接', { kind: 'payment', url: prepared, orderSn, at })
          }
          // Same resolution order as the checkout page: use a link the order already carries,
          // otherwise ask the checkout service to prepare payment for the order's session.
          const value = await gateway.callTool('shopping.order.get', { order_sn: orderSn }, { accessToken: token, timeoutMs })
          const raw = (value && value.order) || value || {}
          const existing = paymentUrlOf(raw)
          if (existing) return encodeMachineBlock('已获取支付链接', { kind: 'payment', url: existing, orderSn, at })
          const checkoutId = checkoutIdOf(raw)
          if (checkoutId) {
            const paid = await gateway.callTool('shopping.checkout.prepare_payment', {
              checkout_session_id: checkoutId,
              handler_id: 'wallet',
              buyer_base_url: buyerBaseUrl,
              context: { idempotency_key: keys.pay },
            }, { accessToken: token, timeoutMs })
            const prepared = paymentUrlOf(paid) || paymentUrlOf((paid && paid.payment_action) || {})
            if (prepared) return encodeMachineBlock('已生成支付链接', { kind: 'payment', url: prepared, orderSn, at })
          }
          return encodeMachineBlock('这笔订单没有可用支付链接，请到商城订单页继续支付', {
            kind: 'payment',
            url: null,
            orderSn,
            warning: true,
            at,
          })
        }
        if (op === 'order-cancel') {
          await gateway.callTool('shopping.order.cancel', {
            order_sn: orderSn,
            reason,
            confirm: true,
            context: { idempotency_key: keys.cancel },
          }, { accessToken: token, timeoutMs })
          const refreshed = await listOrders(token, group, 1)
          return encodeMachineBlock(`已取消订单 ${orderSn}`, {
            kind: 'orders',
            op: 'order-cancel',
            status: group,
            orders: refreshed.orders,
            page: refreshed.page,
            at,
          })
        }
        const listed = await listOrders(token, group, page)
        for (const order of listed.orders) rememberOrderStore(order)
        const summary = listed.orders.length
          ? `已加载 ${listed.orders.length} 笔订单`
          : '没有符合条件的订单'
        return encodeMachineBlock(summary, {
          kind: 'orders',
          op: 'order-list',
          status: group,
          page: listed.page,
          orders: listed.orders,
          at,
        })
      })

      if (outcome.auth) {
        const pending = await authRequired(op)
        record(op, startedAt, pending)
        return pending
      }
      const result = { kind: 'success', text: outcome.value }
      record(op, startedAt, result)
      return result
    } catch (error) {
      if (isAuthError(error) && error.code === 'AUTH_REQUIRED') {
        const pending = await authRequired(op)
        record(op, startedAt, pending)
        return pending
      }
      const failed = failure(error)
      record(op, startedAt, failed)
      return failed
    }
  }

  return { execute, ops: OPS }
}
