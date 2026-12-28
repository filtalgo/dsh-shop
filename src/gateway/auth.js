import { AuthError } from './errors.js'
import { envPrefixOf, resolveBuyerOrigin, resolveMallOrigin } from '../env-origin.js'

/** Scopes requested once; the AS grants the client's full allowed set regardless. */
export const DEFAULT_SCOPES = Object.freeze([
  'openid',
  'profile',
  'cart:read',
  'cart:write',
  'order:read',
  'order:create',
  'order:write',
  'address:read',
  'address:write',
  'payment:write',
  'shopping.memory:read',
])

const DEVICE_PATH = '/oauth2/device_authorization'
const STATUS_PATH = '/oauth2/device/status'
const TOKEN_PATH = '/oauth2/token'

/** Browser page that completes a device code, per channel and environment origin. */
export function verificationUrlFor(userCode, channel = 'mobile_h5', ...origins) {
  const code = encodeURIComponent(String(userCode || ''))
  if (!code) return ''
  return channel === 'pc_web'
    ? `${resolveBuyerOrigin(...origins)}/oauth/device?user_code=${code}`
    : `${resolveMallOrigin(...origins)}/pages/oauth/device?user_code=${code}`
}

/** Map one AS error code to the auth state the command layer knows how to render. */
function authErrorFor(code, message, options = {}) {
  switch (code) {
    case 'authorization_pending':
    case 'slow_down':
      return new AuthError('AUTH_PENDING', message || '授权还在等待确认', { detail: code })
    case 'access_denied':
      return new AuthError('AUTH_DENIED', '授权被拒绝，请重新发起', { detail: code })
    case 'expired_token':
      return new AuthError('AUTH_EXPIRED', '授权码已过期，请重新发起', { detail: code })
    case 'invalid_grant':
      return new AuthError(options.refresh ? 'AUTH_REQUIRED' : 'AUTH_EXPIRED',
        options.refresh ? '会员授权已失效，请重新授权' : '授权码已失效，请重新发起', { detail: code })
    case 'invalid_client':
    case 'invalid_scope':
    case 'unsupported_grant_type':
      return new AuthError('AUTH_CLIENT_REJECTED', '授权客户端配置不被接受', { detail: code })
    default:
      return new AuthError('AUTH_UNAVAILABLE', message || '筛电授权服务暂时不可用', { detail: code })
  }
}

/**
 * Member authorization for the shopping gateway.
 *
 * The device flow runs against the authorization server directly, because the gateway's
 * legacy `/agent-auth/device/*` wrapper drops the refresh token. Access tokens live 600s,
 * so every call goes through `accessToken()`, which refreshes in the background and
 * persists the rotated refresh token before returning.
 */
