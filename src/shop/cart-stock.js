import { isAuthError } from '../gateway/errors.js'
import { cartValueFromToolResult } from './cart.js'
import {
  authRequiredResult,
  failureResult,
  recordSample,
  withAuthToken,
} from './common.js'
import { encodeMachineBlock } from './machine.js'

/**
 * Enrich the member cart's SKU rows with inventory.
 *
 * The cart snapshot does not carry per-row stock; the public `get_product_details` tool does.
 * A single read-only pass keeps the cart UI honest about sold-out rows without mutating it.
 */
const OPS = ['cart-stock']

export function isCartStockOp(op) {
  return OPS.includes(op)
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

function rowsFrom(value) {
  const root = object(value)
  if (!root) return []
  const data = object(root.data)
  for (const rows of [root.products, root.items, data && data.products, data && data.items]) {
    if (Array.isArray(rows)) return rows.map(object).filter(Boolean)
  }
  return []
}

function stockMap(value) {
  const result = {}
  for (const row of rowsFrom(value)) {
    const skuId = text(row.sku_id, row.skuId, row.id)
    if (!skuId) continue
    const stock = numberValue(row.stock, row.inventory)
    result[skuId] = { skuId, stock: stock === null ? null : Math.max(0, Math.trunc(stock)) }
  }
  return result
}

export function createCartStockOps({ auth, gateway, metrics, now = () => Date.now(), timeoutMs = 10_000 }) {
  function record(op, startedAt, result) {
    recordSample({ metrics, now, op, startedAt, result })
  }

  async function authRequired() {
    return authRequiredResult({ auth, op: 'cart-stock', now })
  }

  async function execute({ op = 'cart-stock' }) {
    if (!isCartStockOp(op)) return { kind: 'error', text: `未知操作「${op}」` }
    const startedAt = now()
    try {
      const outcome = await withAuthToken({ auth, now }, async (token) => {
        const cartResult = await gateway.callTool('shopping.cart.get', { way: 'CART' }, { accessToken: token, timeoutMs })
        const cart = cartValueFromToolResult(cartResult)
        const items = cart && Array.isArray(cart.items) ? cart.items : []
        const skuIds = [...new Set(items.map((item) => item.sku_id).filter(Boolean))].slice(0, 20)
        const stock = {}
        for (let index = 0; index < skuIds.length; index += 20) {
          const chunk = skuIds.slice(index, index + 20)
          const result = await gateway.callTool('get_product_details', { productIds: chunk }, { anonymous: true, timeoutMs })
          Object.assign(stock, stockMap(result))
        }
        return encodeMachineBlock(
          items.length ? `已读取 ${Object.keys(stock).length} 个购物车商品的库存` : '购物车为空',
          { kind: 'cart-stock', stock, at: startedAt },
        )
      })
      if (outcome.auth) {
        const pending = await authRequired()
        record(op, startedAt, pending)
        return pending
      }
      const result = { kind: 'success', text: outcome.value }
      record(op, startedAt, result)
      return result
    } catch (error) {
      if (isAuthError(error) && error.code === 'AUTH_REQUIRED') {
        const pending = await authRequired()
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
