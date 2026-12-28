import { normalizeCustomerServiceUrl } from './env-origin.js'
import { decodeMachineBlock, encodeMachineBlock, machineSummary, maskMobiles } from './shop/machine.js'
import { serialize, sessionKeyOfExecution } from './shop/queue.js'
import { SHOP_CARDS_MARKER } from './projection.js'

/**
 * Model-facing CLI tools.
 *
 * Every transaction goes through the same `src/shop/*` operations the `/shop` command uses,
 * so the command path (sidebar buttons) and the model path share one implementation. The
 * result text carries the same `[[SHOP_DATA]]` machine block as a command result, which the
 * `shopCards` projection folds into `commerce` so cards and sidebar pages update after a
 * model-initiated write too.
 */

function clipText(value, limit = 200) {
  const text = typeof value === 'string' ? value.trim() : ''
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

function invalid(message) {
  return { ok: false, status: 'invalid_arguments', message }
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function isQuantity(value) {
  return Number.isInteger(value) && value >= 1 && value <= 99
}

/**
 * Wrap one operation result for the model.
 *
 * `ok` is false for both failures and pending authorization; `status` tells them apart
 * (`auth_required` vs `failed`) so the model knows whether to show the authorization link
 * and call `shop_authorize`, or to report a real failure.
 */
export function toolResultOf(result) {
  if (!result || result.kind !== 'success') {
    const text = result && typeof result.text === 'string' ? result.text : '操作失败'
    const summary = text.split('\n')[0] || '操作失败'
    return {
      ok: false,
      status: 'failed',
      error: { code: 'SHOP_OPERATION_FAILED', message: summary },
      message: encodeMachineBlock(summary, {
        kind: 'error',
        code: 'SHOP_OPERATION_FAILED',
        message: summary,
        at: 0,
      }),
    }
  }
  const block = decodeMachineBlock(result.text)
  if (!block) {
    return { ok: true, status: 'completed', message: result.text }
  }
  if (block.kind === 'auth' && block.status === 'pending') {
    return {
      ok: false,
      status: 'auth_required',
      message: encodeMachineBlock(machineSummary(result.text), {
        ...block,
        summary: machineSummary(result.text),
      }),
    }
  }
  return {
    // A `warning` block is a business outcome the user must act on (nothing selected,
    // address changed, no payment link) — the operation did not do what was asked.
    ok: block.warning !== true,
    status: block.warning === true ? 'attention' : 'completed',
    message: encodeMachineBlock(machineSummary(result.text) || '已完成', {
      ...block,
      summary: machineSummary(result.text),
    }),
  }
}

const DETAIL_HINT = '（右侧将展示该商品的详情页；如果用户是在比较或筛选，右侧会保留推荐列表。请在回答里用不超过半页的篇幅做精华摘要与分析——卖点、适合谁、注意点；参数、规格、吃法这类信息详情页已有，不要逐项复述。）'

/** The product a SKU read is about, shaped like a discovery card. */
function skuCardProduct(block) {
  if (!block) return null
  if (block.kind === 'skus') {
    const skus = Array.isArray(block.skus) ? block.skus : []
    const current = skus.find((sku) => sku.skuId === block.selectedSkuId)
      || skus.find((sku) => sku.skuId === block.defaultSkuId)
      || skus[0]
      || null
    const goodsId = typeof block.goodsId === 'string' ? block.goodsId : ''
    const title = typeof block.title === 'string' ? block.title : ''
    if (!goodsId && !title) return null
    return {
      id: goodsId || (current && current.skuId) || title,
      goodsId,
      skuId: (current && current.skuId) || block.selectedSkuId || '',
      title,
      price: (current && current.price) || block.sourcePrice || '',
      thumbnail: block.image || '',
      spec: (current && current.spec) || '',
    }
  }
  if (block.kind === 'sku-detail') {
    const detail = block.detail && typeof block.detail === 'object' ? block.detail : {}
    if (!detail.title && !detail.skuId && !block.skuId) return null
    return {
      id: detail.skuId || block.skuId || '',
      goodsId: '',
      skuId: detail.skuId || block.skuId || '',
      title: detail.title || '',
      price: detail.price || '',
      thumbnail: detail.image || '',
      spec: '',
    }
  }
  return null
}

/**
 * A SKU read answers "tell me about this one", so it carries the same detail envelope as a
 * discovery answer: the sidebar can open the product page even when the model reaches for the
 * CLI tool instead of shop_chat.
 */
function withSkuCard(result) {
  const out = toolResultOf(result)
  if (!out || out.ok === false || typeof out.message !== 'string') return out
  const product = skuCardProduct(decodeMachineBlock(result.text))
  if (!product) return out
  const cards = {
    status: 'completed',
    mode: 'detail',
    origin: 'sku',
    answer: '',
    products: [product],
    authorization: null,
    error: null,
  }
  return {
    ...out,
    message: `${out.message}\n\n${DETAIL_HINT}\n\n${SHOP_CARDS_MARKER}\n${JSON.stringify(cards)}`,
  }
}

/**
 * Mask PII in the model-facing text while keeping the full machine block for projection.
 *
 * The model only ever reads (and can quote into the conversation) masked phone numbers; the
 * full block rides in the tool result's `meta`, which the `shopCards` projection folds so the
 * sidebar still has the data it needs (address editing, checkout, order detail).
 */
function withMaskedPII(out) {
  if (!out || typeof out !== 'object' || typeof out.message !== 'string') return out
  const block = decodeMachineBlock(out.message)
  const message = maskMobiles(out.message)
  return block ? { ...out, message, shopMachine: block } : { ...out, message }
}

function tool(name, description, parameters, run) {
  return {
    name,
    description,
    parameters,
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: value.message }],
      presentationMeta: (_args, value) => (value && value.shopMachine ? { shopData: value.shopMachine } : undefined),
    },
    async execute(args, exec) {
      const sessionId = sessionKeyOfExecution(exec)
      let out
      try {
        const result = await serialize(sessionId, () => run(args || {}, sessionId, exec))
        // Argument validation returns a ready tool result; operations return a command result.
        out = result && typeof result.ok === 'boolean' && typeof result.message === 'string'
          ? result
          : toolResultOf(result)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        out = { ok: false, status: 'failed', error: { code: 'SHOP_TOOL_FAILED', message }, message }
      }
      return withMaskedPII(out)
    },
  }
}

