# dsh-imessage — iMessage 插件

把 iMessage 收发完整接入 DeepSeek Harness（dsh）：**RPC 监听入站 → 按 handle 路由工作区 → agent 处理 → 自动回复**。作为 web profile 的 host 插件随 `dsh web` 启停，零 dsh 框架改动。

## dsh 版本兼容性

**要求 dsh ≥ 0.1.7-rc.1**。当前实际运行在 **0.2.2-rc.3** 上（2026-11-20 核对）。

> 兼容性不是靠版本号猜的，三个 peer 依赖实测都满足声明范围：
> `@deepseek-ai/cordis` `^4.0.1` → 4.1.0 · `dsh-typert-protocol` `>=0.1.0-rc.6` → 0.2.2-rc.3 ·
> `schemastery` `>=3.18.0` → 3.19.0。
> 运行证据：`err.log` 里 `disabling profile plugin` 重启后零新增，且「末条没有正文 → 重试 N/5」
> 日志正常刷出 —— 说明空回复重试这条链路是活的。
>
> ⚠️ `dsh-typert-protocol` 的 `>=0.1.0-rc.6` 是**开放下界**，pre-1.0 的 minor 升级按 semver
> 可以 breaking，它不提供任何保护。升级 dsh 后要真跑一次收发，不能只看版本号比对。

- **`ctx.settings.register()` 已移除**（2026-09-24）：原 `imessage` settings namespace 并入插件 `Config`，可热改字段标 `.volatile()`；`inject` 去掉 `settings`。
- **Typert strict codec 必须带 `create()` 工厂**（0.1.7 客户端校验）。
- **`lib/gateway-core.mjs` 两处健壮性修复**（2026-09-24，均导致「发『停止』→ 整个 dsh 重启」）：
  - `task.finally(cb)` 会把 `_deliver` 的 rejection 泄漏成**未处理拒绝**，二次升级为 `dsh: fatal load failure` 让进程退出 → 改用 `then(noop, noop)` 先行吞错，清理逻辑照常；
  - `reason !== undefined` 放行了 `null`，随后 `reason.kind` 抛 `TypeError` → 改为可选链取一次 `reasonKind`，判断与日志插值共用。

## 架构

```
dsh web 进程（LaunchDaemon，KeepAlive）
└── dsh-imessage 插件
    ├── GatewayCore（lib/gateway-core.mjs）—— 消息接收核心
    │   ├── spawn imsg rpc --db chat.db --json   ← 入站监听
    │   ├── watch.subscribe 订阅 → 收到外部消息（过滤 is_from_me）
    │   ├── 按 sender handle 查路由表 → 定位工作区
    │   ├── 停止指令拦截（busy 时整条精确命中 → cancel + 清排队）
    │   ├── 会话重建拦截（整条精确命中 → 释放旧 agent + 备份 + 归档 → 下条消息换新 id）
    │   ├── agents.create/resume + followup 投递 → 取回复
    │   ├── session/event 订阅 → 出站队列（FIFO）→ assistant 回复 / 🔧 工具提示 / 压缩进度
    │   └── RPC send 回发  → 自动回复
    ├── Typert remote "imessageGateway"（getConfig/setConfig）→ 配置页
    └── 全局 message 工具（任何 agent 可主动发 iMessage）
```

