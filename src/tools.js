import { isControlError } from './control/errors.js'
import { isAuthError } from './gateway/errors.js'
import { normalizeCustomerServiceUrl } from './env-origin.js'
import { encodeMachineBlock } from './shop/machine.js'
import { serialize } from './shop/queue.js'
import { customerServiceCacheKeys } from './shop/service-cache.js'
import { SHOP_CARDS_MARKER } from './projection.js'
import { buildRecommendationBody, enrichProducts } from './shop/discovery-presentation.js'

const MAX_PRODUCTS = 8
const MAX_ANSWER_CHARS = 1_200
const MAX_TEXT_FIELD = 300

function clip(value, limit) {
  if (typeof value !== 'string') return ''
  return value.length > limit ? `${value.slice(0, limit)}…` : value
}

/**
 * The hosted agent's reply is Markdown that already embeds every product image. The cards
 * render those products, so the image syntax is dropped before the text travels to the
 * model inside the tool result. The trailing `参考资料` section is preserved without truncation
 * so source URLs are never lost.
 */
function cleanAnswer(text) {
  if (typeof text !== 'string') return ''
  const stripped = text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (stripped.length <= MAX_ANSWER_CHARS) return stripped
  const refMatch = /(?:^|\n)(#{0,4}\s*参考资料[\s\S]*)$/u.exec(stripped)
  if (!refMatch) return stripped.slice(0, MAX_ANSWER_CHARS)
  const refSection = refMatch[1].trim()
  const body = stripped.slice(0, refMatch.index).trimEnd()
  const bodyBudget = Math.max(0, MAX_ANSWER_CHARS - refSection.length - 2)
  if (body.length <= bodyBudget) return `${body}\n\n${refSection}`.trim()
  const clippedBody = bodyBudget > 0 ? `${body.slice(0, bodyBudget).trimEnd()}…` : ''
  return clippedBody ? `${clippedBody}\n\n${refSection}` : refSection
}

function safeHttpsLink(value) {
  if (typeof value !== 'string' || !value || value.length > 2048 || /[\u0000-\u0020\u007f]/.test(value)) return ''
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : ''
  } catch {
    return ''
  }
}

function titleBigrams(value) {
  const clean = String(value || '').replace(/[^\p{L}\p{N}]/gu, '')
  const out = new Set()
  for (let i = 0; i < clean.length - 1; i += 1) out.add(clean.slice(i, i + 2))
  return out
}

function titlesMatch(a, b) {
  const x = titleBigrams(a)
  const y = titleBigrams(b)
  const few = Math.min(x.size, y.size)
  if (few === 0) return false
  let overlap = 0
  for (const key of x) if (y.has(key)) overlap += 1
  return overlap / few >= 0.5
}

/** Extract `[n] [title](https://...)` reference links from the un-truncated raw answer. */
export function extractAnswerReferenceLinks(answer) {
  const links = new Map()
  if (typeof answer !== 'string' || !answer) return links
  const pattern = /^\s*\[(\d{1,2})\]\s*\[([^\]\n]+)\]\((https:\/\/[^\s)]+)\)/gm
  for (const match of answer.matchAll(pattern)) {
    const url = safeHttpsLink(match[3])
    if (url) links.set(Number(match[1]), { title: match[2].trim(), url })
  }
  return links
}

/** Backfill missing `analysisCard.citations[].url` using the un-truncated raw answer's link table. */
export function backfillAnalysisCitations(analysisCard, rawAnswer) {
  if (!analysisCard || typeof analysisCard !== 'object') return analysisCard || null
  const citations = Array.isArray(analysisCard.citations) ? analysisCard.citations : null
  if (!citations || !citations.length) return analysisCard
  const links = extractAnswerReferenceLinks(rawAnswer)
  if (!links.size) return analysisCard
  const nextCitations = citations.map((citation) => {
    if (!citation || typeof citation !== 'object' || citation.url) return citation
    const candidate = links.get(Number(citation.index))
    if (!candidate || !titlesMatch(candidate.title, citation.title)) return citation
    return { ...citation, url: candidate.url }
  })
  return { ...analysisCard, citations: nextCitations }
}

function conversationKeyOf(exec) {
  const session = exec && (exec.session || (exec.agent && exec.agent.session))
  const identifier = session && (session.id || session.sessionId)
  if (typeof identifier === 'string' && identifier) return identifier
  if (exec && typeof exec.sessionId === 'string' && exec.sessionId) return exec.sessionId
  return 'default'
}

