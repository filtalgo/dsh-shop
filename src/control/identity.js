import { AuthorizationLostError, ControlError } from './errors.js'

const REFRESH_WINDOW_MS = 30_000

function isUsableRecord(record, origin, agentId) {
  return Boolean(
    record &&
      record.origin === origin &&
      record.agentId === agentId &&
      typeof record.accessToken === 'string' &&
      record.accessToken &&
      typeof record.accessExpiresAt === 'number' &&
      typeof record.refreshToken === 'string' &&
      record.refreshToken &&
      typeof record.refreshExpiresAt === 'number',
  )
}

function readGuest(payload, origin, agentId) {
  const accessToken = payload && payload.access_token
  const refreshToken = payload && payload.refresh_token
  if (typeof accessToken !== 'string' || !accessToken || typeof refreshToken !== 'string' || !refreshToken) {
    throw new ControlError('INVALID_RESPONSE', '筛电服务没有返回有效的访客凭据')
  }
  return {
    origin,
    agentId,
    accessToken,
    accessExpiresAt: Number(payload.access_expires_at) || 0,
    refreshToken,
    refreshExpiresAt: Number(payload.refresh_expires_at) || 0,
    // Non-secret identifiers kept for diagnostics: Control support can trace a credential
    // session by these when a grant or a refresh is rejected.
    principalId: typeof payload.principal_id === 'string' ? payload.principal_id : undefined,
    credentialSessionId:
      typeof payload.credential_session_id === 'string' ? payload.credential_session_id : undefined,
  }
}

/**
 * Guest identity lifecycle for the Control public API.
 *
 * The credentials store is the only place these tokens exist; they never enter tool
 * results, projections, or logs. A failed refresh keeps the old identity and fails loudly
 * instead of minting a replacement, because a new guest cannot reach the previous
 * conversation's sessions.
 */
export function createIdentity({ transport, store, origin, agentId, now = () => Date.now() }) {
  if (!store) throw new ControlError('BAD_CONFIG', '缺少凭据存储')

  async function createGuest() {
    const payload = await transport.post('/api/v2/identity/guests', { body: {} })
    const record = readGuest(payload, origin, agentId)
    await store.write(record)
    return record
  }

  async function refresh(record, allowRotationRetry = true) {
    try {
      const payload = await transport.post('/api/v2/identity/tokens:refresh', {
        body: { refresh_token: record.refreshToken },
      })
      const next = readGuest(payload, origin, agentId)
      await store.write(next)
      return next
    } catch (error) {
      if (error instanceof ControlError && (error.status === 401 || error.status === 403)) {
        // Two callers can rotate the same refresh token; the loser sees 401 while the
        // winner's rotated record is already stored. Re-read once and retry with it.
        if (allowRotationRetry) {
          const latest = await store.read()
          if (latest && latest.refreshToken && latest.refreshToken !== record.refreshToken) {
            return refresh(latest, false)
          }
        }
        throw new AuthorizationLostError(
          `访客身份已失效（${error.code}：${error.message}）`,
          error,
        )
      }
      throw error
    }
  }

  /** Reads the saved identity, creating one only when nothing usable is stored. */
  async function ensure() {
    const saved = await store.read()
    if (saved && saved.origin === origin && saved.agentId === agentId) {
      if (isUsableRecord(saved, origin, agentId)) return saved
      await store.clear()
    } else if (saved) {
      // A different Control environment or agent: the old identity is not transferable.
      await store.clear()
    }
    return createGuest()
  }

  // Single-flight: two concurrent refreshes would rotate the same token and one of them
  // would always be rejected, which used to look like a lost identity.
  let inflightRefresh = null

  async function refreshSerialized(record) {
    if (!inflightRefresh) {
      inflightRefresh = refresh(record).finally(() => {
        inflightRefresh = null
      })
    }
    return inflightRefresh
  }

  async function token() {
    const record = await ensure()
    const untilExpiry = record.accessExpiresAt - now()
    if (untilExpiry > REFRESH_WINDOW_MS) return record.accessToken
    if (record.refreshExpiresAt <= now()) {
      throw new AuthorizationLostError('访客刷新令牌已过期，需要重新建立筛电会话')
    }
    const next = await refreshSerialized(record)
    return next.accessToken
  }

  /** Drops the saved identity. Callers must also drop every session bound to it. */
  async function reset() {
    await store.clear()
  }

  /**
   * Refreshes even when the token still looks unexpired.
   *
   * Control can reject a token that has not expired yet (for example after a device
   * authorization rotates the grant), so callers recovering from a 401 need a way to force
   * the rotation instead of waiting for the expiry window.
   */
  async function forceRefresh() {
    const record = await ensure()
    const next = await refreshSerialized(record)
    return next.accessToken
  }

  /**
   * Adopts a credential set handed back by another endpoint.
   *
   * A completed device authorization can turn the guest into a member credential and return
   * the new tokens in the poll response; the old guest tokens stop working the moment that
   * happens. Callers must store the handed-back pair before their next request.
   */
  async function adopt(payload) {
    if (!payload || typeof payload !== 'object') return null
    const source =
      payload.access_token && payload.refresh_token
        ? payload
        : payload.platform_tokens && typeof payload.platform_tokens === 'object'
          ? payload.platform_tokens
          : payload.tokens && typeof payload.tokens === 'object'
            ? payload.tokens
            : null
    if (!source || !source.access_token || !source.refresh_token) return null
    const record = readGuest(source, origin, agentId)
    await store.write(record)
    return record.accessToken
  }

  return { ensure, token, reset, forceRefresh, adopt }
}
