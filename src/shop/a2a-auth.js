import { encodeMachineBlock } from './machine.js'

/**
 * The hosted-agent (A2A) authorization surface used by the account page.
 *
 * The plugin keeps two independent authorizations: the CLI member grant used by every
 * transaction, and the Control delegation used by the hosted shopping agent (customer
 * service and other member capabilities). This module only exposes the second one; it does
 * not touch the CLI member credentials.
 *
 * The delegation is bound to the Control session of this conversation. Switching DSH
 * conversations therefore means authorizing again, which the account page states explicitly.
 */
const OPS = [
  'a2a-auth-state',
  'a2a-auth-start',
  'a2a-auth-complete',
  'a2a-auth-revoke',
]

export function isA2AAuthOp(op) {
  return OPS.includes(op)
}

export function a2aAuthOpNames() {
  return OPS.slice()
}

const STATUSES = {
  signed_out: '未授权',
  pending: '待授权',
  authorized: '已授权',
}

/** One machine block the projection folds into `commerce.a2aAuth`. */
function blockFor(status, summary, extra = {}, at = Date.now()) {
  return encodeMachineBlock(summary, {
    kind: 'a2a-auth',
    status,
    summary,
    ...extra,
    at,
  })
}

function errorResult(message) {
  return { kind: 'error', text: message }
}

function delegationFields(delegation) {
  if (!delegation || typeof delegation !== 'object') {
    return { scopes: [], expiresAt: 0, delegationId: null }
  }
  return {
    scopes: Array.isArray(delegation.scopes) ? delegation.scopes.filter((scope) => typeof scope === 'string') : [],
    expiresAt: Number.isFinite(delegation.expiresAt) ? delegation.expiresAt : 0,
    delegationId: typeof delegation.id === 'string' ? delegation.id : null,
  }
}

export function createA2AAuthOps({ client, now = () => Date.now() } = {}) {
  async function stateOf(sessionId) {
    return client.serviceAuthorizationState(sessionId)
  }

  async function execute({ op, args = {}, sessionId = 'default' } = {}) {
    if (!isA2AAuthOp(op)) return errorResult(`未知服务授权操作「${op}」`)
    if (!client) return errorResult('A2A 服务通道未配置')
    const at = now()
    try {
      if (op === 'a2a-auth-state') {
        let state = await stateOf(sessionId)
        // An expired device code leaves the Control session holding an unfinished probe; clear
        // it so later inputs are not rejected as "resume required".
        if (state.stalePending && typeof client.abandonServiceAuthorization === 'function') {
          await client.abandonServiceAuthorization(sessionId).catch(() => null)
          state = await stateOf(sessionId)
        }
        const authorized = Boolean(state.delegation)
        const status = authorized ? 'authorized' : state.pending ? 'pending' : 'signed_out'
        const fields = delegationFields(state.delegation)
        return {
          kind: 'success',
          text: blockFor(status, STATUSES[status], {
            ...fields,
            url: state.pending ? state.pending.url : '',
            pendingExpiresAt: state.pending ? state.pending.expiresAt : 0,
          }, at),
        }
      }

      if (op === 'a2a-auth-start') {
        const started = await client.startServiceAuthorization(sessionId)
        if (started.status === 'authorized') {
          const fields = delegationFields(started.delegation)
          return {
            kind: 'success',
            text: blockFor('authorized', '服务授权已完成', fields, at),
          }
        }
        if (started.status === 'pending') {
          return {
            kind: 'success',
            text: blockFor('pending', '请在浏览器完成服务授权', {
              url: started.url || '',
              expiresAt: Number.isFinite(started.expiresAt) ? started.expiresAt : 0,
              scopes: [],
              delegationId: null,
            }, at),
          }
        }
        // The probe completed without a challenge. That normally means the account already
        // holds a grant for this Control session but its metadata was not recorded; report it
        // as authorized-with-unknown rather than a hard failure.
        const state = await stateOf(sessionId)
        if (state.delegation) {
          return {
            kind: 'success',
            text: blockFor('authorized', '服务授权已完成', delegationFields(state.delegation), at),
          }
        }
        return errorResult(
          '没有拉起服务授权：当前对话可能已有授权，或托管 Agent 未触发会员能力。请先打开一次客服入口后再试。',
        )
      }

      if (op === 'a2a-auth-complete') {
        const result = await client.completeAuthorization(sessionId)
        if (result.status === 'authorized') {
          const state = await stateOf(sessionId)
          const delegation = result.delegation || state.delegation || null
          return {
            kind: 'success',
            text: blockFor('authorized', '服务授权已完成', delegationFields(delegation), at),
          }
        }
        if (result.status === 'none') {
          return errorResult('当前没有待完成的服务授权。')
        }
        if (result.status === 'pending') {
          return {
            kind: 'success',
            text: blockFor('pending', '服务授权还没有完成', {
              url: result.url || '',
              expiresAt: 0,
              scopes: [],
              delegationId: null,
            }, at),
          }
        }
        if (['expired', 'denied', 'revoked', 'cancelled'].includes(result.status)) {
          return {
            kind: 'success',
            text: blockFor('signed_out', '服务授权已失效，请重新授权', {
              url: '',
              expiresAt: 0,
              scopes: [],
              delegationId: null,
            }, at),
          }
        }
        return errorResult('服务授权状态无法确认，请稍后重试。')
      }

      // a2a-auth-revoke
      const revoked = await client.revokeServiceAuthorization(sessionId)
      if (revoked.status === 'revoked') {
        return {
          kind: 'success',
          text: blockFor('signed_out', '已取消服务授权', {
            url: '',
            expiresAt: 0,
            scopes: [],
            delegationId: null,
          }, at),
        }
      }
      if (revoked.status === 'cancelled' || revoked.status === 'abandoned' || revoked.status === 'cleared') {
        return {
          kind: 'success',
          text: blockFor('signed_out', '已清理待完成或过期的服务授权', {
            url: '',
            expiresAt: 0,
            scopes: [],
            delegationId: null,
          }, at),
        }
      }
      return errorResult('当前对话没有已生效的服务授权。')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return errorResult(`服务授权操作失败：${message}`)
    }
  }

  return { execute, ops: OPS }
}
