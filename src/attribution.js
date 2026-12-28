import { randomUUID } from 'node:crypto'

import { currentSessionKey } from './shop/queue.js'

/**
 * Shared read-only attribution context provider for MCP `tools/call` `_meta`.
 *
 * Guarantees that discovery (`src/preset-tools.js`) and commerce (`index.js`)
 * emit the same persistent `visitor_id` and per-conversation `journey_id`
 * without altering any tool's business `arguments` schema.
 */
export function createAttributionProvider({
  stateStore = null,
  credentialStore = null,
  origin = '',
  agentId = '',
  getSessionId = currentSessionKey,
  idFactory = () => randomUUID(),
} = {}) {
  let visitorIdPromise = null

  async function loadOrMintVisitorId() {
    if (credentialStore && typeof credentialStore.read === 'function') {
      const record = await credentialStore.read().catch(() => null)
      const originMatches = !origin || record?.origin === origin
      const agentMatches = !agentId || record?.agentId === agentId
      if (
        record
        && originMatches
        && agentMatches
        && typeof record.principalId === 'string'
        && record.principalId.trim()
      ) {
        return record.principalId.trim()
      }
    }

    let state = null
    if (stateStore && typeof stateStore.read === 'function') {
      state = await stateStore.read().catch(() => null)
      if (state && typeof state.visitorId === 'string' && state.visitorId.trim()) {
        return state.visitorId.trim()
      }
    }

    const next = `v_dsh_${idFactory()}`
    if (stateStore && typeof stateStore.write === 'function') {
      const base = state && typeof state === 'object' ? state : { conversations: {} }
      await stateStore.write({ ...base, visitorId: next }).catch(() => {})
    }
    return next
  }

  async function resolveVisitorId() {
    // Re-check credentialStore if a Control principalId becomes available later;
    // serialize minting so concurrent calls never generate two different fallback IDs.
    if (!visitorIdPromise) {
      visitorIdPromise = loadOrMintVisitorId().catch(() => {
        visitorIdPromise = null
        return `v_dsh_${idFactory()}`
      })
    }
    const resolved = await visitorIdPromise
    if (resolved && !resolved.startsWith('v_dsh_')) return resolved
    if (credentialStore && typeof credentialStore.read === 'function') {
      const record = await credentialStore.read().catch(() => null)
      const originMatches = !origin || record?.origin === origin
      const agentMatches = !agentId || record?.agentId === agentId
      if (
        record
        && originMatches
        && agentMatches
        && typeof record.principalId === 'string'
        && record.principalId.trim()
      ) {
        const principal = record.principalId.trim()
        visitorIdPromise = Promise.resolve(principal)
        return principal
      }
    }
    return resolved
  }

  async function resolveChatSessionId(explicitSessionId) {
    const dshSid = (typeof explicitSessionId === 'string' && explicitSessionId.trim())
      || (typeof getSessionId === 'function' ? getSessionId() : null)
      || 'default'
    if (stateStore && typeof stateStore.read === 'function') {
      const state = await stateStore.read().catch(() => null)
      const controlSid = state?.conversations?.[dshSid]?.sessionId
      if (typeof controlSid === 'string' && controlSid.trim()) {
        return controlSid.trim()
      }
    }
    return dshSid
  }

  return async function getAttributionContext({ options = {} } = {}) {
    const visitor_id = await resolveVisitorId()
    const chat_session_id = await resolveChatSessionId(options.sessionId)
    const journey_id = `jrny_${chat_session_id}`
    const action_id = (typeof options.actionId === 'string' && options.actionId.trim())
      ? options.actionId.trim()
      : `dsh_${idFactory()}`
    const out = {
      visitor_id,
      chat_session_id,
      journey_id,
      action_id,
    }
    if (options.skipFunnel === true || options.internalLookup === true) {
      out.skip_funnel = true
    }
    if (options.internalLookup === true) {
      out.internal_lookup = true
    }
    return out
  }
}
