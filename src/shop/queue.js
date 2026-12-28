import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * Per-session serialization for commerce actions.
 *
 * The cart is one resource, so a write that is still in flight must finish before the next
 * one starts. Both entry points share this queue: the `/shop` command (sidebar buttons) and
 * the model-facing CLI tools.
 */

const sessionContext = new AsyncLocalStorage()

/** Active DSH session key for the current async execution chain, or null. */
export function currentSessionKey() {
  return sessionContext.getStore() || null
}

/** Run `task` with `sessionId` bound in AsyncLocalStorage for downstream attribution. */
export function runWithSession(sessionId, task) {
  if (typeof sessionId !== 'string' || !sessionId || sessionId === '__auth__') {
    return task()
  }
  const normalized = sessionId.startsWith('a2a:') ? sessionId.slice(4) : sessionId
  if (!normalized) return task()
  return sessionContext.run(normalized, task)
}

/** Per-session promise chains; an entry disappears when its chain drains. */
const queues = new Map()

/** Chain one task after the previous task of the same session. */
export function serialize(key, task) {
  const scoped = () => runWithSession(key, task)
  const previous = queues.get(key) || Promise.resolve()
  const run = previous.then(scoped, scoped)
  const tail = run.catch(() => {})
  queues.set(key, tail)
  tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key)
  })
  return run
}

/** Session id of one command invocation. */
export function sessionKeyOfInvocation(invocation) {
  const agent = invocation && invocation.agent
  const session = agent && agent.session
  const id = session && (session.id || session.sessionId)
  return typeof id === 'string' && id ? id : 'default'
}

/** Session id of one tool execution. */
export function sessionKeyOfExecution(exec) {
  const session = exec && (exec.session || (exec.agent && exec.agent.session))
  const identifier = session && (session.id || session.sessionId)
  if (typeof identifier === 'string' && identifier) return identifier
  if (exec && typeof exec.sessionId === 'string' && exec.sessionId) return exec.sessionId
  return 'default'
}