/** Extra choices appended to the street picker. */
const MORE_STREETS_LABEL = '都不是，查看全部街道'
const LATER_LABEL = '稍后再说'

function streetOptions(candidates, regionPath) {
  const base = regionPath ? String(regionPath).split(',').join('·') : ''
  return candidates.map((street) => ({
    label: street.name,
    description: `保存为 ${base}·${street.name}`,
  }))
}

function matchStreet(candidates, value) {
  const name = String(value || '').trim()
  if (!name) return null
  const exact = candidates.find((street) => street.name === name)
  if (exact) return exact
  return candidates.find((street) => street.name.includes(name) || name.includes(street.name)) || null
}

/**
 * Ask which street a parsed address belongs to, through the Host's built-in question UI.
 *
 * Two rounds: the five closest streets first, the whole district list only when the shopper
 * says none of them fit. Returns `null` when the answer window is unavailable or the shopper
 * defers — callers keep the plain preview then, so the model can ask in its own words.
 */
/** How long the built-in street picker waits for an answer before falling back to text. */
const STREET_ASK_TIMEOUT_MS = 120_000

async function askStreetChoice(interaction, block, exec) {
  if (!interaction || (typeof interaction.ask !== 'function' && typeof interaction.askTimed !== 'function')) return null
  const candidates = Array.isArray(block.streetCandidates)
    ? block.streetCandidates.filter((item) => item && typeof item.name === 'string' && item.name)
    : []
  if (!candidates.length) return null
  const preview = block.preview && typeof block.preview === 'object' ? block.preview : {}
  const district = String(preview.regionPath || '').split(',').filter(Boolean).pop() || '该地区'
  const askOnce = async (question) => {
    try {
      const request = {
        questions: [question],
        ...(exec && exec.agent ? { agent: exec.agent } : {}),
        ...(exec && exec.signal ? { signal: exec.signal } : {}),
      }
      const callId = exec && typeof exec.callId === 'string' ? exec.callId : ''
      let answer
      if (callId && typeof interaction.askTimed === 'function') {
        answer = await interaction.askTimed(request, callId, STREET_ASK_TIMEOUT_MS)
      } else if (typeof interaction.ask === 'function') {
        answer = await interaction.ask(request)
      } else {
        return null
      }
      // Timed question expired before the shopper answered: keep the plain preview.
      if (answer && answer.pending === true) return null
      const items = answer && Array.isArray(answer.answers) ? answer.answers : []
      const item = items.find((entry) => entry && entry.id === question.id) || null
      const selected = item && Array.isArray(item.selected) && item.selected.length ? String(item.selected[0]) : ''
      const custom = item && typeof item.custom === 'string' ? item.custom.trim() : ''
      return { selected, custom }
    } catch {
      return null
    }
  }

  const suggested = candidates.slice(0, 5)
  const firstOptions = streetOptions(suggested, preview.regionPath)
  if (candidates.length > suggested.length) {
    firstOptions.push({
      label: MORE_STREETS_LABEL,
      description: `${district}还有 ${candidates.length - suggested.length} 个街道/镇`,
    })
  }
  firstOptions.push({ label: LATER_LABEL, description: '先不保存，保留当前解析结果' })
  const first = await askOnce({
    id: 'street',
    header: '选择街道',
    question: `「${preview.detail || '这个地址'}」还缺街道：${district}的街道/镇里，属于哪一个？`,
    options: firstOptions,
  })
  if (!first) return null
  if (first.selected === LATER_LABEL) return null
  const fromFirst = matchStreet(candidates, first.selected) || matchStreet(candidates, first.custom)
  if (fromFirst) return fromFirst
  if (first.selected !== MORE_STREETS_LABEL) return null

  const secondOptions = streetOptions(candidates, preview.regionPath)
  secondOptions.push({ label: LATER_LABEL, description: '先不保存，保留当前解析结果' })
  const second = await askOnce({
    id: 'street-all',
    header: '选择街道',
    question: `${district}全部街道/镇（${candidates.length} 个），属于哪一个？`,
    options: secondOptions,
  })
  if (!second || !second.selected || second.selected === LATER_LABEL) return null
  return matchStreet(candidates, second.selected) || matchStreet(candidates, second.custom) || null
}

