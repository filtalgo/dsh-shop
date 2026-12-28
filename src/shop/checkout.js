import { isAuthError, isGatewayError } from '../gateway/errors.js'
import { getActiveMallOrigin, resolveMallOrigin, rewriteToActiveMallOrigin } from '../env-origin.js'

import { identifier, intInRange } from './args.js'
import { timing } from './timing.js'
import {
  authRequiredResult,
  failureResult,
  idempotencyKey,
  recordSample,
  stableId,
  withAuthToken,
} from './common.js'
import { encodeMachineBlock } from './machine.js'
import { normalizeOrderList } from './orders.js'

/** Checkout operations that read or create the user's pending order. */
const OPS = ['checkout-preview', 'checkout-create', 'checkout-status', 'buy-now', 'checkout-submit', 'checkout-prepare']

export function isCheckoutOp(op) {
  return OPS.includes(op)
}

export function checkoutOpNames() {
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

/** Major-unit (yuan) display: preview prices are already yuan. */
export function formatYuan(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return `¥${value.toFixed(2)}`
  const raw = text(value)
  if (!raw) return null
  if (/^[¥￥]/u.test(raw)) return raw
  const number = Number(raw)
  return Number.isFinite(number) ? `¥${number.toFixed(2)}` : raw
}

/** Minor-unit (cent) display: session totals arrive in cents. */
export function formatCent(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return `¥${(value / 100).toFixed(2)}`
  const raw = text(value)
  if (!raw) return null
  if (/^[¥￥]/u.test(raw)) return raw
  const number = Number(raw)
  return Number.isFinite(number) ? `¥${(number / 100).toFixed(2)}` : raw
}

/** Backward-compatible alias; session figures are cents. */
export function formatMoney(value) {
  return formatCent(value)
}

/** First safe absolute https image URL; display-only. */
function imageUrl(...values) {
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

/** Preview goods: the checked rows of `checkout.cart.Raw.skuList` (prices in yuan). */
function previewItems(preview) {
  const cart = object(preview && preview.cart)
  const raw = object(cart && cart.Raw)
  const rows = raw && Array.isArray(raw.skuList) ? raw.skuList : []
  return rows.map(object).filter(Boolean)
    .filter((row) => row.checked === true)
    .map((row) => {
      const sku = object(row.goodsSku) || {}
      const quantity = typeof row.quantity === 'number' && row.quantity !== 0 ? row.quantity : (row.num ?? 1)
      return {
        title: text(sku.goodsName, row.goodsName) || '商品',
        spec: text(sku.specName, sku.skuName, row.skuName),
        quantity: Number.isFinite(quantity) && quantity > 0 ? quantity : 1,
        price: formatYuan(sku.price ?? row.price),
        thumbnail: imageUrl(sku.thumbnail, sku.goodsImage, sku.image, sku.picUrl, row.thumbnail, row.image),
        skuId: text(sku.id, row.skuId) || null,
      }
    })
}

/** True when a created session only carries generic line items (no product names). */
function itemsAreGeneric(items) {
  return !Array.isArray(items) || items.length === 0 || items.every((item) => !item || item.title === '商品')
}

/**
 * Non-destructively merges a later checkout step (e.g. `select_address` or `prepare_payment`)
 * onto an earlier snapshot so partial gateway responses never wipe out `amounts` or `items`.
 */
function mergeCheckout(base, incoming) {
  const prev = base && typeof base === 'object' ? base : {}
  const next = incoming && typeof incoming === 'object' ? incoming : {}
  const prevAmounts = prev.amounts && typeof prev.amounts === 'object' ? prev.amounts : {}
  const nextAmounts = next.amounts && typeof next.amounts === 'object' ? next.amounts : {}
  const prevItems = Array.isArray(prev.items) ? prev.items : []
  const nextItems = Array.isArray(next.items) ? next.items : []
  const mergedItems = !itemsAreGeneric(nextItems)
    ? nextItems
    : (!itemsAreGeneric(prevItems) ? prevItems : (nextItems.length ? nextItems : prevItems))
  return {
    ...prev,
    ...next,
    checkoutId: next.checkoutId || prev.checkoutId || null,
    orderSn: next.orderSn || prev.orderSn || null,
    paymentUrl: next.paymentUrl || prev.paymentUrl || null,
    checkoutStatus: next.checkoutStatus || prev.checkoutStatus || null,
    paymentStatus: next.paymentStatus || prev.paymentStatus || 'unpaid',
    amounts: {
      goods: nextAmounts.goods ?? prevAmounts.goods ?? null,
      discount: nextAmounts.discount ?? prevAmounts.discount ?? null,
      shipping: nextAmounts.shipping ?? prevAmounts.shipping ?? null,
      total: nextAmounts.total ?? prevAmounts.total ?? null,
    },
    items: mergedItems,
  }
}

/** Session goods: `checkout_session.line_items` (prices in cents). */
function sessionItems(session) {
  const rows = Array.isArray(session && session.line_items) ? session.line_items : []
  return rows.map(object).filter(Boolean).map((row) => ({
    title: text(row.name, row.goodsName, row.title) || '商品',
    spec: text(row.spec, row.skuName, row.specification),
    quantity: Number(row.quantity ?? row.num ?? 1) || 1,
    price: formatCent(row.price ?? row.unit_price ?? row.unitPrice),
  }))
}

/** Normalize one checkout answer, keeping preview and session money units apart. */
export function normalizeCheckout(result, { mode = 'preview' } = {}) {
  const root = object(result) || {}
  const session = object(root.checkout_session)
  const preview = object(root.checkout)
  const isPreview = mode === 'preview'
  const source = isPreview ? (preview || {}) : (session || {})
  const totals = object(isPreview ? source.prices : source.totals) || {}
  const payment = object(root.payment_action) || {}
  const links = object(root.buyer_links) || {}
  return {
    mode,
    checkoutId: text(session && session.id, source.id, root.checkout_id) || null,
    amounts: isPreview
      ? {
          goods: formatYuan(totals.goods_price),
          discount: formatYuan(totals.discount_price),
          shipping: formatYuan(totals.freight_price),
          total: formatYuan(totals.flow_price),
        }
      : {
          goods: formatCent(totals.subtotal),
          discount: formatCent(totals.discount),
          shipping: formatCent(totals.shipping),
          total: formatCent(totals.amount ?? totals.total),
        },
    items: isPreview ? previewItems(source) : sessionItems(source),
    paymentUrl: (() => {
      const value = text(root.payment_url, payment.payment_url, links.payment)
      if (!value) return null
      try {
        const url = new URL(value)
        return url.protocol === 'https:' ? rewriteToActiveMallOrigin(url.toString()) : null
      } catch {
        return null
      }
    })(),
    orderSn: text(payment.order_sn, root.order_sn) || null,
    checkoutStatus: text(source.status, root.status) || null,
    paymentStatus: text(payment.status, root.payment_status) || 'unpaid',
  }
}

/** Normalize the read-only payment refresh, or an order status fallback. */
function paymentStatusOf(result) {
  const root = object(result) || {}
  const order = object(root.order) || {}
  const payment = object(root.payment_status) || object(root.paymentStatus) || {}
  const session = object(root.checkout_session) || object(root.checkoutSession) || {}
  const rawStatus = text(
    payment.status,
    payment.payment_status,
    session.payment_status,
    root.payment_status,
    root.pay_status,
    root.payStatus,
    order.payment_status,
    order.pay_status,
    order.payStatus,
    order.order_status,
    order.orderStatus,
    root.order_status,
    root.orderStatus,
    root.status,
  )
  const paid = payment.paid === true || /^(PAID|SUCCESS|COMPLETED|TRADE_SUCCESS)$/iu.test(rawStatus)
  const closed = /^(CANCEL|CANCELLED|CLOSED|FAILED|REFUNDED)$/iu.test(rawStatus)
  return {
    status: paid ? 'paid' : closed ? 'closed' : rawStatus ? 'unpaid' : 'unknown',
    rawStatus,
  }
}

/**
 * Checkout operations against the shopping gateway.
 *
 * `checkout-create` is a real side effect: it creates a pending order and asks the gateway
 * for a payment link. The UI confirms before dispatching it.
 *
 * @param {{ auth: object, gateway: object, metrics?: object, now?: () => number, timeoutMs?: number }} deps
 */
export function createCheckoutOps({ auth, gateway, metrics, mallOrigin, now = () => Date.now(), timeoutMs = 15_000 }) {
  const buyerBaseUrl = mallOrigin
    ? resolveMallOrigin(mallOrigin)
    : resolveMallOrigin(gateway?.endpoint, auth?.audience, getActiveMallOrigin())
  /** Every commerce write requires `context.idempotency_key`; one key per step. */
  function mutationKey(sessionId, step, rev) {
    return idempotencyKey({ sessionId, op: 'checkout', parts: [step], rev })
  }
  /** Ask the order book whether an ambiguous submit already produced an order. */
  async function recoverCreatedOrder() {
    try {
      const token = await auth.accessToken()
      const listed = await gateway.callTool('shopping.order.list', {
        order_status: 'UNPAID',
        page_number: 1,
        page_size: 5,
      }, { accessToken: token, timeoutMs })
      const normalized = normalizeOrderList(listed)
      return normalized.orders.length ? normalized : null
    } catch {
      return null
    }
  }

  function isRecent(order, atMs) {
    const raw = String(order.createdAt || '').replace(/-/gu, '/')
    const parsed = Date.parse(raw)
    if (!Number.isFinite(parsed)) return false
    return atMs - parsed <= 60 * 60 * 1000
  }

  function checkoutIdFor(sessionId, rev) {
    const hex = stableId({ namespace: 'checkout', sessionId, rev })
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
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

  /** Pick the default address, else the first one; null when the book is empty. */
  async function pickAddress(token) {
    const startedAtMs = now()
    const listed = await gateway.callTool('shopping.address.list', { page_number: 1, page_size: 20 }, { accessToken: token, timeoutMs })
    timing('checkout.gateway', { name: 'address_list', ms: now() - startedAtMs })
    const root = object(listed) || {}
    const raw = Array.isArray(root.addresses) ? root.addresses : (Array.isArray(root.items) ? root.items : [])
    const addresses = raw.map(object).filter(Boolean)
    const chosen = addresses.find((address) => address.is_default === true) || addresses[0]
    return chosen ? text(chosen.address_id, chosen.addressId) : ''
  }

  async function execute({ op, args = {}, sessionId = 'default' }) {
    if (!isCheckoutOp(op)) return { kind: 'error', text: `未知操作「${op}」` }
    const startedAt = now()
    const at = startedAt
    // Keys and the client checkout id are built before the auth retry: a refresh replay must
    // continue the same checkout instead of creating a second one.
    const keys = {
      create: mutationKey(sessionId, 'create', args.rev),
      address: mutationKey(sessionId, 'address', args.rev),
      pay: mutationKey(sessionId, 'pay', args.rev),
    }
    const checkoutId = checkoutIdFor(sessionId, args.rev)
    try {
      const outcome = await withToken(async (token) => {
        if (op === 'checkout-preview') {
          const preview = await gateway.callTool('shopping.checkout.preview_total', { way: 'CART' }, { accessToken: token, timeoutMs })
          return encodeMachineBlock('已读取结算金额', {
            kind: 'checkout',
            ...normalizeCheckout(preview, { mode: 'preview' }),
            at,
          })
        }
        if (op === 'checkout-status') {
          const requestedCheckout = identifier(args.checkout) || identifier(args.checkoutId)
          const requestedOrder = identifier(args.order) || identifier(args.orderSn)
          if (!requestedCheckout && !requestedOrder) return { error: '缺少 --checkout 或 --order' }
          const raw = requestedCheckout
            ? await gateway.callTool('shopping.checkout.refresh_payment_status', {
                checkout_session_id: requestedCheckout,
              }, { accessToken: token, timeoutMs })
            : await gateway.callTool('shopping.order.get', { order_sn: requestedOrder }, { accessToken: token, timeoutMs })
          const status = paymentStatusOf(raw)
          return encodeMachineBlock(
            status.status === 'paid' ? '已核实：支付成功' : '已核实：暂未支付',
            {
              kind: 'payment-status',
              checkoutId: requestedCheckout || null,
              orderSn: requestedOrder || null,
              ...status,
              raw,
              at,
            },
          )
        }
        if (op === 'buy-now') {
          // Independent BUY_NOW checkout: clear the BUY_NOW scene, add one SKU there and
          // create the checkout session. The persisted CART is untouched; prepare_payment is
          // deliberately deferred until the buyer confirms the preview.
          const sku = identifier(args.sku)
          const quantity = Number.isSafeInteger(Number(args.qty)) && Number(args.qty) > 0 ? Number(args.qty) : 1
          if (!sku) return { error: '缺少 --sku' }
          const buyNowKey = mutationKey(sessionId, `buy-now-${sku}`, args.rev)
          const buyNowCheckoutId = checkoutIdFor(sessionId, `buy-now-${sku}-${args.rev ?? ''}`)
          await gateway.callTool('shopping.cart.clear', {
            way: 'BUY_NOW',
            confirm: true,
            context: { idempotency_key: `${buyNowKey}-clear` },
          }, { accessToken: token, timeoutMs })
          const added = await gateway.callTool('shopping.cart.add_item', {
            sku_id: sku,
            quantity,
            way: 'BUY_NOW',
            cover: true,
            context: { idempotency_key: `${buyNowKey}-add` },
          }, { accessToken: token, timeoutMs })
          const [created, previewRaw] = await Promise.all([
            gateway.callTool('shopping.checkout.create_from_cart', {
              way: 'BUY_NOW',
              checkout_id: buyNowCheckoutId,
              context: { idempotency_key: buyNowKey },
            }, { accessToken: token, timeoutMs }),
            gateway.callTool('shopping.checkout.preview_total', {
              way: 'BUY_NOW',
            }, { accessToken: token, timeoutMs }).catch(() => null),
          ])
          const previewNorm = previewRaw ? normalizeCheckout(previewRaw, { mode: 'preview' }) : null
          let checkout = mergeCheckout(previewNorm ? { ...previewNorm, mode: 'session' } : null, normalizeCheckout(created, { mode: 'session' }))
          const addressId = identifier(args.address) || await pickAddress(token)
          if (addressId && checkout.checkoutId) {
            const selected = await gateway.callTool('shopping.checkout.select_address', {
              shipping_address_id: addressId,
              way: 'BUY_NOW',
              context: { idempotency_key: `${buyNowKey}-addr` },
            }, { accessToken: token, timeoutMs })
            const refreshed = normalizeCheckout(selected, { mode: 'session' })
            checkout = mergeCheckout(checkout, refreshed)
          }
          if (!checkout.checkoutId) throw new Error('立即购买没有返回 checkout_session_id')
          const addedPreview = normalizeCheckout(added, { mode: 'preview' })
          const finalItems = !itemsAreGeneric(checkout.items)
            ? checkout.items
            : (previewNorm && previewNorm.items.length ? previewNorm.items : addedPreview.items)
          return encodeMachineBlock('已准备立即购买，确认地址与金额后提交订单', {
            kind: 'checkout',
            ...checkout,
            way: 'BUY_NOW',
            confirmable: true,
            items: finalItems,
            at,
          })
        }
        if (op === 'checkout-submit') {
          const targetCheckout = identifier(args.checkout) || identifier(args.checkoutId)
          const way = String(args.way || '').toUpperCase() === 'BUY_NOW' ? 'BUY_NOW' : 'CART'
          if (!targetCheckout) return { error: '缺少 --checkout' }
          const paid = await gateway.callTool('shopping.checkout.prepare_payment', {
            checkout_session_id: targetCheckout,
            handler_id: 'wallet',
            buyer_base_url: buyerBaseUrl,
            context: { idempotency_key: mutationKey(sessionId, 'submit', args.rev) },
          }, { accessToken: token, timeoutMs })
          const final = normalizeCheckout(paid, { mode: 'session' })
          return encodeMachineBlock(final.paymentUrl ? '订单已创建，请完成支付' : '订单已创建，但没有返回支付链接', {
            kind: 'checkout',
            ...final,
            checkoutId: final.checkoutId || targetCheckout,
            way,
            confirmable: false,
            at,
          })
        }
        const previewCall = async () => {
          const startedAtMs = now()
          try {
            return await gateway.callTool('shopping.checkout.preview_total', { way: 'CART' }, { accessToken: token, timeoutMs })
          } finally {
            timing('checkout.gateway', { name: 'preview_total', ms: now() - startedAtMs })
          }
        }
        const createCall = async () => {
          const startedAtMs = now()
          try {
            return await gateway.callTool('shopping.checkout.create_from_cart', {
              way: 'CART',
              // A stable client id makes retries reconcilable instead of colliding with the
              // session the previous attempt may have created.
              checkout_id: checkoutId,
              context: { idempotency_key: keys.create },
            }, { accessToken: token, timeoutMs })
          } finally {
            timing('checkout.gateway', { name: 'create_from_cart', ms: now() - startedAtMs })
          }
        }
        if (op === 'checkout-prepare') {
          // Pre-create the checkout session while the shopper reviews the amount. No order and no
          // payment link exist yet: prepare_payment still runs only when the shopper confirms.
          const startedAtMs = now()
          const created = await createCall()
          let prepared = normalizeCheckout(created, { mode: 'session' })
          const addressId = identifier(args.address) || await pickAddress(token)
          const addressStartedAt = now()
          if (addressId) {
            const selected = await gateway.callTool('shopping.checkout.select_address', {
              shipping_address_id: addressId,
              way: 'CART',
              context: { idempotency_key: keys.address },
            }, { accessToken: token, timeoutMs })
            timing('checkout.gateway', { name: 'select_address', ms: now() - addressStartedAt })
            const refreshed = normalizeCheckout(selected, { mode: 'session' })
            prepared = mergeCheckout(prepared, refreshed)
          }
          if (!prepared.checkoutId) throw new Error('结算单没有返回 checkout_session_id')
          timing('checkout.prepare.total', { ms: now() - startedAtMs })
          return encodeMachineBlock('结算单已准备，确认后可生成支付链接', {
            kind: 'checkout-prepared',
            ...prepared,
            checkoutId: prepared.checkoutId,
            addressId: addressId || null,
            way: 'CART',
            confirmable: true,
            at,
          })
        }
        // The sidebar already knows how many lines are checked, so the empty-selection guard no
        // longer has to finish first: fetch the display rows and create the session together.
        // Without that hint the serial preview guard is kept.
        const knownSelected = intInRange(args.selected, 0, 999)
        if (knownSelected === 0) {
          return encodeMachineBlock('购物车里没有选中的商品，请先勾选后再结算', {
            kind: 'checkout',
            mode: 'preview',
            warning: true,
            amounts: {},
            items: [],
            at,
          })
        }
        let created
        let preview = null
        if (knownSelected !== null) {
          ;[created, preview] = await Promise.all([createCall(), previewCall().catch(() => null)])
        } else {
          preview = await previewCall()
          const guarded = object(preview && preview.checkout) || {}
          const guardedCount = Number(guarded.selected_sku_count)
          if (Number.isFinite(guardedCount) && guardedCount === 0) {
            return encodeMachineBlock('购物车里没有选中的商品，请先勾选后再结算', {
              kind: 'checkout',
              mode: 'preview',
              warning: true,
              amounts: {},
              items: [],
              at,
            })
          }
          created = await createCall()
        }
        const previewCheckout = object(preview && preview.checkout) || {}
        let checkout = normalizeCheckout(created, { mode: 'session' })
        // The created session's line items often carry no product names; the preview rows do.
        const displayItems = previewItems(previewCheckout)
        if (displayItems.length && itemsAreGeneric(checkout.items)) checkout.items = displayItems
        const addressId = identifier(args.address) || await pickAddress(token)
        if (addressId) {
          const startedAtMs = now()
          const selected = await gateway.callTool('shopping.checkout.select_address', {
            shipping_address_id: addressId,
            way: 'CART',
            context: { idempotency_key: keys.address },
          }, { accessToken: token, timeoutMs })
          timing('checkout.gateway', { name: 'select_address', ms: now() - startedAtMs })
          const refreshed = normalizeCheckout(selected, { mode: 'session' })
          checkout = mergeCheckout(checkout, refreshed)
        }
        if (!checkout.checkoutId) throw new Error('结算单没有返回 checkout_session_id')
        const payStartedAt = now()
        const paid = await gateway.callTool('shopping.checkout.prepare_payment', {
          checkout_session_id: checkout.checkoutId,
          handler_id: 'wallet',
          buyer_base_url: buyerBaseUrl,
          context: { idempotency_key: keys.pay },
        }, { accessToken: token, timeoutMs })
        timing('checkout.gateway', { name: 'prepare_payment', ms: now() - payStartedAt })
        timing('checkout.create.total', { ms: now() - startedAt, selected: knownSelected })
        const final = normalizeCheckout(paid, { mode: 'session' })
        if (displayItems.length && itemsAreGeneric(final.items)) final.items = displayItems
        if (displayItems.length && itemsAreGeneric(checkout.items)) checkout.items = displayItems
        return encodeMachineBlock(final.paymentUrl ? '订单已创建，请完成支付' : '订单已创建，但没有返回支付链接', {
          kind: 'checkout',
          ...checkout,
          ...final,
          checkoutId: final.checkoutId || checkout.checkoutId,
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
      if (isGatewayError(error) && /cart_empty/u.test(String(error.message))) {
        const result = { kind: 'error', text: '购物车里没有已勾选且可购买的商品，请回购物车勾选后再结算。' }
        record(op, startedAt, result)
        return result
      }
      // The shared checkout service refuses a submit whose previous outcome is unknown.
      // Read the order book back before deciding: a previous submit may already have
      // created the order, in which case the user should continue from it, not retry.
      if (isGatewayError(error) && /checkout_reconciliation_required|checkout_projection_reconciliation_required/u.test(String(error.message))) {
        const recovered = await recoverCreatedOrder()
        const target = recovered && (recovered.orders.find((order) => isRecent(order, now())) || recovered.orders[0])
        if (target) {
          const result = {
            kind: 'success',
            text: encodeMachineBlock(
              `订单可能已创建（${target.orderSn || '单号未知'}），已为你刷新订单列表；请到订单页确认并继续支付`,
              { kind: 'orders', status: recovered.status, orders: recovered.orders, page: recovered.page, at },
            ),
          }
          record(op, startedAt, result)
          return result
        }
        const result = {
          kind: 'error',
          text: '订单状态需要核对：没有查到新订单。请刷新购物车后重新提交，仍失败请到商城下单。',
        }
        record(op, startedAt, result)
        return result
      }
      const failed = failure(error)
      record(op, startedAt, failed)
      return failed
    }
  }

  return { execute, ops: OPS }
}
