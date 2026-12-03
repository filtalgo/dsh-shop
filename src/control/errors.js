/**
 * One error type for everything the Control client can fail with.
 *
 * `code` is stable and safe to branch on; `message` is user-facing Chinese copy that the
 * tool layer can return as-is. `retryable` decides whether the caller may retry the same
 * request id, never whether it may submit a new one.
 */
export class ControlError extends Error {
  /**
   * @param {string} code stable machine code, e.g. `HTTP_429` or `NETWORK`
   * @param {string} message user-facing Chinese message
   * @param {{ status?: number, retryable?: boolean, retryAfterMs?: number, cause?: unknown }} [options]
   */
  constructor(code, message, options = {}) {
    super(message)
    this.name = 'ControlError'
    this.code = code
    this.status = options.status ?? 0
    this.retryable = options.retryable ?? false
    this.retryAfterMs = options.retryAfterMs ?? 0
    if (options.cause !== undefined) this.cause = options.cause
  }
}

/** Raised when saved credentials exist but cannot be refreshed; never silently replaced. */
export class AuthorizationLostError extends ControlError {
  constructor(message, cause) {
    super('AUTHORIZATION_LOST', message, { retryable: false, cause })
    this.name = 'AuthorizationLostError'
  }
}

export function isControlError(error) {
  return error instanceof ControlError
}
