import { isAuthError } from '../gateway/errors.js'
import { identifier, intInRange } from './args.js'
import {
  authRequiredResult,
  failureResult,
  idempotencyKey,
  recordSample,
  withAuthToken,
} from './common.js'
import { decodeMachineBlock, encodeMachineBlock, machineSummary } from './machine.js'
import { customerServiceUrlFrom } from './customer-link.js'

/**
 * Stamp the machine block with the operation that produced it.
 *
 * Readers (projection, client revalidation) need to tell a mutation — 售后申请/取消/退货运单 —
 * from a plain read, because only mutations invalidate the order list and detail.
 *
 * @param {string} text encoded machine block
 * @param {string} op executed service operation
 * @returns {string} the block, now carrying `op`
 */
function withServiceOp(text, op) {
  const block = decodeMachineBlock(text)
  if (!block) return text
  return encodeMachineBlock(machineSummary(text) || '完成', { ...block, op })
}


const OPS = [
  'logistics-get',
  'after-sale-list',
  'after-sale-get',
  'after-sale-reasons',
  'after-sale-apply-info',
  'after-sale-create',
  'after-sale-cancel',
  'after-sale-return-logistics',
  'after-sale-return-traces',
  'after-sale-return-address',
  'customer-service-open',
]

export function isServiceOp(op) {
  return OPS.includes(op)
}

