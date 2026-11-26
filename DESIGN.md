# free-lm-router — 设计文档

## 1. 目标

把 DSH 的 `ctx.llm` 从"只能调 DeepSeek"变成"能调所有免费渠道"。

用户视角：
- 在设置里填一堆免费的 OpenAI 兼容端点（智谱、硅基流动、Groq、Cloudflare、ModelScope、NVIDIA NIM……）
- 这些端点直接出现在模型选择器里，和 DeepSeek 官方模型并列
- 选什么模型就飞什么渠道，不用改 baseURL / 不用起外部代理
- 每渠道可配优先级和每日用量上限，超了自动切下一个
- 一个账本页面看今天烧了多少 token、走的哪个渠道

非目标（v1 不做）：
- OAuth 登录流程（只做 API Key）
- 按 key 自动轮询多账号（v2）
- 精确计费（token meter 是启发式，详见 §6.2）

## 2. 为什么是一个插件而不是三个

三件事的技术底座高度重合：

| 能力 | A 免费路由 | D 账本 | C 记忆库 |
|---|---|---|---|
| 注册 LLM adapter / 路由 | ✅ 核心 | — | — |
| 注册自定义 provider 路由名 | ✅ 核心 | — | — |
| 自建 HTTP 路由（host 端） | ✅ 配置 CRUD | ✅ 账本查询 | ✅ 记忆 CRUD |
| 凭据存储（credentials seam） | ✅ API Key | — | — |
| 本地 JSON 持久化 | ✅ 渠道健康状态 | ✅ 用量流水 | ✅ 记忆条目 |
| client slot 面板 | ✅ 渠道管理 UI | ✅ 账本 UI | ✅ 记忆浏览 UI |
| 会话读取 / 注入 | — | — | ✅ 核心 |
| token meter 消费 | — | ✅ 核心 | — |

七项底座里五项目标三者共用。合成一个插件 = 一份热重载、一套 slot 注册、一个设置页，而不是三份互相踩脚的路由前缀。

**这不是迁就，这是唯一正确的切分方式**——反过来切成三个，A 的 adapter 和 D 的账本会共享同一个 host 端路由注册器和同一个 cordis fiber 生命周期，本来就得写在一起。

## 3. 架构

```
free-lm-router/
├── lib/
│   ├── index.js          host 端入口：name/inject/Config/apply
│   ├── llm-adapter.js    LLM adapter 实现（核心）
│   ├── router.js         渠道优先级 + 故障转移 + 每日限额
│   ├── usage-ledger.js   用量记账（持久化）
│   ├── routes.js         HTTP 路由注册
│   └── store.js          JSON 持久化（复用 big-fat-fish 的原子写模式）
├── client.js             browser 端：设置面板 + 账本页 + 记忆浏览
├── cordis.patch.yml
└── package.json
```

### 3.1 host 端核心：llm-adapter.js

注册一个全新的 provider route 名（不与 pi-ai / deepseek 冲突，避免 `DUPLICATE_ADAPTER`）：

- route 名：`free-lm-pool`
- 每个"渠道"是 adapter 声明的一个 model（`{id, displayName, contextWindow}`），渠道元数据从持久化配置读
- `stream(options)` 内部：按优先级挑一个健康渠道 → 用该渠道的 key + baseURL 发 OpenAI 兼容请求 → 把上游响应转成 StreamChunk 词汇吐给 ctx.llm
- 上游失败按稳定 code 分类（RATE_LIMIT / QUOTA / AUTH / 超时），触发路由器切下一个渠道

关键设计约束（待调研确认）：`GenerateOptions.messages` 深度冻结、adapter 必须产出 terminate `finish` chunk、`usage` chunk 里要带 provider 报告的 token 用量（账本的数据源）。

### 3.2 router.js

渠道状态机：

```
healthy ──(失败达到阈值)──> cooling ──(冷却期到)──> healthy
                              │
                              └─(当日额度耗尽)──> exhausted(当日)
```

