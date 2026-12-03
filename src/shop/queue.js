/**
 * Per-session serialization for commerce actions.
 *
 * The cart is one resource, so a write that is still in flight must finish before the next
 * one starts. Both entry points share this queue: the `/shop` command (sidebar buttons) and
 * the model-facing CLI tools.
 */

/** Per-session promise chains; an entry disappears when its chain drains. */
const queues = new Map()

/** Chain one task after the previous task of the same session. */
export function serialize(key, task) {
  const previous = queues.get(key) || Promise.resolve()
  const run = previous.then(task, task)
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