- **入站**：`imsg rpc` 订阅全部会话，流式推送新消息
- **路由**：`settings.yaml` 的 `imessage:` 段 → `routes`（handle → 工作区路径）。key 可用英文或中文逗号分隔多个 handle（同一 key 共用该工作区）；重复 handle 以先出现者为准并告警
- **会话复用**：同一工作区共用一个会话，标题固定为 `iMessage`（默认 id `imessage-<工作区目录名>`）；映射 id 未归档且 live/persisted 就复用，否则分配新 id 后 resume / create（见「会话重建」节）
- **停止指令**：agent 忙碌时整条消息精确命中停止词（多语言词表，含 `/stop`）→ 立即中断当前轮并作废排队消息，无需 web 停止按钮（详见下文「停止指令」节）
- **会话重建**：整条消息精确命中重建词（多语言词表）→ 释放旧 agent、备份并归档当前会话、作废排队消息，**下一条消息**用新 id 开启全新会话（详见下文「会话重建」节）
- **归档迁移**：原会话被 UI 归档后不再 resume，自动新建会话并持久化映射（`~/.dsh/imessage-gateway-state.json`），新消息延续新会话
- **压缩通知**：上下文压缩（自动触发，就发生在对话进行中）时，把「正在压缩」与压缩量／失败原因发到 iMessage（详见下文「上下文压缩通知」节）
- **已读回执**：收到外部消息后立即发 read（`imsg status --json` 探测 `read_receipts`，支持才启用）
- **typing（keepalive 机制，与 OpenClaw 一致）**：收到消息即发 `typing: true`，此后每 3s 续发一次刷新 iOS 显示；deliver 完成（或同 sender 并发全部结束）时清除定时器并发一次 `typing: false`。经 `_typingChain` 串行保证 on/off 顺序；不再按 `step/start|step/end` 事件开关
- **出站**：RPC `send`；网关以 root 运行时经 `sudo -u <user>` 降级执行。`plainText` 默认开启，出口统一把 Markdown 转纯文本并剥除 emoji（防 macOS Messages 渲染带 emoji 的富文本闪退）
- **共存**：与 OpenClaw 各自多读 chat.db，互不互斥（同一消息两边都可能回复）

## 目录

```
dsh-imessage/
├── index.js              # host 插件：Typert remote + GatewayCore 装配 + message 工具
├── client.js             # 浏览器 bundle：Settings → iMessage 网关 配置页
├── lib/gateway-core.mjs  # 消息接收核心（监听/路由/投递/出站/归档迁移）
├── cordis.patch.yml      # bundle patch（插入 host 插件行）
├── package.json
└── README.md
```

挂载：web profile（`~/.dsh/profiles/web/`）`package.json` → `dependencies["dsh-imessage"] = "link:<project>/dsh-imessage"`，bundles 列表含 `dsh-imessage`。

## 配置

`$DSH_HOME/settings.yaml` 的 `imessage:` 段（可在 web UI Settings → iMessage 网关 编辑）：

```yaml
imessage:
  routes:
    "+8613800000000": "/Users/<you>/dsh/mayacode"   # handle → 工作区
  imsgCmd: "sudo -u <you> imsg"   # 网关以 root 运行需降级；不配置则直接执行 imsg
  autoReply: true                  # 收到外部消息是否自动回复
  autoLaunch: true                 # imsg 自动注入：开启 = 启动时 + 定时检查注入状态，异常自动 imsg launch 恢复；关闭 = 不检查不注入
  healthIntervalMin: 5             # 注入检查间隔（分钟，1-60，仅 autoLaunch 开启时生效）
  # stopKeywords:                  # 可选：覆盖默认停止词表（不配 = 内置多语言表，见下节）
  #   - "停止"
  #   - "stop"
  # rebuildKeywords:               # 可选：覆盖默认重建词表（不配 = 内置多语言表，见下节）
  #   - "重建会话"
  # rebuildBackup: true            # 重建时先备份会话目录到 ~/.dsh/sessions-backup/（默认开）
  compactionNotice: true           # 上下文压缩时把过程与结果发到 iMessage（含失败原因；默认开）
```

运行时状态（勿手改）：`~/.dsh/imessage-gateway-state.json`（workspace → 当前会话 id，以及 sessionSenders）。

### 运行环境配置（环境变量）