选择策略：优先级升序 → 跳过 cooling/exhausted → 全部挂掉则报错。

### 3.3 usage-ledger.js

每次 `stream` 结束后，从 usage chunk 取 token 数追加一条流水：
```json
{ "ts": 1697000000, "route": "free-lm-pool", "model": "glm-4.7-flash",
  "channel": "zhipu", "input": 1234, "output": 567, "cached": 0 }
```
持久化到 `$DSH_HOME/free-lm-router/usage/YYYY-MM-DD.jsonl`，按天分文件避免无限增长。

## 4. 配置面

```yaml
- name: 'free-lm-router'
  config:
    channels:
      - id: zhipu
        displayName: 智谱 GLM
        baseURL: https://open.bigmodel.cn/api/paas/v4
        apiKeyEnv: ZHIPU_API_KEY
        priority: 10
        dailyTokenBudget: 1000000
        models:
          - id: glm-4.7-flash
            contextWindow: 200000
    ledger:
      enabled: true
      retentionDays: 90
```

每个渠道的 key 走 `credentials` seam（`apiKeyEnv` 形式），**绝不写进配置文件**——这点和 pi-ai adapter 的做法一致，配置文件可同步、可分享。

## 5. 交付分期与实际状态

| 阶段 | 内容 | 状态 |
|---|---|---|
| P0 | adapter + SSE 翻译 + 凭据 + 路由注册 + 模型进选择器 | ✅ `lib/llm-adapter.js` `lib/openai-*.js` |
| P1 | 多渠道优先级 + 故障转移 + 冷却 + 每日限额 | ✅ `lib/router.js`（退避阶梯 0/5s/15s/60s/300s/900s） |
| P2 | 账本：记账流水 + HTTP 查询 + client 账本页 | ✅ `lib/store.js` `lib/routes.js` + client Usage 页 |
| P3 | 记忆库：会话检索 + 注入 | ⏸️ 未开始，契约已探明（见 §6.7/§6.8），建议独立插件 |

验证状态：**106 项单测 + 21 项契约校验全绿**，覆盖 `apply()` 本体、adapter 流协议、状态机、双向 wire 翻译、持久化容错。

**P3 为什么没做**：三件事里它和前两件**没有共享代码**（A/D 是 LLM adapter，C 是 `agent/pre-step` 监听器 + `sessionQuery`），技术风险最高（FTS5 后端非默认、大历史每调一次全量加载 log），收益最难验证（注入位置错了不报错，只是静静产出糟糕上下文）。合成一个插件只会让它拖慢前两件的验证。

## 5.1 实测抓到的缺陷（回归价值）

| # | 缺陷 | 后果 | 修复 |
|---|---|---|---|
| 1 | `cooldownFor` 用 `failures` 直接当索引 | 第 1 次失败白扣 5 秒冷却 | 索引改 `failures - 1` |
| 2 | `isSelectable` 只查 `isExhausted()` | 未配 budget 的渠道被配额硬失败后仍会被选中，**反复打一个已拒绝的 key** | 增加 `status === EXHAUSTED` 显式判断 |
| 3 | `planForModel` 返回克隆后调用方仍写克隆 | 故障转移看着在工作，**健康状态从未持久化** | 按 id 找回 live channel 再写 |
| 4 | SSE 块键只用 choice index | 同时带 reasoning+content 的 payload 粘成一个块，**reasoning 静默丢弃** | 键改为 `index:kind` |
| 5 | `rebuild()` 从挂载快照重建 | **配置热更新完全失效**，新增渠道永不出现 | 改为每次读 `currentConfig()` |
| 6 | 自定义错误对象只有 `code`，没有 `failure` 信封 | **所有错误码到达调用方时都变成 `UNKNOWN`** —— 配额耗尽、key 被拒、用户取消三者无法区分 | 补上冻结的 `failure` 快照 |
| 7 | `loadSchemastery` 只接受 `typeof === 'object'` | schemastery 实际导出**可调用命名空间**（`typeof === 'function'`），守卫拒绝真包 → `Config` 恒为 `undefined` | 接受 object 或 function |
| 8 | `createRequire` 只锚在 `import.meta.url` | `link:` 安装下 Node 按 **realpath** 求值，`import.meta.url` 指向源码目录（无 node_modules）→ 解析永远失败 | 多锚点：自身 URL → CWD → 全部祖先目录 |
| 9 | `normalizeConfig` 直接把 `config.channels` 当数组 | `.volatile()` 让**整个 config** 变成 `{get()}` 包装，`.channels` 是 `undefined` → **0 个渠道**，插件挂载成功但不服务任何模型 | 先解包 config 本身，再解包各字段 |