function clipProducts(products) {
  if (!Array.isArray(products)) return []
  return products.slice(0, MAX_PRODUCTS).map((product) => ({
    ...product,
    overview: clip(product.overview, MAX_TEXT_FIELD),
    reason: clip(product.reason, MAX_TEXT_FIELD),
    caveat: clip(product.caveat, MAX_TEXT_FIELD),
  }))
}

function render(message, cards) {
  return `${message}\n\n${SHOP_CARDS_MARKER}\n${JSON.stringify(cards)}`
}

/** Append a commerce machine block so the client can render an action card. */
function withAction(message, block) {
  return encodeMachineBlock(message, block)
}

const COMPARE_RE = /对比|比较|区别|差别|差异|哪个更|哪个好|vs\.?/iu
const DETAIL_RE = /详细(说|讲|介绍|说明|展开|点)|(说|讲|介绍)得?详细|细说|展开(讲|说)|介绍这款|说说这款|这款怎么样|值不值得|值得买吗|单品资料|详情|第[一二三四五六七八九十0-9]+(?:个|款|件)/u

/**
 * How the sidebar should present one discovery result.
 *
 * The three shapes the product asks for: a list of recommendations, one product opened in
 * detail, or a two-product comparison. The user's wording wins over the product count, because
 * "对比这两款" legitimately returns two products while "推荐两款" returns two as a list.
 */
function discoveryMode(text, products, result) {
  const value = typeof text === 'string' ? text : ''
  if (result && result.compareCard) return 'compare'
  if (result && result.detailCard) return 'detail'
  if (COMPARE_RE.test(value)) return 'compare'
  if (DETAIL_RE.test(value)) return 'detail'
  return Array.isArray(products) && products.length === 1 ? 'detail' : 'recommend'
}

/**
 * Model-facing style hint. The sidebar already carries the full data, so the prose answer only
 * has to distill it: a short summary/analysis for one product, a table plus a short takeaway
 * for a comparison.
 */
function modeHint(mode) {
  if (mode === 'detail') {
    return '\n\n（右侧已打开该商品的详情页：请在回答里用不超过半页的篇幅做精华摘要与分析——卖点、适合谁、注意点；参数、规格、吃法这类信息详情页已有，不要逐项复述。）'
  }
  if (mode === 'compare') {
    return '\n\n（右侧推荐列表保持不变：请用表格对比两款的差异，并给出半页以内的总结；完整参数不必重复列出。）'
  }
  // A list result is what a broad first-turn request lands on. The product asks for the
  // recommend-first order: show up to three picks, then narrow with one question — never open
  // with a preference interview.
  if (mode === 'recommend') {
    return '\n\n（右侧推荐列表已同步：回答时请先给出最多 3 款推荐（紧凑列表或表格，带上规格与价格），再用一句话收窄需求；'
      + '不要在推荐前先追问功效、肤质、预算，也不要一次抛出多个问题；用户明确要求先筛选时除外。）'
  }
  return ''
}

/**
 * The model-facing tool result.
 *
 * A recommendation turn already knows exactly what the chat body should look like, so the
 * plugin hands the model that body verbatim instead of re-deriving a free-form prose answer.
 */
function chatMessage(result, cards) {
  if (cards && cards.mode === 'recommend' && cards.body) {
    return `${cards.body}\n\n（以上是最终回答正文，请原样输出，不要改写；正文商品图必须保留，每张图单独一段、前后空行，图片和文字不要挤在同一行；不要省略图片；不要提“模板”或工具。）`
  }
  return describe(result) + modeHint(cards && cards.mode)
}

/**
 * A detail question may arrive as "第二个/这款" while the agent still returns the whole list.
 * The answer names the product it explains, so that title picks which one the sidebar opens.
 */
function detailFirst(products, answer) {
  if (products.length < 2) return products
  const text = typeof answer === 'string' ? answer : ''
  const hit = products.find((product) => typeof product.title === 'string' && product.title && text.includes(product.title))
  return hit ? [hit, ...products.filter((product) => product !== hit)] : products
}

function compactOrdersCard(ordersCard) {
  if (!ordersCard || typeof ordersCard !== 'object') return null
  const list = Array.isArray(ordersCard.orders) ? ordersCard.orders : []
  return {
    ...ordersCard,
    orders: list.slice(0, 3),
    totalCount: Number.isInteger(ordersCard.totalCount) && ordersCard.totalCount >= list.length
      ? ordersCard.totalCount
      : list.length,
  }
}