export function serviceOpNames() {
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

function numberValue(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string' && value.trim()) {
      const parsed = Number(value)
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return null
}

function payload(args) {
  let raw = args
  if (typeof args.payload === 'string' && args.payload) {
    try {
      const decoded = JSON.parse(decodeURIComponent(args.payload))
      if (decoded && typeof decoded === 'object') raw = { ...args, ...decoded }
    } catch {
      /* validation below reports the missing field */
    }
  }
  return raw
}

function rowOf(result, keys) {
  const root = object(result) || {}
  for (const key of keys) if (root[key] && typeof root[key] === 'object') return root[key]
  return root
}

function normalizeAfterSale(value) {
  const row = object(value)
  if (!row) return null
  return {
    ...row,
    afterSaleSn: text(row.after_sale_sn, row.afterSaleSn, row.sn),
    orderSn: text(row.order_sn, row.orderSn),
    serviceType: text(row.service_type, row.serviceType),
    serviceStatus: text(row.service_status, row.serviceStatus, row.status),
    amount: numberValue(row.amount, row.actual_refund_price, row.apply_refund_price),
    items: Array.isArray(row.items) ? row.items : [],
  }
}

function afterSaleList(result) {
  const root = object(result) || {}
  const rows = Array.isArray(root.after_sales)
    ? root.after_sales
    : (Array.isArray(root.items) ? root.items : (Array.isArray(root.list) ? root.list : []))
  const page = object(root.page) || { number: 1, size: 10, hasMore: false }
  return { afterSales: rows.map(normalizeAfterSale).filter(Boolean), page }
}

function context(args, sessionId, step, parts = []) {
  return {
    idempotency_key: idempotencyKey({ sessionId, op: `service:${step}`, parts, rev: args.rev }),
  }
}

function requireText(value, label) {
  const parsed = identifier(value)
  return parsed ? null : `缺少 ${label}`
}

/**
 * @param {{ auth: object, gateway: object, metrics?: object, now?: () => number, timeoutMs?: number }} deps
 */
export function createServiceOps({ auth, gateway, metrics, now = () => Date.now(), timeoutMs = 10_000 }) {
  function record(op, startedAt, result) {
    recordSample({ metrics, now, op, startedAt, result })
  }

  async function authRequired(op) {
    return authRequiredResult({ auth, op, now })
  }

  async function execute({ op, args = {}, sessionId = 'default' }) {
    if (!isServiceOp(op)) return { kind: 'error', text: `未知服务操作「${op}」` }
    const startedAt = now()
    const at = startedAt
    const input = payload(args)
    const orderSn = identifier(input.order) || identifier(input.orderSn) || identifier(input.order_sn)
    const afterSaleSn = identifier(input.afterSale) || identifier(input.afterSaleSn) || identifier(input.after_sale_sn)
    const failures = {
      'logistics-get': requireText(orderSn, '--order'),
      'after-sale-get': requireText(afterSaleSn, '--after-sale'),
      'after-sale-cancel': requireText(afterSaleSn, '--after-sale'),
      'after-sale-return-traces': requireText(afterSaleSn, '--after-sale'),
      'after-sale-return-address': requireText(afterSaleSn, '--after-sale'),
    }
    if (failures[op]) {
      const result = { kind: 'error', text: failures[op] }
      record(op, startedAt, result)
      return result
    }

    try {
      const outcome = await withAuthToken({ auth, now }, async (token) => {
        const call = (name, callArgs) => gateway.callTool(name, callArgs, { accessToken: token, timeoutMs })

        if (op === 'logistics-get') {
          const result = await call('shopping.logistics.get', {
            order_sn: orderSn,
            include_traces: true,
            include_items: true,
          })
          const customerServiceUrl = customerServiceUrlFrom(result)
          return encodeMachineBlock('已读取物流信息', {
            kind: 'logistics',
            orderSn,
            result,
            ...(customerServiceUrl ? { customerServiceUrl } : {}),
            at,
          })
        }
        if (op === 'after-sale-list') {
          const page = intInRange(input.page, 1, 50) || 1
          const result = await call('shopping.after_sale.list', {
            ...(orderSn ? { order_sn: orderSn } : {}),
            ...(identifier(input.status) ? { service_status: identifier(input.status) } : {}),
            ...(identifier(input.serviceType) ? { service_type: identifier(input.serviceType) } : {}),
            page_number: page,
            page_size: 10,
          })
          return encodeMachineBlock('已读取售后列表', {
            kind: 'after-sales',
            orderSn: orderSn || null,
            ...afterSaleList(result),
            at,
          })
        }
        if (op === 'after-sale-get') {
          const result = await call('shopping.after_sale.get', {
            after_sale_sn: afterSaleSn,
            include_logs: true,
            include_store_address: true,
          })
          const customerServiceUrl = customerServiceUrlFrom(result)
          return encodeMachineBlock('已读取售后详情', {
            kind: 'after-sale',
            afterSale: normalizeAfterSale(rowOf(result, ['after_sale'])),
            raw: result,
            ...(customerServiceUrl ? { customerServiceUrl } : {}),
            at,
          })
        }
        if (op === 'after-sale-reasons') {
          const serviceType = identifier(input.serviceType) || 'RETURN_MONEY'
          const result = await call('shopping.after_sale.list_reasons', { service_type: serviceType })
          return encodeMachineBlock('已加载售后原因', {
            kind: 'after-sale-reasons',
            serviceType,
            result,
            at,
          })
        }
        if (op === 'after-sale-apply-info') {
          const orderItemSn = identifier(input.orderItem) || identifier(input.orderItemSn)
          if (!orderItemSn) return { error: '缺少 --order-item' }
          const result = await call('shopping.after_sale.get_apply_info', { order_item_sn: orderItemSn })
          return encodeMachineBlock('已读取售后申请信息', {
            kind: 'after-sale-apply-info',
            result,
            at,
          })
        }
        if (op === 'after-sale-create') {
          const orderItemSn = identifier(input.orderItemSn) || identifier(input.orderItem)
          const goodsId = identifier(input.goodsId)
          const skuId = identifier(input.skuId)
          const serviceType = identifier(input.serviceType) || 'RETURN_MONEY'
          const num = intInRange(input.num, 1, 999)
          const reason = identifier(input.reason)
          if (!orderItemSn || !goodsId || !skuId || !num || !reason) {
            return { error: '创建售后需要 orderItemSn、goodsId、skuId、num、reason' }
          }
          const result = await call('shopping.after_sale.create', {
            order_item_sn: orderItemSn,
            goods_id: goodsId,
            sku_id: skuId,
            service_type: serviceType,
            num,
            reason,
            ...(identifier(input.problemDesc) ? { problem_desc: identifier(input.problemDesc) } : {}),
            ...(identifier(input.images) ? { images: identifier(input.images) } : {}),
            ...(numberValue(input.applyRefundPrice) !== null ? { apply_refund_price: String(numberValue(input.applyRefundPrice)) } : {}),
            ...(identifier(input.refundWay) ? { refund_way: identifier(input.refundWay) } : {}),
            ...(identifier(input.accountType) ? { account_type: identifier(input.accountType) } : {}),
            context: context(args, sessionId, 'after-sale-create', [orderItemSn, serviceType]),
          })
          return encodeMachineBlock('售后申请已提交', {
            kind: 'after-sale',
            afterSale: normalizeAfterSale(rowOf(result, ['after_sale'])),
            raw: result,
            at,
          })
        }
        if (op === 'after-sale-cancel') {
          await call('shopping.after_sale.cancel', {
            after_sale_sn: afterSaleSn,
            confirm: true,
            context: context(args, sessionId, 'after-sale-cancel', [afterSaleSn]),
          })
          return encodeMachineBlock('售后已取消', {
            kind: 'after-sale',
            afterSale: { afterSaleSn, serviceStatus: 'BUYER_CANCEL' },
            at,
          })
        }
        if (op === 'after-sale-return-logistics') {
          const logisticsNo = identifier(input.logisticsNo)
          const logisticsId = identifier(input.logisticsId)
          if (!logisticsNo || !logisticsId) return { error: '缺少 logisticsNo 或 logisticsId' }
          const result = await call('shopping.after_sale.submit_return_logistics', {
            after_sale_sn: afterSaleSn,
            logistics_no: logisticsNo,
            logistics_id: logisticsId,
            ...(identifier(input.deliverTime) ? { deliver_time: identifier(input.deliverTime) } : {}),
            context: context(args, sessionId, 'after-sale-return-logistics', [afterSaleSn, logisticsNo]),
          })
          return encodeMachineBlock('退货运单已提交', {
            kind: 'after-sale',
            afterSale: normalizeAfterSale(rowOf(result, ['after_sale'])),
            raw: result,
            at,
          })
        }
        if (op === 'after-sale-return-traces') {
          const result = await call('shopping.after_sale.get_return_traces', { after_sale_sn: afterSaleSn })
          return encodeMachineBlock('已读取退货物流', {
            kind: 'after-sale-return-traces',
            afterSaleSn,
            result,
            at,
          })
        }
        if (op === 'after-sale-return-address') {
          const result = await call('shopping.after_sale.get_store_return_address', { after_sale_sn: afterSaleSn })
          return encodeMachineBlock('已读取商家退货地址', {
            kind: 'after-sale-return-address',
            afterSaleSn,
            result,
            at,
          })
        }
        if (op === 'customer-service-open') {
          const scene = identifier(input.scene) || 'general'
          const goodsId = identifier(input.goodsId)
          const skuId = identifier(input.skuId)
          // Prefer an entry the gateway already published with a member read. Those answers
          // are covered by the existing member scopes, so no `customer_service:open` grant is
          // needed for order / after-sale / product contexts.
          let linked = ''
          if (orderSn) {
            linked = await call('shopping.order.get', { order_sn: orderSn })
              .then((value) => customerServiceUrlFrom(value))
              .catch(() => '')
          } else if (afterSaleSn) {
            linked = await call('shopping.after_sale.get', { after_sale_sn: afterSaleSn })
              .then((value) => customerServiceUrlFrom(value))
              .catch(() => '')
          } else if (skuId || goodsId) {
            linked = await gateway.callTool('get_product_details', {
              productIds: [skuId || goodsId],
            }, { anonymous: true, timeoutMs })
              .then((value) => customerServiceUrlFrom(value))
              .catch(() => '')
          }
          if (linked) {
            return encodeMachineBlock('已获取客服入口', {
              kind: 'customer-service',
              scene,
              source: 'member-link',
              orderSn: orderSn || null,
              url: linked,
              at,
            })
          }
          // Fall back to the platform customer-service tool. It needs `customer_service:open`
          // and may answer insufficient_scope; the command/tool layers then use the hosted
          // agent's independent channel.
          const result = await call('shopping.customer_service.open', {
            scene,
            ...(identifier(input.storeId) ? { store_id: identifier(input.storeId) } : {}),
            ...(goodsId ? { goods_id: goodsId } : {}),
            ...(skuId ? { sku_id: skuId } : {}),
            ...(orderSn ? { order_sn: orderSn } : {}),
            ...(afterSaleSn ? { after_sale_sn: afterSaleSn } : {}),
          })
          const url = customerServiceUrlFrom(result)
          return encodeMachineBlock(url ? '已获取客服入口' : '客服入口暂不可用', {
            kind: 'customer-service',
            scene,
            source: 'gateway',
            orderSn: orderSn || null,
            url,
            result,
            warning: !url,
            at,
          })
        }
        return { error: '未实现的服务操作' }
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
      const result = { kind: 'success', text: withServiceOp(outcome.value, op) }
      record(op, startedAt, result)
      return result
    } catch (error) {
      if (isAuthError(error) && error.code === 'AUTH_REQUIRED') {
        const pending = await authRequired(op)
        record(op, startedAt, pending)
        return pending
      }
      const failed = failureResult(error)
      record(op, startedAt, failed)
      return failed
    }
  }

  return { execute, ops: OPS }
}
