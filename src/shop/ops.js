import { isAuthError } from '../gateway/errors.js'
import { booleanFlag, identifier, intInRange } from './args.js'
import { cartFromToolResult } from './cart.js'
import {
  authRequiredResult,
  failureResult,
  idempotencyKey,
  recordSample,
  withAuthToken,
} from './common.js'
import { encodeMachineBlock } from './machine.js'

/** Cart scene used by every P0 operation; `BUY_NOW` belongs to checkout, not here. */
const WAY = 'CART'

/**
 * Operation table: grammar → gateway call.
 *
 * Each entry owns only what is operation-specific: how to read flags, what to send, and
 * the human summary. Auth, idempotency, refresh, and error mapping live in one place.
 */
const OPS = {
  // Read-only: the cart page has no data until something loads the member cart.
  'cart-get': {
    tool: 'shopping.cart.get',
    read: true,
    parse() {
      return {}
    },
    payload: {},
    summary: '已刷新购物车',
  },
  'cart-set': {
    tool: 'shopping.cart.update_item',
    parse(args) {
      const sku = identifier(args.sku)
      const quantity = intInRange(args.qty, 1, 99)
      if (!sku) return { error: '缺少 --sku' }
      if (quantity === null) return { error: '--qty 必须是 1–99 的整数' }
      return {
        sku,
        value: quantity,
        payload: { sku_id: sku, quantity, way: WAY },
        summary: `已把数量改为 ${quantity} 件`,
      }
    },
  },
  'cart-inc': {
    tool: 'shopping.cart.add_item',
    parse(args) {
      const sku = identifier(args.sku)
      const step = args.step === undefined ? 1 : intInRange(args.step, 1, 99)
      if (!sku) return { error: '缺少 --sku' }
      if (step === null) return { error: '--step 必须是 1–99 的整数' }
      return {
        sku,
        value: step,
        payload: { sku_id: sku, quantity: step, cover: false, way: WAY },
        summary: step === 1 ? '已加入购物车' : `已加入购物车（+${step} 件）`,
      }
    },
  },
  'cart-toggle': {
    tool: 'shopping.cart.update_item',
    parse(args) {
      const sku = identifier(args.sku)
      const selected = booleanFlag(args.selected)
      if (!sku) return { error: '缺少 --sku' }
      if (selected === null) return { error: '--selected 必须是 true 或 false' }
      return {
        sku,
        value: selected,
        payload: { sku_id: sku, selected, way: WAY },
        summary: selected ? '已勾选这件商品' : '已取消勾选这件商品',
      }
    },
  },
  'cart-remove': {
    tool: 'shopping.cart.remove_item',
    parse(args) {
      const sku = identifier(args.sku)
      if (!sku) return { error: '缺少 --sku' }
      return {
        sku,
        value: 'remove',
        payload: { sku_ids: [sku], way: WAY },
        summary: '已从购物车删除',
      }
    },
  },
  'cart-select-all': {
    tool: 'shopping.cart.update_item',
    parse(args) {
      const selected = booleanFlag(args.selected)
      const skus = String(args.skus || '')
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean)
      if (selected === null) return { error: '--selected 必须是 true 或 false' }
      if (!skus.length) return { error: '缺少 --skus' }
      return {
        sku: skus.join(','),
        value: selected,
        skus,
        selected,
        summary: selected ? `已全选 ${skus.length} 件` : `已取消全选 ${skus.length} 件`,
      }
    },
  },
}

/** True when `op` is a cart operation this slice knows. */
export function isCartOp(op) {
  return Object.hasOwn(OPS, op)
}

/** Operation names, for usage copy. */
export function cartOpNames() {
  return Object.keys(OPS)
}

/**
 * Cart operations against the shopping gateway.
 *
 * `execute()` never throws for expected failures; it returns the command result the user
 * should see, plus the machine block the projection folds.
 *
 * @param {{ auth: object, gateway: object, now?: () => number, timeoutMs?: number, version?: string }} deps
 */
