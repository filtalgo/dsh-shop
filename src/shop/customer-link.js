/**
 * Customer-service entry extraction from gateway tool results.
 *
 * The member gateway publishes buyer links in a few shapes depending on the tool:
 * - `buyer_links.customer_service` as a plain URL string;
 * - `buyer_link_targets.customer_service` with `default_channel` and
 *   `channels.pc_web.url` / `channels.mobile_h5.url`;
 * - `selected_buyer_links` on checkout/order answers.
 *
 * DSH opens customer-service entries in the mobile H5 IM page, so the mobile H5 channel is
 * preferred and PC buyer links are normalized to M-site H5. Nothing here invents a URL: every
 * value must be an absolute https link without embedded credentials or port.
 */

import { normalizeCustomerServiceUrl } from '../env-origin.js'

const RELATIONS = ['customer_service', 'customerService', 'customer-service']
const CONTAINERS = ['buyer_link_targets', 'buyer_links', 'selected_buyer_links']
const DIRECT_KEYS = ['customer_service_url', 'customerServiceUrl']
/** Mobile H5 first: customer-service links are normalized to the M-site IM page. */
const CHANNEL_ORDER = ['mobile_h5', 'pc_web']
const MAX_DEPTH = 5

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null
}

function safeUrl(value) {
  return normalizeCustomerServiceUrl(value)
}

/** Resolve one entry value: a URL string, `{url}`, or a channel map. */
function relationUrl(value) {
  if (typeof value === 'string') return safeUrl(value)
  const target = object(value)
  return target ? channelUrl(target) : ''
}

function channelUrl(target) {
  const channels = object(target.channels)
  if (!channels) return safeUrl(target.url)
  const preferred = typeof target.default_channel === 'string' ? target.default_channel : ''
  const order = CHANNEL_ORDER.includes(preferred)
    ? [...CHANNEL_ORDER]
    : [preferred, ...CHANNEL_ORDER]
  for (const channel of order) {
    if (!channel) continue
    const entry = object(channels[channel])
    const url = safeUrl(entry && entry.url)
    if (url) return url
  }
  return ''
}

function containerUrl(container) {
  if (!container || typeof container !== 'object') return ''
  for (const relation of RELATIONS) {
    const found = relationUrl(container[relation])
    if (found) return found
  }
  return ''
}

/**
 * Best customer-service URL anywhere in one gateway result.
 *
 * Walks nested result/order/item wrappers because the same link slot appears at different
 * depths per tool. Depth is bounded and only object values are visited, so a large product
 * document cannot turn this into an unbounded scan.
 */
export function customerServiceUrlFrom(value, depth = 0) {
  if (value === null || value === undefined || depth > MAX_DEPTH) return ''
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = customerServiceUrlFrom(item, depth + 1)
      if (found) return found
    }
    return ''
  }
  const root = object(value)
  if (!root) return ''
  for (const key of DIRECT_KEYS) {
    const found = safeUrl(root[key])
    if (found) return found
  }
  for (const container of CONTAINERS) {
    const found = containerUrl(root[container])
    if (found) return found
  }
  for (const child of Object.values(root)) {
    if (!child || typeof child !== 'object') continue
    const found = customerServiceUrlFrom(child, depth + 1)
    if (found) return found
  }
  return ''
}