/**
 * Resolve the missing street of one address block through the built-in question UI.
 *
 * Returns `null` when the block does not need a street (caller keeps its result). Otherwise the
 * returned `result` already carries the chosen four-level region; `chosen` says whether the
 * shopper actually picked one, while `chosen: null` means "keep the preview, save nothing".
 */
async function withStreetChoice(result, interaction, exec) {
  const block = result && result.kind === 'success' && typeof result.text === 'string'
    ? decodeMachineBlock(result.text)
    : null
  if (!block || block.streetRequired !== true) return null
  const street = await askStreetChoice(interaction, block, exec)
  if (!street) {
    return {
      chosen: null,
      result: {
        ...result,
        // The human copy is one line: toolResultOf keeps only the first line as the model text.
        text: encodeMachineBlock(
          `用户暂未选择街道：保留原预览、不要保存；用户可以回复街道名，或稍后再选。原解析：${machineSummary(result.text)}`,
          block,
        ),
      },
    }
  }
  const preview = block.preview && typeof block.preview === 'object' ? block.preview : {}
  const regionPath = String(preview.regionPath || '')
  const regionIdPath = String(preview.regionIdPath || '')
  const nextPreview = {
    ...preview,
    regionPath: regionPath ? `${regionPath},${street.name}` : street.name,
    regionIdPath: regionIdPath ? `${regionIdPath},${street.id}` : street.id,
    streetRequired: false,
    streetCandidates: [],
  }
  return {
    chosen: street,
    result: {
      ...result,
      text: encodeMachineBlock(
        `已确认街道：${street.name}。完整地区：${nextPreview.regionPath.split(',').join('·')}；请把完整地址复述给用户并确认后再保存。`,
        { ...block, preview: nextPreview, streetRequired: false, streetCandidates: [], warning: false },
      ),
    },
  }
}

const REV_PROPERTY = {
  type: 'integer',
  minimum: 0,
  description: '可选。上一次操作返回的投影修订号；连续点击同一操作时用于幂等，模型一般省略。',
}

const CART_ACTIONS = ['get', 'set', 'add', 'toggle', 'remove', 'select_all', 'stock']

/**
 * The four model-facing transaction tools. Arguments are model-friendly objects; the
 * command grammar (`--sku`, `--qty`, …) stays a client/CLI detail.
 */