export function createMemberAuth({
  authOrigin = 'https://service.filtalgo.com',
  gatewayOrigin = 'https://filtalgo.com',
  clientId,
  scopes = DEFAULT_SCOPES,
  resource,
  memberStore,
  deviceStore,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  accessSkewMs = 60_000,
  timeoutMs = 15_000,
  sourcePlatform = 'dsh',
} = {}) {
  if (!authOrigin || !clientId) throw new AuthError('AUTH_CLIENT_REJECTED', '缺少授权服务地址或客户端标识')
  if (!memberStore || !deviceStore) throw new AuthError('AUTH_STORAGE_FAILED', '缺少凭据存储')
  const tokenUrl = new URL(TOKEN_PATH, authOrigin).toString()
  const deviceUrl = new URL(DEVICE_PATH, authOrigin).toString()
  const statusUrl = new URL(STATUS_PATH, authOrigin).toString()
  const normalizedAuthOrigin = new URL(authOrigin).origin
  const normalizedGatewayOrigin = new URL(gatewayOrigin).origin
  const isNonProdEnv = Boolean(envPrefixOf(normalizedAuthOrigin, normalizedGatewayOrigin))
  const audience = resource || new URL('/gateway/mcp', gatewayOrigin).toString()

  function matchesMemberEnv(record) {
    if (!record || typeof record !== 'object') return false
    if (record.clientId && record.clientId !== clientId) return false
    if (record.authOrigin && record.authOrigin !== normalizedAuthOrigin) return false
    if (record.gatewayOrigin && record.gatewayOrigin !== normalizedGatewayOrigin) return false
    if (!record.authOrigin && isNonProdEnv) return false
    return true
  }

  async function readScopedMember() {
    const member = await memberStore.read()
    return matchesMemberEnv(member) ? member : null
  }

  let refreshing = null

  async function post(url, body) {
    let response
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      throw new AuthError('AUTH_UNAVAILABLE', '无法连接筛电授权服务', { cause: error })
    }
    const text = await response.text()
    let payload
    try {
      payload = text ? JSON.parse(text) : null
    } catch {
      throw new AuthError('AUTH_BAD_RESPONSE', '授权服务返回了无法解析的内容')
    }
    if (!response.ok) {
      const code = payload && typeof payload.error === 'string' ? payload.error : `http_${response.status}`
      const message = payload && typeof payload.error_description === 'string' ? payload.error_description : ''
      // The authorization server answers a stale/rotated refresh token with a plain 4xx
      // (`{"code":402,"message":"参数异常-refresh token 不存在"}`), not `invalid_grant`.
      // Treat any 4xx on a refresh grant as "re-authorize", never as a temporary outage.
      if (body.grant_type === 'refresh_token' && response.status >= 400 && response.status < 500) {
        throw new AuthError('AUTH_REQUIRED', '会员授权已失效，请重新授权', { detail: code })
      }
      throw authErrorFor(code, message, { refresh: body.grant_type === 'refresh_token' })
    }
    if (!payload || typeof payload !== 'object') {
      throw new AuthError('AUTH_BAD_RESPONSE', '授权服务返回为空')
    }
    return payload
  }

  function requireNumber(value, label) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw new AuthError('AUTH_BAD_RESPONSE', `授权服务没有返回有效的 ${label}`)
    }
    return value
  }

  function requireString(value, label) {
    if (typeof value !== 'string' || !value) {
      throw new AuthError('AUTH_BAD_RESPONSE', `授权服务没有返回有效的 ${label}`)
    }
    return value
  }

  /** Persist one token response as the member record, keeping fields refresh omits. */
  async function adopt(payload, previous = null) {
    const accessToken = requireString(payload.access_token, 'access_token')
    const refreshToken = typeof payload.refresh_token === 'string' && payload.refresh_token
      ? payload.refresh_token
      : previous && previous.refreshToken
    if (!refreshToken) throw new AuthError('AUTH_BAD_RESPONSE', '授权服务没有返回 refresh_token')
    const expiresIn = requireNumber(payload.expires_in, 'expires_in')
    const member = {
      accessToken,
      refreshToken,
      accessExpiresAt: now() + expiresIn * 1000,
      agentSessionId: typeof payload.agent_session_id === 'string' && payload.agent_session_id
        ? payload.agent_session_id
        : (previous && previous.agentSessionId) || '',
      memberId: typeof payload.member_id === 'string' ? payload.member_id : (previous && previous.memberId) || '',
      scope: typeof payload.scope === 'string' ? payload.scope : (previous && previous.scope) || '',
      delegationId: typeof payload.delegation_id === 'string' ? payload.delegation_id : (previous && previous.delegationId) || '',
      clientId,
      authOrigin: normalizedAuthOrigin,
      gatewayOrigin: normalizedGatewayOrigin,
      updatedAt: now(),
    }
    await memberStore.write(member)
    return member
  }

  /** Start one device authorization and persist the pending code. */
  async function start() {
    const payload = await post(deviceUrl, {
      client_id: clientId,
      scope: scopes.join(' '),
      resource: audience,
      source_platform: sourcePlatform,
    })
    const deviceCode = requireString(payload.device_code, 'device_code')
    const userCode = requireString(payload.user_code, 'user_code')
    const expiresIn = requireNumber(payload.expires_in, 'expires_in')
    const interval = typeof payload.interval === 'number' && payload.interval >= 1 ? payload.interval : 5
    const pending = {
      deviceCode,
      userCode,
      verificationUrl: verificationUrlFor(userCode, 'mobile_h5', normalizedAuthOrigin, normalizedGatewayOrigin),
      expiresAt: now() + expiresIn * 1000,
      interval,
      clientId,
      authOrigin: normalizedAuthOrigin,
      gatewayOrigin: normalizedGatewayOrigin,
    }
    await deviceStore.write(pending)
    return pending
  }

  /** Read the pending code without contacting the AS, guarding against stale cross-env URLs. */
  async function pending() {
    const value = await deviceStore.read()
    if (!value || typeof value !== 'object') return null
    if (
      (value.authOrigin && value.authOrigin !== normalizedAuthOrigin)
      || (value.gatewayOrigin && value.gatewayOrigin !== normalizedGatewayOrigin)
      || (value.clientId && value.clientId !== clientId)
    ) {
      await deviceStore.clear()
      return null
    }
    const derivedUrl = verificationUrlFor(value.userCode, 'mobile_h5', normalizedAuthOrigin, normalizedGatewayOrigin)
    if (derivedUrl && value.verificationUrl !== derivedUrl) {
      return { ...value, verificationUrl: derivedUrl }
    }
    return value
  }

  /** Poll once; an authorized code is exchanged for member tokens immediately. */
  async function poll() {
    const current = await pending()
    if (!current) throw new AuthError('AUTH_REQUIRED', '还没有进行中的授权，请先发起')
    if (current.expiresAt <= now()) {
      await deviceStore.clear()
      throw new AuthError('AUTH_EXPIRED', '授权码已过期，请重新发起')
    }
    let payload
    try {
      payload = await post(statusUrl, { device_code: current.deviceCode })
    } catch (error) {
      if (error instanceof AuthError && (error.code === 'AUTH_DENIED' || error.code === 'AUTH_EXPIRED')) {
        await deviceStore.clear()
      }
      throw error
    }
    const status = String(payload.status || '').toUpperCase()
    if (status === 'AUTHORIZED') {
      const tokens = await post(tokenUrl, {
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        client_id: clientId,
        device_code: current.deviceCode,
        resource: audience,
      })
      const member = await adopt(tokens)
      await deviceStore.clear()
      return { status: 'authorized', member, pending: current }
    }
    if (status === 'PENDING') {
      const interval = typeof payload.interval === 'number' && payload.interval >= 1
        ? payload.interval
        : current.interval
      const verificationUrl = verificationUrlFor(current.userCode, 'mobile_h5', normalizedAuthOrigin, normalizedGatewayOrigin)
        || current.verificationUrl
      const next = {
        ...current,
        interval,
        verificationUrl,
        authOrigin: normalizedAuthOrigin,
        gatewayOrigin: normalizedGatewayOrigin,
        clientId,
      }
      if (
        interval !== current.interval
        || verificationUrl !== current.verificationUrl
        || current.authOrigin !== normalizedAuthOrigin
        || current.gatewayOrigin !== normalizedGatewayOrigin
      ) {
        await deviceStore.write(next)
      }
      return { status: 'pending', pending: next }
    }
    await deviceStore.clear()
    throw authErrorFor(String(payload.error || status).toLowerCase(), '', {})
  }

  /** Return a usable access token, refreshing when it is close to expiry. */
  async function accessToken() {
    const member = await readScopedMember()
    if (!member || !member.accessToken || !member.refreshToken) {
      throw new AuthError('AUTH_REQUIRED', '需要先完成筛电商员授权')
    }
    if (typeof member.accessExpiresAt === 'number' && member.accessExpiresAt - accessSkewMs > now()) {
      return member.accessToken
    }
    return refresh(member)
  }

  /** Refresh once, single-flight, persisting the rotated refresh token before returning. */
  function refresh(member) {
    if (refreshing) return refreshing
    refreshing = (async () => {
      const payload = await post(tokenUrl, {
        grant_type: 'refresh_token',
        client_id: clientId,
        refresh_token: member.refreshToken,
        resource: audience,
      })
      const next = await adopt(payload, member)
      return next.accessToken
    })()
    refreshing = refreshing.catch(async (error) => {
      if (error instanceof AuthError && error.code === 'AUTH_REQUIRED') {
        await memberStore.clear()
      }
      throw error
    }).finally(() => { refreshing = null })
    return refreshing
  }

  /** Mark the stored access token stale so the next call refreshes it once. */
  async function markExpired() {
    const member = await readScopedMember()
    if (!member || !member.refreshToken) return
    await memberStore.write({ ...member, accessExpiresAt: 0 })
  }

  /** Sanitized state for diagnostics; never returns tokens. */
  async function state() {
    const member = await readScopedMember()
    const current = await pending()
    return {
      authorized: Boolean(member && member.accessToken && member.refreshToken),
      accessExpiresAt: member && typeof member.accessExpiresAt === 'number' ? member.accessExpiresAt : null,
      memberId: member && member.memberId ? member.memberId : null,
      scope: member && member.scope ? member.scope : null,
      pending: current
        ? {
            userCode: current.userCode,
            verificationUrl: current.verificationUrl,
            expiresAt: current.expiresAt,
            interval: current.interval,
          }
        : null,
    }
  }

  /** Drop both records; the next write asks the user to authorize again. */
  async function reset() {
    await memberStore.clear()
    await deviceStore.clear()
  }

  return { start, pending, poll, accessToken, refresh, markExpired, state, reset, audience, clientId }
}