第 5–9 全部用回退验证过：还原修复 → 对应测试立刻失败。

### 一次把用户 DSH 启动搞崩的事故（诚实记录）

装进真实 profile 后 **DSH 无法启动**，弹窗报：

```
web boot: 1 entry did not activate
dsh-free-lm-router: loading
```

#### 查到的事实

1. **确证崩溃点是我** —— 日志点名 `dsh-free-lm-router`。
2. **状态是 fiber LOADING(1)**，不是 PENDING(0)。`dsh-host-plugin-inventory:51-58` 定义状态表，`dsh-app-boot:3932` 只把 PENDING/FAILED 算失败，LOADING 落到 `else` 报 `fiber state 1`。含义是**`apply()` 被进入但没结束**。
3. `inactiveDiagnostic`（`dsh-app-boot:3964`）格式是 `${id} (${name}): ${detail}`；日志里 `name` 为空、`detail` 是 `loading`，即报错文本就是状态名本身。

#### 我犯的两个错误

**错误一：假设了根因但没验证。** 我删掉 `ctx.inject(['settings'], …)` 并说"这就是原因"。但**没有证明**。后来在隔离 profile 里用**旧代码**重启，**照样启动成功**——所以那个 inject 不是根因。改动本身仍保留（它确实是不必要的风险），但性质是**防御性收紧，不是修复**。

**错误二：在生产 profile 里直接试。** 正确做法是先建隔离 profile。后来用的是 `DSH_HOME=<临时目录>` + `dsh rescue --from-default-profile web`，完全不影响主环境——这才是该一开始就做的。

#### 隔离验证的结果

| 测试 | 结果 |
|---|---|
| 隔离 profile + 本插件 | ✅ 启动成功 |
| 隔离 profile + 本插件 + boot-animation + cost-meter + free-search | ✅ 启动成功 |
| **旧代码**（带 inject）+ 隔离 profile | ✅ 也启动成功 → inject 不是根因 |
| 隔离 profile + 插件 + 自带 sample channels patch 配置 | ✅ 启动成功，`--dump-config` 显示渠道正确合成 |

**根因仍未确定。** 最可能是**你 profile 的状态**问题，而非插件代码：崩溃恢复对话框执行了"备份 profile patch"，把 `cordis.patch.yml` 从 79 行截断到 29 行。

#### 副作用与恢复

那次崩溃恢复**改动了 profile**：
- 丢失：`llm-pi-ai` 的 10 个 OpenRouter 免费模型配置、`desktop-context-menu: disabled: true`
- 已从备份 `cordis.patch.yml.bak-flr-20261015-223547` **完整恢复**（81 行、6 entry、10 模型）

**教训**：装任何插件到生产 profile 前先备份 `package.json` 与 `cordis.patch.yml`（我做了），并且**先在隔离 profile 试启动**（我没做，这是关键失误）。

### 缺陷 7–9 的由来：安装到真实 profile 才暴露

这三个是**只有真的装进 DSH 才会出现**的问题，单元测试和集成测试都覆盖不到，因为它们依赖 `link:` 安装的具体解析行为。

发现路径：`plugin_manager` 报告 entry **active**（插件挂载成功），但 `cordis_inspect_query(Config)` 报告 `status: "absent"`（设置表单消失）。逐层追下去才发现是两件事叠在一起：

