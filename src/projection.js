import { decodeMachineBlock, SHOP_DATA_MARKER, SHOP_DATA_VERSION } from './shop/machine.js'

export { SHOP_DATA_MARKER }

/**
 * The marker separates the model-facing answer from the machine-readable card payload.
 *
 * A tool result reaches the client as rendered content only (canonical values stay in the
 * host), so the payload the cards need must travel inside that rendered text. The marker
 * keeps it one JSON object at the tail of the string, which the projection parses without
 * guessing at any other tool's output.
 */
export const SHOP_CARDS_MARKER = '[[SHOP_CARDS]]'

const ENVELOPE_KEY = 'shopCards'

/** Finds one marker-delimited JSON object inside an arbitrary session event payload. */
function findMarkedJson(value, marker, depth = 0) {
  if (depth > 6 || value === null || value === undefined) return null
  if (typeof value === 'string') {
    const index = value.indexOf(marker)
    if (index === -1) return null
    const tail = value.slice(index + marker.length).trim()
    try {
      const parsed = JSON.parse(tail)
      return parsed && typeof parsed === 'object' ? parsed : null
    } catch {
      return null
    }
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findMarkedJson(item, marker, depth + 1)
      if (found) return found
    }
    return null
  }
  if (typeof value === 'object') {
    if (value[ENVELOPE_KEY] && typeof value[ENVELOPE_KEY] === 'object') return value[ENVELOPE_KEY]
    for (const key of Object.keys(value)) {
      const found = findMarkedJson(value[key], marker, depth + 1)
      if (found) return found
    }
  }
  return null
}

/** Finds our A2A card envelope inside an arbitrary session event payload. */
export function findShopEnvelope(value, depth = 0) {
  return findMarkedJson(value, SHOP_CARDS_MARKER, depth)
}

/** Finds the commerce machine block carried by a command or CLI tool result. */
export function findShopData(value, depth = 0) {
  const parsed = findMarkedJson(value, SHOP_DATA_MARKER, depth)
  if (!parsed || parsed.v !== 1) return null
  return parsed
}

/**
 * The full commerce block delivered through a tool result's presentation metadata.
 *
 * Model-facing CLI tool text has phone numbers masked so the model cannot quote them into the
 * conversation; the unmasked block rides in `meta` (not model-visible, replayed with the log).
 */
export function shopDataFromMeta(value) {
  const meta = value && typeof value === 'object' ? value.meta : null
  const data = meta && typeof meta === 'object' ? meta.shopData : null
  return data && typeof data === 'object' ? (data.v === SHOP_DATA_VERSION ? data : null) : null
}

function emptyTurn(turn) {
  return {
    turn,
    status: '',
    answer: '',
    products: [],
    detailCard: null,
    compareCard: null,
    analysisCard: null,
    analysisBrief: null,
    ordersCard: null,
    presentation: null,
    recommendationsPresentation: null,
    analysisPresentation: null,
    candidates: [],
    goodsFound: [],
    goodsDetails: {},
    mode: null,
    /** The direct human prompt of this turn, when it reached the projection. */
    prompt: '',
    authorization: null,
    error: null,
    action: null,
  }
}

/** Empty command state: no commerce data yet, but the client may show the buttons. */
function emptyCommerce(commandsEnabled) {
  return {
    enabled: commandsEnabled === true,
    cart: null,
    orders: null,
    orderDetail: null,
    addresses: null,
    checkout: null,
    checkouts: {},
    payment: null,
    paymentStatus: null,
    service: {},
    ordersOp: null,
    auth: null,
    /**
     * The member grant is known to be unusable (revoked, never granted, or not checked yet).
     *
     * Pages use it to stay silent: running a load would come back as an authorization challenge
     * and pop a "please authorize" prompt the shopper never asked for. Unknown counts as off:
     * only the status check or a successful authorization may open the door.
     */
    authOff: true,
    a2aAuth: null,
    rev: 0,
    updatedAt: null,
  }
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null
}

/** Machine block kind → the camelCase service slot the pages read. */
const SERVICE_KEYS = Object.freeze({
  logistics: 'logistics',
  'after-sales': 'afterSales',
  'after-sale': 'afterSale',
  'after-sale-reasons': 'reasons',
  'after-sale-apply-info': 'applyInfo',
  'after-sale-return-traces': 'returnTraces',
  'after-sale-return-address': 'returnAddress',
  'customer-service': 'customerService',
})

