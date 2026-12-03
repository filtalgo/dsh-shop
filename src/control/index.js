import { AuthorizationLostError, ControlError } from './errors.js'
import { createTransport } from './transport.js'
import { createIdentity } from './identity.js'
import { createSessionManager } from './session.js'
import { fetchDocuments, extractAnswer } from './documents.js'
import { cleanText, collectProducts } from './normalize.js'
import { inferReferencedProducts, mergeCatalog } from './product-catalog.js'

const AUTHORIZATION_PROVIDER = 'filtmall'
const TERMINAL_STATUSES = new Set(['completed', 'cancelled', 'waiting', 'failed'])

function findAuthorizationDocument(documents) {
  for (const document of documents || []) {
    if (!document || document.deleted) continue
    const kind = cleanText(document.kind)
    if (!kind.startsWith('filtalgo.shopping.authorization') && !kind.startsWith('filtalgo.commerce.authorization')) {
      continue
    }
    const value = document.value || {}
    if (value.provider === AUTHORIZATION_PROVIDER) return document
  }
  return null
}

/**
 * Latest customer-service entry published this turn.
 *
 * The hosted agent renders the link inside a `filtalgo.commerce.customer_service` document
 * rather than in the answer text; the message itself leaves a blank where the card goes.
 * This mirrors the official A2A skill's document consumption.
 */
function findCustomerService(documents) {
  let best = null
  for (const document of documents || []) {
    if (!document || document.deleted) continue
    if (cleanText(document.kind) !== 'filtalgo.commerce.customer_service') continue
    const value = document.value || {}
    if (value.status !== 'current' || !value.entry || typeof value.entry !== 'object') continue
    const entry = value.entry
    const channels = entry.channels && typeof entry.channels === 'object' ? entry.channels : {}
    const channelUrl = (name) => {
      const item = channels[name]
      if (!item || typeof item !== 'object' || typeof item.url !== 'string') return null
      return sanitizeAuthorizationUrl(item.url)
    }
    const pc = channelUrl('pc_web')
    const mobile = channelUrl('mobile_h5')
    const url = pc || mobile
    if (!url) continue
    const revision = Number.isInteger(document.revision) ? document.revision : 0
    if (best && revision < best.revision) continue
    best = {
      url,
      channel: pc ? 'pc_web' : 'mobile_h5',
      storeName: cleanText(entry.store_name),
      storeId: cleanText(entry.store_id),
      orderSn: cleanText(entry.order_sn),
      scene: cleanText(entry.scene),
      revision,
    }
  }
  if (!best) return null
  const { revision, ...rest } = best
  return rest
}

/** https only, no embedded credentials, no fragment — the link is handed to a browser. */
function sanitizeAuthorizationUrl(value) {
  if (typeof value !== 'string') return null
  let url
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) return null
  if (url.hash) return null
  return url.toString()
}

/**
 * Read-only probes used to start the hosted-agent delegation.
 *
 * Control creates an authorization challenge only when the agent actually calls a
 * member-scoped tool. A generic "customer service" question has no order/product context and
 * usually ends as a clarification, so the account page uses ordinary member reads instead.
 * Both probes are read-only: no cart, address or order is modified.
 */
const SERVICE_AUTH_PROBES = Object.freeze([
  '请查询我的收货地址列表（只读），不要做其他操作。',
  '请查询我的购物车（只读），不要做其他操作。',
])

/**
 * Requests older builds submitted before request records carried a `kind`.
 *
 * The plugin built these prompts itself, so their fixed openings are the only way to tell an
 * internal probe from a shopper's own question. Anything else must be left alone: interrupting a
 * discovery question would drop the answer the shopper is waiting for.
 */
const LEGACY_SERVICE_PREFIXES = Object.freeze([
  '请查询我的收货地址列表',
  '请查询我的购物车',
  '请获取商家客服入口',
])

/** Whether one pending request is the plugin's own service probe rather than a shopper question. */
function isServiceProbeRequest(request) {
  if (!request || typeof request !== 'object') return false
  if (request.kind === 'service-auth' || request.kind === 'customer-service') return true
  if (request.kind) return false
  const text = typeof request.text === 'string' ? request.text : ''
  return LEGACY_SERVICE_PREFIXES.some((prefix) => text.startsWith(prefix))
}