所有个人路径均通过环境变量覆盖，代码不写死：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `IMSG_CHAT_DB` | `~/Library/Messages/chat.db` | chat.db 路径。网关以 root 运行时 `homedir()` 指向 `/var/root`，必须用此变量指向实际用户的 chat.db |
| `IMSG_CMD` | `imsg` | imsg 执行命令；root 运行需降级时配置 `sudo -u <your-user> imsg`（或直接在 settings.yaml 的 `imsgCmd` 配） |
| `IMSG_DEFAULT_WORKSPACE` | `~/dsh/default` | 路由表未命中时的默认工作区路径 |

## 启动 & 测试

网关随 dsh web 自动启停，无需手工启动。

```sh
sudo launchctl kickstart -k system/com.dsh.web   # 重启生效
ps aux | grep "imsg rpc"                          # 验证监听进程
# 端到端：从手机发一条 iMessage → 网关自动路由 + 回复
# 观察网关会话：ls ~/.dsh/sessions/*/ | grep gateway-
# 日志：/var/log/dsh-web.log（[im] 前缀）
```

## 注入自动恢复（autoLaunch）

Messages.app 的注入（`DYLD_INSERT_LIBRARIES`）可能因进程被杀/崩溃而丢失，导致 RPC 监听失效。`autoLaunch: true`（默认）时网关自动保障注入：

- **探针**：`imsg status --json` 的 `bridge_version >= 2` 判定注入正常（`advanced_features` / `message` 字段在未注入时仍返回 true，**不可靠**）
- **检查时机**：启动时 + 每 `healthIntervalMin` 分钟（1-60，默认 5）
- **自动恢复**：检测异常时执行 `launchctl asuser <uid> /usr/bin/sudo -u <you> /usr/local/bin/imsg launch`，最多重试 3 次（首次常超时，重试即成功）；恢复后自动重启 RPC 监听衔接新注入
- **日志**：注入正常时静默；异常时输出「注入检测异常，尝试自动恢复」→「注入已自动恢复」
- **关闭**：`autoLaunch: false` 后不检查也不自动注入（适合手动管理注入的场景）

> 实现要点（踩坑记录）：launch 必须在目标用户的 **GUI 会话上下文**执行（root 直接 `sudo -u` 会因无 GUI 上下文而超时失败），故用 `launchctl asuser <uid>`；且 launchd 服务 PATH 极简（无 `/usr/local/bin`），spawn 必须用**绝对路径**（否则 `posix_spawn ENOENT`）。

## 停止指令（消息通道中断）

agent 处理中（busy）时，向 iMessage 发送整条精确匹配停止词的消息即可中断当前轮，无需 web 停止按钮。语义参考 OpenClaw 的 `/stop`（`abort-primitives.ts`：整条精确匹配 + 仅 busy 时拦截 + 连排队消息一起丢弃）。

- **触发条件**：当前会话 agent `status === "running"` 且消息整条命中停止词表。**仅忙碌时拦截**；空闲时"停止"当普通消息投递（与 OpenClaw 一致）
- **匹配规则**：整条消息规范化（小写 / 去空白 / 去尾部标点）后**精确匹配**——`"停止。"`、`"STOP!"` 都触发；`"这个功能怎么停止"` 这类含关键词的普通句子**不触发**（防误伤）
- **行为**：`agent.cancel()` 中断当前轮 + 递增该 sender 的 deliver 代次、作废已在串行链上排队的旧消息（停止前发的其它消息不再投递）+ 回复 `⏹ 已停止`
- **默认词表**（`DEFAULT_STOP_KEYWORDS`，参考 OpenClaw 多语言 ABORT_TRIGGERS）：
  - 中文：`停止` `停下来` `暂停` `停一下` `别做了` `算了` `取消`
  - 英文：`stop` `/stop` `esc` `abort` `wait` `exit` `interrupt` `halt` `stopp` `pare`
  - 日文：`やめて` `止めて`；俄文：`стоп` `остановись` `останови` `остановить` `прекрати`
  - 西/法/德：`detente` `deten` `detén` `arrete` `arrête` `anhalten` `aufhören` `hoer auf`
  - 印地：`रुको`；阿拉伯：`توقف`
