# dsh-free-lm-router

免费渠道聚合路由 — 把 OpenAI 兼容的免费 LLM 端点注册成 DSH 的一等模型，多渠道优先级自动故障转移，附带 token 用量账本。

Free-channel aggregator for DeepSeek Harness: registers OpenAI-compatible free endpoints (智谱 GLM、硅基流动、Groq、Cloudflare、ModelScope、NVIDIA NIM…) as first-class DSH models, with priority failover, per-channel daily budgets, and a usage ledger.

---

## 它解决什么问题

你手上有一堆免费 key，但 DSH 只会调 DeepSeek 官方。在此之前只有两条路：起一个外部代理改 `baseURL`，或者干脆用不上。这个插件把免费端点直接注册进 `ctx.llm` —— 它们出现在模型选择器里，和 DeepSeek 官方模型并列，选什么飞什么。

```
你的 cordis.yml                        DSH 模型选择器
─────────────────────────────         ─────────────────────
modelscope   → DeepSeek-V4.1-Flash ┐  ├─ deepseek-chat
zhipu        → glm-4.7-flash       ├→ ├─ DeepSeek V4.1 Flash
siliconflow  → DeepSeek-V3         ┘  ├─ glm-4.7-flash
                                      └─ DeepSeek V3
```

## 渠道速查（全部实测，非转载）

下表每个端点都是从**中国大陆网络、无代理**逐个探测过的，每个模型 ID 都是从各家 `/v1/models` **实拉**的（不是抄博客），限流行为也实测过。

### ⭐ 免注册、免 key —— 装了就能用

| 渠道 | 额度（实测） | 可用模型 |
|---|---|---|
| **OVHcloud AI Endpoints** | **匿名 2 请求/分钟/IP/模型**，无需注册 | Llama 3.3 70B、gpt-oss 120B/20B、Qwen3.5-397B、Qwen3.8-27B、Mistral Small 3.2…（共 22 个） |

**这是唯一一个零门槛的渠道**，所以插件现在的默认第一优先级就是它 —— 装完重启就能在模型选择器里用，不用先去注册任何东西。

**关键发现：限流是「按模型」算的。** 实测连打同一个模型第 2 次就 429，但同一分钟打 4 个**不同**模型全部 200。所以 22 个模型 = 22 份独立额度，配合本插件的故障转移正好串起来用。

> 官方文档确认：`Anonymous: 2 requests per minute, per IP and per model. Authenticated with an API access key: 400 requests per minute.`

### 需要免费 key（都无需绑卡）

