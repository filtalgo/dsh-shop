// Host half of @filtmall/dsh-shop.
//
// Two tool groups with one boundary: A2A (Control hosted agent) only answers discovery and
// knowledge questions; every transaction goes through the CLI gateway tools, reusing the
// same `src/shop/*` operations as the `/shop` command. Secrets stay in ctx.credentials;
// only derived card data leaves this file.

import { readFileSync } from 'node:fs'
import path from 'node:path'

import { createAttributionProvider } from './src/attribution.js'
import { createCliTools } from './src/cli-tools.js'
import { createShopCommand } from './src/commands.js'
import { createControlClient } from './src/control/index.js'
import { createCredentialStore } from './src/credentials.js'
import { createMemberAuth } from './src/gateway/auth.js'
import { createGatewayClient } from './src/gateway/client.js'
import { resolveMallOrigin, setActiveMallOrigin } from './src/env-origin.js'
import { createMetricsStore } from './src/metrics.js'
import { createShopCardsProjection } from './src/projection.js'
import { createA2AAuthOps } from './src/shop/a2a-auth.js'
import { createAddressOps } from './src/shop/addresses.js'
import { createCartStockOps } from './src/shop/cart-stock.js'
import { createCheckoutOps } from './src/shop/checkout.js'
import { createA2AServiceOps } from './src/shop/a2a-service.js'
import { createOrderOps } from './src/shop/orders.js'
import { createShopOps } from './src/shop/ops.js'
import { createSkuOps } from './src/shop/skus.js'
import { createServiceOps } from './src/shop/services.js'
import { createFileStore, resolveDataDir } from './src/state.js'
import { createServiceCache } from './src/shop/service-cache.js'
import { createShopTools } from './src/tools.js'

export const inject = ['tools', 'sessionProjections', 'credentials']

// V3 platform default. The legacy V2 Control entry still works through the environment
// overrides (its delegation authorization is kept as a compatibility branch).
const CONTROL_URL = process.env.DSH_SHOP_CONTROL_URL || 'https://platform.filtalgo.com'
const AGENT_ID = process.env.DSH_SHOP_AGENT_ID || 'filtmall-shopping-dsh'