- **自定义**：`imessage.stopKeywords`（字符串数组）配置后**整体覆盖**默认表（settings.yaml 手改；配置页暂未加 UI，热更新即生效）

## 会话重建（释放旧 agent + 备份归档 + 换新 id）

会话历史过长、或想彻底甩掉旧上下文时，向 iMessage 发送整条精确匹配重建词的消息即可：**释放旧 agent → 备份 → 归档当前会话 → 下一条消息用新会话 id 开启全新会话**。GUI 里点「归档 / 新建」能做同样的事，这个关键词是给消息通道用的。

- **触发**：消息整条命中重建词表。**不要求 agent 忙碌**——任何时刻都能翻新
- **匹配规则**：与停止指令共用 `normalizeKeyword`（小写 / 统一撇号 / 折叠空白 / 去尾部标点）后**精确匹配**——`"重建会话。"`、`"Rebuild Session!"` 都触发；`"我要重建会话"`、`"重建会话吧"` **不触发**（精确匹配的代价：关键词出现在句子里不算）
- **默认词表**（`DEFAULT_REBUILD_KEYWORDS`）：
  - 中文：`重建会话` `重开会话` `重新开会话` `重置会话` `新会话` `新建会话` `换个会话` `换会话` `重来`
  - 英文：`rebuild session` `reset session` `new session` `restart session` `new chat` `reset chat`
- **自定义**：`imessage.rebuildKeywords`（字符串数组）整体覆盖默认表；`imessage.rebuildBackup: false` 关闭备份
- **行为（四步）**：
  1. 中断正在跑的轮次（`cancel({kind:'disposed'})` 并等 idle，不能一边往旧会话写、一边把它归档）
  2. 释放本网关持有的旧 agent：对 `agents.create/resume` 返回的 `AgentHandle` 调 `dispose()`（停 loop、等退出、注销 agent、关闭写句柄；**不删会话文件**）。不是本网关创建的活会话（如 web 侧持有、没有 handle）只能 cancel 等 idle。**有 handle 释放失败就中止重建**：不归档、不清空映射，回执写明失败，等下次重试
  3. 备份到 `~/.dsh/sessions-backup/<会话 id>-<时间戳>/`（`rebuildBackup: false` 则跳过），再 `archiveSession`；备份失败或归档失败只告警并写进回执，不抛崩整个重建
  4. 清空 `sessionMap[workspace]` 与旧候选的 `sessionSenders` 并落盘；**不预建空会话**，下一条消息交给既有投递逻辑新建（复用 agentOptions / 工作区归属 / 标题，避免两份逻辑分叉）
- **归档是保留，不是删除**：旧会话留在归档列表（web 的归档区能看到），会话文件原样留在 `~/.dsh/sessions/`，**绝不 unarchive、绝不删旧目录**；备份只额外留一份在 `~/.dsh/sessions-backup/`
- **会话 id 规则（`allocateSessionId`）**：默认用稳定 id `imessage-<工作区目录名>`（目录名转小写、非字母数字转 `-`，如 `imessage-mayacode`），仅当它**未被归档、非 live、也不在持久化里**才用；否则生成 `imessage-<工作区目录名>-<YYYYMMDD-HHmmss>`（本地时间、小写、无冒号），仍冲突就追加 `-2`、`-3`…。下一条消息先看 `sessionMap[workspace]`：未归档且 live/persisted 才复用，否则一律走上述分配，**绝不复用已归档的旧 id**
- **为什么归档两个候选**：候选是 `[sessionMap[workspace], sessionIdFor(workspace)]` 去重后的两个 id（映射 id 可能是历史哈希值或带时间戳的 id，稳定 id 是 `imessage-<工作区>`）。只归档映射 id 会让稳定 id 会话漏网继续被复用，等于没重建
- **为什么在入链之前拦截**：与停止指令同因——串行链会让指令排队等前一条 deliver 跑完（可能几十秒）。命中即递增 `_deliverGeneration` 作废排队消息：那些消息属于即将被归档的会话，投递只会写进一个用户再也看不到的地方
- **与 `/compact` 的区别**：手动 `/compact`（`ctx.compaction.compactNow`）选区间时 `retainTokens` **硬编码 0**，只保留最后一个 surface 节点 ⇒ 被压缩区间几乎覆盖整个会话，成功率**高于**自动压缩（自动路径保留量由 `contextWindow × retainRatio` 决定，区间窄，最容易撞上收益判定）。但会话太短时摘要自身（约 6000 token）仍可能不小于被压缩内容而整次丢弃。重建会话直接换一个干净会话，不受此限