/**
 * Fold one commerce machine block into the command-path state.
 *
 * Every successful commerce action bumps `rev`/`updatedAt`; the client uses that pair to
 * decide when a projection snapshot is newer than its optimistic overlay.
 */
function foldCommerce(previous, block, at) {
  if (!block || typeof block.kind !== 'string') return previous
  const base = {
    ...previous,
    rev: (Number.isInteger(previous.rev) ? previous.rev : 0) + 1,
    updatedAt: at,
  }
  switch (block.kind) {
    case 'cart':
      return object(block.cart) ? { ...base, cart: block.cart } : previous
    case 'orders':
      return Array.isArray(block.orders) && object(block.page)
        ? {
            ...base,
            ordersOp: typeof block.op === 'string' ? block.op : null,
            orders: {
              status: typeof block.status === 'string' ? block.status : 'all',
              orders: block.orders,
              page: {
                number: Number.isInteger(block.page.number) ? block.page.number : 1,
                size: Number.isInteger(block.page.size) ? block.page.size : 20,
                hasMore: block.page.hasMore === true,
              },
              at,
            },
          }
        : previous
    case 'checkout': {
      if (typeof block.mode !== 'string') return previous
      const snapshot = {
        mode: block.mode,
        checkoutId: block.checkoutId || null,
        way: block.way === 'BUY_NOW' || block.way === 'CART' ? block.way : undefined,
        confirmable: typeof block.confirmable === 'boolean' ? block.confirmable : undefined,
        amounts: block.amounts || {},
        items: Array.isArray(block.items) ? block.items : [],
        paymentUrl: block.paymentUrl || null,
        orderSn: block.orderSn || null,
        checkoutStatus: block.checkoutStatus || null,
        paymentStatus: block.paymentStatus || 'unpaid',
        at,
      }
      // A real order's snapshot is kept by id even when a later cart preview becomes
      // `commerce.checkout`; the order card opens it again by `checkoutId`.
      const checkouts = snapshot.checkoutId
        ? Object.fromEntries(
            Object.entries({ ...(previous.checkouts || {}), [snapshot.checkoutId]: snapshot }).slice(-20),
          )
        : (previous.checkouts || {})
      return { ...base, checkout: snapshot, checkouts }
    }
    case 'addresses':
      return Array.isArray(block.addresses)
        ? {
            ...base,
            addresses: {
              addresses: block.addresses,
              page: object(block.page) ? block.page : null,
              at,
            },
          }
        : previous
    case 'order-detail':
      // `orderDetailAt` lets the sidebar prefer a newer detail from a model tool call over a
      // snapshot it loaded earlier (the snapshot carries its own timestamp client-side).
      return {
        ...base,
        orderDetail: object(block.order) ? block.order : null,
        orderDetailAt: at,
      }
    case 'payment':
      return {
        ...base,
        payment: {
          orderSn: typeof block.orderSn === 'string' ? block.orderSn : null,
          url: typeof block.url === 'string' ? block.url : null,
          at,
        },
      }
    case 'payment-status':
      // A payment verification is the authoritative answer on whether the order moved to
      // 待发货; the client watches this to refresh the order list/detail without a manual 刷新.
      return {
        ...base,
        paymentStatus: {
          status: typeof block.status === 'string' ? block.status : 'unknown',
          paid: block.status === 'paid' || block.paid === true,
          orderSn: typeof block.orderSn === 'string' ? block.orderSn : null,
          at,
        },
      }
    case 'logistics':
    case 'after-sales':
    case 'after-sale':
    case 'after-sale-reasons':
    case 'after-sale-apply-info':
    case 'after-sale-return-traces':
    case 'after-sale-return-address':
    case 'customer-service': {
      const key = SERVICE_KEYS[block.kind]
      if (!key) return previous
      // Only the latest result per service kind is kept; pages match it by order/after-sale
      // number and re-read when it belongs to another one (mirrors the snapshot shape).
      return {
        ...base,
        service: {
          ...(object(previous.service) || {}),
          [key]: { ...block, at },
          at,
        },
      }
    }
    case 'reset':      return {
        ...emptyCommerce(previous.enabled),
        enabled: previous.enabled,
        updatedAt: at,
      }
    case 'auth':
      // `auth-status` answers with this block; a successful check must open the door for the
      // pages, otherwise they stay empty until the shopper reopens 我的.
      return {
        ...base,
        ...(block.status === 'authorized' ? { authOff: false } : {}),
        auth: block.status === 'pending'
          ? {
              url: typeof block.url === 'string' ? block.url : '',
              userCode: typeof block.userCode === 'string' ? block.userCode : '',
              expiresAt: Number.isFinite(block.expiresAt) ? block.expiresAt : 0,
              op: typeof block.op === 'string' ? block.op : null,
              at,
            }
          : null,
      }
    case 'auth-state': {
      // Reading or clearing the CLI member grant must not disturb the hosted-agent state.
      // Unlinking invalidates every cached business object: keeping them would show data the
      // gateway rejects on the next action, so the sidebar falls back to an empty, honest state.
      const signedOut = block.status === 'signed_out'
      const authorized = block.status === 'authorized'
      return {
        ...base,
        auth: null,
        // A successful read of the grant re-opens the door; clearing it closes it.
        ...(signedOut ? { authOff: true } : {}),
        ...(authorized ? { authOff: false } : {}),
        ...(signedOut
          ? {
              cart: null,
              orders: null,
              orderDetail: null,
              addresses: null,
              checkout: null,
              checkouts: {},
              payment: null,
            }
          : {}),
      }
    }
    case 'a2a-auth':
      return {
        ...base,
        a2aAuth: {
          status: ['pending', 'authorized', 'signed_out'].includes(block.status) ? block.status : 'signed_out',
          url: typeof block.url === 'string' ? block.url : '',
          expiresAt: Number.isFinite(block.expiresAt) ? block.expiresAt : 0,
          scopes: Array.isArray(block.scopes) ? block.scopes.filter((scope) => typeof scope === 'string') : [],
          delegationId: typeof block.delegationId === 'string' ? block.delegationId : null,
          at,
        },
      }
    default:
      return previous
  }
}

