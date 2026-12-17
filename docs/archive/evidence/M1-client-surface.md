---
status: Verified
owner: 项目所有者
based-on: dsh@0.2.2-rc.5
last-verified: 2026-12-03
---

# M1 界面：Web 客户端设置页

## 验证快照

### Web profile（`dsh web` + Chrome）

### 桌面版（DeepSeek Harness.app，Electron）

> 两张都是真机截图，2026-12-03。桌面版为中文界面，导航项名为「成本路由」。
> 主体是 `/cost status` 的只读文本面板；点「刷新」才触发取数。


## 1. 做了什么

新增 `packages/cost-router-client/`，把 `/cost status` 展示成 Web 客户端的一个设置分区。

| 项 | 值 |
|---|---|
| 挂载点 | `settings.section`（`ui-settings` 声明的 root list slot） |
| 导航项 | 「成本路由」/「Cost router」，`order: 60` |
| 取数 | `ctx.remote.commands.execute(sessionId, '/cost status', [])` |
| 数据形态 | 只读文本（未自建 Remote namespace） |
| 构建 | **无构建链**：手写 lazy-CJS bundle，直接是 `lib/client.js` |
| 样式组件 | 官方 `@deepseek-ai/dsh-client-ui-primitives`（平台种子表内，`require` 即用） |

## 2. 为什么是手写 bundle

宿主 `dsh-client-modules` 规定的浏览器半侧形态是：

```js
window.__ModuleLoader__.load({ id: '<包名>', factory: require => { ... return module.exports } })
```

不是 ESM，不能有顶层 `import`/`export`；只能 `require` 平台种子表里的模块（`react`、`react/jsx-runtime` 等）。
官方包用 `tsdown` 的 `clientBundle` 预设生成，但**该预设不在任何已发布包里**，仓库外的包要自己复刻。

实测结论：只要产物形状对上，宿主不关心它是怎么生成的。手写省掉了整套 TS/打包依赖，
代价是 JSX 要写成 `React.createElement`。

## 3. 为什么不自建 Remote

`ctx.remote` 的 namespace 是宿主**构建期生成**的产物（`dsh-api-remotes` README「构建边界」），
第三方包无法新增一个 `remote.cost`。复用已有的 `commands.execute` 是唯一不改宿主的方式。

代价：拿到的是文本而不是结构化数据，界面无法按字段做排版或过滤。
真要结构化，得等宿主提供插件自定义 Remote namespace 的接缝。

## 4. 实测踩出来的四条约束

这四条都来自真机调试，且每一条的表现都「看起来像别的故障」。

| 约束 | 失败表现 | 原因 |
|---|---|---|
| 槽位注册必须在 `ctx.inject([...], scope => ...)` 里 | 分区正常渲染，点刷新报 `cannot get property "remote" without inject` | 顶层 `inject` 只覆盖 `apply` 自身，不覆盖之后渲染的回调 |
| 激活期不要读服务属性 | `apply` 静默中断，界面上什么都没有，也没有任何报错 | 读 `ctx.remote` 抛错会中断整个 `apply`，槽位就不会注册 |
| 组件不要直接读 `ctx` | 能跑，但违反官方 Slots 约定，且宿主改形只在渲染期炸 | 官方文档：组件绝不接收 `ctx`；服务留在 apply 作用域，通过注册项的 `inject` face 投影 callback |
| 服务读取放到调用时 | 注册阶段读服务会让 `inject` face 抛错，整个分区挂不上 | `inject` factory 在 apply 世界运行，但注册阶段不应触碰服务属性 |

## 4.1 样式组件

控件用官方 `ui-primitives` 的组件，不手写：

```js
const { Button } = require('@deepseek-ai/dsh-client-ui-primitives')
// variant: 'ghost'（默认）| 'primary'；size: 'sm'(28px) | 'md'(36px，默认)
```

该包在平台种子表里（与 `react`、`react-dom` 同列，共 10 个种子模块），
不需要构建期依赖。用它的价值是尺寸、圆角、hover/active/focus 行为
与宿主其余界面一致——手写 `<button>` 只能靠肉眼对齐。

实测取值（`0.2.2-rc.5`，运行时渲染核对）：

| variant | 实际 class | 高度 | 背景 |
|---|---|---|---|
| `ghost`（默认） | `_button_ _ghost_ _md_` | 36px | 透明 |
| `primary` | `_button_ _primary_ _md_` | 36px | `#0f1115` |
| 其他（`secondary` 等） | 只有 `_button_ _md_`，**无 variant 样式** | 36px | 透明 |

`size: 'lg'` 也不生效（只得到 `_button_ _ghost_`，高度 22px），因此只用 `sm` / `md`。
传入不存在的取值不会报错，只会静默少一个 class——这与令牌拼错是同一类失败，
所以取值也必须实测而不是猜。

## 4.2 样式令牌（运行时核对）

样式只使用宿主 `body` 上真实存在的令牌。2026-12-03 在 `dsh@0.2.2-rc.5` 运行时
枚举主题规则共 **454 个**令牌，用到的 7 个逐个核对：