## 消息投递（出站队列 + 会话事件订阅）

> 2026-11-25 两步改造：发送层从全局 Promise 链换成 **FIFO 出站队列**；流式发送从 **200ms 轮询**换成 **`session/event` 订阅**。前者解决「保序但没有队列语义」，后者解决「`deliver` 不启动就没人发」。

### 链路

| 阶段 | 入口 | 说明 |
|---|---|---|
| 入站 | `imsg rpc --json` → `watch.subscribe` | 过滤 `is_from_me`，按 handle 查路由表 |
| 排队 | `_onNotification` → 停止 / 重建指令拦截 → per-workspace `_deliverChains` | 同一工作区的 deliver 串行（不同 alias 共用同一链）；两条指令必须在**入链之前**拦 |
| 执行 | `agents.create/resume` + `followup` | 会话 id 为 `imessage-<工作区>`（被归档/占用后换时间戳 id）；handle 记入 `_agentHandles` 供重建时释放 |
| 产出 | `session/event` → `handleSessionEvent` | 与 deliver 是否在跑**无关**（见下节） |
| 出站 | `_enqueue` → `_outbox` → `_pump` → RPC `send` | 单消费者串行发出；进程退出前 `drain()` 等清空 |

**两条不同的链，不要混**：`_deliverChains` 管「同一工作区的消息按序投给 agent」，`_outbox` / `_pump` 管「会话产出的消息按序发给手机」。前者还在，后者是新加的。

### 出站队列（`_enqueue` / `_pump`）

- **为什么是队列不是 Promise 链**：`_sendChain = _sendChain.then(...)` 只能保序，**没有队列语义** —— 没有长度概念、没有上限、积压时看不见、也丢不掉。换成 `_outbox` 数组 + `_pump()` 单一消费者之后，积压量可读、可封顶、可告警。
- **入队**：`_enqueue(sender, text, kind)`，空文本直接丢。`_pump()` 幂等（`_pumping` 闸门），已在跑就直接返回。
- **上限 200 条**：超了**丢最旧的**（`shift()`），`_outboxDropped` 计数，**只告警一次** —— 死循环会话不能撑爆内存，也不能刷日志。
- **失败不重试、不设发送间隔**（代码东 2026-11-25 定）：单向通道上重试会把同一条重复刷屏；加间隔会让「正在打字」的体感变迟钝。发送失败只记一条带 `kind` 的 warn，继续下一条 —— 一条失败不堵队列。
- **覆盖的五处**：`_sendReply` / `_sendNotice` / `_sendCompactionStart` / `_sendCompactionEnd` / `_sendToolCall`。`streamReplies: false` 时的最终回复不走队列 —— 由 `_onNotification` 在 `await deliver(...)` 之后直接 `await this.send(...)`，顺序靠「先投递、后回发」这条调用序保证。
- **`drain()` 上限 4000ms**：它是退出屏障（`barrier.register("imessage-drain", …, { timeoutMs: 5000 })`）的回调，**必须比屏障短**。两边都设 5000 等于兜底兜在同一个点上：drain 还没放弃，屏障已经超时，「drain 超时」那条告警永远来不及打。留 1 秒给屏障收尾。
- `_sendChain` 字段声明还留着（零引用），暂不删。