1. `link:` 安装让 `import.meta.url` 指向**源码目录**而非 profile 的 `node_modules`（Node 默认解析 symlink realpath），所以 `createRequire(import.meta.url)` 从源码目录找 schemastery，永远找不到
2. 即使找到了，守卫写的是 `typeof builder === 'object'`，而 schemastery 导出的是**可调用命名空间**，`typeof` 是 `'function'`

而第 9 个更致命：`.volatile()` 加在**外层 object schema** 上时，投影出来的不是"字段各自包装"，而是**整个 config 一个 `{get()}` 包装**——`config.channels` 直接是 `undefined`。实测：

```
typeof config.channels      → undefined
Array.isArray(config.channels) → false
config.get().channels       → [ 真正的渠道数组 ]
```

后果是插件会**挂载成功、entry 显示 active、却一个渠道都没有**——最糟的一类失败：看起来在工作。

### 缺陷 6 的细节（最隐蔽的一个）

前 5 个是自有逻辑错误，第 6 个是**对平台契约的理解错误**，只有跑真实实现才能暴露。

`normalizeLlmFailure`（`dsh-llm/lib/types/adapter-failure.js:13-26`）的规则是精确的三段式：

1. `HarnessError` 实例 → 保留 `code`
2. 其他任何东西 → 归约成 `{ message, code: 'UNKNOWN' }`
3. **例外**：外部错误如果同时带一个 own-data 的 `failure` 属性，且其 `code` 与错误自身的 `code` **相等**，则保留

我原本设计的是"带 `code` 字段的普通 Error，契约等价"——这在第 3 条上就是错的。实测：

```
带 failure 信封      → {"message":"quota gone","code":"QUOTA","status":402}
只有 code 的普通错误 → {"message":"no envelope","code":"UNKNOWN"}
code 与 failure 不符 → {"message":"mismatched","code":"UNKNOWN"}
```

后果是**所有的错误分类全部失效**：`QUOTA`、`AUTH`、`ABORTED` 到达调用方时全是 `UNKNOWN`，而调用方（以及 `dsh-llm-retry` 的重试策略）是按 code 路由的。插件会"看起来正常工作"，但每一种失败都无法被正确响应。

修复：`llmError()` 额外挂一个冻结的 `failure = { message, code, status? }`，且必须与自身 `code` 一致。第 3 条那个相等校验说明 harness 是在防篡改，不是随便接受一个信封。

**覆盖面**：`lib/index.js` 里凭据路径的 `makeError` 改为委托给 `llmError`，所以这个信封只有一处实现。两条路径（上游失败、凭据缺失）都通过真实 harness 验证过码能活下来——凭证路径的测试也确认了移除信封就会失败。

## 6. 已确认的平台接口契约

> 全部读自 `_tools/asar/dsh/node_modules/@deepseek-ai/*/lib/`，是实测源码而非文档推测。

### 6.1 LLM adapter 契约（核心）

**注册**（`dsh-llm/lib/index.js:1833`）：
```js
const handle = ctx.llm.registerAdapter(['free-lm-pool'], adapter)
// handle()              → 注销
// handle.replace([...]) → 原子换路由集合（配置变更时用）
```

**约束**（`dsh-llm/lib/index.js:1858-1877`，全部硬校验，违反即抛 `INVALID_ADAPTER`）：
- `providers` 非空
- 路由名不与任何已注册 adapter 冲突 → 否则 `DUPLICATE_ADAPTER`（all-or-nothing）
- `adapter.providerInfo(provider)` 必须返回 `{id === provider, name 非空}`

**基类方法清单**（`dsh-llm/lib/index.js:1670-1740`，`class LlmAdapter`，可继承也可不继承）：