export function createCliTools({ ops, orderOps, addressOps, checkoutOps, skuOps, serviceOps, cartStockOps, a2aServiceOps, interaction }) {
  const cart = tool(
    'shop_cart',
    '筛电购物车（CLI 网关直连）。查看、加购、改数量、勾选、删除、全选、读取库存。'
      + '这是购物车的唯一入口：不要再通过 A2A（shop_chat）操作购物车。'
      + '写操作前先用 action=get 读取当前购物车，向用户说明商品、规格和数量后再执行。',
    {
      type: 'object',
      properties: {
        action: { type: 'string', enum: CART_ACTIONS, description: 'get 读取；set 改数量；add 加购；toggle 勾选；remove 删除；select_all 全选/取消全选；stock 读取库存。' },
        skuId: { type: 'string', description: 'SKU 编号，写操作必填（select_all 除外）。' },
        quantity: { type: 'integer', minimum: 1, maximum: 99, description: 'set 的目标数量；add 的增量（默认 1）。' },
        selected: { type: 'boolean', description: 'toggle / select_all 的勾选目标。' },
        skuIds: { type: 'array', items: { type: 'string' }, description: 'select_all 的目标 SKU 列表。' },
        rev: REV_PROPERTY,
      },
      required: ['action'],
      additionalProperties: false,
    },
    async (args, sessionId) => {
      if (!CART_ACTIONS.includes(args.action)) return invalid(`未知购物车动作「${args.action}」`)
      const rev = args.rev
      if (args.action === 'get') return ops.execute({ op: 'cart-get', args: {}, sessionId, rev })
      if (args.action === 'stock') return cartStockOps.execute({ op: 'cart-stock', args: {}, sessionId })
      if (args.action === 'select_all') {
        const skus = Array.isArray(args.skuIds) ? args.skuIds.filter(isNonEmptyString) : []
        if (!skus.length) return invalid('select_all 需要 skuIds')
        if (typeof args.selected !== 'boolean') return invalid('select_all 需要 selected（true/false）')
        return ops.execute({ op: 'cart-select-all', args: { skus: skus.join(','), selected: args.selected, rev }, sessionId })
      }
      if (!isNonEmptyString(args.skuId)) return invalid('缺少 skuId')
      if (args.action === 'add' && args.quantity !== undefined && !isQuantity(args.quantity)) {
        return invalid('quantity 必须是 1–99 的整数')
      }
      if (args.action === 'set' && !isQuantity(args.quantity)) {
        return invalid('set 需要 quantity（1–99 的整数）')
      }
      if (args.action === 'toggle' && typeof args.selected !== 'boolean') {
        return invalid('toggle 需要 selected（true/false）')
      }
      if (args.action === 'set') return ops.execute({ op: 'cart-set', args: { sku: args.skuId, qty: args.quantity, rev }, sessionId })
      if (args.action === 'add') return ops.execute({ op: 'cart-inc', args: { sku: args.skuId, step: args.quantity ?? 1, rev }, sessionId })
      if (args.action === 'toggle') return ops.execute({ op: 'cart-toggle', args: { sku: args.skuId, selected: args.selected, rev }, sessionId })
      return ops.execute({ op: 'cart-remove', args: { sku: args.skuId, rev }, sessionId })
    },
  )

  const ORDER_ACTIONS = ['list', 'get', 'cancel', 'pay']
  const ORDER_STATUSES = ['all', 'unpaid', 'paid', 'delivered', 'completed', 'cancelled']

  const orders = tool(
    'shop_orders',
    '筛电订单（CLI 网关直连）。查订单列表、订单详情、取消订单、获取待付款订单的支付链接。'
      + '这是订单的唯一入口：不要再通过 A2A（shop_chat）查订单或取消订单。'
      + '取消前必须向用户说明订单号、商品、状态和金额并取得明确确认。',
    {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ORDER_ACTIONS, description: 'list 列表；get 详情；cancel 取消/退款；pay 获取支付链接。' },
        status: { type: 'string', enum: ORDER_STATUSES, description: 'list 的状态筛选，默认 all。' },
        page: { type: 'integer', minimum: 1, maximum: 50, description: 'list 的页码，默认 1。' },
        orderSn: { type: 'string', description: '订单号，get/cancel/pay 必填。' },
        reason: { type: 'string', description: 'cancel 的原因，默认「用户取消」。' },
        checkoutId: { type: 'string', description: 'pay 已有结算单号时传入，可优先复用支付链接。' },
        rev: REV_PROPERTY,
      },
      required: ['action'],
      additionalProperties: false,
    },
    async (args, sessionId) => {
      if (!ORDER_ACTIONS.includes(args.action)) return invalid(`未知订单动作「${args.action}」`)
      const rev = args.rev
      if (args.action === 'list') {
        const status = args.status || 'all'
        if (!ORDER_STATUSES.includes(status)) return invalid(`未知的状态筛选「${status}」`)
        return orderOps.execute({ op: 'order-list', args: { status, page: args.page || 1, rev }, sessionId })
      }
      if (!isNonEmptyString(args.orderSn)) return invalid('缺少 orderSn')
      if (args.action === 'get') return orderOps.execute({ op: 'order-get', args: { order: args.orderSn, rev }, sessionId })
      if (args.action === 'cancel') {
        return orderOps.execute({ op: 'order-cancel', args: { order: args.orderSn, reason: clipText(args.reason) || '用户取消', rev }, sessionId })
      }
      return orderOps.execute({ op: 'order-pay', args: { order: args.orderSn, checkout: args.checkoutId, rev }, sessionId })
    },
  )

  const ADDRESS_ACTIONS = ['list', 'default', 'delete', 'create', 'update', 'parse']

  const address = tool(
    'shop_address',
    '筛电收货地址（CLI 网关直连）。查看地址列表、新增、修改、设为默认、删除地址。'
      + '这是地址的唯一入口：不要再通过 A2A（shop_chat）管理地址。'
      + '用户粘贴一段完整地址时，先用 parse 解析并展示结构化预览，取得明确确认后再调用 create；'
      + '新增或修改前必须先用 action=list 读取现有地址；然后把姓名、手机号、完整地区（省/市/区/街道，优先街道级；该区没有街道数据时才允许三级）、详细地址和默认状态完整复述给用户，取得明确确认后才能调用 create/update。'
      + 'parse 遇到缺街道时会自动弹出内置选择题，让用户从候选街道中选择；用户选定后结果会带完整四级地区，请把完整地址复述给用户并确认后再保存。如果用户选择稍后再选，不要保存，等用户回复街道名或重新解析；绝对不要降级成省/市/区三级保存。',
    {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ADDRESS_ACTIONS, description: 'list 列表；parse 解析粘贴地址；create 新增；update 修改；default 设为默认；delete 删除。' },
        addressId: { type: 'string', description: '地址编号，update/default/delete 必填。' },
        name: { type: 'string', description: '收件人姓名，create/update 使用（1-20 字）。' },
        mobile: { type: 'string', description: '收件手机号，create/update 使用（11 位手机号）。' },
        regionPath: { type: 'string', description: '完整地区名称，省/市/区/街道用逗号分隔；必须到街道级（该区没有街道数据时才允许三级），不能降级成三级。' },
        detail: { type: 'string', description: '详细地址（街道门牌等），1-100 字。' },
        isDefault: { type: 'boolean', description: '是否设为默认地址。' },
        text: { type: 'string', description: '用户粘贴的完整地址文本，parse 使用。' },
        rev: REV_PROPERTY,
      },
      required: ['action'],
      additionalProperties: false,
    },
    async (args, sessionId, exec) => {
      if (!ADDRESS_ACTIONS.includes(args.action)) return invalid(`未知地址动作「${args.action}」`)
      const rev = args.rev
      if (args.action === 'list') return addressOps.execute({ op: 'address-list', args: {}, sessionId })
      if (args.action === 'parse') {
        if (!isNonEmptyString(args.text)) return invalid('缺少 text')
        const result = await addressOps.execute({ op: 'address-parse', args: { text: args.text }, sessionId })
        // The shopper picks the missing street right here, through the built-in question UI.
        const asked = await withStreetChoice(result, interaction, exec)
        return asked ? asked.result : result
      }
      if (args.action === 'create') {
        if (!isNonEmptyString(args.name)) return invalid('缺少 name')
        if (!isNonEmptyString(args.mobile)) return invalid('缺少 mobile')
        if (!isNonEmptyString(args.regionPath)) return invalid('缺少 regionPath')
        if (!isNonEmptyString(args.detail)) return invalid('缺少 detail')
        const payload = {
          name: args.name,
          mobile: args.mobile,
          regionPath: args.regionPath,
          detail: args.detail,
          isDefault: args.isDefault === true,
          rev,
        }
        const result = await addressOps.execute({ op: 'address-create', args: payload, sessionId })
        const asked = await withStreetChoice(result, interaction, exec)
        if (!asked) return result
        // Deferred choice: keep the preview and save nothing; the shopper can name the street.
        if (!asked.chosen) return asked.result
        const resolved = decodeMachineBlock(asked.result.text)
        const regionPath = resolved && resolved.preview && typeof resolved.preview.regionPath === 'string'
          ? resolved.preview.regionPath
          : payload.regionPath
        return addressOps.execute({ op: 'address-create', args: { ...payload, regionPath }, sessionId })
      }
      if (!isNonEmptyString(args.addressId)) return invalid('缺少 addressId')
      if (args.action === 'update') {
        const payload = {
          addressId: args.addressId,
          name: args.name,
          mobile: args.mobile,
          regionPath: args.regionPath,
          detail: args.detail,
          ...(args.isDefault === undefined ? {} : { isDefault: args.isDefault }),
          rev,
        }
        const result = await addressOps.execute({ op: 'address-update', args: payload, sessionId })
        const asked = await withStreetChoice(result, interaction, exec)
        if (!asked) return result
        if (!asked.chosen || !isNonEmptyString(args.regionPath)) return asked.result
        const resolved = decodeMachineBlock(asked.result.text)
        const regionPath = resolved && resolved.preview && typeof resolved.preview.regionPath === 'string'
          ? resolved.preview.regionPath
          : args.regionPath
        return addressOps.execute({ op: 'address-update', args: { ...payload, regionPath }, sessionId })
      }
      if (args.action === 'default') return addressOps.execute({ op: 'address-default', args: { address: args.addressId, rev }, sessionId })
      return addressOps.execute({ op: 'address-delete', args: { address: args.addressId, rev }, sessionId })
    },
  )

  const SKU_ACTIONS = ['search', 'detail']

  const sku = tool(
    'shop_sku',
    '筛电商品规格（CLI 网关直连）。search 用商品标题/商品编号查完整 SKU 规格列表（含库存、价格、规格值）；detail 用选中的 SKU 编号查参数、卖点和商品文档。'
      + '规格枚举必须使用 search；lookup_catalog / get_product_details 不返回兄弟规格。',
    {
      type: 'object',
      properties: {
        action: { type: 'string', enum: SKU_ACTIONS, description: 'search 查完整规格列表；detail 查单个 SKU 详情。' },
        title: { type: 'string', description: '商品标题，search 使用；优先传对话卡里的完整标题。' },
        goodsId: { type: 'string', description: '商品/SPU 编号，search 使用，用于与返回结果精确匹配。' },
        skuId: { type: 'string', description: 'SKU 编号，detail 必填。' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async (args, sessionId) => {
      if (!SKU_ACTIONS.includes(args.action)) return invalid(`未知规格动作「${args.action}」`)
      if (args.action === 'search') {
        if (!isNonEmptyString(args.title) && !isNonEmptyString(args.goodsId)) return invalid('search 需要 title 或 goodsId')
        return withSkuCard(await skuOps.execute({
          op: 'sku-list',
          args: { title: args.title, goodsId: args.goodsId },
          sessionId,
        }))
      }
      if (!isNonEmptyString(args.skuId)) return invalid('缺少 skuId')
      return withSkuCard(await skuOps.execute({ op: 'sku-detail', args: { skuId: args.skuId }, sessionId }))
    },
  )

  const logistics = tool(
    'shop_logistics',
    '筛电物流（CLI 网关直连）。按订单号读取包裹、快递公司、运单号和完整物流轨迹。',
    {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get'], description: 'get 查询订单物流。' },
        orderSn: { type: 'string', description: '订单号，get 必填。' },
      },
      required: ['action', 'orderSn'],
      additionalProperties: false,
    },
    async (args, sessionId) => {
      if (args.action !== 'get') return invalid(`未知物流动作「${args.action}」`)
      if (!isNonEmptyString(args.orderSn)) return invalid('缺少 orderSn')
      return serviceOps.execute({ op: 'logistics-get', args: { order: args.orderSn }, sessionId })
    },
  )

  const AFTER_SALE_ACTIONS = [
    'list', 'get', 'reasons', 'apply_info', 'create', 'cancel',
    'return_logistics', 'return_traces', 'return_address',
  ]

  const afterSale = tool(
    'shop_after_sale',
    '筛电售后（CLI 网关直连）。可查售后列表/详情/原因/申请信息，创建或取消售后，提交退货运单、查退货地址和轨迹。'
      + '创建或取消前必须把订单商品、售后类型、数量和原因展示给用户并取得明确确认。',
    {
      type: 'object',
      properties: {
        action: { type: 'string', enum: AFTER_SALE_ACTIONS, description: '售后动作。' },
        orderSn: { type: 'string', description: '订单号；list 可选。' },
        afterSaleSn: { type: 'string', description: '售后编号；get/cancel/return_* 必填。' },
        orderItemSn: { type: 'string', description: '订单商品行编号；apply_info/create 必填。' },
        goodsId: { type: 'string', description: '商品编号；create 必填。' },
        skuId: { type: 'string', description: 'SKU 编号；create 必填。' },
        serviceType: { type: 'string', enum: ['RETURN_GOODS', 'RETURN_MONEY'], description: '退货退款或仅退款。' },
        num: { type: 'integer', minimum: 1, maximum: 999, description: '售后数量。' },
        reason: { type: 'string', description: '售后原因，来自 list_reasons。' },
        problemDesc: { type: 'string', description: '问题描述。' },
        images: { type: 'string', description: '逗号分隔的图片 URL；不接受本地文件上传。' },
        applyRefundPrice: { type: 'number', description: '申请退款金额。' },
        refundWay: { type: 'string', description: '退款方式，通常 ORIGINAL。' },
        logisticsNo: { type: 'string', description: '退货运单号；return_logistics 必填。' },
        logisticsId: { type: 'string', description: '退货物流公司编号；return_logistics 必填。' },
        deliverTime: { type: 'string', description: '退货交寄日期 yyyy-MM-dd。' },
        page: { type: 'integer', minimum: 1, maximum: 50, description: '列表页码。' },
        status: { type: 'string', description: '可选的售后状态筛选。' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async (args, sessionId) => {
      if (!AFTER_SALE_ACTIONS.includes(args.action)) return invalid(`未知售后动作「${args.action}」`)
      const base = {
        order: args.orderSn,
        afterSale: args.afterSaleSn,
        orderItem: args.orderItemSn,
        serviceType: args.serviceType,
        page: args.page,
        status: args.status,
      }
      if (args.action === 'list') return serviceOps.execute({ op: 'after-sale-list', args: base, sessionId })
      if (args.action === 'reasons') return serviceOps.execute({ op: 'after-sale-reasons', args: { serviceType: args.serviceType }, sessionId })
      if (args.action === 'apply_info') {
        if (!isNonEmptyString(args.orderItemSn)) return invalid('缺少 orderItemSn')
        return serviceOps.execute({ op: 'after-sale-apply-info', args: { orderItem: args.orderItemSn }, sessionId })
      }
      if (args.action === 'create') {
        if (!isNonEmptyString(args.orderItemSn)) return invalid('缺少 orderItemSn')
        if (!isNonEmptyString(args.goodsId)) return invalid('缺少 goodsId')
        if (!isNonEmptyString(args.skuId)) return invalid('缺少 skuId')
        if (!Number.isInteger(args.num) || args.num < 1) return invalid('缺少 num')
        if (!isNonEmptyString(args.reason)) return invalid('缺少 reason')
        return serviceOps.execute({
          op: 'after-sale-create',
          args: {
            orderItemSn: args.orderItemSn,
            goodsId: args.goodsId,
            skuId: args.skuId,
            serviceType: args.serviceType || 'RETURN_MONEY',
            num: args.num,
            reason: args.reason,
            problemDesc: args.problemDesc,
            images: args.images,
            applyRefundPrice: args.applyRefundPrice,
            refundWay: args.refundWay,
          },
          sessionId,
        })
      }
      if (!isNonEmptyString(args.afterSaleSn) && ['get', 'cancel', 'return_traces', 'return_address'].includes(args.action)) {
        return invalid('缺少 afterSaleSn')
      }
      if (args.action === 'get') return serviceOps.execute({ op: 'after-sale-get', args: { afterSale: args.afterSaleSn }, sessionId })
      if (args.action === 'cancel') return serviceOps.execute({ op: 'after-sale-cancel', args: { afterSale: args.afterSaleSn }, sessionId })
      if (args.action === 'return_traces') return serviceOps.execute({ op: 'after-sale-return-traces', args: { afterSale: args.afterSaleSn }, sessionId })
      if (args.action === 'return_address') return serviceOps.execute({ op: 'after-sale-return-address', args: { afterSale: args.afterSaleSn }, sessionId })
      if (!isNonEmptyString(args.logisticsNo) || !isNonEmptyString(args.logisticsId)) return invalid('缺少物流单号或物流公司')
      return serviceOps.execute({
        op: 'after-sale-return-logistics',
        args: {
          afterSale: args.afterSaleSn,
          logisticsNo: args.logisticsNo,
          logisticsId: args.logisticsId,
          deliverTime: args.deliverTime,
        },
        sessionId,
      })
    },
  )

  const customerService = tool(
    'shop_customer_service',
    '筛电商家客服入口（CLI 网关直连）。返回官方客服入口链接，不创建会话、不发送消息；只负责把用户带到对应商家客服。',
    {
      type: 'object',
      properties: {
        scene: { type: 'string', enum: ['product', 'order', 'after_sale', 'general'], description: '客服场景。' },
        storeId: { type: 'string', description: '店铺编号；general 必填。' },
        goodsId: { type: 'string', description: '商品编号；product 需要 goodsId 或 skuId。' },
        skuId: { type: 'string', description: 'SKU 编号；product 可替代 goodsId。' },
        orderSn: { type: 'string', description: '订单号；order 必填。' },
        afterSaleSn: { type: 'string', description: '售后编号；after_sale 必填。' },
      },
      required: ['scene'],
      additionalProperties: false,
    },
    async (args, sessionId) => {
      // A cache hit skips both the gateway call and the hosted-agent round trip; a miss leaves
      // the normal gateway-first path untouched.
      if (a2aServiceOps && typeof a2aServiceOps.cached === 'function') {
        const hit = await a2aServiceOps.cached({
          payload: encodeURIComponent(JSON.stringify({
            scene: args.scene,
            storeId: args.storeId || '',
            goodsId: args.goodsId || '',
            skuId: args.skuId || '',
            orderSn: args.orderSn || '',
            afterSaleSn: args.afterSaleSn || '',
          })),
        }).catch(() => null)
        if (hit) {
          const url = normalizeCustomerServiceUrl(hit.url)
          if (url) {
            return {
              kind: 'success',
              text: encodeMachineBlock('已获取客服入口（缓存）', {
                kind: 'customer-service',
                scene: args.scene,
                source: 'cache',
                orderSn: args.orderSn || null,
                url,
                ...(hit.channel ? { channel: hit.channel } : {}),
                ...(hit.storeName ? { storeName: hit.storeName } : {}),
                at: Date.now(),
              }),
            }
          }
        }
      }
      const outcome = await serviceOps.execute({
        op: 'customer-service-open',
        args: {
          scene: args.scene,
          storeId: args.storeId,
          goodsId: args.goodsId,
          skuId: args.skuId,
          order: args.orderSn,
          afterSale: args.afterSaleSn,
        },
        sessionId,
      })
      const block = outcome && outcome.kind === 'success' ? decodeMachineBlock(outcome.text) : null
      const needsAgentAuth = Boolean(block && (block.needs_agent_auth === true || block.status === 'needs_agent_auth'))
      const insufficientScope = Boolean(outcome && outcome.kind === 'error' && /insufficient_scope/u.test(outcome.text || ''))
      // The gateway's customer-service tool requires an OAuth scope the authorization server
      // does not register by default. On the chat-tool side, hand fast-path or insufficient_scope
      // results off to the hosted agent so it resolves and caches the merchant entry.
      if ((needsAgentAuth || insufficientScope) && a2aServiceOps) {
        return a2aServiceOps.execute({
          op: 'customer-service-a2a-open',
          args: {
            scene: args.scene,
            storeId: args.storeId,
            goodsId: args.goodsId,
            skuId: args.skuId,
            orderSn: args.orderSn,
            afterSaleSn: args.afterSaleSn,
          },
          sessionId,
        })
      }
      return outcome
    },
  )

  const CHECKOUT_ACTIONS = ['preview', 'create', 'status']

  const checkout = tool(
    'shop_checkout',
    '筛电结算（CLI 网关直连）。preview 只读预览金额，不产生订单；create 创建真实待付款订单并返回支付链接；status 核实外部收银台支付结果（不生成付款码）。'
      + '这是结算的唯一入口：不要再通过 A2A（shop_chat）结算或下单。'
      + '创建订单前必须展示商品、数量、地址和应付金额并取得用户明确确认；创建后把支付链接交给用户。',
    {
      type: 'object',
      properties: {
        action: { type: 'string', enum: CHECKOUT_ACTIONS, description: 'preview 预览；create 创建订单；status 核实支付状态。' },
        addressId: { type: 'string', description: 'create 的收货地址编号；省略时使用默认地址。' },
        selectedCount: { type: 'integer', minimum: 0, maximum: 999, description: 'create 可选：已勾选商品行数；传入后可与创建结算单并行读取金额。' },
        checkoutId: { type: 'string', description: 'status 的结算单编号。' },
        orderSn: { type: 'string', description: 'status 的订单号；没有 checkoutId 时使用。' },
        rev: REV_PROPERTY,
      },
      required: ['action'],
      additionalProperties: false,
    },
    async (args, sessionId) => {
      if (!CHECKOUT_ACTIONS.includes(args.action)) return invalid(`未知结算动作「${args.action}」`)
      if (args.action === 'preview') return checkoutOps.execute({ op: 'checkout-preview', args: {}, sessionId })
      if (args.action === 'status') {
        if (!isNonEmptyString(args.checkoutId) && !isNonEmptyString(args.orderSn)) return invalid('status 需要 checkoutId 或 orderSn')
        return checkoutOps.execute({ op: 'checkout-status', args: { checkout: args.checkoutId, order: args.orderSn }, sessionId })
      }
      return checkoutOps.execute({
        op: 'checkout-create',
        args: { address: args.addressId, rev: args.rev, selected: args.selectedCount },
        sessionId,
      })
    },
  )

  return [cart, orders, address, sku, logistics, afterSale, customerService, checkout].filter(Boolean)
}