/** One turn may run several discovery calls; cards from all of them stay visible. */
function mergeTurnProducts(previous, incoming) {
  if (!Array.isArray(incoming) || incoming.length === 0) return previous
  const positionOf = new Map()
  const merged = []
  for (const product of [...previous, ...incoming]) {
    if (!product || typeof product !== 'object' || typeof product.id !== 'string' || !product.id) continue
    if (positionOf.has(product.id)) {
      // A later answer carries the newer snapshot of the same product.
      merged[positionOf.get(product.id)] = product
      continue
    }
    positionOf.set(product.id, merged.length)
    merged.push(product)
  }
  return merged.slice(0, 8)
}

/** The sidebar page a tool action should offer to open. */
function actionOf(block) {
  if (!block || typeof block.kind !== 'string') return null
  if (block.kind === 'error') return null
  return {
    kind: block.kind,
    summary: typeof block.summary === 'string' && block.summary ? block.summary : '',
    op: typeof block.op === 'string' ? block.op : null,
    orderSn: typeof block.orderSn === 'string' ? block.orderSn : null,
    checkoutId: typeof block.checkoutId === 'string' ? block.checkoutId : null,
    preview: object(block.preview) ? block.preview : null,
    // An address that stops at the district carries the street shortlist so the chat card can
    // ask for a street instead of offering a save that Control would reject.
    streetRequired: block.streetRequired === true,
    streetCandidates: Array.isArray(block.streetCandidates) ? block.streetCandidates : null,
    at: Number.isFinite(block.at) ? block.at : 0,
  }
}

function foldTurnError(turns, turn, block) {
  const previous = turns[turn] || emptyTurn(turn)
  if (block.kind !== 'error') return turns
  return {
    ...turns,
    [turn]: {
      ...previous,
      status: 'failed',
      error: {
        code: typeof block.code === 'string' ? block.code : 'SHOP_OPERATION_FAILED',
        message: typeof block.message === 'string' ? block.message : '操作失败',
        retryable: false,
      },
    },
  }
}

/** How much identity a SKU-derived product carries; the richest one opens the detail page. */
function productIdentityScore(product) {
  if (!product || typeof product !== 'object') return 0
  return (product.goodsId ? 2 : 0) + (product.title ? 1 : 0) + (product.skuId ? 1 : 0)
}

