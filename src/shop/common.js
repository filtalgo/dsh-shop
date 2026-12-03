import { createHash, randomUUID } from 'node:crypto'

import { isAuthError, isGatewayError } from '../gateway/errors.js'
import { encodeMachineBlock } from './machine.js'

/**
 * Shared plumbing for every commerce operation.
 *
 * The four op modules (cart / orders / addresses / checkout) and the model-facing CLI
 * tools all talk to the same gateway with the same member grant. Auth refresh, error
 * translation, idempotency and metrics used to be copy-pasted per module; keeping one
 * implementation means a policy change (for example: never replay a write after a 401)
 * only has to be made once.
 */

/** Gateway codes that mean "the member grant is no longer usable". */
export const AUTH_CODES = new Set([
  'missing_token',
  'invalid_token',
  'insufficient_scope',
  'business_authorization_required',
  'expired_token',
])

/** Record one host-side sample; never throws and never carries business data. */
export function recordSample({ metrics, now, op, startedAt, result }) {
  try {
    metrics?.record?.({
      op,
      ms: now() - startedAt,
      ok: result && result.kind === 'success',
      at: startedAt,
    })
  } catch {
    // Metrics are best-effort.
  }
}

/** One failed operation rendered for the command card or the model. */
export function failureResult(error, messageFor = null) {
  const custom = messageFor ? messageFor(error) : null
  if (custom) return { kind: 'error', text: custom }
  const code = error && typeof error.code === 'string' ? error.code : 'UNKNOWN'
  const message = error instanceof Error ? error.message : String(error)
  return { kind: 'error', text: `操作失败（${code}）：${message}` }
}

/** Reuse a live pending device code, or start a new one. */
export async function authRequiredResult({ auth, op, now }) {
  let pending = await auth.pending()
  if (!pending || pending.expiresAt <= now()) pending = await auth.start()
  return {
    kind: 'success',
    text: encodeMachineBlock(`需要先完成筛电商城授权（授权码 ${pending.userCode}），点「我已授权」继续`, {
      kind: 'auth',
      status: 'pending',
      url: pending.verificationUrl,
      userCode: pending.userCode,
      expiresAt: pending.expiresAt,
      op,
    }),
  }
}

/**
 * Run one gateway call with a member token.
 *
 * `{ auth: true }` means the caller must ask the user to authorize. A gateway auth code on
 * the call itself forces one refresh and retries the same operation once; transport errors
 * are never replayed here.
 */
export async function withAuthToken({ auth, now }, run) {
  let token
  try {
    token = await auth.accessToken()
  } catch (error) {
    if (isAuthError(error) && error.code === 'AUTH_REQUIRED') return { auth: true }
    throw error
  }
  try {
    return { value: await run(token) }
  } catch (error) {
    if (!isGatewayError(error) || !AUTH_CODES.has(error.code)) throw error
    await auth.markExpired()
    return { value: await run(await auth.accessToken()) }
  }
}

/**
 * One key per user intent.
 *
 * A command line may carry the projection revision (`--rev`); repeat clicks then collapse
 * into one gateway write. Without a revision the key is deliberately random, which means
 * "do not deduplicate this one" rather than reusing a stale key.
 */
export function idempotencyKey({ sessionId, op, parts = [], rev }) {
  const revision = Number(rev)
  const stable = Number.isSafeInteger(revision) && revision >= 0
    ? `rev:${revision}`
    : `nonce:${randomUUID()}`
  return createHash('sha256')
    .update([sessionId, op, ...parts.map((part) => String(part)), stable].join('|'))
    .digest('hex')
}

/** Deterministic 32-hex id; used where the gateway expects a client-supplied id. */
export function stableId({ namespace, sessionId, rev }) {
  const revision = Number(rev)
  const stable = Number.isSafeInteger(revision) && revision >= 0
    ? `rev:${revision}`
    : `nonce:${randomUUID()}`
  return createHash('sha256').update(`${namespace}|${sessionId}|${stable}`).digest('hex')
}