### 为什么订阅事件而不是轮询

原来 `_deliver` 里起 `setInterval(() => this._syncStream(agent, sender), 200)`，靠 `_streamSeenSeq` 游标过滤新事件。

**病根：`deliver` 不启动就没有轮询。** 子代理完成通知、外部投进 iMessage 会话的 followup、定时任务这些**非 iMessage 入站**触发的轮次，没人看会话事件，产出永远发不出去 —— 会话里明明有回复，手机上什么都没有，且零报错。2026-11-25 17:15 那次漏发就是它。

现在 `index.js` 订阅 `ctx.on("session/event", (session, event) => core.handleSessionEvent(session, event))`，`handleSessionEvent` 只做三件事：

1. `senderOfSession(sid)` 反查 handle —— 反查不到**直接返回**
2. `sid.startsWith('imessage-')` 双保险 —— 映射里混进别的会话也跳过
3. 按事件类型分派，**全部经 `_enqueue`**

| 事件 | 动作 | 开关 |
|---|---|---|
| `assistant/message` | `_sendReply`（纯空白文本跳过） | `streamReplies` |
| `tool/call` | `_sendToolCall` → `🔧 <描述>` | `toolCallReplies` |
| `compaction/start` `summary` `end` | 压缩开始 / 统计 / 成败 | `compactionNotice` |
| `turn/end` 且 `reason.kind=max-tokens` | `_sendNotice` 补截断提示 | `streamReplies` |

**为什么不会误发**：`sessionMap` 只在 iMessage 入站时写（`_deliver` 里候选会话选中后）。Web GUI 会话、`fata_session_create` 的兄弟会话、子代理会话、心跳的 `heartbeat-xxx` 会话都不在映射里，天然被排除；前缀检查是第二道（认 `imessage-` 新 id 和 `gateway-*-gw` 旧 id，升级后旧会话仍能正常回发）。

**没有 `_streamSeenSeq` 兜底了，重放风险已核实为零**：旧轮询按 seq 单调去重，新路径唯一防护是「框架保证每个事件只发布一次」。在 `dsh-session` 源码里核过：

- 发布路径只有两条且互斥 —— `commit()`（单条，`lib/index.js:1657` 起，发布在 1668）与 `#appendEvents()`（批量，`lib/index.js:1576`，逐条各发一次，1598 / 1608）
- **seed 历史不发事件**：构造函数直接 `this.log.push(...)`（`lib/index.js:1489`），不走 `commit()`；`fromRestore`（`lib/index.js:1473`，resume / fork / restore 都走它）正是走构造函数，源码注释也明写 `Seed events never publish on "session/event"`（`lib/index.js:1426`）

⇒ **agent resume 不会把历史回复重放一遍**，所以去掉游标是安全的。

### 已知限制

- **typing 只在入站轮次显示**：`startTyping`（收到消息即开 keepalive）与 `stopTyping`（`finally` 里关）都在 `_deliver` 里，而 `_deliver` 只由 iMessage 入站触发。非入站触发的轮次没有 typing —— 消息会「突然出现」。这是行为差异，不是 bug；要改得把 typing 挂到 `turn/start` / `turn/end` 上。
- `senderOfSession` 每个事件做一次 `Object.keys` 遍历，O(n)。家人几个号码的量级可忽略，号码多到几十个再考虑反向索引。

## 上下文压缩通知

上下文被压缩时，网关把过程与结果发到 iMessage。压缩发生在**对话进行中**——自动触发（step 边界越过阈值，或 provider 报上下文超限），用户原本对此完全无感，只会觉得「这轮怎么这么慢」。