| 用途 | 令牌 | 运行时值 |
|---|---|---|
| 主文本 | `--dsw-alias-label-primary` | `#0f1115` |
| 次级文本 | `--dsw-alias-label-tertiary` | `#81858c` |
| 控件描边 | `--dsw-alias-border-l2` | `#0000001a` |
| 面板底 | `--dsw-alias-bg-layer-2` | 存在（**不是** `bg-l2`，该名字不存在） |
| 错误色 | `--dsw-alias-state-error-primary` | `#ec1313` |
| 焦点环 | `--dsw-focus-ring-width` / `-color` | `2px` / 存在 |
| 等宽字体 | `--ds-font-family-code` | `"SF Mono", "JetBrains Mono", …` |

初版误用了 `--dsw-alias-bg-l2`，取不到值后一直落到硬编码兜底色，暗色主题不跟随。
这类错误不会报错，只会「看起来还行」，因此必须逐个核对而不是猜名字。

## 5. 会话 id 的取法

设置页不属于任何会话，所以必须自己找一个可用的：

```js
sessions.manager.listSnapshotCache.items   // [{ sessionId, updatedAt, ... }]
```

按 `updatedAt` **从新到旧**取一批（上限 5 个），**逐个调 `commands.execute` 直到成功**。
取不到时**明确显示「没有可用会话」**，不编造 id——拿假 id 调 `commands.execute`
只会得到一个语焉不详的 RPC 失败，比明说更难排查。

**为什么要多个而不是一个**（2026-12-14 真机）：宿主会拒绝在某些会话上执行命令——
实测报错 `session "f025dc8e-…" is owned by subagent routing`。原实现只取最新的一条，
撞上这种会话整个设置页就显示「读取失败」。快照行里没有公开字段能事先分辨哪些会话
可用，而判据在桌面端封闭 bundle 里，反推它等于依赖一个随时会变的内部结构；
逐个试既解决问题也不依赖内部字段。全部失败时报最后一个原因并说明试过几个。
行为由 `packages/cost-router-client/test/session-retry.test.mjs` 守住（进 precommit 第 2b 层）。

**这是已知限制，不是设计终点**：`manager` 是宿主内部结构，不是公开契约。
公开面 `sessions.search()` 实测返回 `{ok:false}`（2026-12-03，`0.2.2-rc.5`），
拿不到会话列表。因此当前路径包了两层保护：try/catch + 能力探测，
宿主升级改形时降级为「没有活动会话」，不会崩。

## 6. 验证

### 6.1 契约测试（离线，进 precommit 可加）

```sh
node packages/cost-router-client/test/contract.test.mjs
```

用假 `__ModuleLoader__` 跑真实 bundle，断言：无顶层 ESM 语法、登记 id 正确、
`apply`/`inject` 齐备、`require` 只命中种子表。

### 6.2 真机验证（需要跑起来的宿主）

```sh
# 1. 把两个包装进任一 web profile
dsh plugin --profile web add link:/path/to/packages/cost-router
dsh plugin --profile web add link:/path/to/packages/cost-router-client

# 2. 在 profile 的 cordis.patch.yml 里插入两行（见 §7）

# 3. 启动 web profile，拿到带 token 的 URL
node ~/.dsh/profiles/node_modules/@deepseek-ai/dsh/lib/bin.js --profile web

# 4. 用 Chrome 打开该 URL，然后跑验证脚本
DCR_URL='http://127.0.0.1:3080/?token=...' node packages/cost-router-client/test/verify-in-browser.mjs
```

脚本走完「设置 → 成本路由 → 刷新」，断言输出里含 `cost-router` 字样；截图默认写到 `/tmp/dsh-cost-router-ui.png`。

### 6.3 本次实测结果（2026-12-03）

```
mode 接管路由 · lane auto · 时段 peak · 接缝齐全
价表 45 provider / 2402 规则 / 1335 模型，来源 host-catalog
账本 今日 0 行 / $0.000000 / 影子节省：无对比数据
```

`无对比数据` 是正确输出：该 profile 没配 `routes`，所以没有 `preferred` 可算影子成本。
这与 R-6a「没有数就不编数」一致。

## 7. patch 行示例

```yaml
- insert:
    - id: cost-router
      name: '@local/dsh-cost-router'
      config:
        enabled: true
        dryRun: true
        catalogDir: ~/.dsh/profiles/node_modules/@earendil-works/pi-ai/dist/providers/data
        officialPricesDir: /path/to/dsh-cost-router/prices/official
    - id: cost-router-client
      name: '@local/dsh-cost-router-client'
```

**客户端包必须自己是一条 Loader 行**：宿主按 Loader 条目扫描 `dsh.client` 声明，
只在别的行上挂 `./client` 导出是发现不了的。

## 8. 未验证 / 已知限制

| 项 | 说明 |
|---|---|
| ~~Desktop 客户端~~ | **已验证**（2026-12-03）：装进 desktop profile 后用 CDP 走完设置 → 成本路由 → 刷新，拿到真实输出。见上方截图 |
| 状态条 | `03-INTERFACE` 提到的状态条未做，只做了设置页 |
| 成本面板（M3） | 未做，依赖 Q-5 |
| 设置页无活动会话时 | 显示提示而非数据；不影响使用，但比有会话时少一层便利 |
| 宿主 `sessions.manager` 是内部结构 | `listSnapshotCache` 不是公开契约，宿主升级可能改形；代码里已做能力探测与兜底 |
