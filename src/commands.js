// `/shop` 是 CLI 路径（命令层），与未来的模型工具共用 `src/shop/*` 的 ops。
// 方向：交易类以 CLI 为主、发现类以 A2A 为主，见 docs/CLI-FIRST.md（本期不改路由）。
import { isAuthError } from './gateway/errors.js'
import { parseShopInput } from './shop/args.js'
import { isAddressOp } from './shop/addresses.js'
import { isCartStockOp } from './shop/cart-stock.js'
import { isCheckoutOp } from './shop/checkout.js'
import { isA2AAuthOp } from './shop/a2a-auth.js'
import { isA2AServiceOp } from './shop/a2a-service.js'
import { encodeMachineBlock } from './shop/machine.js'
import { isOrderOp } from './shop/orders.js'
import { isCartOp } from './shop/ops.js'
import { isSkuOp } from './shop/skus.js'
import { isServiceOp } from './shop/services.js'
import { serialize, sessionKeyOfInvocation } from './shop/queue.js'

/** Registered command name: `/shop`. Global, so every agent in this host can use it. */
export const SHOP_COMMAND_NAME = 'shop'

/** One-line discovery copy shown by the client command menu. */
export const SHOP_COMMAND_DESCRIPTION = '筛电购物 CLI 通道：购物车、订单、地址、结算与会员授权，直接调用网关，不经过模型'

/** Usage copy shared by every unknown-op response. */
export const SHOP_USAGE = '/shop cart-get | cart-set --sku <id> --qty <1-99> '
  + '| cart-inc --sku <id> [--step n] | cart-toggle --sku <id> --selected <true|false> '
  + '| cart-remove --sku <id> | cart-select-all --selected <true|false> --skus <id,id> '
  + '| cart-stock '
  + '| order-list [--status all|unpaid|paid|delivered|completed|cancelled] [--page n] '
  + '| order-get --order <sn> | order-cancel --order <sn> [--reason <text>] '
  + '| order-pay --order <sn> [--checkout <id>] '
  + '| address-list | address-default --address <id> | address-delete --address <id> '
  + '| address-create --payload <encoded> | address-update --payload <encoded> | address-parse --payload <encoded> '
  + '| sku-list --payload <encoded> | sku-detail --sku <id> '
  + '| logistics-get --order <sn> | after-sale-list [--order <sn>] | after-sale-get --after-sale <sn> '
  + '| after-sale-create --payload <encoded> | after-sale-cancel --after-sale <sn> '
  + '| after-sale-return-logistics --payload <encoded> | after-sale-return-traces --after-sale <sn> '
  + '| after-sale-return-address --after-sale <sn> | customer-service-open --payload <encoded> '
  + '| checkout-preview | checkout-create [--selected n] | checkout-prepare [--selected n] | checkout-status --checkout <id> [--order <sn>] '
  + '| buy-now --sku <id> [--qty n] | checkout-submit --checkout <id> [--way BUY_NOW] '
  + '| customer-service-a2a-open --payload <encoded> | customer-service-a2a-authorize '
  + '| a2a-auth-state | a2a-auth-start | a2a-auth-complete | a2a-auth-revoke '
  + '| auth-status | auth-state | auth-reset'

/** The session this command runs against, used for queueing and idempotency. */
export function sessionKeyOf(invocation) {
  return sessionKeyOfInvocation(invocation)
}

/**
 * The `/shop` command handler factory.
 *
 * One entry point, one grammar: auth and cart operations share parsing, logging, and error
 * rendering; each operation owns only its gateway call.
 *
 * @param {{ auth: object, ops?: object, logger?: object, now?: () => number }} deps
 */
