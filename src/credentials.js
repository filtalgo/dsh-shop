/**
 * Adapter between the Control identity store contract (`read/write/clear`) and DSH's
 * per-plugin credential records.
 *
 * A credential record is the only place a guest token exists. The record key uses the
 * `<scope>/<id>` shape the credentials seam expects; the scope is this plugin's short name
 * (`dsh-shop`), the same convention the shipped packages use for their own records.
 */
export function createCredentialStore(ctx, { scope = 'dsh-shop', id = 'guest' } = {}) {
  const key = `${scope}/${id}`

  async function read() {
    const record = await ctx.credentials.readRecord(key)
    const payload = record && record.payload
    return payload && typeof payload === 'object' ? payload : null
  }

  async function write(value) {
    await ctx.credentials.modifyRecord(key, async () => ({ kind: 'grant', payload: value }))
  }

  async function clear() {
    await ctx.credentials.deleteRecord(key)
  }

  return { read, write, clear, key }
}