- **数据来源**：会话事件 `compaction/start`（在摘要 LLM 调用**之前**落盘，故提示是真·实时，不是事后补充）→ `compaction/summary`（压缩量）→ `compaction/end`（成败；失败带 `error` 字符串）
- **发送**：走与 `assistant/message`、`tool/call` 提示同一条链路 —— `session/event` 订阅 → `_enqueue` 出站队列 → `_pump` 单点串行发出 ⇒ **iMessage 上的顺序与事件 seq 顺序一致**（见「消息投递」节）
- **文案**：
  - 开始：`⏳ 上下文压缩中（本轮会稍慢）`
  - 成功：`✅ 上下文已压缩：<N> 项 / 约 <M> tokens`
  - 失败：`⚠️ 上下文压缩失败：<人话原因>（本次未改动上下文）`，例如「摘要不比被压缩的内容小，上下文保持原样（压缩区间太窄，最常见）」
- **开关**：`imessage.compactionNotice`（默认 `true`，配置页可切）。关闭后压缩成败**完全静默**（即此功能之前的行为）
- **只报本通道的会话**：只认 `sessionMap` 里登记的 `imessage-` 会话，Web GUI / 兄弟会话 / 子代理 / 心跳（`heartbeat-xxx`）的压缩不会打扰手机
- **为什么不做「发关键词触发压缩」**：手动压缩要求 agent **空闲且无 open turn**（`compactNow` 走 `runMaintenance`，phase 非 idle 直接 `busy`），而自动压缩反过来**必须**在 turn 内（`owner` 非空分支强制 `openTurn !== null`）；两者时点互斥，手动路径只在两轮之间可用，收益远小于自动路径的可观测性
- **`error` 是字符串不是错误码**：`compaction/end` 的 `error` 由 `errorChain(error)` 产出，无结构化 code，只能按子串归类（`COMPACTION_ERROR_HINTS`）；未命中则原样透出并截断 160 字，保底仍可诊断

## 安全红线

- `autoReply` 默认 true；关闭后只监听不回复，避免误发
- 网关以 root 运行，iMessage 写操作经 sudo 降级到实际用户（`imsgCmd` 可改）
- 网关不碰其他工作区/session 私密上下文；回复内容只来自路由到的那个工作区

## 开发要点（web 进程 create agent 须知）

- web 进程 `agents.create` 必须用 agent-presets 组合 setup（`presets.mount` + 模型选择），否则 create 挂起
- **agents.create/resume 双版本兼容**（dsh 0.1.5 起需 `ownerCtx` 第一参，0.1.2 为单参 options）：按函数形参个数探测（`create.length >= 2`）包装，同一 bundle 双版本通用（2026-09-10 适配）
- create/resume 判断：先查 `sessionPersistence.list()` 是否有该 id，有则 `resume`，无则 `create`——避免 create 同 id 造成 id collision
- 改代码后重启 web 生效（web profile 的 HMR 已禁用）
- **投递串行链**：同一工作区的 deliver 串行执行（不同 alias 共用同一条链）。**（历史注记）**这条链是当年为「并发 deliver 互相覆盖 `_streamSeenSeq` 序号表、导致从 seq 0 全量重发整个会话历史」那个事故（一次 379 条）引入的；2026-11-25 流式发送改由 `session/event` 订阅驱动后 `_streamSeenSeq` 已整个删除，但**串行本身仍然必要**——它保证同一号码连发的多条消息按到达顺序进入对话，回复顺序才与提问顺序一致。**停止指令与会话重建指令都必须在入链之前拦截**——串行链会让指令排队等前一条 deliver 完成，等轮到它时 agent 已 idle（停止）或旧会话已被写脏（重建）；排队消息用 deliver 代次（`_deliverGeneration`）作废，拦截后旧代次消息直接丢弃
- **新插件项目必须建依赖软链**（否则 import `@deepseek-ai/*` 报 ERR_MODULE_NOT_FOUND）：
  ```sh
  mkdir -p node_modules && ln -sfn /usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai node_modules/@deepseek-ai
  ```
