<h1 align="center">Filtmall Shopping · DSH Plugin</h1>

<p align="center">Shop Filtmall inside DeepSeek Harness: discover, compare, add to cart, check out, and follow orders and after-sales without leaving the right sidebar.</p>

<p align="center">
  <a href="README.md">简体中文</a> ｜ <a href="README_en.md">English</a>
</p>

<p align="center">
  <a href="https://github.com/filtalgo/dsh-shop/releases"><img alt="Release" src="https://img.shields.io/badge/Release-v1.4.0-blue?logo=github"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/License-Apache--2.0-2EA44F?logo=apache"></a>
  <a href="package.json"><img alt="DSH" src="https://img.shields.io/badge/DSH-%3E%3D0.2.2--rc.5-5B6BFF"></a>
  <a href="https://github.com/filtalgo/dsh-shop"><img alt="Stars" src="https://img.shields.io/github/stars/filtalgo/dsh-shop?logo=github"></a>
</p>

- **What is Filtmall**: Filtmall is a platform-level business agent for **Personal Agents** and a value-focused agentic commerce platform. Once your AI assistant is connected, you can discover products, check specs and ingredients, compare prices, place orders and follow after-sales in the conversation — no app switching, no manually collecting reviews and coupons. Product data, prices and stock follow the live service response.
- **What is dsh-shop**: the official open-source **DeepSeek Harness (DSH) shopping plugin** from Filtmall. It puts Filtmall inside the DSH right sidebar: recommendations, product details, cart, addresses, orders, after-sales and customer service all live in the same pane.

## Operating in the sidebar

Chat is only the entry point. The right sidebar is a fully interactive store: recommendations, product details, cart, addresses, orders and after-sales switch in-pane, without jumping to the H5 storefront or leaving the conversation.

- **Product cards**: open details, switch specs, add to cart or buy now
- **Cart**: select items, change quantity, remove, review totals, go to checkout
- **Addresses**: add, edit, set default, with province/city/district/street lookup
- **Checkout**: review address and total, submit the order, open the official cashier
- **Orders**: filter, open details, cancel, track logistics, after-sales and customer service
- **In-pane navigation**: every sub-page returns with the top-right Back button; carts and orders refresh automatically after writes

Every write (add to cart, edit address, submit order, request after-sales) confirms the key facts with you first; payment only opens the official Filtmall cashier.

## Why Filtmall

- **Built for Personal Agents**: standardized product facts, price comparisons and commerce APIs for personal AI assistants, without the anti-bot walls of traditional marketplaces.
- **No middlemen, no ad fees**: we work directly with quality OBM manufacturers, skip multi-layer distribution markups and do not sell ad slots or traffic — at the same spec, most products cost roughly one-third to two-thirds of traditional marketplaces.
- **No paid ranking**: results are ordered by requirement fit and value, not ad spend. Describe budget, specs and use case in one sentence and get prices, ingredients, materials and reasons in seconds.
- **Browse before you buy**: discovery, search, comparison and ingredient lookup need no login; add-to-cart and checkout confirm every detail, payment goes through the official cashier.

## Install

Requires **DSH `>=0.2.2-rc.5 <0.3.0`**.

| Option | Command |
| --- | --- |
| CLI (recommended) | `dsh plugin --profile web add @filtmall/dsh-shop` |
| DSH Web | **Plugins → Add plugin**, enter `@filtmall/dsh-shop`, install and enable |
| Internal build | `npm pack`, then install the `.tgz` from the plugin page |

Refresh the page after install; **Filtmall Shopping** appears in the right sidebar.

## Quick start

Ask in the conversation:

- Recommend moisturizing masks under ¥100, ideally under ¥5 per sheet
- A lightweight 14-inch commuter backpack for around ¥250
- Compare the specs, ingredients and prices of the first and third options
- Show my cart / where is this order?

Discovery is anonymous. Cart, addresses, orders and checkout require a one-time Filtmall authorization. Customer-service entries use a separate authorization.

## Multi-turn example