| 方法 | 必填 | 签名/返回 |
|---|---|---|
| `providerInfo(provider)` | 继承可用 | `{id, name}` |
| `providerRetryPolicy(provider)` | 继承可用 | retry policy 或 undefined |
| `imageRequestPricing(provider, model)` | 继承返回 undefined | 视觉 token 定价 |
| `listModels(provider)` | **必须实现** | `Promise<[{provider, id, name, inputModalities}]>`；返回空数组 = GUI 模型选择器里看不见 |
| `resolveModel(provider, model, signal)` | 继承可用 | `Promise<{provider, id, name, inputModalities, context:{contextWindow}, defaultMaxTokens?, reasoning?}>` |
| `prepareCall(provider, model, signal)` | 继承可用 | `{model, stream}`，绑定 adapter 代次 |
| `stream(options)` | **必须实现** | `AsyncGenerator<StreamChunk>` |

**`stream(options)` 的入参 `GenerateOptions`**（实测字段）：
`provider` / `model` / `messages`（持久 `Message`）/ `tools` / `toolHistory` / `temperature` / `maxTokens` / `reasoningEffort` / `sessionId` / `signal`。
不支持：`stop`（会抛 `UNSUPPORTED_OPTION`）。
`messages` **深度冻结**，adapter 只能读，不能改写。

**StreamChunk 词汇**（实测 `dsh-llm-deepseek/lib/index.js:1943-2002`）：

```
{ type: 'block-start', index, blockType: 'text'|'reasoning'|'tool-call' }
{ type: 'text-delta'|'reasoning-delta'|'tool-call-delta', index, text|argumentsDelta, id, name }
{ type: 'block-end', index, block: {...} }     ← 完整 content block
{ type: 'usage', usage: { inputTokens, outputTokens, cacheReadTokens?, cacheWriteTokens?, totalTokens } }
{ type: 'finish', reason: { kind: 'stop'|'tool-calls'|'max-tokens' }, replayState }
```

**顺序硬约束**：`usage` 必须在 `finish` 之前；`finish` 只能有一个且是最后一个。空响应（stop 但零 block）要抛 `LlmError(..., 'EMPTY_RESPONSE')`。

**失败传播（实测修正）**：adapter **可以抛错**，服务会接住并转成终止 `finish` 分片：

```
{ type: 'finish', reason: { kind: 'error', failure } }     // 一般失败
{ type: 'finish', reason: { kind: 'aborted', failure } }   // signal.aborted 或 code === 'ABORTED'
```

`ctx.llm.stream()` **不会抛**，调用方按 `reason.kind` 路由。但错误码要活下来必须满足 `failure` 信封规则——见 §5.1 缺陷 6，这是本项目最隐蔽的一个坑。

**每个上游 HTTP 请求必须带** `attributionHeaders()`（`dsh-llm/lib/index.js:877`，就是 `user-agent: deepseek-harness/<version> (+url)`）。这是平台强制要求。

**凭据解析**：adapter 内部自己调 `ctx.credentials.resolve(credentialRef('XXX_API_KEY'))`，拿到值后过 `assertUsableApiKey()`（可打印 ASCII、非空）。解析失败抛 `MISSING_CREDENTIAL`。

### 6.2 token meter 消费

`ctx.tokenMeter.measure(session)` 返回 `{totalTokens, surfaceTokens, nodes}`，回放持久日志、确定性、零模型调用。账本模块可以直接吃它，但它是**启发式**（CJK 和 JSON schema 在 4字符/token 下严重低估），所以账本以 provider 报告的 `usage` chunk 为准、token meter 为辅。

### 6.3 凭据与配置文件

- 存储优先级：启动环境 > 已存文件 > 项目 `.env` > home `.env`
- `ctx.credentials.set/unset/describe/resolve` + 记录 API `readRecord/describeRecord/listRecords/modifyRecord/deleteRecord`
- 配置文件**绝不能含密钥**，只写 `apiKeyEnv: XXX_API_KEY` 引用名

### 6.4 HTTP 路由

`ctx.webServer.register({kind:'exact'|'prefix', path, handler})` → 返回 disposer。**重复 path 抛错**，路由前缀必须全局唯一。匹配顺序：exact 全表 → 最长 prefix → fallback。