/** Request kinds allowed to be replayed after the grant, like the official client. */
const REPLAYABLE_KINDS = new Set(['discovery', 'service-auth'])

/** Normalize the delegation metadata Control publishes (`id`/`scopes`/`expires_at`). */
function delegationMeta(value, fallbackId = '', at = Date.now()) {
  const raw = value && typeof value === 'object' ? value : {}
  const id = typeof raw.id === 'string' && raw.id ? raw.id : fallbackId
  if (!id) return null
  const scopes = Array.isArray(raw.scopes)
    ? raw.scopes.filter((scope) => typeof scope === 'string' && scope)
    : []
  const expiresAt = Number.isFinite(raw.expires_at)
    ? raw.expires_at
    : (Number.isFinite(raw.expiresAt) ? raw.expiresAt : 0)
  return {
    id,
    scopes,
    expiresAt,
    status: typeof raw.status === 'string' ? raw.status : 'active',
    at,
  }
}

/** The conversation's live delegation, or null when absent/expired. */
function liveDelegation(conversation, now) {
  const value = conversation && conversation.delegation
  if (!value || typeof value !== 'object') return null
  if (typeof value.id !== 'string' || !value.id) return null
  if (Number.isFinite(value.expiresAt) && value.expiresAt > 0 && value.expiresAt <= now) return null
  return value
}

/**
 * The plugin-facing Control client: identity + session + polling + documents + normalization.
 * Nothing here is DSH-specific, so it can be exercised with a stub transport in tests.
 */
