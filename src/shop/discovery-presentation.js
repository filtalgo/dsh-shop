/**
 * Deterministic presentation for a product-recommendation turn.
 *
 * The hosted agent still returns the facts, but its prose differs turn to turn. The plugin
 * turns those facts into the stable chat-body layout the product team specified:
 * conclusion first, then one block per product with match/stock facts, comparison and links.
 *
 * Only data already present is rendered. A missing field is omitted rather than invented.
 */

const MAX_BODY_PRODUCTS = 3
const MAX_REASON_FALLBACK = 180

/** `4.6/5` → `92%`; an already-percent value within 0–100 is kept. */
export function scoreToPercent(score) {
  if (score === null || score === undefined || score === '') return null
  const raw = typeof score === 'number' ? score : Number.parseFloat(String(score).replace(/[^0-9.]/gu, ''))
  if (!Number.isFinite(raw) || raw <= 0) return null
  if (raw <= 5) return Math.round((raw / 5) * 100)
  if (raw <= 100) return Math.round(raw)
  return null
}

/** Split the agent answer into its numbered product sections (`### 1. title`). */
function sectionsOf(answer) {
  const sections = []
  let current = null
  for (const line of String(answer || '').split(/\r?\n/u)) {
    const heading = line.match(/^###\s*(\d+)[.、]\s*(.+?)\s*$/u)
    if (heading) {
      current = { index: Number(heading[1]), title: heading[2].replace(/\*\*/gu, '').trim(), lines: [] }
      sections.push(current)
      continue
    }
    if (current) current.lines.push(line)
  }
  return sections
}

function cleanLine(line) {
  return String(line || '').replace(/\*\*/gu, '').replace(/^[-*]\s*/u, '').replace(/\\([.])/gu, '$1').trim()
}

function splitReasonAndCaveat(value) {
  const text = String(value || '').trim()
  if (!text) return { reason: '', caveat: '' }
  const matched = text.match(/^(.*?)(?:[；;]\s*)?注意\s*[：:]\s*(.+)$/u)
  if (!matched) return { reason: text, caveat: '' }
  return { reason: matched[1].trim(), caveat: matched[2].trim() }
}

function fieldsOf(section) {
  const fields = { reason: '', caveat: '', analysis: '', price: '', spec: '', comparison: '' }
  for (const line of section.lines) {
    const clean = cleanLine(line)
    const matched = clean.match(/^(推荐理由|商品分析|价格|规格|比价信息)\s*[：:]\s*(.*)$/u)
    if (!matched) continue
    const key = matched[1]
    const value = matched[2].trim()
    if (!value) continue
    if (key === '推荐理由') {
      const split = splitReasonAndCaveat(value)
      fields.reason = split.reason
      fields.caveat = split.caveat
    } else if (key === '商品分析') fields.analysis = value
    else if (key === '价格') fields.price = value
    else if (key === '规格') fields.spec = value
    else if (key === '比价信息') fields.comparison = value
  }
  return fields
}

function sameProduct(product, section) {
  if (Number.isInteger(product.rank) && product.rank === section.index) return true
  const title = String(product.title || '')
  const sectionTitle = String(section.title || '')
  if (!title || !sectionTitle) return false
  return sectionTitle.includes(title) || title.includes(sectionTitle)
}

/**
 * Attach the reason/caveat published in the answer prose to the structured product card.
 * Structured `recommendation_reason` wins; the prose section is the fallback used by the
 * currently deployed Shopping build, which leaves that field empty.
 */
export function enrichProducts(products, answer) {
  const sections = sectionsOf(answer).map((section) => ({ ...section, fields: fieldsOf(section) }))
  return (Array.isArray(products) ? products : []).map((product) => {
    if (!product || typeof product !== 'object') return product
    const section = sections.find((candidate) => sameProduct(product, candidate))
    const fields = section ? section.fields : {}
    const reason = String(product.reason || '').trim().replace(/\\([.])/gu, '$1') || fields.reason || fields.analysis || ''
    const caveat = String(product.caveat || '').trim() || fields.caveat || ''
    const overview = String(product.overview || '').trim()
    return {
      ...product,
      reason: reason || (overview ? overview.slice(0, MAX_REASON_FALLBACK) : ''),
      caveat,
      matchPercent:
        typeof product.matchPercent === 'number' && Number.isFinite(product.matchPercent)
          ? product.matchPercent
          : scoreToPercent(product.score),
    }
  })
}

function formatPrice(value) {
  const text = String(value || '').trim()
  return text || ''
}

function shortTitle(title) {
  const value = String(title || '').trim()
  return value.length > 20 ? `${value.slice(0, 20)}…` : value
}

function dateShort(value) {
  const text = String(value || '').trim()
  const parsed = Date.parse(text)
  if (Number.isFinite(parsed)) {
    const date = new Date(parsed)
    return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  }
  const matched = text.match(/(\d{1,2})月(\d{1,2})/u)
  return matched ? `${matched[1].padStart(2, '0')}-${matched[2].padStart(2, '0')}` : ''
}

function unitPrice(product) {
  const price = Number.parseFloat(String(product.price || '').replace(/[^0-9.]/gu, ''))
  const spec = `${product.spec || ''} ${product.title || ''} ${product.overview || ''}`
  const matched = spec.match(/(\d+(?:\.\d+)?)\s*(kg|千克|g|克)/u)
  if (!Number.isFinite(price) || price <= 0 || !matched) return ''
  const amount = Number(matched[1]) * (matched[2] === 'kg' || matched[2] === '千克' ? 1000 : 1)
  if (!Number.isFinite(amount) || amount <= 0) return ''
  return `¥${((price / amount) * 100).toFixed(2)}/100g`
}

function comparisonLine(product) {
  const advantage = product.advantage
  if (!advantage || (!advantage.platform && !advantage.comparison && !advantage.saving)) return ''
  const comparison = formatPrice(advantage.comparison)
  const saving = formatPrice(advantage.saving)
  const percent = advantage.saving && advantage.comparison
    ? (() => {
        const save = Number.parseFloat(String(advantage.saving).replace(/[^0-9.]/gu, ''))
        const reference = Number.parseFloat(String(advantage.comparison).replace(/[^0-9.]/gu, ''))
        return Number.isFinite(save) && Number.isFinite(reference) && reference > save
          ? `${((save / reference) * 100).toFixed(1)}%`
          : ''
      })()
    : ''
  const pieces = []
  if (comparison) pieces.push(`${advantage.platform} ${comparison}`)
  else pieces.push(advantage.platform)
  const savingBits = []
  if (saving) savingBits.push(`省 ${saving}`)
  if (percent) savingBits.push(percent)
  if (savingBits.length) pieces.push(`（${savingBits.join(' ')}）`)
  const date = dateShort(advantage.comparedAt)
  const tail = []
  if (date) tail.push(`${date} 采集`)
  if (advantage.sourceUrl) tail.push(`[来源](${advantage.sourceUrl})`)
  return `**比价（${date || '近期'}）**：${pieces.join('')}${tail.length ? ` ${tail.join(' · ')}` : ''}`
}

function productBlock(product, index) {
  const title = String(product.title || `商品 ${index + 1}`)
  const spec = String(product.spec || '').trim()
  const specText = spec && spec !== '默认' && !title.includes(`（${spec}）`) ? `（${spec}）` : ''
  const price = formatPrice(product.price)
  const origin = formatPrice(product.originalPrice)
  const lines = []
  lines.push(`**${index + 1}. ${title}${specText}${price ? ` · ${price}` : ''}${origin ? ` ~~${origin}~~` : ''}**`)
  if (product.thumbnail) lines.push('', `![${title.replace(/[[\]]/gu, '')}](${product.thumbnail})`, '')
  const match = product.matchPercent ? `**匹配 ${product.matchPercent}%**` : '**匹配度待确认**'
  const reason = String(product.reason || '').trim()
  const caveat = String(product.caveat || '').trim()
  lines.push(`- ${match}${reason ? `：${reason}` : ''}${caveat ? `；**注意**：${caveat}` : ''}`)
  const comparison = comparisonLine(product)
  if (comparison) lines.push(`- ${comparison}`)
  const stock = String(product.availability || '库存待确认')
  const unit = unitPrice(product)
  const stockLine = `- **${stock}**${unit ? `（折合 ${unit}）` : ''}`
  const link = product.url ? ` ｜ 商品页：[打开商品](${product.url})` : ''
  lines.push(`${stockLine}${link}`)
  return lines.join('\n')
}

/**
 * The complete chat body for a recommendation turn.
 * Returns '' when there is nothing safe to render.
 */
export function buildRecommendationBody(products, answer) {
  const enriched = enrichProducts(products, answer).filter((product) => product && product.title)
  if (!enriched.length) return ''
  const top = enriched.slice(0, MAX_BODY_PRODUCTS)
  const conclusion = top.map((product, index) => {
    const percent = product.matchPercent ? `（匹配 ${product.matchPercent}%）` : ''
    return `${index === 0 ? '优先' : '其次'} ${index + 1} 号${shortTitle(product.title)}${percent}`
  }).join('；')
  const blocks = top.map((product, index) => productBlock(product, index)).join('\n\n')
  return `先给结论：${conclusion}。（按匹配度客观排序 · 无竞价）\n\n${blocks}`
}