export function createShopCommand({ auth, ops, orderOps, addressOps, checkoutOps, skuOps, serviceOps, cartStockOps, a2aServiceOps, a2aAuthOps, logger, now = () => Date.now() }) {
  function pendingResult(pending, extra = {}) {
    const summary = `请在浏览器完成筛电商城授权（授权码 ${pending.userCode}），完成后点「我已授权」`
    return {
      kind: 'success',
      text: encodeMachineBlock(summary, {
        kind: 'auth',
        status: 'pending',
        url: pending.verificationUrl,
        userCode: pending.userCode,
        expiresAt: pending.expiresAt,
        ...extra,
      }),
    }
  }

  function authorizedResult(member, expiresAt) {
    // The access token expires every 10 minutes and refreshes itself, so the card reports
    // the grant, not that short-lived token's clock.
    return {
      kind: 'success',
      text: encodeMachineBlock('筛电商城已授权（令牌自动续期）', {
        kind: 'auth',
        status: 'authorized',
        expiresAt: expiresAt ?? null,
        memberId: member && member.memberId ? member.memberId : null,
      }),
    }
  }

  function failure(error) {
    const message = error instanceof Error ? error.message : String(error)
    const code = error && typeof error.code === 'string' ? error.code : 'UNKNOWN'
    return { kind: 'error', text: `操作失败（${code}）：${message}` }
  }

  /**
   * Start or continue the member device authorization.
   *
   * One operation covers both: the first call starts a code, later calls poll it. A valid
   * stored grant refreshes silently instead of asking the user again.
   */
  async function authStatus() {
    const state = await auth.state()
    if (state.authorized) {
      try {
        await auth.accessToken()
        return authorizedResult({ memberId: state.memberId }, state.accessExpiresAt)
      } catch (error) {
        if (!(isAuthError(error) && error.code === 'AUTH_REQUIRED')) throw error
      }
    }
    if (state.pending) {
      try {
        const result = await auth.poll()
        if (result.status === 'authorized') {
          return authorizedResult(result.member, result.member.accessExpiresAt)
        }
        return pendingResult(result.pending)
      } catch (error) {
        if (isAuthError(error) && error.code === 'AUTH_PENDING') return pendingResult(state.pending)
        if (!(isAuthError(error) && (error.code === 'AUTH_EXPIRED' || error.code === 'AUTH_DENIED'))) throw error
      }
    }
    return pendingResult(await auth.start())
  }

  /** Read the local member grant without starting a new device flow. */
  async function authState() {
    const state = await auth.state()
    const status = state.authorized ? 'authorized' : state.pending ? 'pending' : 'signed_out'
    return {
      kind: 'success',
      text: encodeMachineBlock(
        state.authorized ? '筛电账户已连接' : state.pending ? '筛电授权待完成' : '筛电账户未连接',
        {
          kind: 'auth-state',
          status,
          authorized: state.authorized === true,
          memberId: state.memberId || null,
          scope: state.scope || null,
          expiresAt: state.accessExpiresAt || null,
          pending: state.pending
            ? {
                url: state.pending.verificationUrl,
                userCode: state.pending.userCode,
                expiresAt: state.pending.expiresAt,
              }
            : null,
          at: now(),
        },
      ),
    }
  }

  /** Clear local member credentials and any pending device flow. */
  async function authReset() {
    await auth.reset()
    return {
      kind: 'success',
      text: encodeMachineBlock('已取消筛电账户授权（本地凭据已清除）', {
        // Only the CLI grant changed; the hosted-agent delegation shown next to it stays.
        kind: 'auth-state',
        status: 'signed_out',
        authorized: false,
        memberId: null,
        scope: null,
        expiresAt: null,
        pending: null,
        at: now(),
      }),
    }
  }

  return {
    name: SHOP_COMMAND_NAME,
    description: SHOP_COMMAND_DESCRIPTION,
    input: { hint: 'cart-set --sku <id> --qty <n>' },
    /**
     * Execute one command line. Never throws: the command registry renders the returned
     * result, and a thrown handler would settle as an unhelpful error string.
     */
    async handler(invocation) {
      const startedAt = now()
      const { op, args } = parseShopInput(invocation && invocation.rawInput)
      const sessionId = sessionKeyOf(invocation)
      let result
      try {
        if (op === 'auth-status') {
          // Device-code start/poll is plugin-global; serialize it with the auth tools.
          result = await serialize('__auth__', () => authStatus())
        } else if (op === 'auth-state') {
          result = await serialize('__auth__', () => authState())
        } else if (op === 'auth-reset') {
          result = await serialize('__auth__', () => authReset())
        } else if (!op) {
          result = { kind: 'error', text: `缺少操作。用法：${SHOP_USAGE}` }
        } else if (isCartOp(op) && ops) {
          result = await serialize(sessionId, () => ops.execute({ op, args, sessionId }))
        } else if (isOrderOp(op) && orderOps) {
          result = await serialize(sessionId, () => orderOps.execute({ op, args, sessionId }))
        } else if (isAddressOp(op) && addressOps) {
          result = await serialize(sessionId, () => addressOps.execute({ op, args, sessionId }))
        } else if (isSkuOp(op) && skuOps) {
          result = await serialize(sessionId, () => skuOps.execute({ op, args, sessionId }))
        } else if (isServiceOp(op) && serviceOps) {
          // A cached customer-service link skips the gateway attempt (which always needs a
          // scope production does not register); a miss keeps the existing gateway-first path.
          if (op === 'customer-service-open' && a2aServiceOps && typeof a2aServiceOps.cached === 'function') {
            const hit = await a2aServiceOps.cached(args).catch(() => null)
            if (hit) {
              result = {
                kind: 'success',
                text: encodeMachineBlock('已获取客服入口（缓存）', {
                  kind: 'customer-service',
                  scene: typeof args.scene === 'string' && args.scene ? args.scene : 'general',
                  source: 'cache',
                  url: hit.url,
                  ...(hit.channel ? { channel: hit.channel } : {}),
                  ...(hit.storeName ? { storeName: hit.storeName } : {}),
                  at: now(),
                }),
              }
            }
          }
          if (!result) {
            result = await serialize(sessionId, () => serviceOps.execute({ op, args, sessionId }))
            // The platform customer-service tool needs an OAuth scope the authorization server
            // has not registered. The hosted agent has its own delegation channel, so reuse it
            // rather than making the user re-authorize forever.
            if (
              op === 'customer-service-open'
              && result.kind === 'error'
              && /insufficient_scope|business_authorization_required|authorization_required/u.test(result.text || '')
              && a2aServiceOps
            ) {
              result = await serialize(sessionId, () => a2aServiceOps.execute({
                op: 'customer-service-a2a-open',
                args,
                sessionId,
              }))
            }
          }
        } else if (isCartStockOp(op) && cartStockOps) {
          result = await serialize(sessionId, () => cartStockOps.execute({ op, args, sessionId }))
        } else if (isA2AServiceOp(op) && a2aServiceOps) {
          result = await serialize(sessionId, () => a2aServiceOps.execute({ op, args, sessionId }))
        } else if (isA2AAuthOp(op) && a2aAuthOps) {
          // A2A authorization can start a long host-agent request; keep it on its own queue so
          // cart/order writes in the same conversation are not blocked by it.
          result = await serialize(`a2a:${sessionId}`, () => a2aAuthOps.execute({ op, args, sessionId }))
        } else if (isCheckoutOp(op) && checkoutOps) {
          result = await serialize(sessionId, () => checkoutOps.execute({ op, args, sessionId }))
        } else {
          result = { kind: 'error', text: `未知操作「${op}」。用法：${SHOP_USAGE}` }
        }
      } catch (error) {
        result = failure(error)
      }
      try {
        logger?.info?.(`[dsh-shop] command op=${op || '-'} ms=${now() - startedAt} result=${result.kind}`)
      } catch {
        // Logging is optional; never let it break the command.
      }
      return result
    },
  }
}