**插件入口模式**（实测 `dsh-llm-pi-ai/lib/index.js:2491,2531`）：
```js
export const name = 'free-lm-router'
export const inject = ['llm']
export const Config = z.object({ channels: z.array(z.object({...})) })

export function apply(ctx, config) {
  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })
  // 动态读配置：config.channels.get() 每次拿最新值
  // 配置变更时重注册：
  ctx.on('loader/volatile-update', () => { ensureRegistration() })
}
```

**凭据解析的完整实现**（实测 `:2563-2569`，直接照抄这个模式）：
```js
const resolveApiKey = async (provider, profile) => {
  const ref = profile.apiKeyEnv
  if (ref === undefined) return undefined
  const credentials = ctx.get('credentials')          // 可选依赖，用 get 不用 inject
  const hit = credentials !== undefined
    ? (await credentials.resolve(ref))?.value
    : launchEnvironmentOf(ctx).get(ref)?.value
  if (hit !== undefined && hit.length > 0) return assertUsableApiKey(hit, 'free-lm-router', ref)
  throw new LlmError(`...no credential for route "${provider}"`, 'MISSING_CREDENTIAL')
}
```

**关键工程决策**：
- `settings` 用 `ctx.inject(['settings'], ...)` + `configure({auto:false})` 而不是把它写进 `inject`——避免 settings 未就绪时插件永久 pending
- 登录/OAuth 不做：只支持 `apiKeyEnv`
- route 名用 `free-lm-pool`，与 `llm-pi-ai` 的目录路由、`llm-deepseek*` 的 `deepseek-official` 完全不冲突

### 6.7 会话读取（记忆库 P3 用）

- `ctx.sessions` 的 `get/list` **只覆盖进程内 live session**，读历史必须走 `ctx.sessionQuery`
- `ctx.sessionQuery` 方法：`listSessions` / `readSession(id)` / `filterSessions` / `filterEvents` / `readEvent` / `observeSession` / `traceSession`
- **关键词 + 时间范围检索** `searchSessions`/`searchEvents` 只有 sqlite 后端提供，需组合挂载 `dsh-session-query-sqlite`（FTS5）
- 已知坑：`readSession`/`filterEvents` 每调一次加载完整 log，大历史很贵；cursor 有 generation 约束，失效要重试（`STALE_CURSOR`）
- 无调用方鉴权（可信 context 级基础设施），我们的 HTTP 路由仍需自己做 loopback 栅栏

### 6.8 上下文注入（记忆库 P3 用）

已存在的注入机制，按干净程度排序：

| 机制 | 位置 | 第三方可用 |
|---|---|---|
| `agent/pre-step` 监听器返回 `{...decision, messages: entered}` | 替换/追加进入 step 的 user 消息批次 | ✅ 最干净，`dsh-agent-instructions/lib/index.js:1271-1289` 同款 |
| `ctx.systemPrompt.section/context/variable` | system prompt | ✅ |
| `ctx.sessions.registerMessageProjection` | 改写 `deriveMessages()` 投影 | ✅ 每 event type 唯一 |
| `ctx.skills.register` | skill 目录 user 消息 + `<skill_content>` tool result | ✅ 适合稳定可命名条目，不适合逐会话增量记忆 |
| `dsh-hook-protocol` | Claude Code/Codex 桥 | ⚠️ **不能改写请求**（`updatedInput` 解析后不生效），只能 block/deny/注入附加文本 |

结论：记忆库注入用 `agent/pre-step` 监听器。

### 6.9 自定义投影单元（账本 P2 可选加速）

```js
const dispose = ctx.sessionProjections.register({
  key, stateVersion, stateSchema,
  init(header, inheritedEventCount),
  apply(state, event)   // 同步；无关事件必须返回同一引用
})
```
读侧 `snapshot(session, keys)` / `onChanged(listener)` / `stateOf(session, key)`。
注意注册表是**进程级**：任何 preset 注册的键出现在每个 session snapshot，不能把"键存在"当能力开关。