export function createShopOps({ auth, gateway, metrics, now = () => Date.now(), timeoutMs = 8_000 }) {
  /**
   * Record one host-side sample; never throws and never carries business data.
   * @param {string} op operation name
   * @param {number} startedAt epoch ms before auth resolution
   * @param {{ kind?: string }} result command result
   */
  function record(op, startedAt, result) {
    recordSample({ metrics, now, op, startedAt, result })
  }

  /** Reuse the shared idempotency rule: one key per user intent. */
  function keyFor(sessionId, op, parsed, rev) {
    return idempotencyKey({
      sessionId,
      op,
      parts: [parsed.sku, parsed.value],
      rev,
    })
  }

  /** Reuse a live pending device code, or start a new one. */
  async function authRequired(context) {
    return authRequiredResult({ auth, op: context.op, now })
  }

  /** Read the authoritative cart after a write the tool result did not carry. */
  async function readCart(accessToken) {
    try {
      const result = await gateway.callTool('shopping.cart.get', { way: WAY }, { accessToken, timeoutMs })
      return cartFromToolResult(result)
    } catch {
      return null
    }
  }

  /**
   * Run one cart operation.
   *
   * @param {{ op: string, args: object, sessionId: string }} input
   */
  async function execute({ op, args = {}, sessionId = 'default' }) {
    const spec = OPS[op]
    if (!spec) return { kind: 'error', text: `未知操作「${op}」` }
    const parsed = spec.parse(args)
    if (parsed.error) return { kind: 'error', text: parsed.error }
    const at = now()
    const startedAt = at

    // Compute idempotency keys before the auth retry: a refresh replay must reuse the same
    // key, otherwise each attempt looks like a new write to the gateway.
    const writeKey = spec.read ? null : keyFor(sessionId, op, parsed, args.rev)
    const selectAllKeys = op === 'cart-select-all'
      ? parsed.skus.map((sku) => keyFor(sessionId, op, { sku, value: parsed.selected }, args.rev))
      : null

    let outcome
    try {
      outcome = await withAuthToken({ auth, now }, async (accessToken) => {
        if (spec.read) {
          const raw = await gateway.callTool(spec.tool, { way: WAY }, { accessToken, timeoutMs })
          const cart = cartFromToolResult(raw)
          if (!cart) return { kind: 'error', text: '读取购物车失败，请稍后重试' }
          return {
            kind: 'success',
            text: encodeMachineBlock(spec.summary || '已刷新购物车', { kind: 'cart', cart, at }),
          }
        }
        let result
        if (op === 'cart-select-all') {
          // One command, one spinner: update every selected row here instead of letting the
          // client send N commands and repaint through N intermediate carts.
          for (const [index, sku] of parsed.skus.entries()) {
            await gateway.callTool('shopping.cart.update_item', {
              sku_id: sku,
              selected: parsed.selected,
              way: WAY,
              context: { idempotency_key: selectAllKeys[index] },
            }, { accessToken, timeoutMs })
          }
          result = { ok: true }
        } else {
          result = await gateway.callTool(spec.tool, {
            ...parsed.payload,
            context: { idempotency_key: writeKey },
          }, { accessToken, timeoutMs })
        }
        const cart = cartFromToolResult(result) || await readCart(accessToken)
        return {
          kind: 'success',
          text: encodeMachineBlock(parsed.summary, { kind: 'cart', op, skuId: parsed.sku, at, cart }),
        }
      })
    } catch (error) {
      if (isAuthError(error) && error.code === 'AUTH_REQUIRED') {
        const pending = await authRequired({ op })
        record(op, startedAt, pending)
        return pending
      }
      const failed = failureResult(error)
      record(op, startedAt, failed)
      return failed
    }

    if (outcome.auth) {
      const pending = await authRequired({ op })
      record(op, startedAt, pending)
      return pending
    }
    record(op, startedAt, outcome.value)
    return outcome.value
  }

  return { execute, ops: OPS }
}
