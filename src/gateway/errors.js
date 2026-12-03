/**
 * Errors raised by the member gateway path.
 *
 * Two families, one shape: `code` is stable and safe to branch on, `message` is
 * user-facing Chinese copy the command layer can return as-is. A gateway failure may be
 * retryable at the transport level, but a write is never replayed automatically.
 */

/** One failed call to the shopping gateway. */
export class GatewayError extends Error {
  /**
   * @param {string} code stable machine code, e.g. `GATEWAY_TIMEOUT` or `MCP_TOOL_ERROR`
   * @param {string} message user-facing Chinese message
   * @param {{ status?: number, retryable?: boolean, details?: unknown, cause?: unknown }} [options]
   */
  constructor(code, message, options = {}) {
    super(message)
    this.name = 'GatewayError'
    this.code = code
    this.status = options.status ?? 0
    this.retryable = options.retryable ?? false
    this.details = options.details ?? null
    if (options.cause !== undefined) this.cause = options.cause
  }
}

/**
 * One failed step of the member device authorization.
 *
 * `AUTH_REQUIRED` means the user must authorize again; `AUTH_PENDING` means the browser
 * flow is still waiting; every other code is terminal for the current attempt.
 */
export class AuthError extends Error {
  /**
   * @param {string} code stable machine code, e.g. `AUTH_REQUIRED` or `AUTH_DENIED`
   * @param {string} message user-facing Chinese message
   * @param {{ detail?: string, cause?: unknown }} [options]
   */
  constructor(code, message, options = {}) {
    super(message)
    this.name = 'AuthError'
    this.code = code
    this.detail = options.detail ?? ''
    if (options.cause !== undefined) this.cause = options.cause
  }
}

export function isGatewayError(error) {
  return error instanceof GatewayError
}

export function isAuthError(error) {
  return error instanceof AuthError
}
