import { randomUUID } from 'node:crypto'

import { ControlError } from './errors.js'

/**
 * Conversation → Control session/request bookkeeping.
 *
 * Everything here is persisted before the network call it describes, so a crash between
 * submit and polling can be recovered with `resume` instead of a duplicate write.
 */
export function createSessionManager({
  transport,
  identity,
  store,
  agentId,
  // Must match the client id the mall already knows: Control records it as the session's
  // `channel` and carries it through the device authorization as `source_platform`.
  clientId = process.env.DSH_SHOP_CLIENT_ID || 'filtalgo-public-skill',
  title = 'DSH 购物插件会话',
  now = () => Date.now(),
}) {
  if (!store) throw new ControlError('BAD_CONFIG', '缺少会话状态存储')

  async function readState() {
    const value = await store.read()
    return value && typeof value === 'object' ? value : { conversations: {} }
  }

  async function writeState(state) {
    await store.write(state)
  }

  async function openSession(token) {
    const payload = await transport.post('/api/v2/sessions', {
      token,
      body: { agent_id: agentId, title, client_id: clientId },
    })
    const sessionId = payload && payload.id
    if (typeof sessionId !== 'string' || !sessionId) {
      throw new ControlError('INVALID_RESPONSE', '筛电服务没有返回会话标识')
    }
    return sessionId
  }

  /** Current document revision, used as the baseline for this turn's incremental read. */
  async function snapshotRevision(token, sessionId) {
    const payload = await transport.get(
      `/api/v2/sessions/${encodeURIComponent(sessionId)}/documents?limit=1`,
      { token },
    )
    const revision = payload && payload.revision
    return typeof revision === 'number' && revision >= 0 ? revision : 0
  }

  async function ensureConversation(conversationKey) {
    const token = await identity.token()
    const state = await readState()
    const existing = state.conversations[conversationKey]
    if (existing && typeof existing.sessionId === 'string' && existing.sessionId) {
      return { state, conversation: existing, token }
    }
    const sessionId = await openSession(token)
    const revision = await snapshotRevision(token, sessionId)
    const conversation = { sessionId, revision, requests: {} }
    state.conversations[conversationKey] = conversation
    await writeState(state)
    return { state, conversation, token }
  }

  /**
   * Persists the exact payload, then submits it. Returns the ids the caller needs to poll.
   */
  async function beginRequest(conversationKey, text, kind = 'discovery') {
    if (typeof text !== 'string' || !text.trim()) {
      throw new ControlError('BAD_INPUT', '请求内容为空')
    }
    const { state, conversation, token } = await ensureConversation(conversationKey)
    const requestId = `dsh-${randomUUID()}`
    const startRevision = conversation.revision
    conversation.requests[requestId] = {
      text,
      kind,
      startRevision,
      submittedAt: now(),
      status: 'submitting',
    }
    await writeState(state)

    try {
      await transport.post(`/api/v2/sessions/${encodeURIComponent(conversation.sessionId)}/inputs`, {
        token,
        headers: { prefer: 'respond-async' },
        body: { request_id: requestId, text, mode: 'prompt' },
      })
    } catch (error) {
      // A request that was never accepted must not stay "pending"; otherwise `resume`
      // would poll a request the server does not know about until the deadline.
      conversation.requests[requestId].status = 'failed'
      conversation.requests[requestId].updatedAt = now()
      conversation.requests[requestId].errorCode = error && typeof error.code === 'string'
        ? error.code
        : 'SUBMIT_FAILED'
      await writeState(state)
      throw error
    }

    conversation.requests[requestId].status = 'accepted'
    await writeState(state)
    return { sessionId: conversation.sessionId, requestId, startRevision, token }
  }

  async function markRequest(conversationKey, requestId, patch) {
    const state = await readState()
    const conversation = state.conversations[conversationKey]
    const request = conversation && conversation.requests[requestId]
    if (!request) return
    Object.assign(request, patch, { updatedAt: now() })
    if (patch.revision !== undefined) conversation.revision = patch.revision
    await writeState(state)
  }

  async function getRequest(conversationKey, requestId) {
    const state = await readState()
    const conversation = state.conversations[conversationKey]
    return conversation && conversation.requests[requestId] ? conversation.requests[requestId] : null
  }

  async function currentSession(conversationKey) {
    const state = await readState()
    const conversation = state.conversations[conversationKey]
    return conversation && conversation.sessionId ? conversation.sessionId : null
  }

  async function dropAll() {
    await writeState({ conversations: {} })
  }

  async function updateConversation(conversationKey, mutate) {
    const state = await readState()
    const conversation = state.conversations[conversationKey]
    if (!conversation) return null
    mutate(conversation)
    await writeState(state)
    return conversation
  }

  async function pendingRequest(conversationKey) {
    const state = await readState()
    const conversation = state.conversations[conversationKey]
    if (!conversation) return null
    const entries = Object.entries(conversation.requests || {})
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const [requestId, request] = entries[index]
      if (request && request.status !== 'completed' && request.status !== 'failed') {
        return { requestId, request, conversation }
      }
    }
    return null
  }

  return {
    beginRequest,
    markRequest,
    getRequest,
    currentSession,
    dropAll,
    readState,
    updateConversation,
    pendingRequest,
  }
}
