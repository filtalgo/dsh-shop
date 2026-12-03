import { isAuthError } from '../gateway/errors.js'
import { identifier } from './args.js'
import {
  authRequiredResult,
  failureResult,
  idempotencyKey,
  recordSample,
  withAuthToken,
} from './common.js'
import { encodeMachineBlock } from './machine.js'
import { childrenOf, loadRegionRows, resolveRegionPath } from './regions.js'

/** Operations that change or read the address book through the gateway. */
const OPS = ['address-list', 'address-default', 'address-delete', 'address-create', 'address-update', 'address-regions', 'address-parse']

export function isAddressOp(op) {
  return OPS.includes(op)
}

export function addressOpNames() {
  return OPS.slice()
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null
}

function text(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return ''
}

function bool(value) {
  if (typeof value === 'boolean') return value
  const normalized = String(value ?? '').trim().toLowerCase()
  return normalized === 'true' || normalized === '1' || normalized === 'yes'
}

/** The mall stores both region paths comma-separated; normalize an existing display path. */
function commaRegionPath(value) {
  return String(value || '').split(/[\s,，/]+/u).filter(Boolean).join(',')
}

/**
 * Read the address fields from either a JSON payload (the sidebar sends one encoded token)
 * or the individual flags used by older commands and the model tool.
 */
function addressInput(args) {
  let raw = args
  if (typeof args.payload === 'string' && args.payload) {
    try {
      const decoded = JSON.parse(decodeURIComponent(args.payload))
      if (decoded && typeof decoded === 'object') raw = { ...args, ...decoded }
    } catch {
      // Leave the raw arguments available; validation below reports what is missing.
    }
  }
  const hasDefault = Object.hasOwn(raw, 'isDefault') || Object.hasOwn(raw, 'default')
  return {
    addressId: identifier(raw.addressId) || identifier(raw.address) || identifier(args.address),
    name: identifier(raw.name),
    mobile: identifier(raw.mobile),
    regionPath: identifier(raw.regionPath) || identifier(raw['region-path']),
    detail: identifier(raw.detail),
    text: identifier(raw.text) || identifier(args.text),
    isDefault: hasDefault ? bool(raw.isDefault ?? raw.default) : undefined,
  }
}

/** Length of the longest common substring; cheap enough for a few thousand comparisons. */
function commonLength(left, right) {
  if (!left || !right) return 0
  let best = 0
  for (let start = 0; start < left.length; start += 1) {
    for (let end = start + best + 1; end <= left.length; end += 1) {
      if (right.includes(left.slice(start, end))) best = end - start
      else break
    }
  }
  return best
}

/**
 * Rank a district's streets for a pasted address.
 *
 * Pasted addresses usually carry a road/house number rather than the township name, so exact
 * matching cannot work. Score by the longest shared run and keep the closest few; when nothing
 * shares two characters, list them all so the model can pick. Saving still requires a street —
 * the four-level rule is not relaxed.
 */
function rankStreetCandidates(streets, hintText) {
  const hint = String(hintText || '')
  const scored = streets.map((row) => ({ id: row.id, name: row.name, score: commonLength(row.name, hint) }))
  const matched = scored.filter((entry) => entry.score >= 2)
  const ranked = (matched.length ? matched : scored)
    .sort((left, right) => right.score - left.score || left.name.localeCompare(right.name, 'zh'))
  // The whole ranked list travels with the preview: the picker shows the first five and only
  // reveals the rest when the shopper says none of them fit.
  return ranked.slice(0, 50).map(({ id, name }) => ({ id, name }))
}

/** Resolve region text and enforce the "street when the selector has one" rule. */
async function resolveRegion(gateway, token, regionText, { requireStreet, hintText = '' }) {
  const rows = await loadRegionRows(gateway, token)
  const resolved = resolveRegionPath(rows, regionText)
  if (!resolved) return { error: '无法识别地区，请从地区选择器重新选择省/市/区/街道' }
  const ids = resolved.regionIdPath.split(',')
  if (requireStreet && ids.length === 3) {
    const streets = childrenOf(rows, ids[2])
    if (streets.length > 0) {
      const streetCandidates = rankStreetCandidates(streets, hintText || regionText)
      const names = streetCandidates.slice(0, 5).map((entry) => entry.name).join('、')
      return {
        error: `该地区还有街道，请让用户从候选中选择：${names}，选定后用完整四级（省/市/区/街道）地址保存`,
        streetRequired: true,
        streetCandidates,
      }
    }
  }
  return { rows, resolved }
}

