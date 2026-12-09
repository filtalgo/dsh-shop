<p align="center">
  <img alt="Filtmall Logo" src="https://raw.githubusercontent.com/filtalgo/dsh-shop/main/assets/logo-light.png" width="200">
</p>

<h1 align="center">Filtmall Shopping · 筛电购物插件</h1>

<p align="center">在 DeepSeek Harness 右侧栏里直接完成选品、比价、加购、结算、订单与售后——不用跳转商城页面。</p>

<p align="center">
  <a href="README.md">简体中文</a> ｜ <a href="https://github.com/filtalgo/dsh-shop/blob/main/README_en.md">English</a>
</p>

<p align="center">
  <a href="https://github.com/filtalgo/dsh-shop/releases"><img alt="Release" src="https://img.shields.io/badge/Release-v1.4.0-blue?logo=github"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/License-Apache--2.0-2EA44F?logo=apache"></a>
  <a href="package.json"><img alt="DSH" src="https://img.shields.io/badge/DSH-%3E%3D0.2.2--rc.5-5B6BFF"></a>
  <a href="https://github.com/filtalgo/dsh-shop"><img alt="Stars" src="https://img.shields.io/github/stars/filtalgo/dsh-shop?logo=github"></a>
</p>

- **筛电（Filtmall）是什么**：筛电是面向 **Personal Agent（个人智能体）** 的**平台级 Business Agent**，也是一家主打极致性价比的智能体电商平台。你的 AI 助手接上筛电后，可以直接在对话里选品、核对成分与规格、比价、下单和售后——不用切多个 App，也不用自己翻评论凑满减。商品信息、价格与库存以实际服务响应为准。
- **dsh-shop 是什么**：筛电官方开源的 **DeepSeek Harness（DSH）购物插件**，把筛电商城放进 DSH 右侧栏：推荐结果、商品详情、购物车、地址、订单、售后和客服入口都在同一个页内完成，并且可以直接操作。

## 为什么用筛电

- **原生向 Personal Agent 开放**：专门为个人智能体服务，提供标准化的商品事实、比价参考与交易履约接口，不被传统电商的反爬拦截。
- **去中间商、零广告费**：直连优质 OBM（自有品牌制造商），省去多级经销加价，不向商家卖广告位和流量——同等规格下，多数商品价格约为传统电商平台的 1/3—2/3。
- **不卖广告排名**：排序只看需求匹配度与性价比；一句自然语言说清预算、规格和用途，几秒整理好价格、成分、材质与推荐理由。
- **先逛再买**：浏览、搜索、比价、查成分免登录；加购、下单前逐项确认，付款走官方收银台。

## 安装

需要 **DSH `>=0.2.2-rc.5 <0.3.0`**。

| 方式 | 做法 |
| --- | --- |
| 命令行（推荐） | `dsh plugin --profile web add @filtmall/dsh-shop` |
| DSH Web | 「插件 → 添加插件」，输入 `@filtmall/dsh-shop`，安装后启用 |
| 内测压缩包 | `npm pack` 后，在插件页选择 `.tgz` 安装 |

安装后刷新页面，右侧栏出现「筛电购物」。

## 快速开始

装好后直接在对话里问：

- 推荐 100 元以内的保湿面膜，最好每片 5 元以内
- 预算 250 元，帮我找一款能装 14 寸电脑的轻量通勤包
- 比较第一款和第三款的规格、成分与价格
- 帮我看看购物车 / 查一下这个订单的物流

发现类问答匿名可用；购物车、地址、订单、结算需要完成一次筛电商城授权；客服入口使用单独的客服授权。

## 多轮对话示例

```text
你：推荐三款 100 元以内的补水面膜
AI：右侧栏出现三款候选商品，含价格、规格、商品图与详情入口

你：比较第一款和第三款
AI：列出两款的价格、规格、成分亮点、同款比价参考与适用差异

你：第一个加入购物车，两件
AI：先复述商品、数量与金额，等你确认后才执行

你：看看购物车
AI：展示已选/未选商品、数量、单价与合计金额
```

## 对话之外，右侧栏也能直接操作

多轮对话只是入口。右侧栏本身就是一个完整的商城页面：推荐结果、商品详情、购物车、地址、订单和售后都在页内切换，不用跳转商城 H5，也不会离开当前对话。

