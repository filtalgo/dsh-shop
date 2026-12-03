import { cleanText, normalizeCartValue } from '../control/normalize.js'

/** Plain-object guard: tool payloads are JSON, so arrays and null never qualify. */
function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null
}

/** Only absolute https images without credentials are rendered. */
function thumbnail(value) {
  if (typeof value !== 'string' || !value || value.length > 2048) return ''
  if (/[\u0000-\u0020\u007f]/u.test(value)) return ''
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password ? value : ''
  } catch {
    return ''
  }
}

/**
 * Translate one gateway cart payload into the `filtalgo.commerce.cart` document shape.
 *
 * The gateway answer keeps the mall's own field names (`LineItems`, `Raw.skuList`); the
 * rest of the plugin already speaks the document shape, so the translation happens once,
 * here, and both readers stay identical.
 *
 * @param {unknown} result unwrapped `shopping.cart.*` tool result
 * @returns {Record<string, unknown> | null} document-shaped value, or null when unusable
 */
export function cartValueFromToolResult(result) {
  const root = object(result)
  const cart = object(root && root.cart)
  if (!cart) return null
  if (cart.LineItems !== null && cart.LineItems !== undefined && !Array.isArray(cart.LineItems)) return null
  const raw = object(cart.Raw)
  const rawItems = raw && Array.isArray(raw.skuList) ? raw.skuList.map(object).filter(Boolean) : []
  const lines = Array.isArray(cart.LineItems) ? cart.LineItems : []
  const items = []
  for (const value of lines) {
    const line = object(value)
    if (!line || typeof line.SKUId !== 'string' || !line.SKUId) continue
    if (!Number.isSafeInteger(line.Quantity) || line.Quantity < 0) continue
    if (typeof line.Checked !== 'boolean') continue
    const match = rawItems.find((candidate) => {
      const sku = object(candidate.goodsSku)
      const direct = typeof candidate.skuId === 'string' ? candidate.skuId : ''
      const nested = typeof sku?.id === 'string' ? sku.id : ''
      return (direct === line.SKUId || nested === line.SKUId)
        && (!direct || direct === line.SKUId)
        && (!nested || nested === line.SKUId)
    })
    const sku = match ? object(match.goodsSku) : null
    const image = thumbnail(sku && sku.thumbnail)
    const price = sku && typeof sku.price === 'number' && Number.isFinite(sku.price) && sku.price > 0 ? sku.price : null
    items.push({
      sku_id: line.SKUId,
      quantity: line.Quantity,
      checked: line.Checked,
      ...(sku && typeof sku.goodsId === 'string' && sku.goodsId ? { goods_id: sku.goodsId } : {}),
      ...(sku && typeof sku.goodsName === 'string' && sku.goodsName ? { title: sku.goodsName } : {}),
      ...(image ? { thumbnail: image } : {}),
      ...(price === null ? {} : { price }),
    })
  }
  // A non-empty line list with nothing renderable is not an empty cart; callers must refresh.
  if (lines.length > 0 && items.length === 0) return null
  const links = object(root && root.buyer_links)
  const cartUrl = links && typeof links.cart === 'string' ? cleanText(links.cart) : ''
  return {
    status: 'current',
    ...(cartUrl ? { cart_url: cartUrl } : {}),
    items,
  }
}

/**
 * Full cart view for the client, or null when the payload carries no usable cart.
 *
 * @param {unknown} result unwrapped tool result
 */
export function cartFromToolResult(result) {
  const value = cartValueFromToolResult(result)
  return value ? normalizeCartValue(value) : null
}