```text
You: Recommend three moisturizing masks under ¥100
AI: Three candidates appear in the sidebar with price, specs, image and detail entry

You: Compare the first and the third
AI: Lists prices, specs, ingredient highlights, same-spec comparisons and differences

You: Add the first one to the cart, two units
AI: Repeats the product, quantity and amount, and waits for your confirmation

You: Show my cart
AI: Shows selected/unselected items, quantities, unit prices and total
```

## What you can do

| Capability | Description |
| --- | --- |
| Discover and compare | Filter by category, budget, specs and preferences; see prices, stock, reasons and same-spec comparisons |
| Product details | Full specs, parameters, product documents and ingredient information |
| Cart | After authorization: add, change quantity, remove, review selected/unselected and totals |
| Addresses | List, add or edit addresses with province/city/district/street lookup |
| Checkout and payment | Preview and confirm the order, open the official cashier; payment is completed by the user on the mall page |
| Orders and logistics | Order status and logistics tracking |
| After-sales and support | View after-sales progress and return shipments, get the merchant customer-service entry |

Actual capabilities depend on the hosted agent configuration, business services and user authorization. Data the service does not return is never fabricated.

## Screenshots

See [GitHub Releases](https://github.com/filtalgo/dsh-shop/releases).

## Boundaries and security

- **No payment handling**: the plugin does not collect money or generate payment codes; payment only opens the official Filtmall cashier.
- **Confirm before write**: add-to-cart, address changes, order submission and after-sales confirm the key facts with you first.
- **Separate authorizations**: transaction and customer-service grants are managed separately and can be revoked in **Me**.
- **Local isolation**: guest/member credentials live in the DSH credential store; service grants are held by Filtmall Control's authorization center. The plugin never stores passwords, card numbers or verification codes.
- **No duplicate writes**: when a network failure leaves the result unknown, the plugin checks the state instead of resubmitting.

## Privacy

The plugin contacts Filtmall services only when you ask or act. Phone numbers are masked in model context; guest/member credentials live in the DSH credential store; passwords and card numbers are never stored.

See the [Filtmall privacy policy](https://www.filtalgo.com/privacy).

## FAQ

**Is it free?**
The plugin is free to install; product prices, discounts and payment happen on the Filtmall mall.

**Do I need to log in?**
Browsing, search and comparison need no login; cart, addresses, orders and checkout require a one-time Filtmall authorization.

**Does it store my password or card?**
No. The plugin never touches passwords or bank cards; authorization happens on the official Filtmall page and can be revoked at any time.

**Which DSH versions are supported?**
Currently `>=0.2.2-rc.5 <0.3.0`.

**How do I update?**
After installing from npm, check for updates in the DSH plugin page; a `.tgz` install must be reinstalled manually.

**How do I uninstall or clear data?**
Disable or remove the plugin in DSH. Local data lives in `~/.dsh/dsh-shop/`; you can also revoke authorization in **Me**, or run `shop_reset` to clear local state.

## About Filtmall

- Website: [www.filtalgo.com](https://www.filtalgo.com/)
- Filtmall mall (H5): [m.filtalgo.com](https://m.filtalgo.com/)
- WeChat Mini Program: search for “筛电商城”

<details>
<summary>Developer and integration notes</summary>

- Target: production by default; override with `DSH_SHOP_CONTROL_URL` / `DSH_SHOP_AGENT_ID` and restart DSH.
- Local development: `pnpm install && pnpm test`; `pnpm run build` generates `client.js`.
- Layout: `index.js` (Host entry), `src/` (Control/gateway/commerce operations), `client/` (sidebar UI), `docs/` (developer docs).

</details>

## License

[Apache-2.0](LICENSE) · Copyright 2026 筛选算法（北京）科技有限公司

---

<p align="center">
  <a href="https://www.filtalgo.com/">Filtmall website</a> ·
  <a href="https://m.filtalgo.com/">Filtmall mall</a> ·
  <a href="https://github.com/filtalgo/dsh-shop">GitHub</a> ·
  <a href="https://github.com/filtalgo/dsh-shop/issues">Issues</a>
</p>