function cardsFrom(result, text) {
  const products = clipProducts(enrichProducts(result.products, result.answer))
  const mode = discoveryMode(text, products, result)
  const ordered = mode === 'detail' ? detailFirst(products, result.answer) : products
  const body = mode === 'recommend' ? buildRecommendationBody(ordered, result.answer) : ''
  const analysisCard = backfillAnalysisCitations(result.analysisCard || null, result.answer)
  return {
    status: result.status,
    mode,
    answer: cleanAnswer(result.answer),
    body,
    products: ordered,
    detailCard: result.detailCard || null,
    compareCard: result.compareCard || null,
    analysisCard,
    ordersCard: compactOrdersCard(result.ordersCard),
    authorization: result.authorization
      ? { url: result.authorization.url, expiresAt: result.authorization.expiresAt }
      : null,
    error: null,
  }
}

function emptyCards(status) {
  return {
    status,
    answer: '',
    products: [],
    authorization: null,
    error: null,
  }
}

function describe(result) {
  if (result.status === 'waiting') {
    return result.authorization
      ? `需要在浏览器完成筛电授权：${result.authorization.url}\n完成授权后调用 shop_authorize 继续。`
      : '筛电要求先完成授权，但没有返回可用的授权链接。'
  }
  if (result.status === 'cancelled') return '筛电已取消这条请求。'
  if (result.status === 'failed') return '筛电没有完成这条请求，可以换一种说法重试。'
  const counts = []
  if (result.products && result.products.length) counts.push(`${result.products.length} 件商品`)
  return counts.length ? `筛电已返回结果：${counts.join('，')}。` : '筛电已返回结果。'
}

function failure(error) {
  const code = isControlError(error) ? error.code : 'UNKNOWN'
  const message = error instanceof Error ? error.message : String(error)
  const retryable = isControlError(error) ? Boolean(error.retryable) : false
  const cards = {
    status: 'failed',
    answer: '',
    products: [],
    authorization: null,
    error: { code, message, retryable },
  }
  const hint =
    code === 'PENDING_INPUT'
      ? '\n筛电还在处理，调用 shop_resume 继续查结果，不要重新提交同一条请求。'
      : ''
  return {
    ok: false,
    status: 'failed',
    error: { code, message, retryable },
    message: render(`筛电请求失败：${message}${hint}`, cards),
  }
}

/** Map one auth error thrown by poll() to a tool-readable status. */
function authFailureStatus(error) {
  if (!isAuthError(error)) return null
  const map = {
    AUTH_PENDING: 'pending',
    AUTH_EXPIRED: 'expired',
    AUTH_DENIED: 'denied',
    AUTH_REQUIRED: 'required',
    AUTH_UNAVAILABLE: 'unavailable',
    AUTH_CLIENT_REJECTED: 'failed',
    AUTH_BAD_RESPONSE: 'failed',
    AUTH_STORAGE_FAILED: 'failed',
  }
  return map[error.code] || 'failed'
}

const AUTHORIZE_MESSAGES = {
  pending: '授权还没有完成，请先在浏览器打开授权链接，完成后再次调用 shop_authorize。',
  expired: '授权已过期，请重新发起购物请求获取新链接。',
  denied: '授权被拒绝，请重新发起购物请求。',
  revoked: '授权已被撤销，请重新发起购物请求。',
  cancelled: '授权已取消，请重新发起购物请求。',
  failed: '授权状态无法确认，请稍后重试。',
  none: '当前没有待完成的授权。',
  required: '还没有可用的会员授权。下一次交易操作会给出授权链接。',
}

/**
 * A discovery tool must not be a back door into the domains the CLI tools own.
 *
 * Logistics / after-sales / coupons are not wrapped by CLI tools yet, so those requests
 * still fall through to the hosted agent until the CLI surface grows.
 */
const TRANSACTION_INTENT = /(加购|购物车|下单|结算|支付|付款|订单|收货地址)/u

function isTransactionRequest(text) {
  return typeof text === 'string' && TRANSACTION_INTENT.test(text)
}

/** Complete the member device authorization started by the CLI path. */
async function completeMemberAuthorization(memberAuth) {
  if (!memberAuth) return null
  const state = await memberAuth.state()
  // Only a live device code belongs to this tool. Without one there is nothing to poll;
  // the caller then checks the A2A delegation path instead of reporting a false success.
  if (!state.pending) return null
  try {
    const polled = await memberAuth.poll()
    if (polled.status === 'authorized') return { status: 'authorized', target: 'cli' }
    return {
      status: 'pending',
      url: polled.pending.verificationUrl,
      userCode: polled.pending.userCode,
      expiresAt: polled.pending.expiresAt,
    }
  } catch (error) {
    const status = authFailureStatus(error)
    if (status) return { status }
    throw error
  }
}