export const PACKAGE_VERSION = (() => {
  try {
    const parsed = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
    return typeof parsed?.version === 'string' && parsed.version.trim() ? parsed.version.trim() : '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

/** Live defaults from env; re-read on each call so runtime env changes apply immediately. */
function defaultCommandSettings() {
  return {
    controlUrl: process.env.DSH_SHOP_CONTROL_URL || 'https://platform.filtalgo.com',
    agentId: process.env.DSH_SHOP_AGENT_ID || 'filtmall-shopping-dsh',
    gatewayUrl: process.env.DSH_SHOP_GATEWAY_URL || 'https://filtalgo.com',
    authUrl: process.env.DSH_SHOP_AUTH_URL || 'https://service.filtalgo.com',
    deviceClientId: process.env.DSH_SHOP_DEVICE_CLIENT_ID || 'cli_45967998b39d33fef027f496f95fe021',
    sourcePlatform: 'dsh',
  }
}

const URL_SETTING_KEYS = new Set(['controlUrl', 'gatewayUrl', 'authUrl'])

function definedEntries(config, { skipEmptyUrls = false } = {}) {
  if (!config || typeof config !== 'object') return {}
  const out = {}
  for (const [key, value] of Object.entries(config)) {
    if (value === undefined) continue
    if (skipEmptyUrls && URL_SETTING_KEYS.has(key) && typeof value === 'string' && !value.trim()) continue
    out[key] = value
  }
  return out
}

/** `false`/`0`/`off` in the environment disable the CLI channel. */
function envDisabled(value) {
  return ['0', 'false', 'off', 'no'].includes(String(value || '').trim().toLowerCase())
}

/** Merge plugin config, environment, and defaults into one settings object. */
export function resolveCommandSettings(config = {}) {
  const value = definedEntries(config)
  const enabled = value.commandsEnabled === undefined
    ? !envDisabled(process.env.DSH_SHOP_COMMANDS)
    : Boolean(value.commandsEnabled)
  return {
    ...defaultCommandSettings(),
    ...value,
    commandsEnabled: enabled,
  }
}

let activeSettings = null
let activeAttributionProvider = null
let activeMemberAuth = null

/** Active attribution provider shared between host commerce tools and preset tools. */
export function getActiveAttributionProvider() {
  return activeAttributionProvider
}

/** Active member auth handle shared so `shop_search` can attach tokens when logged in. */
export function getActiveMemberAuth() {
  return activeMemberAuth
}

/**
 * Effective settings shared across the host plugin and preset-scoped tools:
 * defaults / env < main plugin `dsh-shop` config < explicit `override` config.
 */
export function getActiveCommandSettings(override = {}) {
  const base = resolveCommandSettings()
  const active = activeSettings ? definedEntries(activeSettings, { skipEmptyUrls: true }) : {}
  const extra = definedEntries(override, { skipEmptyUrls: true })
  const merged = {
    ...base,
    ...active,
    ...extra,
  }
  merged.commandsEnabled = extra.commandsEnabled !== undefined
    ? Boolean(extra.commandsEnabled)
    : (active.commandsEnabled !== undefined ? Boolean(active.commandsEnabled) : base.commandsEnabled)
  return merged
}

function log(ctx, message) {
  try {
    ctx.logger?.info?.(message)
  } catch {
    // Logging is optional; never let it block activation.
  }
}

export async function apply(ctx, config) {
  const settings = resolveCommandSettings(config)
  activeSettings = settings
  const mallOrigin = setActiveMallOrigin(settings.authUrl, settings.gatewayUrl, settings.controlUrl)
  const stateStore = createFileStore()
  const controlCredentialStore = createCredentialStore(ctx)
  const attributionProvider = createAttributionProvider({
    stateStore,
    credentialStore: controlCredentialStore,
    origin: settings.controlUrl || CONTROL_URL,
    agentId: settings.agentId || AGENT_ID,
  })
  activeAttributionProvider = attributionProvider
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      if (activeSettings === settings) {
        activeSettings = null
        activeAttributionProvider = null
        activeMemberAuth = null
        setActiveMallOrigin('')
      }
    })
  }
  // Customer-service URLs are expensive to resolve (A2A round trip), so they live in their
  // own file: a cache write can never corrupt the conversation → Control session mapping.
  const serviceCache = createServiceCache({ store: createFileStore({ file: path.join(resolveDataDir(), 'service-cache.json') }) })
  log(ctx, `[dsh-shop] conversation state: ${stateStore.file}`)

  const client = createControlClient({
    origin: settings.controlUrl || CONTROL_URL,
    agentId: settings.agentId || AGENT_ID,
    credentialStore: controlCredentialStore,
    stateStore,
    // V3 OAuth grants are bound to the guest principal, so they outlive one conversation.
    grantStore: createCredentialStore(ctx, { id: 'a2a-grant' }),
  })
  log(ctx, `[dsh-shop] control: ${settings.controlUrl || CONTROL_URL} (agent ${settings.agentId || AGENT_ID})`)

  // One CLI commerce stack shared by the model tools and the `/shop` command. Creating it
  // is cheap (no network), but keeping it disabled with the channel preserves the existing
  // `commandsEnabled` switch: off means read-only discovery through A2A.
  let memberAuth = null
  let commerce = null
  const a2aServiceOps = createA2AServiceOps({ client, cache: serviceCache })
  const a2aAuthOps = createA2AAuthOps({ client })
  // Optional bridge to the Host's built-in question UI: the address picker asks the shopper to
  // choose a street through it instead of listing candidates in plain text. Absent (headless,
  // older Host) the tool keeps its text fallback.
  const interaction = { ask: null, askTimed: null }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['userQuestions'], (scope) => {
      interaction.ask = (request) => scope.userQuestions.ask(request)
      interaction.askTimed = (request, callId, timeoutMs) => scope.userQuestions.askTimed(request, callId, timeoutMs)
    })
  }
  if (settings.commandsEnabled) {
    memberAuth = createMemberAuth({
      authOrigin: settings.authUrl,
      gatewayOrigin: settings.gatewayUrl,
      clientId: settings.deviceClientId,
      sourcePlatform: settings.sourcePlatform,
      memberStore: createCredentialStore(ctx, { id: 'member' }),
      deviceStore: createCredentialStore(ctx, { id: 'device' }),
    })
    activeMemberAuth = memberAuth
    const gateway = createGatewayClient({
      origin: settings.gatewayUrl,
      clientVersion: PACKAGE_VERSION,
      getAttributionContext: attributionProvider,
    })
    const metrics = createMetricsStore()
    const orderStoreCache = new Map()
    commerce = {
      auth: memberAuth,
      a2aServiceOps,
      ops: createShopOps({ auth: memberAuth, gateway, metrics }),
      orderOps: createOrderOps({ auth: memberAuth, gateway, metrics, mallOrigin, orderStoreCache }),
      addressOps: createAddressOps({ auth: memberAuth, gateway, metrics }),
      checkoutOps: createCheckoutOps({ auth: memberAuth, gateway, metrics, mallOrigin }),
      skuOps: createSkuOps({ gateway, metrics }),
      cartStockOps: createCartStockOps({ auth: memberAuth, gateway, metrics }),
      serviceOps: createServiceOps({ auth: memberAuth, gateway, metrics, serviceCache, orderStoreCache }),
      interaction,
      logger: ctx.logger,
    }
  }

  await ctx.sessionProjections.register(createShopCardsProjection({ commandsEnabled: settings.commandsEnabled }))
  const tools = [
    ...createShopTools({ client, memberAuth, serviceCache }),
    ...(commerce ? createCliTools(commerce) : []),
  ]
  for (const tool of tools) {
    ctx.effect(() => ctx.tools.register(tool))
  }

  if (!commerce) {
    log(ctx, '[dsh-shop] CLI channel disabled by configuration; discovery tools only')
    return
  }

  // Tool descriptions alone did not stop the model from answering product questions from
  // memory (leaving the sidebar with no cards). This rule rides in the system prompt, so it
  // applies to the whole conversation instead of one tool's documentation.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['systemPrompt'], (scope) => {
      if (!scope.systemPrompt || typeof scope.systemPrompt.section !== 'function') return
      scope.effect(() => scope.systemPrompt.section({
        name: 'filtmall-shopping',
        order: 120,
        text: [
          '若当前会话已提供 shop_search / shop_inspect / shop_publish_recommendations（筛电模式），请优先遵循筛电模式的结构化工具流程，不要用 shop_chat 代替 shop_search 找商品；商品卡、分析卡与对比卡直接显示在对话内。',
          '仅当当前会话未提供 shop_search（普通会话）时，本会话启用筛电商城（shop_* 工具），按以下规则执行：',
          '任何涉及具体商品的提问——推荐、挑选、比较、成分/参数、价格、库存——都必须先调用 shop_chat 获取实时数据；',
          '不要凭记忆或历史轮次直接给出商品清单、价格或链接。',
          '商品卡、详情页与对比由工具返回的数据驱动并直接呈现在对话内；没有调用工具时界面卡片不会更新。',
          '首轮宽泛选品（例如「我想看看面膜」「随便看看洗面奶」）：必须先调用 shop_chat 并直接给出推荐，',
          '只要该品类在售有货商品不少于 2 款，就先推荐最多 3 款（附规格、价格等关键信息），再用一句话收窄需求；',
          '不要先追问功效、肤质、预算等偏好，也不要等用户补充后再推荐。',
          '只有用户主动要求先筛选、请求无法定位品类，或工具确实没有可用商品时，才先追问。',
        ].join(''),
      }))
    })
  }

  // The command registry is optional: a profile without it keeps the model-tool path.
  const register = (scope) => {
    const command = createShopCommand({ ...commerce, a2aServiceOps, a2aAuthOps })
    scope.effect(() => scope.commands.register(command))
    log(ctx, `[dsh-shop] /shop registered (auth ${settings.authUrl})`)
  }
  if (typeof ctx.inject === 'function') ctx.inject(['commands'], register)
  else if (ctx.commands) register(ctx)
}
