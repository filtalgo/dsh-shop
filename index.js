// Host half of @filtmall/dsh-shop.
//
// Two tool groups with one boundary: A2A (Control hosted agent) only answers discovery and
// knowledge questions; every transaction goes through the CLI gateway tools, reusing the
// same `src/shop/*` operations as the `/shop` command. Secrets stay in ctx.credentials;
// only derived card data leaves this file.

import path from 'node:path'

import { createCliTools } from './src/cli-tools.js'
import { createShopCommand } from './src/commands.js'
import { createControlClient } from './src/control/index.js'
import { createCredentialStore } from './src/credentials.js'
import { createMemberAuth } from './src/gateway/auth.js'
import { createGatewayClient } from './src/gateway/client.js'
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

/** Command-path defaults; every value can be overridden by plugin config or env. */
const COMMAND_DEFAULTS = Object.freeze({
  controlUrl: CONTROL_URL,
  agentId: AGENT_ID,
  gatewayUrl: process.env.DSH_SHOP_GATEWAY_URL || 'https://filtalgo.com',
  authUrl: process.env.DSH_SHOP_AUTH_URL || 'https://service.filtalgo.com',
  deviceClientId: process.env.DSH_SHOP_DEVICE_CLIENT_ID || 'cli_45967998b39d33fef027f496f95fe021',
  sourcePlatform: 'dsh',
})

/** `false`/`0`/`off` in the environment disable the CLI channel. */
function envDisabled(value) {
  return ['0', 'false', 'off', 'no'].includes(String(value || '').trim().toLowerCase())
}

/** Merge plugin config, environment, and defaults into one settings object. */
export function resolveCommandSettings(config = {}) {
  const value = config && typeof config === 'object' ? config : {}
  const enabled = value.commandsEnabled === undefined
    ? !envDisabled(process.env.DSH_SHOP_COMMANDS)
    : Boolean(value.commandsEnabled)
  return {
    ...COMMAND_DEFAULTS,
    ...value,
    commandsEnabled: enabled,
  }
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
  const stateStore = createFileStore()
  // Customer-service URLs are expensive to resolve (A2A round trip), so they live in their
  // own file: a cache write can never corrupt the conversation → Control session mapping.
  const serviceCache = createServiceCache({ store: createFileStore({ file: path.join(resolveDataDir(), 'service-cache.json') }) })
  log(ctx, `[dsh-shop] conversation state: ${stateStore.file}`)

  const client = createControlClient({
    origin: settings.controlUrl || CONTROL_URL,
    agentId: settings.agentId || AGENT_ID,
    credentialStore: createCredentialStore(ctx),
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
    const gateway = createGatewayClient({ origin: settings.gatewayUrl })
    const metrics = createMetricsStore()
    commerce = {
      auth: memberAuth,
      a2aServiceOps,
      ops: createShopOps({ auth: memberAuth, gateway, metrics }),
      orderOps: createOrderOps({ auth: memberAuth, gateway, metrics }),
      addressOps: createAddressOps({ auth: memberAuth, gateway, metrics }),
      checkoutOps: createCheckoutOps({ auth: memberAuth, gateway, metrics }),
      skuOps: createSkuOps({ gateway, metrics }),
      cartStockOps: createCartStockOps({ auth: memberAuth, gateway, metrics }),
      serviceOps: createServiceOps({ auth: memberAuth, gateway, metrics }),
      interaction,
      logger: ctx.logger,
    }
  }

  await ctx.sessionProjections.register(createShopCardsProjection({ commandsEnabled: settings.commandsEnabled }))
  const tools = [
    ...createShopTools({ client, memberAuth }),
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
          '本会话已启用筛电商城（右侧栏 + shop_* 工具）。',
          '任何涉及具体商品的提问——推荐、挑选、比较、成分/参数、价格、库存——都必须先调用 shop_chat 获取实时数据；',
          '不要凭记忆或历史轮次直接给出商品清单、价格或链接。',
          '侧栏商品卡、详情页与对比由工具返回的数据驱动；没有调用工具时侧栏不会更新。',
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