### 6.10 client 端挂载契约（调研结论）

**入口**：`window.__ModuleLoader__.load({ id, factory })`。`factory(require)` 同步、记忆化，exports 必须含：
- `name`（= loader entry id）
- `inject`：**cordis 服务名数组，必需**，缺失会永久 pending。没有 optional 写法，可选服务一律 `ctx.get(name)` + undefined 判断
- `apply(ctx)`

**平台 seed 白名单**（`PLATFORM_MODULES`，实测自 web bundle）：
`react`、`react/jsx-runtime`、`react-dom`、`react-dom/client`、`@deepseek-ai/cordis`、`@deepseek-ai/dsh-client-store`、`@deepseek-ai/dsh-client-ui-slots`、`@deepseek-ai/dsh-client-ui-primitives`、`@deepseek-ai/dsh-client-ui-dockkit`。
其他模块一律 require 不到（除非别的 client 插件已注册）。

**slot 注册 API**：`ctx.slots.register(options, component) → disposer`；`ctx.slots.inject(key, cb) → disposer`（等父级声明后再注册，官方标准写法）。
options：`name`（必须已被父级 children 声明）/ `id`（list 必需）/ `key`（keyed 必需）/ `order` / `label` / `priority` / `inject` / `children` / `store` / `select`。
kind：single / list / keyed / chain。可用 slot 名清单在 `dsh-cordis-client-runner\lib\client.js:2363` 的 `CLIENT_SLOT_API`（98 条，每条含 kind/scope/例子）。

**三个挂载点的实际写法**：
1. 左侧主面板（big-fat-fish 同款，`dsh-big-fat-fish\lib\client.js:1074-1088`）：
   `slots.register({name:'sidebar.panellist', id:'<my-id>', order:90}, Icon)` + `slots.register({name:'main', key:'<my-id>'}, Panel)`
2. 右栏 tab（三步，见 `dsh-client-ui-sidebar-terminal\lib\client.js:438-489`）：
   `ctx.sidebarRightTabs.register({id,kind,multiple,priority,title,guide})` → `slots.inject('sidebar.right.pane.tab', ...)` → 注册 `.title`
3. 设置页（voice-memory 同款，`dsh-voice-memory\client.js:942-985`）：
   `slots.inject('settings.section', () => slots.register({name:'settings.section', id:'<my-id>', order:42, label:()=>t('nav'), inject:()=>({t})}, Section))`

**`dsh.client.inject` 限制**（`dsh-client-modules\lib\index.js:415-437`）：
- 必须是**精确包名**（不带子路径/URL；`<pkg>/client` 归一化为裸名）
- 必须是本页启动图里已启用且声明了 `dsh.client.platform:'web'` 的 row
- **不得自请求**、不得有同步环、非字符串数组直接拒绝
缺失提供方会让整个组合失败——所以它和 host 端 `inject` 一样要保守。

**client↔host 通信手段**（按我们用途排序）：
1. 自己的 HTTP 路由：host 注册，client `fetch('/free-lm-router/api')`。最直接，P0 就够用
2. `ctx.remote.<namespace>`：typed remote 调 host 服务，命名空间清单见 `dsh-api-remotes\lib\client.js` 的 `TYPERT_REMOTE*`（含 `llm`、`settings`、`credentials`、`session` 等）。用法 `await ctx.remote.llm.listProviders()`，须在 `exports.inject` 写 `"remote.llm"`
3. `defineStore({init,persist,actions}).create(scopeKey)`：客户端 store，持久化仅 localStorage
4. 动态 Cordis Guard 私有 RPC（host.call）

**关键限制**：client 和 host 是**两棵独立 Cordis 树**，client 的 `ctx` 只有自己树内的服务（`layout`/`locale`/`sessions`/`slots`/`theme`/`timer`/`uiWorkspace`/`workspaces`），**没有 llm**。桥接 host 服务的唯一途径是 `ctx.remote.<ns>`，不是同名 ctx 属性。