export function createShopTools({ client, memberAuth, serviceCache = null }) {
  async function cacheCustomerServiceFromResult(result) {
    if (!serviceCache) return
    const cs = result && result.customerService && typeof result.customerService === 'object'
      ? result.customerService
      : null
    if (!cs || typeof cs.url !== 'string' || !cs.url.trim()) return
    const url = normalizeCustomerServiceUrl(cs.url)
    if (!url) return
    const scene = (typeof cs.scene === 'string' && cs.scene.trim())
      || (cs.afterSaleSn ? 'after_sale' : (cs.orderSn ? 'order' : ((cs.goodsId || cs.skuId) ? 'product' : 'general')))
    const keys = customerServiceCacheKeys({
      scene,
      orderSn: cs.orderSn,
      afterSaleSn: cs.afterSaleSn,
      goodsId: cs.goodsId,
      skuId: cs.skuId,
      storeId: cs.storeId,
    })
    if (!keys.length) return
    const storeName = typeof cs.storeName === 'string' ? cs.storeName.trim() : ''
    for (const key of keys) {
      await serviceCache.put(key, {
        url,
        channel: 'mobile_h5',
        ...(storeName ? { storeName } : {}),
      }).catch(() => null)
    }
  }
  const shopChat = {
    name: 'shop_chat',
    description:
      '筛电商品发现与知识问答入口：商品搜索、推荐、比较、成分/资料查询、单品问答和多轮选品。'
      + '只处理「买什么、哪个好、成分/资料是什么」这类发现类问题。'
      + '**只要用户在问具体商品，就必须先调用本工具取实时数据**：包括「推荐几款/帮我挑/比较这几款/这个成分怎么样」，'
      + '即使上一轮已经推荐过同类商品、或你觉得凭常识就能回答，也不能直接给商品清单、价格或链接——'
      + '没有调用本工具就不要输出具体商品。工具会返回商品卡数据，侧栏据此展示。'
      + '**首轮宽泛选品直接传用户原话调用**（例如「我想看看面膜」「随便看看洗面奶」）：不要先追问功效、肤质、预算，'
      + '也不要自行补充筛选条件；工具会返回该品类的现货候选，回答时先给最多 3 款推荐再见缝插针收窄需求。'
      + '不要用它处理购物车、订单、地址、结算、售后、支付等交易或账户操作——这些分别用 '
      + 'shop_cart / shop_orders / shop_address / shop_checkout / shop_authorize。',
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: '用户关于筛电商品发现/比较/成分/资料问题的原话或等价中文请求，例如「推荐100元以内的保湿面膜」「这两款成分有什么区别」。宽泛品类（如「我想看看面膜」）直接传原话，不要自行添加筛选条件。',
        },
      },
      required: ['text'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      if (isTransactionRequest(args.text)) {
        return {
          ok: false,
          status: 'wrong_channel',
          message:
            '这类操作不属于商品发现，请改用交易工具：购物车用 shop_cart，订单用 shop_orders，'
            + '地址用 shop_address，结算用 shop_checkout。不要在 shop_chat 里处理交易或账户操作。',
        }
      }
      const conversationKey = conversationKeyOf(exec)
      // A service authorization no longer occupies the conversation: the Control client
      // releases its probe as soon as the device challenge is recorded. If an older build or a
      // failed interrupt left one behind, release it once here before answering with waiting.
      const stateOf = () => (typeof client.serviceAuthorizationState === 'function'
        ? client.serviceAuthorizationState(conversationKey).catch(() => null)
        : Promise.resolve(null))
      let authState = await stateOf()
      if (authState && authState.stalePending && typeof client.abandonServiceAuthorization === 'function') {
        await client.abandonServiceAuthorization(conversationKey).catch(() => null)
        authState = await stateOf()
      }
      if (authState && authState.blocking && typeof client.releaseServiceAuthorizationProbe === 'function') {
        await client.releaseServiceAuthorizationProbe(conversationKey).catch(() => null)
        authState = await stateOf()
      }
      if (authState && authState.blocking) {
        const pending = authState.pending || null
        const cards = {
          status: 'waiting',
          answer: '当前对话还有一笔请求没结束，稍后再问一次。',
          products: [],
          authorization: pending ? { url: pending.url, expiresAt: pending.expiresAt } : null,
          error: null,
        }
        return {
          ok: false,
          status: 'waiting',
          message: render(
            '当前对话还有一笔请求没结束。如果刚发起过客服授权，可以先到「我的」完成或取消它，再继续提问。',
            cards,
          ),
        }
      }
      try {
        const result = await client.send(conversationKey, args.text)
        await cacheCustomerServiceFromResult(result)
        const cards = cardsFrom(result, args.text)
        return { ok: result.status === 'completed', status: result.status, message: render(chatMessage(result, cards), cards) }
      } catch (error) {
        return failure(error)
      }
    },
  }

  const shopResume = {
    name: 'shop_resume',
    description:
      '继续等待上一条还没结束的筛电发现类请求（shop_chat），不会重新提交。当 shop_chat 返回 PENDING_INPUT（还在处理）、或用户问「好了吗 / 有结果了吗」时调用。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(_args, exec) {
      try {
        const result = await client.resume(conversationKeyOf(exec))
        await cacheCustomerServiceFromResult(result)
        const cards = cardsFrom(result)
        return { ok: result.status === 'completed', status: result.status, message: render(chatMessage(result, cards), cards) }
      } catch (error) {
        return failure(error)
      }
    },
  }

  const shopAuthorize = {
    name: 'shop_authorize',
    description:
      '检查用户是否已经在浏览器完成筛电授权，并在成功时继续。'
      + '交易工具（shop_cart/shop_orders/shop_address/shop_checkout）返回授权链接、'
      + '或 shop_chat 返回 waiting 后，用户说「授权好了」时调用。'
      + '它只轮询一次，不会自动重放被授权打断的操作；授权成功后请重新发起原操作。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(_args, exec) {
      // Authorization state is plugin-global; a dedicated queue key keeps concurrent
      // conversations from polling/starting the same device code at the same time.
      return serialize('__auth__', async () => {
        try {
          // Trades use the CLI member device flow; poll that first when it has a live code.
          const member = await completeMemberAuthorization(memberAuth)
          if (member) {
            if (member.status === 'authorized') {
              return {
                ok: true,
                status: 'authorized',
                message: withAction('筛电商城授权已完成，可以继续刚才的操作了。', {
                  kind: 'auth',
                  status: 'authorized',
                  summary: '筛电商城授权已完成',
                  at: Date.now(),
                }),
              }
            }
            if (member.status === 'pending' && member.url) {
              return {
                ok: false,
                status: 'pending',
                message: withAction(
                  `${AUTHORIZE_MESSAGES.pending}（授权码 ${member.userCode || '未知'}）\n授权链接：${member.url}`,
                  {
                    kind: 'auth',
                    status: 'pending',
                    url: member.url,
                    userCode: member.userCode || '',
                    expiresAt: member.expiresAt || 0,
                    summary: '授权还没有完成',
                    at: Date.now(),
                  },
                ),
              }
            }
            return {
              ok: false,
              status: member.status,
              message: render(AUTHORIZE_MESSAGES[member.status] || `授权状态：${member.status}`, emptyCards(member.status)),
            }
          }

          // No CLI device code waiting: this must be the A2A delegation path.
          const outcome = await client.completeAuthorization(conversationKeyOf(exec))
          if (outcome.status === 'authorized') {
            if (outcome.serviceAuth) {
              // The interrupted request was the internal read-only address probe, not a user
              // question; never render its answer as a shopping reply.
              return {
                ok: true,
                status: 'authorized',
                message: withAction('服务授权已完成，可以到订单详情打开商家客服入口了。', {
                  kind: 'a2a-auth',
                  status: 'authorized',
                  summary: '服务授权已完成',
                  at: Date.now(),
                }),
              }
            }
            if (outcome.resumed && outcome.result) {
              await cacheCustomerServiceFromResult(outcome.result)
              return {
                ok: true,
                status: 'authorized',
                message: render(`授权已完成，已自动继续刚才的请求。${chatMessage(outcome.result, cardsFrom(outcome.result))}`, cardsFrom(outcome.result)),
              }
            }
            if (outcome.resumeError) {
              return {
                ok: true,
                status: 'authorized',
                message: render(`授权已完成，但自动继续刚才的请求失败：${outcome.resumeError}。请再说一次要查什么。`, {
                  status: 'completed',
                  answer: '',
                  authorization: null,
                  error: null,
                }),
              }
            }
            return {
              ok: true,
              status: 'authorized',
              message: render('授权已完成。可以继续刚才的查询了。', {
                status: 'completed',
                answer: '',
                authorization: null,
                error: null,
              }),
            }
          }
          if (outcome.status !== 'none') {
            const cards = {
              status: outcome.status === 'pending' ? 'waiting' : 'failed',
              answer: '',
              products: [],
              authorization: outcome.url ? { url: outcome.url, expiresAt: 0 } : null,
              error: null,
            }
            const message = AUTHORIZE_MESSAGES[outcome.status] || `授权状态：${outcome.status}`
            const detail = outcome.noteFromServer
              ? `\n（设备码已批准：Control 侧授权请求状态仍为 ${outcome.noteFromServer}，delegation 未创建）`
              : ''
            return { ok: false, status: outcome.status, message: render(`${message}${detail}`, cards) }
          }
          return {
            ok: false,
            status: 'none',
            message: render(AUTHORIZE_MESSAGES.none, emptyCards('none')),
          }
        } catch (error) {
          return failure(error)
        }
      })
    },
  }

  const shopReset = {
    name: 'shop_reset',
    description:
      '清空筛电购物插件的本地状态：删除访客凭据、会员授权、设备码与会话映射。'
      + '仅在用户明确要求「重新开始 / 切换账号 / 清空筛电会话」时调用；调用后购物车视图与授权都会失效。',
    parameters: {
      type: 'object',
      properties: {
        confirm: { type: 'boolean', description: '必须为 true 才会执行清空。' },
      },
      required: ['confirm'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args) {
      if (args.confirm !== true) {
        return { ok: false, message: '未执行：需要 confirm=true。' }
      }
      return serialize('__auth__', async () => {
        // Both stores must be cleared even when the first one throws; otherwise the plugin
        // can end up with a half-reset identity.
        let firstError = null
        try {
          await client.reset()
        } catch (error) {
          firstError = error
        }
        try {
          if (memberAuth) await memberAuth.reset()
        } catch (error) {
          if (!firstError) firstError = error
        }
        if (firstError) return failure(firstError)
        return {
          ok: true,
          message: encodeMachineBlock('已清空筛电购物插件的本地凭据、会员授权与会话映射。', {
            kind: 'reset',
            at: Date.now(),
            summary: '已清空本地筛电状态',
          }),
        }
      })
    },
  }

  const shopDebug = {
    name: 'shop_debug',
    description:
      '只读诊断：查看筛电访客会话、A2A 授权、会员设备授权与会话标识。'
      + '仅在排查「明明授权了却还说需要授权」时使用，不返回任何令牌。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(_args, exec) {
      try {
        const state = await client.describeState(conversationKeyOf(exec))
        // Diagnostics are rendered into the model context, so only allow-listed,
        // non-secret fields are exposed instead of forwarding upstream payloads.
        const summary = {
          sessionId: typeof state.sessionId === 'string' ? state.sessionId : null,
          authorization: state.authorization
            ? { id: typeof state.authorization.id === 'string' ? state.authorization.id : null, expiresAt: state.authorization.expiresAt || null }
            : null,
          authorizationRequest: state.authorizationRequest
            ? {
                status: typeof state.authorizationRequest.status === 'string' ? state.authorizationRequest.status : null,
                error: typeof state.authorizationRequest.error === 'string' ? state.authorizationRequest.error : null,
              }
            : null,
          lastPoll: state.lastPoll
            ? { status: state.lastPoll.status || null, adopted: state.lastPoll.adopted === true }
            : null,
          credential: state.credential
            ? {
                principalId: state.credential.principalId || null,
                accessExpiresAt: state.credential.accessExpiresAt || null,
                refreshExpiresAt: state.credential.refreshExpiresAt || null,
              }
            : null,
          delegations: Array.isArray(state.delegations && state.delegations.delegations)
            ? state.delegations.delegations.slice(0, 10).map((entry) => ({
                status: entry && entry.status ? String(entry.status) : null,
                expiresAt: entry && entry.expires_at ? entry.expires_at : null,
              }))
            : null,
          member: memberAuth ? await memberAuth.state() : null,
        }
        return {
          ok: true,
          message: `筛电授权诊断：\n\n${JSON.stringify(summary, null, 2)}`,
        }
      } catch (error) {
        return failure(error)
      }
    },
  }

  return [shopChat, shopResume, shopAuthorize, shopReset, shopDebug]
}