/** Best-effort parsing of a pasted Chinese address into the form fields. */
function parsePastedAddress(rows, rawText) {
  const source = String(rawText || '').trim()
  const mobileMatch = source.match(/(?<!\d)(1[3-9]\d{9})(?!\d)/u)
  const mobile = mobileMatch ? mobileMatch[1] : ''
  const withoutMobile = mobile ? source.replace(mobile, ' ') : source
  let parent = '0'
  const names = []
  const ids = []
  for (let level = 0; level < 4; level += 1) {
    const children = childrenOf(rows, parent)
    const hit = children.find((row) => withoutMobile.includes(row.name))
    if (!hit) break
    names.push(hit.name)
    ids.push(hit.id)
    parent = hit.id
  }
  const nameSource = withoutMobile.replace(/收件人|姓名|电话|手机号|地址|设为默认|默认地址|[:：]/gu, ' ')
  const beforeRegion = names.length
    ? nameSource.slice(0, Math.max(0, nameSource.indexOf(names[0])))
    : nameSource
  const name = (beforeRegion.trim().split(/\s+/u)[0] || '').slice(0, 20)
  let detail = withoutMobile
  for (const value of [...names, name, '收件人', '姓名', '电话', '手机号', '设为默认', '默认地址', '地址']) {
    if (value) detail = detail.split(value).join(' ')
  }
  detail = detail.replace(/[:：]/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, 100)
  const isDefault = /默认|设为默认/u.test(source)
  const regionPath = names.length >= 3 ? names.join(',') : ''
  const regionIdPath = ids.length >= 3 ? ids.join(',') : ''
  const missing = [
    !name ? '收件人' : '',
    !mobile ? '11 位手机号' : '',
    !regionPath ? '省/市/区/街道' : '',
    !detail ? '详细地址' : '',
  ].filter(Boolean)
  // A pasted address often stops at the district; the street table cannot be inferred from a
  // road name, so surface the closest streets and let the shopper pick before saving. The
  // three-level save remains rejected: the form's four-level rule is intentional.
  const streets = names.length === 3 ? childrenOf(rows, ids[2]) : []
  const streetCandidates = streets.length > 0 ? rankStreetCandidates(streets, detail) : []
  const streetRequired = streetCandidates.length > 0
  const message = streetRequired
    ? `已解析出省/市/区，但该地区还有街道；请让用户从候选中选择：${streetCandidates.slice(0, 5).map((entry) => entry.name).join('、')}，选定后用完整四级地址保存。`
    : (missing.length ? `还缺少${missing.join('、')}，请补充后重试` : '已解析出结构化收货地址')
  return {
    preview: { name, mobile, regionPath, regionIdPath, detail, isDefault, streetRequired, streetCandidates },
    warning: missing.length > 0,
    message,
    streetRequired,
    streetCandidates,
  }
}

/**
 * Normalize one gateway address.
 *
 * The gateway tool result uses camelCase (`addressId`, `region`, `default`); older/other
 * shapes use snake_case. Both are accepted so the address page and the set-default re-submit
 * work off the same record.
 */
export function normalizeAddress(value) {
  const address = object(value)
  if (!address) return null
  const addressId = text(address.addressId, address.address_id, address.id)
  if (!addressId) return null
  return {
    addressId,
    name: text(address.name, address.recipient_name, address.recipientName, address.consigneeName),
    mobile: text(address.mobile, address.mobile_display, address.phone, address.consigneeMobile),
    regionPath: text(address.region, address.region_path, address.regionPath, address.consigneeAddressPath),
    regionIdPath: text(
      address.regionIdPath,
      address.region_id_path,
      address.regionIds,
      address.consigneeAddressIdPath,
    ),
    detail: text(address.detail, address.consigneeDetail, address.address),
    isDefault: address.default === true || address.is_default === true || address.isDefault === true,
  }
}

/** Normalize `address.list`, returning the page info when present. */
export function normalizeAddressList(result, { page = 1, size = 20 } = {}) {
  const root = object(result) || {}
  const raw = Array.isArray(root.addresses)
    ? root.addresses
    : (Array.isArray(root.items) ? root.items : (Array.isArray(root.list) ? root.list : []))
  const addresses = []
  const seen = new Set()
  for (const value of raw) {
    const address = normalizeAddress(value)
    if (!address || seen.has(address.addressId)) continue
    seen.add(address.addressId)
    addresses.push(address)
  }
  const meta = object(root.page) || {}
  return {
    addresses,
    page: {
      number: Number(meta.number ?? meta.page_number ?? page) || page,
      size,
      hasMore: root.has_more === true || meta.has_more === true || addresses.length >= size,
    },
  }
}

/** Key for one idempotent address mutation. */
function mutationKey(sessionId, op, addressId, rev) {
  return idempotencyKey({ sessionId, op, parts: [addressId], rev })
}