/** The session-folded card view.
 *
 * `turns` holds what the A2A discovery tool returned per turn (products, answer, and, for
 * knowledge questions that need it, the delegation authorization). `commerce` is the
 * authoritative state of the CLI channel: it folds both `command/done` (sidebar buttons)
 * and our CLI tool results, so a model-initiated write updates the same cards/pages.
 *
 * @param {{ commandsEnabled?: boolean }} [options]
 */
export function createShopCardsProjection({ commandsEnabled = true } = {}) {
  return {
    key: 'shopCards',
    stateVersion: 11,
    stateSchema: { parse: (value) => value },
    init: () => ({ currentTurn: 0, turns: {}, commerce: emptyCommerce(commandsEnabled) }),
    apply(state, event) {
      const type = event && event.type
      const data = (event && event.data) || {}

      if (type === 'command/done') {
        if (data.kind !== 'success') return state
        const block = decodeMachineBlock(data.text)
        if (!block) return state
        const at = Number.isFinite(block.at) ? block.at : 0
        const commerce = foldCommerce(state.commerce || emptyCommerce(commandsEnabled), block, at)
        return commerce === state.commerce ? state : { ...state, commerce }
      }

      if (type === 'user/message') {
        // Keep the human prompt of the current turn: the client uses it to tell an explicit
        // "show me the details" request from a SKU specs read during a comparison.
        const source = data && data.source
        if (!source || source.kind !== 'user') return state
        const blocks = Array.isArray(data.content) ? data.content : []
        const text = blocks
          .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
          .map((block) => block.text)
          .join('\n')
          .trim()
        const turn = state.currentTurn
        const previous = state.turns[turn]
        if (!text || !previous || previous.prompt === text) return state
        return { ...state, turns: { ...state.turns, [turn]: { ...previous, prompt: text.slice(0, 4000) } } }
      }
      if (type === 'turn/start') {
        const turn = Number.isInteger(data.turn) ? data.turn : state.currentTurn + 1
        if (state.turns[turn]) return state
        return { ...state, currentTurn: turn, turns: { ...state.turns, [turn]: emptyTurn(turn) } }
      }
      if (type !== 'tool/result') return state

      const turn = Number.isInteger(data.turn) ? data.turn : state.currentTurn
      let next = state

      // A2A discovery envelope: products + answer (+ delegation authorization start).
      const envelope = findShopEnvelope(data)
      if (envelope) {
        const previous = next.turns[turn] || emptyTurn(turn)
        const incoming = Array.isArray(envelope.products) ? envelope.products : []
        if (envelope.origin === 'sku') {
          // A SKU read only supplies the detail page for a turn that has no cards yet; a
          // recommendation or comparison turn keeps the payload it already carries. `origin`
          // tells the client this detail page is an auxiliary lookup (specs for a comparison),
          // not a "show me this product" answer, so it must not hijack the sidebar.
          if (!previous.mode && previous.products.length === 0 && incoming.length) {
            next = {
              ...next,
              turns: { ...next.turns, [turn]: { ...previous, status: 'completed', products: incoming, mode: 'detail', origin: 'sku' } },
            }
          } else if (previous.mode === 'detail' && previous.products.length === 1) {
            // A detail read may arrive before the search that carries goodsId/title; keep the
            // richest identity so the page can actually resolve the product.
            const current = previous.products[0]
            const best = incoming.reduce((top, item) => (
              productIdentityScore(item) > productIdentityScore(top) ? item : top
            ), current)
            if (best !== current) {
              next = { ...next, turns: { ...next.turns, [turn]: { ...previous, products: [best], origin: previous.origin || 'sku' } } }
            }
          }
          return next
        }
        const cards = {
          ...previous,
          status: envelope.status || previous.status,
          answer: typeof envelope.answer === 'string' && envelope.answer ? envelope.answer : previous.answer,
          products: mergeTurnProducts(previous.products, envelope.products),
          detailCard: object(envelope.detailCard) ? envelope.detailCard : previous.detailCard,
          compareCard: object(envelope.compareCard) ? envelope.compareCard : previous.compareCard,
          analysisCard: object(envelope.analysisCard) ? envelope.analysisCard : previous.analysisCard,
          ordersCard: object(envelope.ordersCard) ? envelope.ordersCard : previous.ordersCard,
          mode: typeof envelope.mode === 'string' ? envelope.mode : previous.mode,
          authorization: envelope.authorization || (envelope.status === 'waiting' ? previous.authorization : null),
          error: envelope.error || null,
        }
        next = { ...next, turns: { ...next.turns, [turn]: cards } }
      }

      // Structured v2 presentation meta (`shop_search` / `shop_inspect` / `shop_publish_*`).
      const meta = object(data.meta)
      if (meta && turn) {
        const prevTurn = next.turns[turn] || emptyTurn(turn)
        let updated = prevTurn
        let changed = false
        if (Array.isArray(meta.goodsFound) && meta.goodsFound.length) {
          const existing = Array.isArray(updated.goodsFound) ? updated.goodsFound : []
          const seen = new Set(existing.map((item) => item && item.skuId).filter(Boolean))
          const merged = [...existing]
          for (const item of meta.goodsFound) {
            if (!item || typeof item !== 'object' || !item.skuId || seen.has(item.skuId)) continue
            seen.add(item.skuId)
            merged.push(item)
          }
          updated = { ...updated, goodsFound: merged.slice(0, 45) }
          changed = true
        }
        if (Array.isArray(meta.goodsDetails) && meta.goodsDetails.length) {
          const detailsMap = { ...(object(updated.goodsDetails) || {}) }
          for (const item of meta.goodsDetails) {
            if (item && typeof item === 'object' && item.skuId) {
              detailsMap[String(item.skuId)] = item
            }
          }
          updated = { ...updated, goodsDetails: detailsMap }
          changed = true
        }
        const shopPres = object(meta.shopPresentation)
        if (shopPres) {
          if (shopPres.kind === 'recommendations') {
            const incomingProducts = Array.isArray(shopPres.products) ? shopPres.products : []
            updated = {
              ...updated,
              status: 'completed',
              presentation: shopPres,
              recommendationsPresentation: shopPres,
              mode: 'recommend',
              products: incomingProducts.length
                ? mergeTurnProducts(updated.products, incomingProducts)
                : updated.products,
            }
          } else if (shopPres.kind === 'analysis') {
            updated = {
              ...updated,
              status: 'completed',
              analysisPresentation: shopPres,
              presentation: updated.recommendationsPresentation || shopPres,
              mode: updated.recommendationsPresentation ? (updated.mode || 'recommend') : 'analysis',
              ...(object(shopPres.analysisCard) ? { analysisCard: shopPres.analysisCard } : {}),
              ...(object(shopPres.brief) ? { analysisBrief: shopPres.brief } : {}),
              ...(Array.isArray(shopPres.candidates) ? { candidates: shopPres.candidates } : {}),
            }
          } else if (shopPres.kind === 'compare' && object(shopPres.compareCard)) {
            updated = {
              ...updated,
              status: 'completed',
              presentation: shopPres,
              mode: 'compare',
              compareCard: shopPres.compareCard,
            }
          } else {
            updated = {
              ...updated,
              status: 'completed',
              presentation: shopPres,
            }
          }
          changed = true
        }
        if (changed) {
          next = { ...next, turns: { ...next.turns, [turn]: updated } }
        }
      }

      // CLI commerce machine blocks: fold state and remember this turn's action card.
      const block = shopDataFromMeta(data) || findShopData(data)
      if (block) {
        const at = Number.isFinite(block.at) ? block.at : 0
        const commerce = foldCommerce(next.commerce || emptyCommerce(commandsEnabled), block, at)
        let turns = next.turns
        if (turn) {
          turns = foldTurnError(turns, turn, block)
          const action = actionOf(block)
          if (action) {
            const previous = turns[turn] || emptyTurn(turn)
            turns = {
              ...turns,
              [turn]: {
                ...previous,
                // A successful action resolves the previous failure shown on this turn.
                error: block.kind === 'error' ? previous.error : null,
                action,
              },
            }
          }
        }
        next = { ...next, turns, commerce }
      }

      return next === state ? state : next
    },
    wire: {
      viewSchema: { parse: (value) => value },
      view: (state) => ({ currentTurn: state.currentTurn, turns: state.turns, commerce: state.commerce }),
    },
  }
}

/** Default unit, used by tests and by a host that never disables commands. */
export const shopCardsProjection = createShopCardsProjection()
