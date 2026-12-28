/**
 * Small JSON cache for resolved customer-service entries.
 *
 * A customer-service entry costs an A2A round trip (hosted agent ~4–5s), so a resolved URL is
 * kept for 24h and reused on the next click / prefetch. The cache lives in its own file so a
 * failed write can never corrupt the conversation → Control session mapping in `state.json`.
 */

const DAY_MS = 24 * 60 * 60 * 1000

function trimId(value) {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value).trim()
  return ''
}

/**
 * Stable cache keys for one customer-service target.
 *
 * Returns an ordered list of keys from most specific to aliases so callers can look up and
 * populate shared entries across goods/SKU or after-sale/order contexts. Empty identities
 * always produce `[]`.
 */
export function customerServiceCacheKeys(input = {}) {
  const source = input && typeof input === 'object' ? input : {}
  const scene = trimId(source.scene) || 'general'
  const orderSn = trimId(source.orderSn)
  const afterSaleSn = trimId(source.afterSaleSn)
  const goodsId = trimId(source.goodsId)
  const skuId = trimId(source.skuId)
  const storeId = trimId(source.storeId)

  if (scene === 'order') return orderSn ? [`order|${orderSn}`] : []
  if (scene === 'after_sale') {
    if (afterSaleSn) {
      return [`after_sale|${afterSaleSn}`, ...(orderSn ? [`order|${orderSn}`] : [])]
    }
    return orderSn ? [`after_sale|${orderSn}`, `order|${orderSn}`] : []
  }
  if (scene === 'product') {
    if (goodsId && skuId) {
      return [
        `product|${goodsId}|${skuId}`,
        `product|${goodsId}`,
        ...(skuId !== goodsId ? [`product|${skuId}`] : []),
      ]
    }
    if (goodsId) return [`product|${goodsId}`]
    if (skuId) return [`product|${skuId}`]
    return []
  }
  return storeId ? [`general|${storeId}`] : []
}

/** Build a concise Chinese prompt for handing customer-service lookup off to the chat agent. */
export function buildCustomerServicePrompt(input = {}) {
  const source = input && typeof input === 'object' ? input : {}
  const title = trimId(source.title)
  const orderSn = trimId(source.orderSn)
  const afterSaleSn = trimId(source.afterSaleSn)
  const storeName = trimId(source.storeName)

  if (title && orderSn) return `帮我联系「${title}」（订单号 ${orderSn}）的商家客服`
  if (title) return `帮我联系「${title}」的商家客服`
  if (orderSn) return `帮我联系「${orderSn}」的商家客服`
  if (afterSaleSn) return `帮我联系「${afterSaleSn}」的商家客服`
  if (storeName) return `帮我联系「${storeName}」的商家客服`
  return '帮我联系商家客服'
}

export function createServiceCache({
  store,
  now = () => Date.now(),
  ttlMs = DAY_MS,
  maxEntries = 200,
} = {}) {
  if (!store) throw new Error('缺少服务缓存存储')

  let chain = Promise.resolve()

  async function read() {
    const value = await store.read()
    return value && typeof value === 'object' && value.entries && typeof value.entries === 'object'
      ? value
      : { entries: {} }
  }

  /** Read one cached entry, or null when missing/expired. */
  async function get(key) {
    if (typeof key !== 'string' || !key) return null
    await chain.catch(() => null)
    const data = await read()
    const entry = data.entries[key]
    if (!entry || typeof entry.url !== 'string' || !entry.url) return null
    if (!Number.isFinite(entry.at) || now() - entry.at > ttlMs) return null
    return {
      url: entry.url,
      channel: typeof entry.channel === 'string' ? entry.channel : '',
      storeName: typeof entry.storeName === 'string' ? entry.storeName : '',
      at: entry.at,
    }
  }

  /** Store one resolved entry; writes are serialized to keep the file consistent. */
  function put(key, entry) {
    if (typeof key !== 'string' || !key || !entry || typeof entry.url !== 'string' || !entry.url) {
      return Promise.resolve()
    }
    chain = chain.then(async () => {
      const data = await read()
      const entries = { ...data.entries }
      entries[key] = {
        url: entry.url,
        channel: entry.channel || '',
        storeName: entry.storeName || '',
        at: now(),
      }
      const keys = Object.keys(entries)
      if (keys.length > maxEntries) {
        keys
          .sort((left, right) => (entries[left].at || 0) - (entries[right].at || 0))
          .slice(0, keys.length - maxEntries)
          .forEach((keyToDrop) => { delete entries[keyToDrop] })
      }
      await store.write({ entries })
    }).catch(() => null)
    return chain
  }

  return { get, put, file: store.file }
}