/**
 * Address book operations against the shopping gateway.
 *
 * @param {{ auth: object, gateway: object, metrics?: object, now?: () => number, timeoutMs?: number }} deps
 */
export function createAddressOps({ auth, gateway, metrics, now = () => Date.now(), timeoutMs = 8_000 }) {
  function record(op, startedAt, result) {
    recordSample({ metrics, now, op, startedAt, result })
  }

  function failure(error) {
    return failureResult(error)
  }

  async function authRequired(op) {
    return authRequiredResult({ auth, op, now })
  }

  function withToken(run) {
    return withAuthToken({ auth, now }, run)
  }

  async function readList(token) {
    const result = await gateway.callTool('shopping.address.list', {
      page_number: 1,
      page_size: 20,
    }, { accessToken: token, timeoutMs })
    return normalizeAddressList(result)
  }

  async function execute({ op, args = {}, sessionId = 'default' }) {
    if (!isAddressOp(op)) return { kind: 'error', text: `未知操作「${op}」` }
    const startedAt = now()
    const at = startedAt
    const input = addressInput(args)
    if (op !== 'address-list' && op !== 'address-create' && op !== 'address-regions' && op !== 'address-parse' && !input.addressId) {
      const result = { kind: 'error', text: '缺少 --address' }
      record(op, startedAt, result)
      return result
    }
    if (op === 'address-create') {
      const missing = [
        !input.name ? '--name' : '',
        !input.mobile ? '--mobile' : '',
        !input.regionPath ? '--region-path' : '',
        !input.detail ? '--detail' : '',
      ].filter(Boolean)
      if (missing.length) {
        const result = { kind: 'error', text: `缺少 ${missing.join('、')}` }
        record(op, startedAt, result)
        return result
      }
    }
    if (op === 'address-update' && !input.name && !input.mobile && !input.regionPath && !input.detail && input.isDefault === undefined) {
      const result = { kind: 'error', text: '至少提供一个要修改的字段' }
      record(op, startedAt, result)
      return result
    }

    // Keys are built before the auth retry so a refresh replay stays idempotent.
    const createKey = mutationKey(sessionId, 'address-create', `${input.name}|${input.mobile}`, args.rev)
    const actionKey = mutationKey(sessionId, op, input.addressId, args.rev)

    try {
      const outcome = await withToken(async (token) => {
        if (op === 'address-list') {
          const listed = await readList(token)
          return encodeMachineBlock(
            listed.addresses.length ? `已加载 ${listed.addresses.length} 个地址` : '没有收货地址',
            { kind: 'addresses', op, addresses: listed.addresses, page: listed.page, at },
          )
        }
        if (op === 'address-regions') {
          const rows = await loadRegionRows(gateway, token)
          const parent = identifier(args.parent) || '0'
          if (!rows.length) return encodeMachineBlock('地区数据暂时不可用，请稍后重试', { kind: 'regions', parent, items: [], at })
          return encodeMachineBlock('已加载地区选项', {
            kind: 'regions',
            parent,
            items: childrenOf(rows, parent).map((row) => ({ id: row.id, name: row.name })),
            at,
          })
        }
        if (op === 'address-parse') {
          if (!input.text) return { error: '缺少要解析的地址文本' }
          const rows = await loadRegionRows(gateway, token)
          const parsed = parsePastedAddress(rows, input.text)
          return encodeMachineBlock(parsed.message, {
            kind: 'address-preview',
            preview: parsed.preview,
            warning: parsed.warning,
            streetRequired: parsed.streetRequired,
            streetCandidates: parsed.streetCandidates,
            at,
          })
        }
        if (op === 'address-create') {
          const resolved = await resolveRegion(gateway, token, input.regionPath, { requireStreet: true, hintText: input.detail })
          if (resolved.error) {
            const listed = await readList(token)
            return encodeMachineBlock(resolved.error, {
              kind: 'addresses',
              op,
              warning: true,
              addresses: listed.addresses,
              page: listed.page,
              at,
              ...(resolved.streetRequired ? { streetRequired: true, streetCandidates: resolved.streetCandidates } : {}),
            })
          }
          await gateway.callTool('shopping.address.create', {
            name: input.name,
            mobile: input.mobile,
            region_path: resolved.resolved.regionPath,
            region_id_path: resolved.resolved.regionIdPath,
            detail: input.detail,
            is_default: input.isDefault === true,
            context: { idempotency_key: createKey },
          }, { accessToken: token, timeoutMs })
          const refreshed = await readList(token)
          return encodeMachineBlock('已新增收货地址', { kind: 'addresses', op, addresses: refreshed.addresses, page: refreshed.page, at })
        }
        if (op === 'address-update') {
          const listed = await readList(token)
          const target = listed.addresses.find((address) => address.addressId === input.addressId)
          if (!target) {
            return encodeMachineBlock('地址已变化，请刷新后重试', { kind: 'addresses', op, warning: true, addresses: listed.addresses, page: listed.page, at })
          }
          let regionPath = commaRegionPath(target.regionPath)
          let regionIdPath = target.regionIdPath
          if (input.regionPath) {
            const resolved = await resolveRegion(gateway, token, input.regionPath, {
              requireStreet: true,
              hintText: input.detail || target.detail,
            })
            if (resolved.error) {
              return encodeMachineBlock(resolved.error, {
                kind: 'addresses',
                op,
                warning: true,
                addresses: listed.addresses,
                page: listed.page,
                at,
                ...(resolved.streetRequired ? { streetRequired: true, streetCandidates: resolved.streetCandidates } : {}),
              })
            }
            regionPath = resolved.resolved.regionPath
            regionIdPath = resolved.resolved.regionIdPath
          } else if (!regionIdPath) {
            const rows = await loadRegionRows(gateway, token)
            const resolved = resolveRegionPath(rows, regionPath)
            if (!resolved) {
              return encodeMachineBlock('无法从地区数据解析该地址，请点「编辑」重新选择地区', {
                kind: 'addresses',
                op,
                warning: true,
                addresses: listed.addresses,
                page: listed.page,
                at,
              })
            }
            regionPath = resolved.regionPath
            regionIdPath = resolved.regionIdPath
          }
          await gateway.callTool('shopping.address.update', {
            address_id: target.addressId,
            name: input.name || target.name,
            mobile: input.mobile || target.mobile,
            region_path: regionPath,
            region_id_path: regionIdPath,
            detail: input.detail || target.detail,
            is_default: input.isDefault === undefined ? target.isDefault : input.isDefault,
            context: { idempotency_key: actionKey },
          }, { accessToken: token, timeoutMs })
          const refreshed = await readList(token)
          return encodeMachineBlock('已更新收货地址', { kind: 'addresses', op, addresses: refreshed.addresses, page: refreshed.page, at })
        }
        if (op === 'address-delete') {
          await gateway.callTool('shopping.address.delete', {
            address_id: input.addressId,
            confirm: true,
            context: { idempotency_key: actionKey },
          }, { accessToken: token, timeoutMs })
        } else {
          // `address.update` requires every field, so re-submit the stored record with the
          // new default flag instead of sending a partial payload.
          const listed = await readList(token)
          const target = listed.addresses.find((address) => address.addressId === input.addressId)
          if (!target) return encodeMachineBlock('地址已变化，请刷新后重试', { kind: 'addresses', op, warning: true, addresses: listed.addresses, page: listed.page, at })
          let regionPath = commaRegionPath(target.regionPath)
          let regionIdPath = target.regionIdPath
          if (!regionIdPath) {
            const rows = await loadRegionRows(gateway, token)
            const resolved = resolveRegionPath(rows, regionPath)
            if (!resolved) {
              return encodeMachineBlock('无法从地区数据解析该地址，请到商城地址页设置默认', {
                kind: 'addresses',
                op,
                warning: true,
                addresses: listed.addresses,
                page: listed.page,
                at,
              })
            }
            regionPath = resolved.regionPath
            regionIdPath = resolved.regionIdPath
          }
          await gateway.callTool('shopping.address.update', {
            address_id: target.addressId,
            name: target.name,
            mobile: target.mobile,
            region_path: regionPath,
            region_id_path: regionIdPath,
            detail: target.detail,
            is_default: true,
            context: { idempotency_key: actionKey },
          }, { accessToken: token, timeoutMs })
        }
        const refreshed = await readList(token)
        return encodeMachineBlock(
          op === 'address-delete' ? '已删除该地址' : '已设为默认地址',
          { kind: 'addresses', op, addresses: refreshed.addresses, page: refreshed.page, at },
        )
      })

      if (outcome.auth) {
        const pending = await authRequired(op)
        record(op, startedAt, pending)
        return pending
      }
      if (outcome.value && typeof outcome.value === 'object' && outcome.value.error) {
        const result = { kind: 'error', text: outcome.value.error }
        record(op, startedAt, result)
        return result
      }
      const result = { kind: 'success', text: outcome.value }
      record(op, startedAt, result)
      return result
    } catch (error) {
      if (isAuthError(error) && error.code === 'AUTH_REQUIRED') {
        const pending = await authRequired(op)
        record(op, startedAt, pending)
        return pending
      }
      const failed = failure(error)
      record(op, startedAt, failed)
      return failed
    }
  }

  return { execute, ops: OPS }
}