export function createControlClient({
  origin,
  agentId,
  credentialStore,
  stateStore,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  pollIntervalMs = 1_500,
  timeoutMs = 110_000,
}) {
  if (!origin || !agentId) throw new ControlError('BAD_CONFIG', '缺少 Control 地址或 agent_id')
  const transport = createTransport({ origin, fetchImpl, sleep })
  const identity = createIdentity({ transport, store: credentialStore, origin, agentId, now })
  const sessions = createSessionManager({ transport, identity, store: stateStore, agentId, now })

  async function startAuthorization(conversationKey, document) {
    const value = (document && document.value) || {}
    const identifier = value.id
    const state = value.state
    if (typeof identifier !== 'string' || !identifier || typeof state !== 'string' || !state) {
      throw new ControlError('INVALID_AUTHORIZATION', '筛电返回的授权请求不完整')
    }

    const snapshot = await sessions.readState()
    const existing = snapshot.conversations[conversationKey] && snapshot.conversations[conversationKey].authorization
    if (existing && existing.expiresAt > now() && existing.id === identifier) {
      return { required: true, url: existing.url, expiresAt: existing.expiresAt }
    }

    const token = await identity.token()
    const payload = await transport.post(
      `/api/v2/delegations/authorization-requests/${encodeURIComponent(identifier)}/device`,
      { token, body: { state } },
    )
    const url = sanitizeAuthorizationUrl(payload && payload.verification_uri_complete)
    const exchange = payload && payload.exchange
    const expiresAt = payload && payload.expires_at
    if (!url || typeof exchange !== 'string' || !exchange || typeof expiresAt !== 'number') {
      throw new ControlError('INVALID_AUTHORIZATION', '筛电没有返回可用的授权链接')
    }
    let interval = payload && payload.interval
    if (!Number.isInteger(interval) || interval < 1 || interval > 300) interval = 5

    await sessions.updateConversation(conversationKey, (conversation) => {
      conversation.authorization = { id: identifier, state, exchange, expiresAt, url, interval }
    })
    return { required: true, url, expiresAt }
  }

  async function settle(conversationKey, context, status) {
    const { sessionId, requestId, startRevision, token } = context
    const { documents, revision } = await fetchDocuments({
      transport,
      token,
      sessionId,
      afterRevision: startRevision,
    })
    const { text: answer, source: answerSource } = extractAnswer(documents, requestId)
    const products = collectProducts(documents)
    // Keep the products this conversation has shown. Follow-up answers (comparison, a
    // single-product question) are prose-only, so cards are rebuilt from this catalog.
    if (products.length) {
      await sessions.updateConversation(conversationKey, (conversation) => {
        conversation.catalog = mergeCatalog(conversation.catalog, products)
      })
    }
    let cards = products
    if (!cards.length && answer) {
      const snapshot = await sessions.readState()
      const conversation = snapshot.conversations[conversationKey]
      const request = await sessions.getRequest(conversationKey, requestId)
      const question = request && typeof request.text === 'string' ? request.text : ''
      cards = inferReferencedProducts(answer, conversation && conversation.catalog, question)
    }

    let authorization = null
    if (status === 'waiting') {
      const document = findAuthorizationDocument(documents)
      if (document) authorization = await startAuthorization(conversationKey, document)
    }

    await sessions.markRequest(conversationKey, requestId, {
      status: status === 'waiting' ? 'waiting' : 'completed',
      completedStatus: status,
      revision,
    })

    return {
      status,
      answer,
      answerSource,
      products: cards,
      productsInferred: cards !== products,
      authorization,
      customerService: findCustomerService(documents),
      sessionId,
      requestId,
    }
  }

  async function waitForResult(conversationKey, context, options = {}) {
    const deadline = now() + (options.timeoutMs ?? timeoutMs)
    const interval = options.pollIntervalMs ?? pollIntervalMs
    const { sessionId, requestId, token } = context
    const path = `/api/v2/sessions/${encodeURIComponent(sessionId)}/inputs/${encodeURIComponent(requestId)}/result`

    for (;;) {
      let result = null
      try {
        result = await transport.get(path, { token })
      } catch (error) {
        // A 404 while polling is not proof that the request disappeared; keep waiting until
        // the deadline and let resume decide.
        if (!(error instanceof ControlError) || error.status !== 404) throw error
      }
      const execution = (result && result.execution_result) || {}
      let status = execution.operation_status
      if (!status && result && result.status === 'cancelled') status = 'cancelled'
      if (TERMINAL_STATUSES.has(status)) return settle(conversationKey, context, status)
      if (now() >= deadline) {
        throw new ControlError('PENDING_INPUT', '筛电还在处理这条请求，稍后用 resume 查询结果，不要重复提交', {
          retryable: true,
        })
      }
      await sleep(interval)
    }
  }

  /**
   * Runs one operation, and on a 401 refreshes the guest credential once and retries.
   *
   * It deliberately never replaces the guest: the member authorization is bound to that
   * guest, so minting a new one silently throws the grant away. When the refresh is rejected
   * the caller gets `AuthorizationLostError` and the user has to authorize again knowingly.
   */
  async function withAuthRetry(operation) {
    try {
      return await operation()
    } catch (error) {
      if (error instanceof ControlError && error.status === 401 && !(error instanceof AuthorizationLostError)) {
        await identity.forceRefresh()
        return operation()
      }
      throw error
    }
  }

  /** Sends one shopping request, waits for its terminal state, and returns normalized data. */
  async function send(conversationKey, text, options = {}) {
    // Submit once. A 401 while polling must only retry the read path: replaying the whole
    // operation would submit a second request and could duplicate a transaction.
    const context = await withAuthRetry(() => sessions.beginRequest(conversationKey, text, options.kind || 'discovery'))
    // Kept so `shop_authorize` can replay this exact request once the user grants access;
    // the request itself usually ends as `waiting` and never completes on its own.
    await sessions.updateConversation(conversationKey, (conversation) => {
      conversation.pendingText = text
      conversation.pendingTextKind = typeof options.kind === 'string' && options.kind
        ? options.kind
        : 'discovery'
      if (typeof options.title === 'string' && options.title) conversation.pendingTextTitle = options.title
    })
    return withAuthRetry(async () => {
      context.token = await identity.token()
      const result = await waitForResult(conversationKey, context, options)
      // A service-authorization probe exists only to make Control publish a device challenge:
      // keeping it `waiting` turns the whole conversation into "resume required" and blocks
      // discovery. Release it now, keep the recorded authorization, let the account page own
      // completion. Customer-service requests have no answer worth resuming for the same reason.
      if (result && result.status === 'waiting'
        && (options.kind === 'service-auth' || options.kind === 'customer-service')) {
        await releaseServiceAuthorizationProbe(conversationKey).catch(() => null)
      }
      return result
    })
  }

  /** Re-reads the newest unfinished request instead of submitting a new one. */
  async function resume(conversationKey, options = {}) {
    return withAuthRetry(async () => {
      const pending = await sessions.pendingRequest(conversationKey)
      if (!pending) throw new ControlError('NO_PENDING', '没有待核对的请求')
      const token = await identity.token()
      return waitForResult(
        conversationKey,
        {
          sessionId: pending.conversation.sessionId,
          requestId: pending.requestId,
          startRevision: pending.request.startRevision,
          token,
        },
        options,
      )
    })
  }

  /** Finishes a device authorization started by a `waiting` request. */
  async function completeAuthorization(conversationKey) {
    return withAuthRetry(() => finishAuthorization(conversationKey))
  }

  /** Persist the delegation metadata Control returns when the grant becomes active. */
  async function recordDelegation(conversationKey, candidate, fallbackId = '') {
    const delegation = delegationMeta(candidate, fallbackId, now())
    if (!delegation) return null
    await sessions.updateConversation(conversationKey, (current) => {
      current.delegation = delegation
    })
    return delegation
  }

  /** Read back the conversation's live delegation after a successful grant. */
  async function currentDelegation(conversationKey) {
    const state = await sessions.readState()
    return liveDelegation(state.conversations[conversationKey], now())
  }

  async function finishAuthorization(conversationKey) {
    const state = await sessions.readState()
    const conversation = state.conversations[conversationKey]
    const pending = conversation && conversation.authorization
    if (!pending) return { status: 'none' }
    if (pending.expiresAt <= now()) {
      await sessions.updateConversation(conversationKey, (current) => {
        delete current.authorization
      })
      return { status: 'expired' }
    }

    const token = await identity.token()
    const path = `/api/v2/delegations/authorization-requests/${encodeURIComponent(pending.id)}`
    const pendingText = typeof conversation.pendingText === 'string' ? conversation.pendingText : ''
    const clear = () =>
      sessions.updateConversation(conversationKey, (current) => {
        delete current.authorization
      })

    /** Read a completed request's delegation when the poll body did not carry it. */
    async function verifiedDelegation(activeToken, fallbackId) {
      const listed = await transport
        .get('/api/v2/delegations', { token: activeToken })
        .catch(() => null)
      const entries = listed && Array.isArray(listed.delegations) ? listed.delegations : []
      const match = entries.find((entry) => entry && entry.id === fallbackId)
        || entries.find((entry) => entry && entry.status === 'active')
      return match ? recordDelegation(conversationKey, match, fallbackId) : null
    }

    /** After a grant, replay the request that was interrupted by it. */
    async function continuePending() {
      const delegation = await currentDelegation(conversationKey)
      const kind = conversation.pendingTextKind
      // A service-authorization probe is a read-only internal request; its answer must not be
      // rendered as a shopping reply.
      const base = { status: 'authorized', delegation, serviceAuth: kind === 'service-auth' }
      if (!pendingText.trim()) return { ...base, resumed: false }
      // Only a read-only discovery probe may be replayed. Older versions could queue a
      // transaction request here; replaying it now would bypass the CLI-first routing.
      if (kind && !REPLAYABLE_KINDS.has(kind)) return { ...base, resumed: false }
      // Same shape as the official client: after the grant, send the request again in the
      // same session. Refreshing here or replacing the guest would break the grant binding.
      try {
        const result = await send(conversationKey, pendingText)
        return { ...base, resumed: true, result }
      } catch (error) {
        return {
          ...base,
          resumed: false,
          resumeError: error instanceof Error ? error.message : String(error),
        }
      }
    }

    let poll = null
    try {
      poll = await transport.post(`${path}/device/poll`, {
        token,
        body: { state: pending.state, exchange: pending.exchange },
      })
    } catch (error) {
      if (!(error instanceof ControlError) || error.status !== 409) throw error
      const status = await transport.get(path, { token }).catch(() => null)
      if (status && status.status === 'completed' && status.delegation_id) {
        await verifiedDelegation(token, status.delegation_id)
        await clear()
        return continuePending()
      }
      if (status && ['expired', 'denied', 'revoked', 'cancelled'].includes(status.status)) {
        await clear()
        return { status: status.status }
      }
      return { status: 'pending', url: pending.url }
    }

    const polled = poll && poll.status
    // The poll response may carry the rotated credential set; adopting it is mandatory
    // because the pre-authorization tokens stop working the moment the grant is created.
    let activeToken = token
    if (poll && typeof poll === 'object') {
      const adopted = await identity.adopt(poll).catch(() => null)
      if (adopted) activeToken = adopted
      await sessions.updateConversation(conversationKey, (current) => {
        current.lastPoll = {
          status: polled ?? null,
          keys: Object.keys(poll),
          adopted: Boolean(adopted),
        }
      })
    }
    if (polled === 'active') {
      // `active` only says the device challenge is alive; completion is a separate fact.
      // Read the request back and require a delegation before claiming success, otherwise a
      // half-finished browser flow would be reported as authorized while Control still holds
      // a pending request with no delegation.
      const verified = await transport.get(path, { token: activeToken }).catch(() => null)
      const delegationId = verified && typeof verified.delegation_id === 'string' ? verified.delegation_id : ''
      let authorized = Boolean(verified && verified.status === 'completed' && delegationId)
      if (authorized) await recordDelegation(conversationKey, poll, delegationId)
      if (!authorized) {
        // A completed request can be unreadable under the rotated member credential (404).
        // The delegation list is the authoritative post-authorization signal then.
        const listed = await transport
          .get('/api/v2/delegations', { token: activeToken })
          .catch(() => null)
        const entries = listed && Array.isArray(listed.delegations) ? listed.delegations : []
        const active = entries.find((entry) => entry && entry.status === 'active')
        authorized = Boolean(active)
        if (active) await recordDelegation(conversationKey, active, active.id)
      }
      if (authorized) {
        await clear()
        return continuePending()
      }
      return {
        status: 'pending',
        url: pending.url,
        noteFromServer: verified ? verified.status : 'unknown',
      }
    }
    if (polled === 'authorization_pending' || polled === 'slow_down') {
      return { status: 'pending', url: pending.url }
    }
    await clear()
    return { status: 'failed' }
  }

  /** Read the conversation's hosted-agent authorization state without touching the network. */
  async function serviceAuthorizationState(conversationKey) {
    const state = await sessions.readState()
    const conversation = state.conversations[conversationKey] || null
    const pending = conversation && conversation.authorization
    const live = pending
      && Number.isFinite(pending.expiresAt)
      && pending.expiresAt > now()
    const requests = conversation ? Object.values(conversation.requests || {}) : []
    const blocking = requests.some((request) => request
      && typeof request.status === 'string'
      && !['completed', 'failed', 'cancelled'].includes(request.status))
    return {
      pending: live ? { url: pending.url, expiresAt: pending.expiresAt } : null,
      stalePending: Boolean(pending && !live),
      delegation: liveDelegation(conversation, now()),
      blocking,
    }
  }

  /**
   * Interrupt the probe that opened a service-authorization challenge, keeping the challenge.
   *
   * The probe is an ordinary member read whose whole job is to make Control publish a device
   * authorization. Once that URL is recorded, the probe only blocks the session: leaving it
   * `waiting` makes every later input fail as "resume required" even after the user abandons the
   * authorization. This releases the probe but keeps `conversation.authorization`, so the account
   * page can still complete or cancel the grant afterwards.
   */
  async function releaseServiceAuthorizationProbe(conversationKey) {
    const state = await sessions.readState()
    const conversation = state.conversations[conversationKey] || null
    if (!conversation) return { status: 'none' }
    const pendingRequests = Object.entries(conversation.requests || {})
      .filter(([, request]) => request
        && typeof request.status === 'string'
        && !['completed', 'failed', 'cancelled'].includes(request.status))
      .sort((left, right) => (right[1].submittedAt || 0) - (left[1].submittedAt || 0))
    const legacyServiceProbe = conversation.pendingTextKind === 'service-auth'
      || conversation.pendingTextKind === 'customer-service'
    const latest = pendingRequests.find(([, request]) => isServiceProbeRequest(request))
      || (legacyServiceProbe ? pendingRequests[0] : null)
    if (!latest) return { status: 'none' }
    let interrupted = false
    if (conversation.sessionId) {
      try {
        const token = await identity.token()
        await transport.post(
          `/api/v2/sessions/${encodeURIComponent(conversation.sessionId)}/inputs/${encodeURIComponent(latest[0])}/interrupt`,
          { token, body: {} },
        )
        interrupted = true
      } catch {
        /* remote interruption is best effort; the local state is what unblocks the guard */
      }
    }
    await sessions.updateConversation(conversationKey, (current) => {
      const request = current.requests && current.requests[latest[0]]
      if (request) {
        request.status = 'cancelled'
        request.completedStatus = 'cancelled'
      }
      delete current.pendingText
      delete current.pendingTextKind
    })
    return { status: interrupted ? 'released' : 'cleared', requestId: latest[0] }
  }

  /** Record the newest active delegation once the current session is proven authorized. */
  async function adoptActiveDelegation(conversationKey, { scope = '' } = {}) {
    return withAuthRetry(async () => {
      const token = await identity.token()
      const listed = await transport.get('/api/v2/delegations', { token }).catch(() => null)
      const entries = listed && Array.isArray(listed.delegations) ? listed.delegations : []
      const usable = entries
        .filter((entry) => entry
          && entry.status === 'active'
          && (!scope || (Array.isArray(entry.scopes) && entry.scopes.includes(scope))))
        .sort((left, right) => (right.expires_at || 0) - (left.expires_at || 0))
      if (!usable.length) return null
      return recordDelegation(conversationKey, usable[0], usable[0].id)
    })
  }

  /**
   * Interrupt a waiting probe and clear the local authorization.
   *
   * An expired device code otherwise leaves the Control session holding an unfinished request,
   * which makes every later input fail with "resume required".
   */
  async function abandonServiceAuthorization(conversationKey) {
    const state = await sessions.readState()
    const conversation = state.conversations[conversationKey] || null
    if (!conversation) return { status: 'none' }
    const pendingRequests = Object.entries(conversation.requests || {})
      .filter(([, request]) => request && (request.status === 'waiting' || request.status === 'pending'))
      .sort((left, right) => (right[1].submittedAt || 0) - (left[1].submittedAt || 0))
    const latest = pendingRequests[0]
    let interrupted = false
    if (latest && conversation.sessionId) {
      const token = await identity.token()
      try {
        await transport.post(
          `/api/v2/sessions/${encodeURIComponent(conversation.sessionId)}/inputs/${encodeURIComponent(latest[0])}/interrupt`,
          { token, body: {} },
        )
        interrupted = true
      } catch {
        /* remote interruption is best effort; local cleanup still lets the user retry */
      }
    }
    await sessions.updateConversation(conversationKey, (current) => {
      if (latest && current.requests && current.requests[latest[0]]) {
        current.requests[latest[0]].status = 'cancelled'
        current.requests[latest[0]].completedStatus = 'cancelled'
      }
      delete current.authorization
      delete current.pendingText
    })
    return { status: interrupted ? 'abandoned' : 'cleared' }
  }

  /**
   * Start the hosted-agent delegation from a read-only member probe.
   *
   * Control creates an authorization challenge only when the agent calls a member-scoped
   * tool, so a customer-service question without order/product context is not enough; the
   * probes are ordinary member reads that never change cart, address or order state.
   */
  async function startServiceAuthorization(conversationKey) {
    let current = await serviceAuthorizationState(conversationKey)
    if (current.delegation) return { status: 'authorized', delegation: current.delegation }
    if (current.pending) {
      return { status: 'pending', url: current.pending.url, expiresAt: current.pending.expiresAt }
    }
    if (current.stalePending) {
      await abandonServiceAuthorization(conversationKey)
      current = await serviceAuthorizationState(conversationKey)
      if (current.delegation) return { status: 'authorized', delegation: current.delegation }
    }
    let lastStatus = ''
    for (const probe of SERVICE_AUTH_PROBES) {
      const result = await send(conversationKey, probe, { kind: 'service-auth', timeoutMs: 60_000 })
      if (result.status === 'waiting' && result.authorization) {
        return {
          status: 'pending',
          url: result.authorization.url,
          expiresAt: Number.isFinite(result.authorization.expiresAt) ? result.authorization.expiresAt : 0,
        }
      }
      lastStatus = result.status
    }
    // A member read completed without a challenge: this Control session already holds a
    // delegation that was created before the plugin recorded metadata (older plugin builds).
    const adopted = await adoptActiveDelegation(conversationKey, { scope: 'customer_service:open' })
    if (adopted) return { status: 'authorized', delegation: adopted }
    return { status: 'completed', lastStatus }
  }

  /** Revoke the delegation this conversation obtained, then clear the local record. */
  async function revokeServiceAuthorization(conversationKey) {
    const snapshot = await sessions.readState()
    const conversation = snapshot.conversations[conversationKey] || null
    if (!liveDelegation(conversation, now()) && conversation && conversation.authorization) {
      return abandonServiceAuthorization(conversationKey)
    }
    return withAuthRetry(async () => {
      const state = await sessions.readState()
      const current = state.conversations[conversationKey] || null
      const delegation = liveDelegation(current, now())
      if (!delegation) return { status: 'none' }
      const token = await identity.token()
      await transport.delete(`/api/v2/delegations/${encodeURIComponent(delegation.id)}`, { token })
      await sessions.updateConversation(conversationKey, (value) => {
        delete value.delegation
        delete value.authorization
        delete value.pendingText
      })
      return { status: 'revoked', id: delegation.id }
    })
  }

  async function reset() {
    await identity.reset()
    await sessions.dropAll()
  }

  /**
   * Read-only diagnostics: what Control believes this guest holds.
   *
   * Used to distinguish "no delegation was ever created" from "the session is not bound to
   * the delegation's principal" when the hosted agent keeps answering `waiting`.
   */
  async function describeState(conversationKey) {
    return withAuthRetry(async () => {
      const token = await identity.token()
      const conversationState = await sessions.readState()
      const conversation = conversationState.conversations[conversationKey] || null
      const authorization = conversation && conversation.authorization ? conversation.authorization : null
      const [delegations, requestStatus, record] = await Promise.all([
        transport.get('/api/v2/delegations', { token }).catch((error) => ({ error: error.message })),
        authorization
          ? transport
              .get(`/api/v2/delegations/authorization-requests/${encodeURIComponent(authorization.id)}`, { token })
              .catch((error) => ({ error: error.message, status: error.status }))
          : Promise.resolve(null),
        identity.ensure().catch(() => null),
      ])
      return {
        delegations,
        sessionId: conversation ? conversation.sessionId : null,
        pendingText: conversation ? conversation.pendingText || null : null,
        authorization: authorization ? { id: authorization.id, expiresAt: authorization.expiresAt } : null,
        delegation: liveDelegation(conversation, now()),
        authorizationRequest: requestStatus,
        lastPoll: conversation ? conversation.lastPoll || null : null,
        credential: record
          ? {
              principalId: record.principalId,
              credentialSessionId: record.credentialSessionId,
              accessExpiresAt: record.accessExpiresAt,
              refreshExpiresAt: record.refreshExpiresAt,
            }
          : null,
      }
    })
  }

  return {
    send,
    resume,
    completeAuthorization,
    serviceAuthorizationState,
    releaseServiceAuthorizationProbe,
    startServiceAuthorization,
    adoptActiveDelegation,
    abandonServiceAuthorization,
    revokeServiceAuthorization,
    reset,
    describeState,
    sessions,
    identity,
    transport,
  }
}