- **商品卡**：看详情、切换规格、加购或立即购买
- **购物车**：勾选、改数量、删除、查看合计、去结算
- **收货地址**：新增、编辑、设为默认，支持省/市/区/街道四级
- **结算**：核对地址与金额、提交订单、打开官方收银台
- **订单**：筛选、查看详情、取消、物流、售后和客服入口
- **页内返回**：子页面用右上角「返回」逐级回退，购物车、订单等操作后自动刷新

所有写操作（加购、改地址、提交订单、发起售后）都会先复述关键信息向你确认；支付只打开筛电官方收银台。

## 能做什么

| 能力 | 说明 |
| --- | --- |
| 发现与比较 | 按品类、预算、规格与偏好筛选商品，查看价格、库存、推荐理由与同款比价参考 |
| 商品详情 | 查看完整规格、参数、商品资料与成分信息 |
| 购物车 | 授权后加购、改数量、删除，查看已选/未选与合计 |
| 收货地址 | 查看地址列表、新增或修改地址，支持省/市/区/街道四级解析 |
| 结算与支付 | 预览并确认下单，打开官方收银台；支付由用户在商城页面完成 |
| 订单物流 | 查询订单状态与物流轨迹 |
| 售后与客服 | 查看售后进度、退货运单，获取商家客服入口 |

具体能力取决于托管 Agent 的配置、业务服务与用户授权。服务没有返回的数据不会补造。

## 界面预览

截图见 [GitHub Releases](https://github.com/filtalgo/dsh-shop/releases)。

## 边界与安全

- **不代付**：插件不参与收款，不生成付款码；支付只打开筛电官方收银台。
- **写前确认**：加购、改地址、提交订单或发起售后前，会先复述关键信息并等你确认。
- **授权分离**：交易授权（购物车/订单）与客服授权是两套凭据，分别管理，可随时在「我的」取消。
- **本地隔离**：访客/会员凭据保存在 DSH 凭据存储，服务授权由筛电 Control 的授权中心保管；插件不保存密码、支付卡号或验证码。
- **防重复提交**：网络异常导致结果未知时先核对状态，不自动重发写操作。

## 隐私政策

插件只在你主动提问或操作时访问筛电服务；手机号在模型上下文中打码，访客/会员凭据保存在 DSH 凭据存储，不保存密码或支付卡号。

完整说明见 [筛电隐私政策](https://www.filtalgo.com/privacy)。

## 常见问题

**需要付费吗？**
插件免费安装；商品价格、优惠与支付都在筛电商城完成。

**需要登录吗？**
浏览、搜索、比价免登录；购物车、地址、订单、结算需要完成一次筛电商城授权。

**会保存我的密码或支付卡吗？**
不会。插件不接触密码与银行卡；授权在筛电官方页面完成，可随时取消。

**支持哪些 DSH 版本？**
当前声明兼容 `>=0.2.2-rc.5 <0.3.0`。

**怎么更新？**
npm 安装后，在 DSH 插件页检查更新并一键更新；压缩包安装需要重新安装。

**怎么卸载/清除数据？**
在 DSH 插件页禁用或移除；本地数据在 `~/.dsh/dsh-shop/`，也可以在「我的」取消授权，或使用 `shop_reset` 清空本地状态。

## 关于筛电

- 官方网站：[www.filtalgo.com](https://www.filtalgo.com/)
- 筛电商城（H5）：[m.filtalgo.com](https://m.filtalgo.com/)
- 微信小程序：微信搜索「筛电商城」

<details>
<summary>开发者与集成说明</summary>

- 连接目标：默认生产环境；可用 `DSH_SHOP_CONTROL_URL` / `DSH_SHOP_AGENT_ID` 覆盖后重启 DSH。
- 本地开发：`pnpm install && pnpm test`；`pnpm run build` 生成 `client.js`。
- 目录：`index.js`（Host 入口）、`src/`（Control/网关/购物操作）、`client/`（右侧栏 UI）、`docs/`（开发文档）。

</details>

## 许可证

[Apache-2.0](LICENSE) · Copyright 2026 筛选算法（北京）科技有限公司

---

<p align="center">
  <a href="https://www.filtalgo.com/">筛电官网</a> ·
  <a href="https://m.filtalgo.com/">筛电商城</a> ·
  <a href="https://github.com/filtalgo/dsh-shop">GitHub</a> ·
  <a href="https://github.com/filtalgo/dsh-shop/issues">Issues</a>
</p>