| 渠道 | 免费额度 | 一个 key 覆盖 | 领 key |
|---|---|---|---|
| **魔搭 ModelScope** ⭐ | 2000 次/天（单模型 500 RPD） | DeepSeek-V4、Qwen3.8、GLM-4.7、MiniMax | [modelscope.cn](https://modelscope.cn/my/myaccesstoken) |
| **智谱 GLM** | Flash 系列永久免费 | GLM-4.7-Flash（200K 上下文） | [open.bigmodel.cn](https://open.bigmodel.cn/usercenter/apikeys) |
| **硅基流动** | 1000 RPM / 50K TPM（免费层里最高） | DeepSeek、Qwen、GLM、BGE | [cloud.siliconflow.cn](https://cloud.siliconflow.cn/account/ak) |
| **NVIDIA NIM** | 无信用卡，40 RPM | **81 个模型**：DeepSeek-V4.1、GLM-5.3、Kimi-K2.6、Nemotron-253B | [build.nvidia.com](https://build.nvidia.com/settings/api-keys) |
| **SambaNova** | 注册送额度 | DeepSeek-V3.2、Llama-3.3-70B、gpt-oss-120b（6 个） | [cloud.sambanova.ai](https://cloud.sambanova.ai/) |
| 阿里云百炼 | 每模型 100 万 token / 3 个月 | qwen3.8、DeepSeek-V4、Kimi、GLM | [bailian.console.aliyun.com](https://bailian.console.aliyun.com/) |
| 火山方舟（豆包） | 每模型 50 万 token | doubao、Seed-OSS | [console.volcengine.com](https://console.volcengine.com/ark) |
| 百度千帆 | ERNIE-3.5/Speed 永久免费 | ERNIE 系列 | [console.bce.baidu.com](https://console.bce.baidu.com/qianfan/) |
| 月之暗面 Kimi | 新用户 500 万 token | K2.5/K2.6（256K） | [platform.moonshot.cn](https://platform.moonshot.cn/) |
| 阶跃星辰 / 百川 / 面壁 / 商汤 / DMXAPI | 各有免费额度 | Step / Baichuan / MiniCPM | 各自控制台 |

⚠️ **智谱的「1 路并发」是硬限制**：同一时刻只能有一个请求在飞，适合串行调试，不适合并发。所以默认配置把它排在 OVHcloud 和魔搭之后。

### ❌ 本机实测不可达（别配，会每次多一个连接超时）

```
Groq              HuggingFace        Google AI Studio   Mistral
GitHub Models     AIHubMix           opencode.ai        raw.githubusercontent.com
```

需要代理才能用。如果你不翻墙，配了只会拖慢每次请求。

## 安装

```bash
# 从 GitHub 安装（推荐）
dsh plugin --profile web add github:JAKE1266/dsh-free-lm-router
```

本地开发（用你自己的克隆路径）：

```bash
dsh plugin --profile web add link:C:/path/to/dsh-free-lm-router
```

**装进真实 profile 前，先跑 preflight**（理由见下文"一次真实事故"）：

```bash
node test/preflight-boot.mjs
```

### 零配置起步

装完重启就能用 —— `ovhcloud-free` 渠道不需要任何 key。打开模型选择器能看到：

```
Llama 3.3 70B (免 key)
gpt-oss 20B (免 key)
Qwen 3.5 9B (免 key)
Mistral Small 3.2 (免 key)
```

### 再加需要 key 的渠道

**绝不写进配置文件**。编辑 `~/.dsh/.credentials.yaml`：

```yaml
refs:
  MODELSCOPE_API_KEY: ms-xxxxxxxx
  ZHIPU_API_KEY: xxxxxxxx.xxxxxxxx
  NVIDIA_API_KEY: nvapi-xxxxxxxx
```

或者导出到启动 DSH 的环境（PowerShell）：

```powershell
$env:MODELSCOPE_API_KEY = "ms-..."
```

未配置的渠道会被跳过（抛 `MISSING_CREDENTIAL` 后故障转移继续），所以留着没申请的渠道只多花一次尝试。

## 配置

在 `cordis.yml`（或任意合并进 profile 的 patch）里声明渠道：

```yaml
- name: 'dsh-free-lm-router'
  config:
    channels:
      - id: zhipu
        displayName: 智谱 GLM
        baseURL: https://open.bigmodel.cn/api/paas/v4
        apiKeyEnv: ZHIPU_API_KEY
        priority: 10                # 数字越小越优先
        dailyTokenBudget: 1000000   # 0 = 不限
        models:
          - id: glm-4.7-flash
            name: GLM 4.7 Flash
            contextWindow: 200000

      - id: siliconflow
        displayName: 硅基流动
        baseURL: https://api.siliconflow.cn/v1
        apiKeyEnv: SILICONFLOW_API_KEY
        priority: 20
        models:
          - id: deepseek-ai/DeepSeek-V3
            contextWindow: 128000

    ledger:
      enabled: true
      retentionDays: 90

    routes:
      enabled: true
```

字段说明：

| 字段 | 必填 | 含义 |
|---|---|---|
| `id` | ✅ | 渠道唯一 id，健康状态按它持久化 |
| `baseURL` | ✅ | OpenAI 兼容的 API 根（末尾 `/v1` 可省可带） |
| `apiKeyEnv` | | 凭据引用名，**不含密钥本身** |
| `models` | ✅ | 这个渠道能提供哪些模型；`contextWindow` 可选 |
| `priority` | | 越小越先用，默认按声明顺序 10/20/30… |
| `dailyTokenBudget` | | 当日 token 上限，0 表示不限 |
| `headers` | | 额外注入每个请求的头（如 Cloudflare 的账号段） |
| `timeoutMs` | | 空闲超时，默认 120000 |

**改配置即时生效**：加一个渠道，模型选择器里立刻出现，不用重启。删一个，它立刻不再被提供。

## 故障转移

每个失败都由平台稳定的错误码分类：

| 上游返回 | 分类 | 渠道状态 |
|---|---|---|
| HTTP 401/403 | `AUTH` | **exhausted**（退出轮换，设置页报错） |
| HTTP 402 | `QUOTA` | **exhausted** |
| HTTP 429 | `RATE_LIMIT` | **cooling**（按退避阶梯 5s/15s/60s/300s/900s） |
| HTTP 5xx、超时、连接失败 | `SERVER`/`TRANSPORT` | **cooling** |
| 达到当日 `dailyTokenBudget` | 预算耗尽 | **exhausted**（UTC 0 点自动复活） |

要点：**每个渠道各带自己的 key**，所以 zhipu 的 key 失效完全不影响 siliconflow —— 插件跳过坏渠道继续跑到能用的那个。用户只在"全部渠道都挂了"时才看到错误，而错误信息列出每个渠道失败的原因。

## 用量账本

每次调用成功后追加一条 JSONL 到 `$DSH_HOME/free-lm-router/usage/YYYY-MM-DD.jsonl`：

```json
{"ts":1760230000000,"day":"2026-10-12","channel":"siliconflow","model":"deepseek-ai/DeepSeek-V3","provider":"free-lm-pool","input":1234,"output":567,"cached":0,"total":1801}
```

按天分文件，`retentionDays` 到期整文件删除。账本是 **append-only** 的：已记录的用量不会被改写，否则崩溃一次就等于给用户重复计费。

界面上看（侧边栏 → Free LM Router → Usage 页）：按天柱状图 + 按渠道排名 + 按模型排名。

## HTTP 接口

prefix `/free-lm-router/api`，全部经 loopback/trusted-host 栅栏（DNS rebinding 防护，非认证）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/status` | 渠道清单 + 健康状态 + 今日 token 用量 |
| GET | `/usage?days=30` | 账本汇总（总量 / 按天 / 按渠道 / 按模型） |
| POST | `/channels/:id` | `{"action":"enable"\|"disable"\|"reset"}` |

> 密钥永远不出现在 response 里：只报 `apiKeyEnv` 这个**变量名**，值由 host 端解析，界面无从显示也无法泄露。

## 设计要点

**为什么只注册一个 provider route（`free-lm-pool`）**，而不是每个渠道一个：`ctx.llm.registerAdapter` 对重复路由名 all-or-nothing 抛 `DUPLICATE_ADAPTER`。一个恒定路由 + 模型 id 全局唯一，让渠道增删变成 `listModels` 的变化，而不是重新注册。

**为什么 `stream()` 内部自己做 HTTP**：adapter 契约允许直接 fetch OpenAI 兼容端点（`dsh-llm-deepseek` 同款做法），这是唯一能把任意免费渠道接进来的路径。每个上游请求都带 `attributionHeaders()`（平台强制）。

**为什么不依赖任何运行时包**：`dsh-big-fat-fish` 的实测记录显示，顶层静态导入解析不到的包会在**模块求值阶段**抛错，cordis 还没调用 `apply`，插件静默不激活。所以 schemastery、dsh-llm 全部懒解析，缺失只丢功能不丢插件。

**为什么 quota/auth 失败不阻止下一渠道**：渠道各带自己的 key。alpha 的 key 失效不代表 beta 也不能用 —— 停在整个循环会让用户明明有可用渠道却拿到一个错误。坏渠道被 exhausted 移出轮换，下一个请求不再试它。

**纯文本，拒绝图片**：免费渠道全部是文本模型。带图片的请求抛 `UNSUPPORTED_CONTENT`，而不是把文字发过去 —— 那会得到一个关于模型根本没看到的图片的自信回答。

## 测试

```bash
node test/run.mjs            # 132 项：integration / index / adapter / router / wire / store
node test/verify.mjs         # 两半契约：语法、loader entry、slot 挂载、manifest
node test/live-smoke.mjs     # 对一个真实免 key 端点跑一次完整请求（需要联网）
node test/preflight-boot.mjs # ⚠️ 装进真实 profile 前必跑：起一个一次性 profile 真启动
```

`test/live-smoke.mjs` 是唯一联网的测试，故意不进默认套件（`run.mjs` 必须能离线跑）。它打的是 OVHcloud 的**匿名**端点 —— 因为那个端点不需要任何 key，这个测试也就不需要任何密钥就能验证整条链路：

```
live smoke: POST https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions  model=Meta-Llama-3_3-70B-Instruct
ok    8 chunks: block-start -> text-delta -> text-delta -> … -> block-end -> …
ok    assembled text: "SMOKE OK"
ok    the harness assembler built 1 block(s): text
LIVE SMOKE OK — a real keyless model answered through the adapter
```

它用 harness **自己的** `BlockAssembler` 校验块边界，所以断言的是真协议而不是自说自话。撞上限流时会报 `SKIP` 并以 0 退出（匿名层 2 请求/分钟/模型，撞上是时序问题不是缺陷）。

测试在进程内运行，不起服务、不联网（`node --test` 在这个环境会 `spawn EPERM`）。覆盖分六层：

| 文件 | 覆盖 |
|---|---|
| `test/integration.test.mjs` | **对真实 harness**：加载安装目录里真正的 `dsh-llm` + `cordis`，跑通 `registerAdapter → listProviders → resolveModelInfo → prepareCall → stream → BlockAssembler` |
| `test/index.test.mjs` | **`apply()` 本体**：路由注册、配置热更新、HTTP 栅栏、凭据解析、健康持久化、卸载路径 |
| `test/adapter.test.mjs` | 真实 `stream()` 对着桩 `fetch`，断言 chunk 序列这个协议本身 |
| `test/router.test.mjs` | 冻结时钟下的状态机：退避阶梯、每日预算、渠道选择 |
| `test/wire.test.mjs` | 两个方向的翻译：Message→OpenAI 请求体、SSE→StreamChunk |
| `test/store.test.mjs` | 原子写、损坏文件降级、截断行容错、保留期清理 |

### preflight：为什么必须跑

**一个 fiber 没 settle 的插件会让整个 DSH 拒绝启动。** 开发这个插件时真的发生过一次 —— 你的桌面端弹出「应用无法启动或已意外停止」，只能手动禁用插件才能恢复。

`test/preflight-boot.mjs` 用**一次性 `DSH_HOME`** 完整走一遍：

```
创建临时 profile → 装入本插件 → 合成配置树 → 真启动并确认在服务
```

它不读也不写任何真实 profile，结束时清理干净（Windows 上用 `taskkill /T` 杀进程树，否则孤儿进程会吊住脚本）。**任何插件改动后、装进真实 profile 前，先跑这个。**

```bash
node test/preflight-boot.mjs          # 完整启动
node test/preflight-boot.mjs --dump   # 只合成配置，不启动（快）
```

退出码 0 才去装。

集成测试在找不到 DSH 安装目录时**自我跳过而非失败**，可用 `DSH_APP_NODE_MODULES` 指向别的构建。

`apply()` 那层尤其重要：它抛出的异常发生在 cordis 挂载任何东西之前，插件会**静默不激活**，没有任何地方说明原因。

这些测试抓到过 9 个真实缺陷：

1. 冷却阶梯差一错误 —— 第 1 次失败白扣 5 秒冷却
2. 配额耗尽的渠道没被移出轮换（`isExhausted()` 在没配 budget 时恒 false）
3. `planForModel` 的克隆污染健康状态 —— 故障转移看着在工作，实际从未持久化
4. 单条 SSE payload 同时带 reasoning 和 content 时块键冲突，reasoning 被静默丢弃
5. **配置热更新是坏的** —— `rebuild()` 从挂载时的快照重建，新增渠道永远不出现
6. **所有错误码都变成 `UNKNOWN`** —— 自定义错误对象缺少 harness 要求的 `failure` 信封
7. **`Config` 恒为 `undefined`** —— schemastery 导出的是可调用命名空间，守卫只认 object
8. **schemastery 解析永远失败** —— `link:` 安装下 `import.meta.url` 指向源码目录而非 profile
9. **`.volatile()` 让渠道数为 0** —— 整个 config 是 `{get()}` 包装，`.channels` 是 `undefined`

第 6 个最隐蔽，也最能说明集成测试的价值：前 5 个是自有逻辑错误，doubles 抓得到；第 6 个是对平台契约的理解错误，**只有跑真实实现才能暴露**。

第 7–9 个更极端：它们**只有真的装进 DSH 才会出现**，依赖 `link:` 安装的具体解析行为。表现是插件 entry 显示 `active`（挂载成功）但**一个渠道都没有**——最糟的一类失败：看起来在工作。

第 5–9 全部用回退验证过：还原修复 → 对应测试立刻失败。

## 一次真实事故（以及为什么有了 preflight）

装进真实 profile 后 **DSH 无法启动**，报 `dsh-free-lm-router: loading`。

查明的事实：状态是 fiber **LOADING(1)**，即 `apply()` 被进入但没结束（`dsh-app-boot:3932` 只把 PENDING/FAILED 算失败，LOADING 落到 `else`）。

我用隔离 profile 做了对照实验，结果**推翻了自己的假设**：

| 测试 | 结果 |
|---|---|
| 隔离 profile + 本插件 | ✅ 启动成功 |
| 隔离 profile + 本插件 + 3 个其他插件 | ✅ 启动成功 |
| **旧代码**（带我怀疑的那行 inject）+ 隔离 profile | ✅ 也启动成功 → **那个 inject 不是根因** |

**根因未确定。** 最可能是 profile 的状态问题：崩溃恢复对话框执行了「备份 profile patch」，把 `cordis.patch.yml` 从 79 行截断到 29 行。

这次事故的两个教训都写进了代码和文档：

1. **别在生产 profile 里试插件** → 于是有了 `test/preflight-boot.mjs`
2. **别在没验证前宣布根因** → 我一度说"这就是原因"，对照实验证明是错的

## 已知限制

- **单 adapter 进程**：多个渠道各自的限流策略不变，但 `providerRetryPolicy` 返回 undefined，把重试交给故障转移而不是重试同一个死端点
- **不走流式首 token 计时**：idle watchdog 是空闲超时（默认 300s），不是总超时
- **模型 id 跨渠道必须唯一**：重复会让一个渠道被永久遮蔽，`apply` 会拒绝重复项
- **无 OAuth 登录**：只支持 `apiKeyEnv` 引用

## License

MIT
