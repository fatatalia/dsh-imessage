/**
 * gateway-core.mjs — dsh-imessage 消息接收核心（RPC 监听 + 路由 + 投递 + 出站）
 *
 * 作为 web 进程内的 host 模块被 index.js 使用。通过 imsg 命令（设置页「imsg 命令」项，
 * 必要时形如 `sudo -u <GUI 用户> imsg`）起 rpc 子进程建立 JSON-RPC 会话：
 *   - watch.subscribe     订阅会话，收到新 iMessage 时推送 JSON-RPC 通知
 *   - send                回复消息（真实发送）
 *
 * 收到外部消息 → 过滤自己发的（is_from_me）→ 按 sender handle 查路由表定位
 * 工作区 → agents.create/resume + 用户消息投递 → 取回复 → send 回 sender。
 *
 * 依赖经由调用方注入（由 Cordis 提供的 agents/agentDefaultModel/sessions 等），
 * 本模块抛出不持有框架状态。
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { homedir, userInfo as sysUserInfo } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";
import { installModelSelection } from "@deepseek-ai/dsh-agent";

/** iMessage 主会话的统一标题（同一工作区的多个发起 handle 共用一个会话，标题不再随 handle 变）。 */
export const IMESSAGE_SESSION_TITLE = "iMessage";

/** 状态文件格式版本：2 起为 { version, sessionMap, sessionSenders }；旧格式是扁平的 handle → sessionId。 */
const STATE_VERSION = 2;

/**
 * 把配置里的 routes（key 可以是用英文/中文逗号分隔的多个 handle）展开成扁平的
 * handle → workspace 表，保持先出现顺序（回退第一个 alias 时要用）。
 * 空段丢弃；重复 handle 以先出现的为准，指向不同工作区时打 warn，不静默覆盖。
 */
export function expandRoutes(rawRoutes, log = null) {
  const flat = {};
  if (!rawRoutes || typeof rawRoutes !== "object") return flat;
  for (const [rawKey, rawWorkspace] of Object.entries(rawRoutes)) {
    const workspace = typeof rawWorkspace === "string" ? rawWorkspace.trim() : "";
    if (!workspace) continue;
    const handles = String(rawKey).split(/[,，]/).map((s) => s.trim()).filter(Boolean);
    for (const handle of handles) {
      if (Object.prototype.hasOwnProperty.call(flat, handle)) {
        if (flat[handle] !== workspace) {
          log?.warn?.(`imessage: routes 重复 handle ${handle}：保留 ${flat[handle]}，忽略 ${workspace}`);
        }
        continue;
      }
      flat[handle] = workspace;
    }
  }
  return flat;
}

/**
 * 停止指令关键词表（多语言）。参考 OpenClaw abort-primitives 的 ABORT_TRIGGERS，
 * 去掉 OpenClaw 专属长句（"stop openclaw" 等），补充中文口语常用词。
 * 匹配方式：整条消息规范化（小写/去空白/去尾部标点）后精确匹配；agent 忙碌时命中即中断当前轮。
 */
export const DEFAULT_STOP_KEYWORDS = [
  // 中文
  "停止", "停下来", "暂停", "停一下", "别做了", "算了", "取消",
  // 英文
  "stop", "/stop", "esc", "abort", "wait", "exit", "interrupt", "halt", "stopp", "pare",
  // 日文
  "やめて", "止めて",
  // 俄文
  "стоп", "остановись", "останови", "остановить", "прекрати",
  // 西/法/德
  "detente", "deten", "detén", "arrete", "arrête", "anhalten", "aufhören", "hoer auf",
  // 印地/阿拉伯
  "रुको", "توقف",
];

/**
 * 会话重建关键词表（多语言）。与停止指令同一套匹配规则：整条消息规范化
 * （小写/去空白/去尾部标点）后**精确匹配**。命中即：中断当前轮 → 备份并归档
 * 当前会话 → 清空 sender 映射，由 _deliver 的归档迁移逻辑在下一条消息开启新会话。
 * 因为要求整条消息，口语短语出现在正常句子里不会误触发。
 */
export const DEFAULT_REBUILD_KEYWORDS = [
  // 中文
  "重建会话", "重开会话", "重新开会话", "重置会话", "新会话", "新建会话",
  "换个会话", "换会话", "重来",
  // 英文
  "rebuild session", "reset session", "new session", "restart session", "new chat", "reset chat",
];

/**
 * 运行环境配置。所有路径均可通过环境变量覆盖，避免写死个人路径：
 * - IMSG_CHAT_DB            chat.db 路径（默认 ~/Library/Messages/chat.db；网关以
 *                           root 运行时 homedir() 指向 /var/root，请用此变量指向
 *                           实际用户的 chat.db）
 * - IMSG_CMD                imsg 执行命令（默认 "imsg"；网关以 root 运行需降级时
 *                           配置如 "sudo -u <your-user> imsg"）
 * - IMSG_DEFAULT_WORKSPACE  路由表未命中时的默认工作区路径
 */
const CHAT_DB = process.env.IMSG_CHAT_DB || join(homedir(), "Library/Messages/chat.db");
const DEFAULT_IMSG_CMD = process.env.IMSG_CMD || "imsg";

/**
 * Markdown → iMessage 纯文本清洗。
 * iMessage 不支持 Markdown 渲染，模型回复/工具消息里的语法标记会原样显示成符号。
 * 规则保守优先，避免误伤 URL、代码内容、中文语境里的合法符号：
 *   1. 代码块（``` 围栏）→ 保留内容、去围栏（先提取占位，防内部内容被后续规则误伤）
 *   2. 表格：分隔行（|---|）删除；数据行去首尾 |（保留中间 | 作分隔）
 *   3. 标题 # → 去井号；引用 > → 去标记；无序列表 - / * / + → •；有序列表保留序号
 *   4. 行内：链接 [t](u) → t（u）；粗体 **b** 或 __b__ → b；斜体 *i* → i（带边界，防乘法误伤）；行内代码 `code` → code
 *   5. 压缩 3+ 连续空行
 */
export function sanitizeForIM(text) {
  if (!text || typeof text !== "string") return text;
  let t = text;
  const codeBlocks = [];
  // 1. 代码块提取（```lang\n...\n``` 或 ```...```），占位符 \u0000CB<n>\u0000
  t = t.replace(/```[^\n]*\n?([\s\S]*?)```/g, (m, body) => {
    codeBlocks.push(body.replace(/\n$/, ""));
    return `\u0000CB${codeBlocks.length - 1}\u0000`;
  });
  // 1b. 转义字符保护（\* \# \` \_ \> \- \+ 等 → 占位符，行内规则跑完再还原为原字符）
  t = t.replace(/\\([*#`>_~\-+])/g, (m, c) => `\u0000ESC${c.charCodeAt(0)}\u0000`);
  const out = [];
  for (const line of t.split("\n")) {
    let l = line;
    // 2a. 表格分隔行（只含 | - : 空格）删除
    if (/^[\s|:\-]+$/.test(l) && l.includes("-")) continue;
    // 2b. 表格数据行去首尾 |（含相邻空格）
    if (/^\s*\|.*\|\s*$/.test(l)) l = l.replace(/^\s*\|\s*/, "").replace(/\s*\|\s*$/, "");
    // 3. 标题 / 引用（含多级 >>）/ 无序列表
    l = l.replace(/^#{1,6}\s+/, "");
    l = l.replace(/^>+\s?/, "");
    l = l.replace(/^\s*[-*+]\s+/, "• ");
    out.push(l);
  }
  t = out.join("\n");
  // 4. 行内：链接 → 粗体（允许内部单个 *，如 **粗*斜*粗**）→ 斜体 → 行内代码
  t = t.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, "$1（$2）");
  t = t.replace(/\*\*([^*]+(?:\*[^*]+)*)\*\*/g, "$1");
  t = t.replace(/__([^_]+)__/g, "$1");
  t = t.replace(/(^|[^*])\*([^*\s][^*]*?)\*(?!\*)/g, "$1$2");
  t = t.replace(/`([^`]+)`/g, "$1");
  // 4b. 还原转义字符
  t = t.replace(/\u0000ESC(\d+)\u0000/g, (m, code) => String.fromCharCode(Number(code)));
  // 5. 还原代码块
  t = t.replace(/\u0000CB(\d+)\u0000/g, (m, i) => codeBlocks[Number(i)] ?? "");
  // 6. 压缩 3+ 连续空行
  t = t.replace(/\n{3,}/g, "\n\n");
  /*
   * 7. 去 emoji（2026-12-18）：macOS 26 的 Messages/ChatKit 渲染带 emoji 的富文本
   *    会抛 NSAttributedString 异常闪退（两台 Mac 都复现，用户决定外发消息不用 emoji）。
   *    这里做代码兜底：心跳/脚本里自带的 emoji（☀️🚰🪴…）也在发出前剥掉。
   */
  t = t.replace(/[0-9#*]\uFE0F?\u20E3/gu, "");
  t = t.replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, "");
  t = t.replace(/[ \t]{2,}/g, " ");
  t = t.replace(/^[ \t]+/gm, "");
  return t.trim();
}

/**
 * 入站消息时间戳注入（参考 OpenClaw agent-timestamp.ts，issue #3658）。
 * 格式：`[周三 2026-09-03 02:30 UTC+8] ` —— 中文星期 + YYYY-MM-DD HH:MM + 无歧义 UTC 偏移。
 * 时区显式配置（IANA 名），不读系统时区；偏移用 Intl longOffset 动态计算（兼容 DST 时区）。
 * 分钟精度即可（模型不需要秒）；~8 token 成本。
 */
const TIMESTAMP_ENVELOPE_RE = /^\[.*\d{4}-\d{2}-\d{2} \d{2}:\d{2}/;

export function buildTimestampPrefix(date, timezone = "Asia/Shanghai") {
  try {
    const parts = new Intl.DateTimeFormat("zh-CN", {
      timeZone: timezone,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hour12: false, hourCycle: "h23",
      weekday: "short",
    }).formatToParts(date);
    const get = (t) => parts.find((p) => p.type === t)?.value ?? "";
    const off = new Intl.DateTimeFormat("en-US", { timeZone: timezone, timeZoneName: "longOffset" })
      .formatToParts(date).find((p) => p.type === "timeZoneName")?.value ?? "";
    const offShort = off.replace("GMT", "UTC").replace(/:00$/, "").replace(/^UTC([+-])0(\d)/, "UTC$1$2");
    return `[${get("weekday")} ${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")} ${offShort}] `;
  } catch {
    return undefined;
  }
}

/** 给消息加时间戳前缀；已有信封（含历史注入）或空消息则原样返回（防重复打戳）。 */
export function injectTimestampPrefix(message, timezone = "Asia/Shanghai") {
  if (!message || typeof message !== "string") return message;
  if (!message.trim()) return message;
  if (TIMESTAMP_ENVELOPE_RE.test(message)) return message;
  const prefix = buildTimestampPrefix(new Date(), timezone);
  if (!prefix) return message;
  return `${prefix}${message}`;
}

/** 输出 token 上限截断提示（与 Web UI 的 message.maxTokens 语义一致，iMessage 通道补发）。 */
const MAX_TOKENS_NOTICE = '⚠️ 回答被截断（输出 token 上限），回复"继续"可让模型接着输出';

/** 上下文压缩开始提示：压缩是几十秒的 LLM 调用，会让本轮明显变慢，提前说明原因。 */
const COMPACTING_NOTICE = '⏳ 上下文压缩中（本轮会稍慢）';

/**
 * 空回复重试时注入的提示（2026-11-15 从 dsh-turn-guard 移交到此）。
 * source 用 `user`：MessageSourceMap 里 kind 不可自定义，而 user 消息对模型最稳妥；
 * 文案自带 `[系统]` 前缀做区分，模型能看出这不是人说的。
 */
const EMPTY_RETRY_PROMPT = "[系统] 继续";

/** 重试用尽仍为空时的兜底回复：单向通道上"没反应"比"一句说明"更让人困惑。 */
const EMPTY_EXHAUSTED_NOTICE = "（这轮没生成回复，已重试 %d 次。再说一遍或换个说法试试）";

/**
 * compaction/end 的 error 是 errorChain(error) 产出的字符串（非结构化 code，见
 * dsh-compaction-basic compactSurfaceRegion），只能按子串归类成人话。未命中则原样透出。
 */
const COMPACTION_ERROR_HINTS = [
  ["is not smaller than the shadowed content", "摘要不比被压缩的内容小，上下文保持原样（压缩区间太窄，最常见）"],
  ["compaction lock is already active", "已有一次压缩在进行中，本次跳过"],
  ["already in progress", "已有一次压缩在进行中，本次跳过"],
  ["surface changed", "会话内容在压缩期间变动了，本次作废"],
  ["no open turn", "没有进行中的对话轮，压缩事件无处归属"],
  ["not a balanced boundary", "压缩切点会截断一次工具调用，已跳过本次压缩"],
  ["still above threshold after", "压缩后仍超过阈值，重试次数已用尽"],
  ["no context capacity", "该模型未配置上下文容量，无法判断压缩阈值"],
];

/** 把 compaction/end 的 error 字符串归类成人话；未命中则截断原样透出（保底仍可诊断）。 */
function describeCompactionError(raw) {
  const text = String(raw ?? "");
  for (const [needle, human] of COMPACTION_ERROR_HINTS) {
    if (text.includes(needle)) return human;
  }
  return text.length > 160 ? `${text.slice(0, 160)}…` : text;
}

/** 从事件取给定区间最后一条纯文本 assistant 回复。
 *
 * 2026-11-18 追加 lastHasText —— **最后一条** assistant/message 是否带正文。
 *
 * 起因（代码东报障「这轮中断了么 / 没有返回」）：模型有时思考完就直接收 turn，
 * 最后一条 content 只有 reasoning、没有 text。而下方 `if (joined !== "") text = joined`
 * 会把这条「空的」跳过，保留**上一条过程播报**（「查了。」「做。」）。
 * 交付方于是拿到一句播报，判定「本轮已有可见正文」→ break → 永不重试。
 * 用户侧看到的就是：工具一直在跑，最后没有结论。
 *
 * 实测 2026-11-18 四个 turn（10:16:19 / 10:20:00 / 10:26:59 / 10:30:43）全部
 * kind=completed 且末条 blocks=['reasoning']、正文 0 字，无一触发重试。
 *
 * 注意：只在 turn/end 之前判末条 —— 工具调用之间的空 assistant/message 是常态
 * （调工具前常只有 reasoning），但那种回合不会结束，不会走到判据这里。
 */
function summarizeReply(events, firstSeq) {
  let text = "";
  let lastHasText = false;
  let reason;
  for (const event of events) {
    if (event.seq < firstSeq) continue;
    if (event.type === "assistant/message") {
      const joined = (event.data.message.content || [])
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("");
      lastHasText = joined !== "";
      if (joined !== "") text = joined;
    }
    if (event.type === "turn/end") reason = event.data.reason;
  }
  return { text, reason, lastHasText };
}

/** 字符串命令拆成 [cmd, ...args]（支持引号）。 */
export function splitCmd(cmd) {
  const tokens = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(cmd)) !== null) tokens.push(m[1] ?? m[2] ?? m[3]);
  return tokens;
}

/** sudo 目标用户名的清洗：空、以 - 或 / 开头（那是命令路径不是用户名）、root 一律不算。 */
function cleanSudoUser(v) {
  const s = String(v ?? "").trim();
  if (!s || s.startsWith("/") || s.startsWith("-")) return null;
  if (s === "root") return null;
  return s;
}

/**
 * 纯函数：从配置的命令行里解析 sudo 的目标用户（单一真相来源 = imsgCmd）。
 * 覆盖 `sudo -u a …`、`/usr/bin/sudo -u a …`、`sudo -H -u a …`、`sudo --user=a …`、`sudo -ua …`。
 * - 只认 sudo 之后的选项区：遇到第一个不以 `-` 开头的 token 就停（那是待执行的命令名）。
 * - `-u` 后面是路径（如 `/opt/homebrew/bin/imsg`）不算用户名，返回 null，绝不瞎猜。
 * - 没有 sudo、或写的是 `sudo -u root` → null（交给上层按非 sudo 路径处理）。
 */
export function parseSudoUser(cmd) {
  const tokens = splitCmd(String(cmd ?? "").trim());
  // sudo 只认命令首位：imsgCmd 是完整命令行，出现在参数位置（如 `imsg sudo ...`）的不算，
  // 否则会把子命令参数误当运行前缀。
  if (tokens.length === 0 || !/(^|\/)sudo$/.test(tokens[0])) return null;
  for (let j = 1; j < tokens.length; j++) {
    const tok = tokens[j];
    if (tok === "--") break;
    const inlined = /^--user=(\S+)$/.exec(tok) || /^-u(.+)$/.exec(tok);
    if (inlined) return cleanSudoUser(inlined[1]);
    if (tok === "-u" || tok === "--user") return cleanSudoUser(tokens[j + 1]);
    if (!tok.startsWith("-")) break;
  }
  return null;
}

/** 解析 `stat -f %Su /dev/console` 输出为用户名；空或 root 视为「无图形登录」。 */
export function parseConsoleOwner(stdout) {
  const name = String(stdout ?? "").trim();
  return !name || name === "root" ? null : name;
}

/** 纯逻辑：按优先级挑 GUI 用户名（console 所有者 → SUDO_USER → USER → os.userInfo）。 */
export function pickGuiUser({ consoleOwner, env = {}, userInfo } = {}) {
  for (const cand of [consoleOwner, env.SUDO_USER, env.USER, userInfo?.username]) {
    const name = typeof cand === "string" ? cand.trim() : "";
    if (name && name !== "root") return name;
  }
  return null;
}

/** 找 imsg 可执行文件绝对路径：launchd 服务 PATH 只有 /usr/bin:/bin:/usr/sbin:/sbin，
 *  裸命令名会 posix_spawn ENOENT（2026-09-09 实测 launch exit=2）。 */
export function findImsgBinary({ exists = existsSync } = {}) {
  for (const candidate of ["/opt/homebrew/bin/imsg", "/usr/local/bin/imsg"]) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

/**
 * 纯函数：构造 `launchctl asuser <uid> [sudo -u <guiUser>] <imsg 命令...> launch` 的 argv。
 * - 复用设置页的 imsg 命令（this.imsgCmd），不再自己拼路径；裸名 `imsg` 补成绝对路径。
 * - 配置里已带 sudo 就原样沿用，不再多套一层。
 * - 只有当前进程是 root 时才补 `sudo -u <guiUser>`；以 GUI 用户身份运行时直接执行。
 * - `launchctl asuser` 不能省，它是拿到 GUI（Aqua）会话上下文的关键。
 * 失败一律返回 { ok:false, reason }，绝不猜 uid。
 */
export function buildLaunchArgv({ imsgCmd = "", imsgBin = null, guiUser = null, uid = null, isRoot = false } = {}) {
  const tokens = splitCmd(String(imsgCmd ?? "").trim());
  if (tokens.length === 0) tokens.push("imsg");
  const patched = tokens.map((tok) => (tok === "imsg" && imsgBin ? imsgBin : tok));
  const uidNum = Number(uid);
  if (!Number.isInteger(uidNum) || uidNum <= 0) return { ok: false, reason: `GUI 用户 uid 无效（${uid ?? "null"}），拒绝猜测` };
  if (patched[0] === "imsg") return { ok: false, reason: "找不到 imsg 可执行文件（/opt/homebrew/bin 与 /usr/local/bin 均无）" };
  const userSudo = /(^|\/)sudo$/.test(patched[0]);
  const needSudo = !userSudo && isRoot;
  if (needSudo && !guiUser) return { ok: false, reason: "未探测到 GUI 用户，拒绝猜测身份" };
  const argv = ["/bin/launchctl", "asuser", String(uidNum), ...(needSudo ? ["/usr/bin/sudo", "-u", guiUser] : []), ...patched, "launch"];
  return { ok: true, argv, guiUser, uid: uidNum, usedSudo: needSudo, userSuppliedSudo: userSudo };
}

/**
 * 网关核心类：持有 RPC 子进程、路由表、投递能力；接收消息、处理、回复。
 */
export class GatewayCore {
  constructor({ agents, defaultModel, sessions, agentPresets, workspaceRegistry, sessionPersistence, sessionTitle, log = console, settingsPath, statePath, saveConfig = null, readConfig = null }) {
    this.agents = agents;
    this.defaultModel = defaultModel;
    this.sessions = sessions;
    this.agentPresets = agentPresets;
    this.workspaceRegistry = workspaceRegistry;
    this.sessionPersistence = sessionPersistence;
    this.sessionTitle = sessionTitle;
    this.log = log;
    this.settingsPath = settingsPath;
    this.statePath = statePath;
    /** workspace 路径 → 当前活跃网关会话 id（原稳定会话被归档后迁移到新会话，映射持久化避免每次新建）。 */
    this.sessionMap = {};
    /**
     * session id → 本网关通过 agents.create/resume 拿到的 AgentHandle（dsh 的 { agent, dispose() }）。
     * 只有持有 handle 才有权释放 agent：重建会话时先 dispose，旧 agent 才不会继续写被归档的会话，
     * 归档也不会撞上 active 会话。旧版 dsh 返回裸 agent（没有 .agent 字段）时不入表。
     */
    this._agentHandles = new Map();
    /** session id → 该会话最近一次说话的 sender handle（回复目标，持久化）。 */
    this.sessionSenders = {};
    /** 展开后的扁平路由表 handle → workspace（由 setRoutes 维护）。 */
    this.routes = {};
    this.imsgCmd = DEFAULT_IMSG_CMD;
    /** 配置里**原样**的 imsgCmd（空字符串 = 用户没配过）。与 this.imsgCmd 分开：
     *  this.imsgCmd 可能已被默认值兜成裸名 `imsg`，而「有没有配过」只能看这一份。
     *  首次探测的判据就是它为空（见 ensureImsgCmd）。 */
    this._configuredImsgCmd = "";
    /**
     * 配置读取通道（由 index.js 注入 `() => scope.get()`）：**唯一真相来源是配置**。
     * 有了它，ensureImsgCmd / _launchInjection 不必依赖「applyConfig 是否已经跑过」——
     * 任何时候都直接向配置要当前值，避免启动时序变动又把空串当成「没配过」。
     */
    this._readConfig = typeof readConfig === "function" ? readConfig : null;
    /** 配置落盘回调（由 index.js 注入 scope.update）；null = 只改内存不保存（测试用）。 */
    this._saveConfig = typeof saveConfig === "function" ? saveConfig : null;
    /** 探测到的 GUI 用户缓存 { user, uid }（见 _resolveGuiUser）；null = 未探测/探测失败。 */
    this._guiUser = null;
    /** 自动回复开关（从配置读；也可手动开/关）。 */
    this.autoReply = true;
    /** 流式发送开关（配置读）：处理过程中每条 assistant 消息即时发出，不等整个 turn 结束。 */
    this.streamReplies = true;
    /** 工具执行提示开关（配置读）：tool/call 时把 `🔧 <描述>` 即时发给发送者。独立于 streamReplies。 */
    this.toolCallReplies = true;
    /** 压缩事件通知开关（配置读）：compaction/start 提示"正在压缩"，compaction/end 报压缩量或失败原因。 */
    this.compactionNotice = true;
    /** 纯文本清洗开关（配置读）：iMessage 不支持 Markdown，开启后 send() 出口统一做 Markdown→纯文本转换。 */
    this.plainText = true;
    /** 入站消息时间戳注入开关（配置读）：投递用户消息前加 `[周三 2026-09-03 02:30 UTC+8] ` 前缀，
     * 让模型每轮都感知当前时间（参考 OpenClaw agent-timestamp，issue #3658）。默认开。 */
    this.injectTimestamp = true;
    /** 时间戳时区（配置读，IANA 名）：显式配置不读系统时区，防机器时区错乱/迁移。默认 Asia/Shanghai。 */
    this.userTimezone = "Asia/Shanghai";
    /** turn 级单步超时（秒）：>0 时投递的 agent 挂 __pluginConfig.turnGuard.stepSec（dsh-turn-guard 读取）；0 = 不限制。 */
    this.stepTimeoutSec = 0;
    /**
     * 空回复最多重试几次（0 = 关闭）。2026-11-15 从 dsh-turn-guard 移入：只有单向通道
     * （iMessage）看不见"停没停"，Web 空回复能直接被看到，所以重试归投递方管。
     */
    this.emptyRetryMax = 5;
    /** 停止指令关键词表（Set；配置可覆盖）。agent 忙碌时整条消息精确命中即中断当前轮（参考 OpenClaw /stop）。 */
    this.stopKeywords = new Set(DEFAULT_STOP_KEYWORDS);
    /** 会话重建关键词表（Set；配置可覆盖）。整条消息精确命中即归档当前会话并翻新（不要求 agent 忙碌）。 */
    this.rebuildKeywords = new Set(DEFAULT_REBUILD_KEYWORDS);
    /** 重建时是否先把会话目录备份到 ~/.dsh/sessions-backup/（配置可覆盖）。默认开。 */
    this.rebuildBackup = true;
    /** 注入自愈开关（配置读）：开启后启动时 + 每 healthIntervalMin 分钟检查一次注入，
     * 发现异常自动 `imsg launch` 恢复；关闭则不检查也不 launch。默认开。 */
    this.autoLaunch = true;
    /** 注入健康检查间隔（分钟，配置读）：autoLaunch 开启时的检查周期。默认 5。 */
    this.healthIntervalMin = 5;
    /** 注入健康检查定时器（autoLaunch 开启时挂起，关闭时清掉）。 */
    this._healthTimer = null;
    /** 注入健康检查进行中标记（防并发重入）。 */
    this._healing = false;
    /** 高级特性能力缓存（imsg status --json）：{ typing, readReceipts }，null=未探测。 */
    this._features = null;
    /** 压缩事件配对暂存：compactionId → { count, tokens }。数据由 compaction/summary 提供，
     * 由 compaction/end 消费并删除；异常中断（无 end）时在下次 start 处顺手清掉同 session 陈旧项。 */
    this._compactionStats = new Map();
    /** 同一 workspace（= 同一主 iMessage 会话）的 deliver 串行链：串行保证
     * 连发的多条消息（哪怕来自不同 alias）按到达顺序进入对话，回复顺序与提问顺序一致。 */
    this._deliverChains = new Map();
    /** 同一 sender 当前排队中的 deliver 数（含正在执行的），日志展示用。 */
    this._deliverPending = new Map();
    /** 同一 sender 的 deliver 代次：停止指令递增，入链消息捕获代次，过期即丢弃（清排队消息）。 */
    this._deliverGeneration = new Map();
    /** 流式发送串行链（保证多条消息按顺序发出）。 */
    this._sendChain = Promise.resolve();
    /** 出站队列：所有要发往 iMessage 的消息先入队，由单一消费者依次发出。 */
    this._outbox = [];        // [{ sender, text, kind, at }]
    this._pumping = false;    // 是否已有消费者在跑（_pump 幂等闸门）
    /** 出站队列溢出丢弃计数（超过 200 条时丢最旧的），仅用于「只告警一次」。 */
    this._outboxDropped = 0;
    /** typing RPC 串行链（保证 on/off 严格按调用顺序送达，杜绝 stop 先于最后一个 on 到达）。 */
    this._typingChain = Promise.resolve();
    /** typing keepalive：sender → { timer, refs }。startTyping 启动每 3s 续发，stopTyping 停止并发送 stop。 */
    this._typingKeepalives = new Map();
    /** RPC 子进程（stdin 写请求，stdout JSON-RPC）。 */
    this.child = null;
    this._msgId = 1;
    this._pending = new Map();
    this._buffer = "";
    this._disposed = false;
  }

  /**
   * 依据 agent-presets 组合出 web 兼容的 agent setup。
   * 关键：web 进程 create agent 必须在 setup 里 `presets.mount(agentCtx, presetId)`
   * 并安装模型选择，否则 create 挂起（缺 preset 组合上下文）。
   * @returns {Promise<{agentPreset?:string, setup:(ctx)=>Promise<void>}>}
   */
  async composeSetup(presetId) {
    const presets = this.agentPresets;
    if (presets === void 0) {
      return {
        setup: (agentCtx) => {
          const selection = this.defaultModel.currentSelection();
          installModelSelection(agentCtx, { current: selection, assembled: void 0 });
          return Promise.resolve();
        },
      };
    }
    const resolvedId = (await presets.resolve(presetId)).id;
    const selection = this.defaultModel.currentSelection();
    return {
      agentPreset: resolvedId,
      setup: async (agentCtx) => {
        installModelSelection(agentCtx, { current: selection, assembled: void 0 });
        await presets.mount(agentCtx, resolvedId);
      },
    };
  }

  /**
   * 把网关会话归属到对应 workspace（按 cwd 路径）。否则会话显示为"未分组"。
   * 找不到 workspace 时尝试按路径创建。
   */
  async attachWorkspace(sessionId, cwd) {
    const registry = this.workspaceRegistry;
    if (registry === void 0) return;
    try {
      let workspace = await registry.resolveByPath(cwd);
      if (workspace === void 0) {
        // 尝试按路径登记为 workspace 实体。
        workspace = await registry.create(cwd);
      }
      await workspace.attachSession(sessionId);
    } catch (e) {
      this.log?.warn?.(`imessage: attach workspace ${cwd} 失败: ${e instanceof Error ? e.message : e}`);
    }
  }

  /** 加载 handle→workspace 路由 + imsgCmd + autoReply（settings.yaml 的 `imessage:` 段）。 */
  async loadConfig() {
    if (!this.settingsPath) return;
    try {
      const text = await readFile(this.settingsPath, "utf8");
      const parsed = parseConfigYaml(text);
      this.setRoutes(parsed.routes || {});
      if (parsed.imsgCmd) this.imsgCmd = parsed.imsgCmd;
      this.applyConfig(parsed);
    } catch (e) {
      this.log?.warn?.(`imessage: 读取配置失败: ${e instanceof Error ? e.message : e}`);
    }
  }

  /** 设置路由表：原始配置（key 可含逗号分隔的多 handle）→ 展开成扁平 handle → workspace。 */
  setRoutes(rawRoutes) {
    this.routes = expandRoutes(rawRoutes, this.log);
  }

  /** 该 workspace 在 routes 里的第一个 handle（没有则 null）。回退回复目标用。 */
  firstAliasForWorkspace(workspace) {
    for (const [handle, ws] of Object.entries(this.routes)) {
      if (ws === workspace) return handle;
    }
    return null;
  }

  /**
   * 应用配置快照（启动加载 + 配置页热更新共用）：更新运行时可变的开关与路由。
   * 配置页保存后经 scope.watch 调用，无需重启即生效。
   */
  applyConfig(cfg) {
    if (!cfg || typeof cfg !== "object") return;
    if (cfg.routes && typeof cfg.routes === "object") this.setRoutes(cfg.routes);
    if (typeof cfg.imsgCmd === "string") {
      // 记原始值（含空串）：空 = 没配过，启动时该探测并落盘；this.imsgCmd 仍保留裸名兜底。
      this._configuredImsgCmd = cfg.imsgCmd;
      if (cfg.imsgCmd.trim()) this.imsgCmd = cfg.imsgCmd;
    }
    if (cfg.autoReply !== undefined) this.autoReply = !!cfg.autoReply;
    if (cfg.streamReplies !== undefined) this.streamReplies = !!cfg.streamReplies;
    if (cfg.toolCallReplies !== undefined) this.toolCallReplies = !!cfg.toolCallReplies;
    if (cfg.compactionNotice !== undefined) this.compactionNotice = !!cfg.compactionNotice;
    if (cfg.plainText !== undefined) this.plainText = !!cfg.plainText;
    if (cfg.injectTimestamp !== undefined) this.injectTimestamp = !!cfg.injectTimestamp;
    if (typeof cfg.userTimezone === "string" && cfg.userTimezone.trim()) this.userTimezone = cfg.userTimezone.trim();
    if (cfg.stepTimeoutSec !== undefined) this.stepTimeoutSec = Number(cfg.stepTimeoutSec) > 0 ? Number(cfg.stepTimeoutSec) : 0;
    if (cfg.emptyRetryMax !== undefined) {
      const n = Number(cfg.emptyRetryMax);
      this.emptyRetryMax = Number.isFinite(n) && n >= 0 ? Math.floor(n) : 5;
    }
    if (Array.isArray(cfg.stopKeywords)) {
      const kw = cfg.stopKeywords.map((k) => String(k).trim().toLowerCase()).filter(Boolean);
      if (kw.length > 0) this.stopKeywords = new Set(kw);
    }
    if (Array.isArray(cfg.rebuildKeywords)) {
      const kw = cfg.rebuildKeywords.map((k) => String(k).trim().toLowerCase()).filter(Boolean);
      if (kw.length > 0) this.rebuildKeywords = new Set(kw);
    }
    if (cfg.rebuildBackup !== undefined) this.rebuildBackup = !!cfg.rebuildBackup;
    if (cfg.autoLaunch !== undefined) this.autoLaunch = !!cfg.autoLaunch;
    if (cfg.healthIntervalMin !== undefined && Number(cfg.healthIntervalMin) >= 1) {
      this.healthIntervalMin = Math.min(Math.floor(Number(cfg.healthIntervalMin)), 60);
    }
    // 开关/间隔热更新后同步定时器（内部处理启动/停止/间隔重置）
    if (typeof cfg.autoLaunch === "boolean" || cfg.healthIntervalMin !== undefined) {
      this.syncHealthTimer();
    }
  }

  /** 关键词规范化：小写 / 统一撇号 / 折叠空白 / 去尾部标点。停止与重建指令共用同一套规则。 */
  normalizeKeyword(text) {
    if (!text || typeof text !== "string") return "";
    return String(text).trim().toLowerCase()
      .replace(/[’`]/g, "'")
      .replace(/\s+/g, " ")
      .replace(/[.!?！？…,，。;；:：'"’”)\]},、]+$/u, "")
      .trim();
  }

  /** 停止指令检测：整条消息规范化后精确匹配停止词表（参考 OpenClaw abort-primitives）。 */
  isStopRequest(text) {
    return this.stopKeywords.has(this.normalizeKeyword(text));
  }

  /** 会话重建指令检测：整条消息规范化后精确匹配重建词表。与停止指令不同，不限 agent 忙碌状态。 */
  isRebuildRequest(text) {
    return this.rebuildKeywords.has(this.normalizeKeyword(text));
  }

  /** 按 handle 解析工作区（未命中回默认 mayacode）。 */
  workspaceFor(handle) {
    const fallback = process.env.IMSG_DEFAULT_WORKSPACE || join(homedir(), "dsh", "default");
    if (typeof handle !== "string" || !handle) return fallback;
    return this.routes[handle.trim()] || fallback;
  }

  /**
   * 加载状态文件（不存在/损坏则空映射）。兼容两种格式：
   * - v2：{ version, sessionMap: {workspace: sessionId}, sessionSenders: {sessionId: handle} }
   * - 旧版：扁平 { handle: sessionId }
   * 旧版把 sessionMap 的 handle 键用 routes 换成 workspace 键（值不变——已有会话 id 不能变），
   * 迁移后立即落盘；routes 里找不到的孤儿 handle 原样保留并告警。
   */
  async loadState() {
    if (!this.statePath) return;
    let migrated = false;
    try {
      const text = await readFile(this.statePath, "utf8");
      const parsed = JSON.parse(text);
      let rawMap = {};
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        if (parsed.sessionMap && typeof parsed.sessionMap === "object" && !Array.isArray(parsed.sessionMap)) {
          rawMap = parsed.sessionMap;
          this.sessionSenders = parsed.sessionSenders && typeof parsed.sessionSenders === "object" && !Array.isArray(parsed.sessionSenders)
            ? { ...parsed.sessionSenders } : {};
        } else {
          rawMap = parsed;
          this.sessionSenders = {};
          migrated = true;   // 旧版扁平格式：换成 v2 结构落盘
        }
      }
      const nextMap = {};
      for (const [key, id] of Object.entries(rawMap)) {
        if (typeof id !== "string" || !id) continue;
        if (isAbsolute(key)) {
          if (nextMap[key] !== undefined && nextMap[key] !== id) {
            this.log?.warn?.(`imessage: 状态迁移冲突 ${key}：已有会话 ${nextMap[key]}，以工作区键 ${id} 为准`);
            migrated = true;
          }
          nextMap[key] = id;
          continue;
        }
        const workspace = this.routes[String(key).trim()];
        if (!workspace) {
          this.log?.warn?.(`imessage: 旧状态 handle ${key} 在 routes 中找不到工作区，原样保留`);
          if (!(key in nextMap)) nextMap[key] = id;
          continue;
        }
        if (nextMap[workspace] === undefined) {
          nextMap[workspace] = id;
          migrated = true;
          this.log?.info?.(`imessage: 迁移状态 ${key} → ${workspace}（会话 ${id} 保持不变）`);
        } else if (nextMap[workspace] !== id) {
          this.log?.warn?.(`imessage: 状态迁移冲突 ${key} → ${workspace}：已有会话 ${nextMap[workspace]}，保留现有，忽略 ${id}`);
          migrated = true;
        }
      }
      this.sessionMap = nextMap;
    } catch {
      this.sessionMap = {};
      this.sessionSenders = {};
      return;
    }
    if (migrated) await this.saveState();
  }

  /** 持久化 workspace→session 与 session→最近 sender 映射（原子写：tmp + rename）。 */
  async saveState() {
    if (!this.statePath) return;
    try {
      const tmp = `${this.statePath}.tmp`;
      const payload = { version: STATE_VERSION, sessionMap: this.sessionMap, sessionSenders: this.sessionSenders };
      await writeFile(tmp, JSON.stringify(payload, null, 2), "utf8");
      await rename(tmp, this.statePath);
    } catch (e) {
      this.log?.warn?.(`imessage: 保存状态失败: ${e instanceof Error ? e.message : e}`);
    }
  }

  /** 会话是否已被归档（UI 归档集，registry-global）。 */
  isArchived(id) {
    const set = this.workspaceRegistry?.archivedSessionIds;
    return Array.isArray(set) && set.includes(id);
  }

  /**
   * 会话是否存在于持久化（可作为 resume 候选）。
   *
   * 形状陷阱（2026-09-22 定案）：`sessionPersistence.list()` 返回的是 **snapshot 数组**
   * `[{ header, revision, sizeBytes }]`，会话 id 在 `snapshot.header.id` 里，顶层**没有**
   * `id` 字段（见 `dsh-session-persistence-jsonl` 的 `list()`；官方消费方
   * `dsh-workspace` 也是 `list().map((snapshot) => snapshot.header)`）。
   *
   * 早期这里读的是 `h.id` —— 恒 `undefined`，于是判定**永远为 false**，配合下面的静默
   * catch，表现就是"每次重启都新建会话、历史归零"。这个 bug 与插件同龄，只是从不报错。
   */
  async isPersisted(id) {
    // 服务注入缺失必须吼一声，不许走可选链静默判「不存在」——
    // 那会让「会话确实在」和「持久化根本查不了」变成同一种表现（都返回 false），
    // 排查时只能看到会话被无故重建，日志里却一片安静。
    const service = this.sessionPersistence;
    if (service === void 0 || service === null || typeof service.list !== "function") {
      this.log?.warn?.(`imessage: sessionPersistence 服务未注入，isPersisted(${id}) 无法判定，按不存在处理`);
      return false;
    }
    try {
      const snapshots = await service.list();
      return !!snapshots?.some((snapshot) => {
        // 兼容两种形状：标准 snapshot（id 在 header 里）与扁平条目。
        const candidate = snapshot?.header?.id ?? snapshot?.id;
        return candidate !== undefined && String(candidate) === String(id);
      });
    } catch (error) {
      // 不再静默：查询失败与"确实不存在"是两回事，前者必须留痕，否则同类问题再次隐身。
      this.log?.warn?.(`imessage: isPersisted(${id}) 查询失败，按不存在处理: ${error instanceof Error ? error.message : error}`);
      return false;
    }
  }

  /**
   * 备份一个会话目录（重建前留底；备份本身失败不阻塞重建）。
   * 源 `~/.dsh/sessions/<工作区目录>/<会话 id>/` → 目标 `~/.dsh/sessions-backup/<会话 id>-<时间戳>/`。
   * 会话 id 不携带工作区信息，故遍历 sessions 下的工作区目录定位；找不到返回 null。
   * @returns {Promise<string|null>} 备份目标路径，未找到或失败为 null。
   */
  async backupSessionDir(sessionId) {
    try {
      const sessionsRoot = join(homedir(), ".dsh", "sessions");
      const buckets = await readdir(sessionsRoot, { withFileTypes: true }).catch(() => []);
      let source = null;
      for (const entry of buckets) {
        if (!entry.isDirectory()) continue;
        const dir = join(sessionsRoot, entry.name, String(sessionId));
        if (await stat(dir).then((s) => s.isDirectory()).catch(() => false)) { source = dir; break; }
      }
      if (!source) return null;
      const backupRoot = join(homedir(), ".dsh", "sessions-backup");
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const dest = join(backupRoot, `${sessionId}-${stamp}`);
      await mkdir(backupRoot, { recursive: true });
      // dest 必须不存在：Node 的 cp 在 dest 已存在时会把源复制成 dest/<源目录名>，多套一层。
      await cp(source, dest, { recursive: true });
      this.log?.info?.(`imessage: 已备份会话 ${sessionId} → ${dest}`);
      return dest;
    } catch (error) {
      this.log?.warn?.(`imessage: 备份会话 ${sessionId} 失败: ${error instanceof Error ? error.message : error}`);
      return null;
    }
  }

  /**
   * 释放本网关持有的某个会话的 AgentHandle。
   * dispose 停 loop、等退出、注销 agent、关闭持久化写入句柄——**不删会话文件**。
   * 没有 handle（不是本网关创建的 live agent）返回 "none"：调用方只能 cancel + whenIdle，不删目录。
   * dispose 失败时保留 handle 以便下次重建重试。
   * @returns {Promise<"released"|"none"|"failed">}
   */
  async releaseAgentHandle(sessionId) {
    const key = String(sessionId);
    const handle = this._agentHandles.get(key);
    if (!handle) return "none";
    try {
      await handle.dispose();
      this._agentHandles.delete(key);
      this.log?.info?.(`imessage: 已释放旧 agent ${key}`);
      return "released";
    } catch (error) {
      this.log?.warn?.(`imessage: 释放 agent ${key} 失败: ${error instanceof Error ? error.message : error}`);
      return "failed";
    }
  }

  /**
   * 重建当前 workspace 的主 iMessage 会话：
   * 中断在跑的轮次 → 释放本网关持有的旧 agent → 备份 → 归档（旧会话留在归档列表，文件不删）→ 清空 workspace 映射。
   *
   * 归档**两个候选**（映射 id + 稳定 id）：旧映射 id 可能是历史哈希值或带时间戳的 id，
   * 稳定 id 是固定的 imessage-<工作区>；只归档映射 id 会让稳定 id 会话漏网。
   *
   * 归档后旧 id 留在归档集里，**绝不** unarchiveSession、**绝不**删旧会话目录；
   * 下一条消息由 _deliver 调 allocateSessionId 拿一个全新可用 id（稳定 id 已归档则带时间戳）。
   *
   * 创建新会话仍不在这里做：下一条消息交给 _deliver 既有的逻辑
   * （候选不可用 → allocateSessionId 新建并写回状态文件），那份逻辑还要处理
   * agentOptions、工作区归属、标题等，重复一份只会与它分叉。
   * @param {string} sender 发送者 handle（仅日志用）。
   * @param {string} workspace 工作区路径（会话归属键）。
   * @returns {Promise<{archived: string[], report: string}>}
   */
  async rebuildSession(sender, workspace) {
    const candidates = [...new Set([this.sessionMap[workspace], this.sessionIdFor(workspace)]
      .filter(Boolean)
      .map(String))];
    const results = [];
    const released = [];

    // 1. 先中断在跑的轮次：不能一边往旧会话写、一边把它归档掉。
    //    cancel 只接受封闭联合 AgentCancelCause（传裸 Error 会让 abortedCancelCause 落到
    //    assertNever，落盘 turn/end reason=null，前端读 reason.kind 抛 TypeError 白屏）。
    for (const id of candidates) {
      const running = this.agents.get(id);
      if (running?.status === "running") {
        this.log?.info?.(`imessage: 重建前中断运行中的会话 ${id}`);
        running.cancel({ kind: "disposed" });
        await running.whenIdle?.().catch(() => {});
      }
    }

    // 2. 在归档之前释放本网关持有的 handle：dispose 停 loop、注销 agent、关掉写句柄（不删文件），
    //    这样归档不会撞上 active 会话，旧 agent 也不会再写盘报 ENOENT。
    //    没有 handle 的 live agent（不是本网关创建的，如 web 侧持有）只能 cancel + whenIdle。
    for (const id of candidates) {
      const outcome = await this.releaseAgentHandle(id);
      if (outcome !== "none") released.push({ id, outcome });
    }
    // 2b. 有 handle 没释放掉就中止：旧 agent 还活着，继续归档只会再撞一次 ENOENT；
    //     而且映射一旦清空，这个 handle 就再也不会进重建候选，泄漏到进程重启。
    const leaked = released.filter((r) => r.outcome === "failed");
    if (leaked.length > 0) {
      const lines = ["⚠️ 重建中止：旧 agent 释放失败"];
      for (const r of leaked) lines.push(`· ⚠️ 释放旧 agent ${r.id} 失败`);
      lines.push("未归档、未清空会话映射，稍后再发「重建会话」重试。");
      return { archived: [], report: lines.join("\n") };
    }

    // 3. 备份 + 归档：跳过已归档的、跳过根本不存在的（避免往归档集里塞空 id）。
    //    归档失败只告警并写进报告，不因单个候选失败抛崩整个重建。
    for (const id of candidates) {
      if (this.isArchived(id)) {
        results.push({ id, status: "skip" });
        continue;
      }
      const live = !!this.agents.get(id);
      if (!live && !(await this.isPersisted(id))) {
        results.push({ id, status: "skip" });
        continue;
      }
      const backup = this.rebuildBackup ? await this.backupSessionDir(id) : null;
      try {
        const archive = this.workspaceRegistry?.archiveSession;
        if (typeof archive !== "function") throw new Error("workspaceRegistry.archiveSession 不可用");
        await archive.call(this.workspaceRegistry, id);
        results.push({ id, status: "archived", backup });
        this.log?.info?.(`imessage: 已归档会话 ${id}${backup ? `（备份 ${backup}）` : ""}`);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        results.push({ id, status: "failed", backup, reason });
        this.log?.warn?.(`imessage: 归档会话 ${id} 失败: ${reason}`);
      }
    }

    // 4. 清空映射：下一条消息由 _deliver 用 allocateSessionId 拿全新可用 id 并写回状态文件。
    delete this.sessionMap[workspace];
    for (const id of candidates) delete this.sessionSenders[id];
    await this.saveState();

    const archived = results.filter((r) => r.status === "archived");
    const failed = results.filter((r) => r.status === "failed");
    const lines = ["🆕 会话已重建"];
    if (archived.length === 0 && failed.length === 0) {
      lines.push("（没有找到可归档的旧会话）");
    }
    for (const r of archived) {
      lines.push(`· 已归档 ${r.id}`);
      if (r.backup) lines.push(`  备份：${r.backup}`);
      else lines.push(this.rebuildBackup ? "  ⚠️ 备份未生成" : "  备份：未开启");
    }
    for (const r of failed) {
      lines.push(`· ⚠️ 归档失败 ${r.id}：${r.reason}`);
      if (r.backup) lines.push(`  备份：${r.backup}`);
    }
    for (const r of released) {
      lines.push(r.outcome === "released" ? `· 已释放旧 agent ${r.id}` : `· ⚠️ 释放旧 agent ${r.id} 失败`);
    }
    lines.push("旧会话留在归档列表、文件不删。下一条消息将用新 id 开启全新会话。");
    return { archived: archived.map((a) => a.id), report: lines.join("\n") };
  }

  /**
   * 探测 imsg 高级特性（typing / read receipts）：spawn `imsg status --json`
   * 一次并缓存。探测失败或不可用时安全降级为两者皆 false（功能静默跳过）。
   * @returns {Promise<{typing: boolean, readReceipts: boolean}>}
   */
  async probeFeatures() {
    if (this._features !== null) return this._features;
    const none = { typing: false, readReceipts: false };
    try {
      const [cmd, ...prefix] = splitCmd(this.imsgCmd);
      const out = await new Promise((resolve, reject) => {
        const child = spawn(cmd, [...prefix, "status", "--json"], { stdio: ["ignore", "pipe", "pipe"] });
        let buf = "";
        child.stdout?.setEncoding("utf8");
        child.stdout?.on("data", (c) => { buf += c; });
        child.on("error", reject);
        child.on("close", (code) => (code === 0 ? resolve(buf) : reject(new Error(`status 退出 code=${code}`))));
      });
      const s = JSON.parse(out);
      const advanced = !!s.advanced_features;
      this._features = {
        typing: advanced && !!s.typing_indicators,
        readReceipts: advanced && !!s.read_receipts,
      };
      this.log?.info?.(`imessage: 能力探测完成 typing=${this._features.typing} readReceipts=${this._features.readReceipts}`);
    } catch (e) {
      this.log?.warn?.(`imessage: 能力探测失败（高级特性禁用）: ${e instanceof Error ? e.message : e}`);
      this._features = none;
    }
    return this._features;
  }

  /** 安全 RPC：失败只告警不抛出，避免高级特性问题影响主流程。 */
  async safeRpc(method, params) {
    try {
      return await this._rpc(method, params);
    } catch (e) {
      this.log?.warn?.(`imessage: ${method} 失败: ${e instanceof Error ? e.message : e}`);
      return null;
    }
  }

  /** 标记会话已读（read receipts；不支持时静默跳过）。 */
  async markRead(handle) {
    const f = await this.probeFeatures();
    if (!f.readReceipts) return;
    await this.safeRpc("read", { to: handle });
  }

  /**
   * 设置 typing 指示器。on=true 开始输入中；on=false 停止。
   * 使用 imsg RPC `typing` 布尔参数（与 OpenClaw 实现一致）：start 表示持续显示，
   * 由 keepalive 每 3s 续发维持；stop 立即停止。
   * 经 _typingChain 串行执行：on/off 严格按调用顺序送达 imsg，避免并发 RPC 乱序。
   */
  async setTyping(handle, on) {
    const f = await this.probeFeatures();
    if (!f.typing) return;
    const p = this._typingChain.then(() =>
      this.safeRpc("typing", { to: handle, typing: on }),
    );
    // 链上失败不阻断后续 typing（与出站队列 _pump 同样的容错策略：记一笔继续）。
    this._typingChain = p.then(() => {}, () => {});
    await p;
  }

  /**
   * 开始 typing（参照 OpenClaw keepalive 机制）：立即发 start，并每 3s 续发一次，
   * 持续刷新 iOS 端"输入中"显示（避免间隔太久导致后续 stop 失效）。
   * 同一 sender 并发 deliver 共享一个 keepalive（引用计数），全部完成才真正 stop。
   * 不阻塞调用方：首帧与续发均 fire-and-forget，顺序由 _typingChain 保证。
   */
  async startTyping(sender) {
    const entry = this._typingKeepalives.get(sender);
    if (entry) {
      entry.refs += 1;
      return;
    }
    const timer = setInterval(() => {
      this.setTyping(sender, true).catch(() => {});
    }, 3000);
    timer.unref?.();
    this._typingKeepalives.set(sender, { timer, refs: 1 });
    this.setTyping(sender, true).catch(() => {});
  }

  /**
   * 停止 typing：引用计数减一，归零时清除 keepalive 定时器并发送一次 stop。
   */
  async stopTyping(sender) {
    const entry = this._typingKeepalives.get(sender);
    if (!entry) return;
    entry.refs -= 1;
    if (entry.refs > 0) return;
    clearInterval(entry.timer);
    this._typingKeepalives.delete(sender);
    await this.setTyping(sender, false);
  }

  /**
   * 会话 id → 回复目标 iMessage handle 反查。不是 iMessage 会话返回 null。
   * 优先用「该会话最近一次说话的 sender」（sessionSenders），没有则回退到该 workspace
   * 在 routes 里的第一个 alias；孤儿旧式 handle 键直接返回该 handle。
   */
  senderOfSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return null;
    const last = this.sessionSenders[sessionId];
    if (typeof last === 'string' && last.trim()) return last.trim();
    for (const [key, id] of Object.entries(this.sessionMap)) {
      if (id !== sessionId) continue;
      if (isAbsolute(key)) return this.firstAliasForWorkspace(key);
      return key;
    }
    return null;
  }

  /**
   * 会话事件入口（index.js 的 ctx.on("session/event") 调这里）。
   *
   * 为什么改成事件而不是轮询（2026-11-25 代码东提的）：轮询只在 deliver 期间跑，
   * 子代理完成通知 / 心跳 / 定时任务这些非入站触发的轮次，输出永远发不出去。
   * 订阅之后「会话有输出 + 该会话是 iMessage 关联的 → 发」，与 deliver 无关。
   *
   * 只认 sessionMap 里登记过的会话（新 id 为 imessage- 前缀，兼容 2026-12-17 前的 gateway-*-gw 旧 id）：
   * Web GUI 会话、fata_session_create 的兄弟会话、子代理会话、心跳的 heartbeat-xxx 会话
   * 都不在映射里，天然被排除。
   *
   * 分派的事件类型（全部经 _enqueue 入出站队列，由 _pump 单点串行发出）：
   * - `assistant/message`（模型产出一条完整回复）→ streamReplies 开启时即时发出
   * - `tool/call`（工具开始执行）→ toolCallReplies 开启时流式提示
   * - `compaction/start` / `summary` / `end`（上下文压缩）→ compactionNotice 开启时报进度与结果
   * - `turn/end` 且 reason.kind=max-tokens → 输出被截断，补发截断提示
   */
  handleSessionEvent(session, event) {
    const sid = session?.id;
    if (typeof sid !== 'string' || sid === '') return;
    const sender = this.senderOfSession(sid);
    if (sender === null) return;
    if (!sid.startsWith('imessage-') && !sid.endsWith('-gw')) return;   // 双保险：映射里混进非 iMessage 会话也跳过（-gw 是旧 id）

    const type = event?.type;
    if (type === 'assistant/message') {
      if (this.streamReplies) this._sendReply(sender, event);
    } else if (type === 'tool/call') {
      if (this.toolCallReplies) this._sendToolCall(sender, event);
    } else if (type === 'compaction/start') {
      if (this.compactionNotice) this._sendCompactionStart(sender, event);
    } else if (type === 'compaction/summary') {
      if (this.compactionNotice) this._recordCompactionSummary(event);
    } else if (type === 'compaction/end') {
      if (this.compactionNotice) this._sendCompactionEnd(sender, event);
    } else if (type === 'turn/end' && event?.data?.reason?.kind === 'max-tokens') {
      if (this.streamReplies) this._sendNotice(sender);
    }
  }

  /** 提取 assistant/message 事件的纯文本内容（trimEnd：过滤纯空白、去掉尾部多余空行）。 */
  _extractMessageText(evt) {
    const content = evt?.data?.message?.content;
    if (!Array.isArray(content)) return "";
    return content
      .filter((block) => block?.type === "text")
      .map((block) => block.text ?? "")
      .join("")
      .trimEnd();
  }

  /**
   * 出站消息入队。所有发送都从这里走，由 _pump 单点消费。
   * 失败不重试、不设发送间隔（2026-11-25 代码东定）：单向通道上重试会重复刷屏，
   * 间隔会让「正在打字」的体感变迟钝。
   */
  _enqueue(sender, text, kind) {
    if (typeof text !== 'string' || text.trim() === '') return;
    // 队列上限防死循环会话撑爆内存：超了丢最旧的，并只告警一次（_outboxDropped 计数）。
    if (this._outbox.length >= 200) {
      this._outbox.shift();
      this._outboxDropped = (this._outboxDropped || 0) + 1;
      if (this._outboxDropped === 1) {
        this.log?.warn?.('imessage: 出站队列超过 200 条，开始丢弃最旧消息');
      }
    }
    this._outbox.push({ sender, text, kind, at: Date.now() });
    this._pump();
  }

  /** 单一消费者：一次只发一条，队列空了就把闸门放下。幂等——已在跑就直接返回。 */
  async _pump() {
    if (this._pumping) return;
    this._pumping = true;
    try {
      while (this._outbox.length > 0) {
        const it = this._outbox.shift();
        try {
          await this.send(it.sender, it.text);
        } catch (e) {
          // 不重试（代码东明确）：记一笔就继续下一条，别让一条失败堵住队列。
          this.log?.warn?.(`imessage: 出站发送失败 kind=${it.kind}: ${e instanceof Error ? e.message : e}`);
        }
      }
    } finally {
      this._pumping = false;
    }
  }

  /** 流式发送一条 assistant 回复：入出站队列，由 _pump 单点串行发出，失败不阻断后续。 */
  _sendReply(sender, evt) {
    const text = this._extractMessageText(evt);
    if (!text) return; // trimEnd 后为空（纯空白 text block）直接跳过，杜绝空白消息
    this.log?.info?.(`imessage: 流式发送 ${text.length}字 给 ${sender}`);
    this._enqueue(sender, text, 'reply');
  }

  /** 流式补发一条系统提示（输出截断等），走同一出站队列保证排在回复之后。 */
  _sendNotice(sender) {
    this.log?.info?.(`imessage: 流式补发截断提示 给 ${sender}`);
    this._enqueue(sender, MAX_TOKENS_NOTICE, 'notice');
  }

  /**
   * 压缩开始提示：压缩是几十秒的 LLM 调用，会让本轮明显变慢，提前说明原因。
   * `compaction/start` 在摘要调用之前落盘，所以这条提示是真·实时，不是事后补充。
   */
  _sendCompactionStart(sender, evt) {
    const id = evt?.data?.compactionId ?? "";
    this.log?.info?.(`imessage: 压缩开始提示 给 ${sender}（${id}）`);
    this._enqueue(sender, COMPACTING_NOTICE, 'compaction');
  }

  /** 暂存 compaction/summary 的压缩量（项数与 tokens），供同 id 的 compaction/end 组文案。 */
  _recordCompactionSummary(evt) {
    const data = evt?.data ?? {};
    const id = typeof data.compactionId === "string" ? data.compactionId : "";
    if (!id) return;
    // 正常路径由 compaction/end 消费后删除；仅在异常中断（有 start 无 end）时残留，故设上限兜底。
    if (this._compactionStats.size > 256) this._compactionStats.clear();
    this._compactionStats.set(id, {
      count: Array.isArray(data.shadowedSeqs) ? data.shadowedSeqs.length : 0,
      tokens: Number(data.shadowedTokenCount) || 0,
    });
  }

  /**
   * 压缩结束：成功报压缩量，失败报归类后的人话原因。
   * error 是 errorChain 字符串（非结构化 code），归类见 describeCompactionError。
   */
  _sendCompactionEnd(sender, evt) {
    const data = evt?.data ?? {};
    const id = typeof data.compactionId === "string" ? data.compactionId : "";
    const stats = this._compactionStats.get(id);
    this._compactionStats.delete(id);
    const rawError = typeof data.error === "string" ? data.error.trim() : "";
    let text;
    if (rawError) {
      text = `⚠️ 上下文压缩失败：${describeCompactionError(rawError)}（本次未改动上下文）`;
      this.log?.warn?.(`imessage: 压缩失败 给 ${sender}: ${rawError.slice(0, 200)}`);
    } else if (stats && stats.count > 0) {
      text = `✅ 上下文已压缩：${stats.count} 项 / 约 ${stats.tokens} tokens`;
      this.log?.info?.(`imessage: 压缩完成提示 给 ${sender}: ${stats.count} 项 / ${stats.tokens} tokens`);
    } else {
      text = "✅ 上下文已压缩";
      this.log?.info?.(`imessage: 压缩完成提示 给 ${sender}（无 summary 数据，仅报成功）`);
    }
    this._enqueue(sender, text, 'compaction');
  }

  /**
   * 等待投递链清空（退出屏障用）：所有已排队的 imsg 投递完成。
   * 进程退出前调用，保证重启/停止时不丢消息。
   * 事件已经在 session/event 回调里同步入队（见 handleSessionEvent），所以这里
   * 只需要等出站队列清空，不再补扫会话事件。
   */
  async drain() {
    // 等出站队列清空。上限 4000ms，**必须比退出屏障的 5000ms 短**
    // （index.js 的 barrier.register("imessage-drain", …, { timeoutMs: 5000 })）：
    // 两边都设 5000 等于兜底兜在同一个点上，drain 还没放弃、屏障已经超时，
    // 那条「drain 超时」告警永远来不及打。留 1 秒让屏障走它自己的收尾。
    const deadline = Date.now() + 4000;
    while ((this._outbox.length > 0 || this._pumping) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    if (this._outbox.length > 0) {
      this.log?.warn?.(`imessage: drain 超时，仍有 ${this._outbox.length} 条未发出`);
    }
  }

  /** 从工具调用参数（JSON 字符串或对象）中提取 description 字段。 */
  _extractToolDescription(raw) {
    if (!raw) return "";
    let parsed = raw;
    if (typeof parsed === "string") {
      try {
        parsed = JSON.parse(raw);
      } catch {
        return "";
      }
    }
    if (parsed && typeof parsed.description === "string" && parsed.description.trim()) {
      return parsed.description.trim();
    }
    return "";
  }

  /**
   * 工具执行时流式提示：tool/call 事件，若调用参数带 description（如 bash 的
   * `description`）则即时发送一条 `🔧 <描述>`，让发送者看到正在执行什么操作。
   * 与回复共用同一出站队列，保证与 assistant 消息的发送顺序一致。
   */
  _sendToolCall(sender, evt) {
    const data = evt?.data ?? {};
    const name = typeof data.name === "string" ? data.name : "";
    const desc = this._extractToolDescription(data.arguments);
    if (!desc) return;
    this.log?.info?.(`imessage: 工具提示 ${name}: ${desc.slice(0, 60)}`);
    this._enqueue(sender, `🔧 ${desc}`, 'tool');
  }

  /** 启动 RPC 监听：spawn imsg rpc + watch.subscribe。 */
  async startListener() {
    // 2026-09-30：不再调 loadConfig()。自 dsh 0.1.7 起配置来源已改为插件 Config
    // （index.js 启动时用 core.applyConfig(scope.get()) 显式喂一次），而 loadConfig
    // 读的是 $DSH_HOME/settings.yaml —— 该文件在当时已改名为 settings.yaml.imported，
    // 读取必然 ENOENT，于是每次启动都刷一条「读取配置失败」的假警告（纯噪音）。
    // 留着它还是**隐患**：一旦该路径重新出现文件，它会静默覆盖 routes/imsgCmd。
    await this.loadState();
    if (this.child) return;
    // 注入保障（autoLaunch 开启时）：启动前确认注入在，异常先自动 launch 恢复；失败不阻塞 rpc 启动，定时检查会继续尝试。
    if (this.autoLaunch) {
      const healthy = await this.checkInjectionHealth();
      if (!healthy) this.log?.info?.(`imessage: 启动时注入不可用，rpc 仍将启动，定时检查会继续尝试恢复`);
    }
    // 健康检查定时器：无论配置是否有 autoLaunch 字段都要挂（构造函数默认 true，
    // settings.yaml 未显式存储时 applyConfig 不会触发 syncHealthTimer）。
    this.syncHealthTimer();
    const [cmd, ...prefix] = splitCmd(this.imsgCmd);
    const args = [...prefix, "rpc", "--db", CHAT_DB, "--json"];
    this.log?.info?.(`imessage: 启动 RPC 监听 ${cmd} ${args.join(" ")}`);
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => this._onData(chunk));
    child.on("error", (e) => { this.log?.error?.(`imessage: rpc error: ${e.message}`); });
    child.on("exit", (code) => {
      this.log?.warn?.(`imessage: rpc 退出 code=${code}`);
      // 非主动 dispose 则延时重启（KeepAlive）。
      if (!this._disposed && this.autoReply) setTimeout(() => this.startListener().catch((e) => this.log?.error?.(e)), 3000);
    });
    // 订阅
    // 订阅：attachments:true 让推送携带附件元数据（图片消息的 original_path 等），
    // 否则纯图片消息无法在网关侧拿到附件路径。
    this._rpc("watch.subscribe", { attachments: true, debounce_ms: 200 }).catch((e) => this.log?.error?.(`imessage: subscribe failed ${e}`));
    // 预探测高级特性（typing/read receipts），失败静默降级。
    this.probeFeatures().catch(() => {});
  }

  /** 停止监听（dispose）。 */
  stopListener() {
    this._disposed = true;
    try { this.child?.kill(); } catch { /* ignore */ }
    this.child = null;
    if (this._healthTimer) { clearInterval(this._healthTimer); this._healthTimer = null; }
  }

  /**
   * 注入健康检查（启动保障 + 定时探活共用）：
   * spawn `imsg status --json` 解析 advanced_features（注入正常=true）。
   * 异常 → 自动 `imsg launch` 重新注入 → 复查 → 恢复后重启 rpc 监听衔接新注入。
   * @returns {Promise<boolean>} true=注入可用（含自动恢复成功）。
   */
  async checkInjectionHealth() {
    if (this._healing) return false;
    if (await this._probeInjection()) return true;
    this._healing = true;
    try {
      const cmdText = String(this.imsgCmd ?? "").trim() || "imsg";
      this.log?.info?.(`imessage: 注入检测异常，尝试自动恢复（${cmdText} launch）`);
      const recovered = await this._launchInjection();
      if (!recovered) {
        this.log?.error?.(`imessage: 自动注入多次失败。可手动执行 \`${cmdText} launch\`；命令本身就在设置页「iMessage 网关 → imsg 命令」里，配错了可点旁边「探测」重新生成`);
        return false;
      }
      this.log?.info?.(`imessage: 注入已自动恢复`);
      // 注入重建后旧 rpc 会话可能失效：重启监听衔接
      if (this.child) {
        this.log?.info?.(`imessage: 重启 rpc 监听以衔接新注入`);
        try { this.child.kill(); } catch { /* ignore */ }
        this.child = null;
        await this.startListener();
      }
      return true;
    } finally {
      this._healing = false;
    }
  }

  /** spawn `imsg status --json`，返回注入是否正常。
   * 探针：bridge_version >= 2（v2 = 注入正常，v0 = 未注入）。
   * 注意：advanced_features / message 在未注入时仍返回 true/"Connected to Messages.app"，不可靠（2026-09-09 实测）。 */
  _probeInjection() {
    return new Promise((resolve) => {
      const [cmd, ...prefix] = splitCmd(this.imsgCmd);
      const child = spawn(cmd, [...prefix, "status", "--json"], { stdio: ["ignore", "pipe", "pipe"] });
      let buf = "";
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (c) => { buf += c; });
      child.on("error", () => resolve(false));
      child.on("close", (code) => {
        if (code !== 0) return resolve(false);
        try {
          const s = JSON.parse(buf);
          resolve(Number(s.bridge_version) >= 2);
        } catch { resolve(false); }
      });
    });
  }

  /** spawn `imsg launch`（kill Messages.app 后带 dylib 重启注入）；失败返回 false。 */
  /**
   * 执行 imsg launch 并确认注入生效（最多 3 次）。
   * 经验（2026-09-09 用户实测）：launch 第一次常报 "Timeout waiting for Messages.app to initialize"
   * （Messages.app 启动慢），紧接着再执行一次通常成功。launch 失败时 exit code 也是 0，
   * 所以以 launch 后 probe（bridge_version>=2）为准，不以 exit code 判断。
   * @returns {Promise<boolean>} true=注入已生效
   */
  /**
   * 探测当前控制台登录的 GUI 用户（用户名 + uid）；探测不到返回 null，绝不猜。
   * 优先级：`stat -f %Su /dev/console`（最准，返回 root 表示无人在图形界面登录）
   *        → SUDO_USER → USER → os.userInfo().username。
   * 缓存用户名与 uid（只记 uid 不够：换人登录时也要能发现）。
   */
  async _resolveGuiUser({ force = false } = {}) {
    if (!force && this._guiUser?.user && Number.isInteger(this._guiUser.uid)) return this._guiUser;
    let consoleOwner = null;
    try {
      const r = spawnSync("/usr/bin/stat", ["-f", "%Su", "/dev/console"], { encoding: "utf8" });
      if (r.status === 0) consoleOwner = parseConsoleOwner(r.stdout);
    } catch (e) {
      this.log?.warn?.(`imessage: 读控制台所有者失败: ${e instanceof Error ? e.message : e}`);
    }
    let userInfo = null;
    try { userInfo = sysUserInfo(); } catch { /* ignore */ }
    const user = pickGuiUser({ consoleOwner, env: process.env, userInfo });
    if (!user) {
      this._guiUser = null;
      this.log?.error?.(`imessage: 未探测到 GUI 用户（console=${consoleOwner ?? "root/空"} SUDO_USER=${process.env.SUDO_USER ?? "-"} USER=${process.env.USER ?? "-"}），拒绝猜 uid`);
      return null;
    }
    let uid = null;
    try {
      const r = spawnSync("/usr/bin/id", ["-u", user], { encoding: "utf8" });
      const n = Number(String(r.stdout ?? "").trim());
      if (r.status === 0 && Number.isInteger(n) && n > 0) uid = n;
    } catch { /* ignore */ }
    if (uid === null) {
      this._guiUser = null;
      this.log?.error?.(`imessage: 取 GUI 用户 ${user} 的 uid 失败，拒绝猜 uid`);
      return null;
    }
    this._guiUser = { user, uid };
    this.log?.info?.(`imessage: 探测到 GUI 用户 ${user}（uid=${uid}，来源=${consoleOwner ? "console" : "环境变量"}）`);
    return this._guiUser;
  }

  /** 取某个用户名对应的 uid（spawnSync `id -u`）；取不到返回 null，绝不猜。 */
  _lookupUid(user) {
    const name = String(user ?? "").trim();
    if (!name) return null;
    if (this._guiUser?.user === name && Number.isInteger(this._guiUser.uid)) return this._guiUser.uid;
    try {
      const r = spawnSync("/usr/bin/id", ["-u", name], { encoding: "utf8" });
      const n = Number(String(r.stdout ?? "").trim());
      if (r.status === 0 && Number.isInteger(n) && n > 0) return n;
    } catch { /* ignore */ }
    return null;
  }

  /**
   * 探测并构造「要存进配置」的 imsg 命令字符串（设置页「探测」按钮与首次启动共用）。
   * 结果只有两种形态：
   *   - root 跑且 GUI 用户另有其人 → `sudo -u <user> <imsg 绝对路径>`
   *   - 非 root，或 GUI 用户就是当前用户 → `<imsg 绝对路径>`
   * 绝不在这里执行 imsg（launch 会杀 Messages.app），只碰文件系统与环境。
   * @returns {Promise<{ok:boolean, cmd:string, reason:string, imsgBin?:string|null, guiUser?:string|null}>}
   */
  async _probeImsgCommand() {
    const imsgBin = findImsgBinary();
    if (!imsgBin) {
      return { ok: false, cmd: "", imsgBin: null, guiUser: null, reason: "找不到 imsg 可执行文件（/opt/homebrew/bin/imsg 与 /usr/local/bin/imsg 都不存在，请先安装 Homebrew 版 imsg）" };
    }
    let me = null;
    try { me = sysUserInfo().username ?? null; } catch { me = process.env.USER ?? null; }
    const isRoot = typeof process.geteuid === "function" && process.geteuid() === 0;
    if (!isRoot) {
      // 进程本身就是普通用户：直接执行，不需要 sudo 包装。
      return { ok: true, cmd: imsgBin, imsgBin, guiUser: me, reason: "" };
    }
    const gui = await this._resolveGuiUser({ force: true });
    if (!gui?.user) {
      return { ok: false, cmd: "", imsgBin, guiUser: null, reason: "探测不到 GUI 用户或其 uid（/dev/console 无图形登录，SUDO_USER/USER 也不可用；详见紧随的 error 日志）" };
    }
    if (me && gui.user === me) {
      return { ok: true, cmd: imsgBin, imsgBin, guiUser: gui.user, reason: "" };
    }
    return { ok: true, cmd: `sudo -u ${gui.user} ${imsgBin}`, imsgBin, guiUser: gui.user, reason: "" };
  }

  /**
   * 首次使用落盘：配置里的 imsgCmd 为空 → 探测 → 写回配置并持久化。
   * 已有值**一个字都不动**；探测失败只报 error，不抛、不阻塞启动。
   * 之后每次重启都因为配置非空而直接跳过（不再探测）。
   * @returns {Promise<{probed:boolean, ok:boolean, cmd?:string, reason?:string}>}
   */
  /**
   * 当前配置里的 imsgCmd 原始值（空串 = 没配过）。
   * 顺序：注入的配置读取通道（唯一真相）→ applyConfig 记下的快照。
   * 读到非空值时同步刷新运行值 this.imsgCmd，保证后续代码看到的与配置一致。
   */
  _effectiveConfigImsgCmd() {
    if (this._readConfig) {
      try {
        const cfg = this._readConfig();
        if (cfg && typeof cfg.imsgCmd === "string") this._configuredImsgCmd = cfg.imsgCmd;
      } catch (e) {
        this.log?.warn?.(`imessage: 读取当前配置失败，退回 applyConfig 快照: ${e instanceof Error ? e.message : e}`);
      }
    }
    const configured = String(this._configuredImsgCmd ?? "");
    if (configured.trim()) this.imsgCmd = configured;
    return configured;
  }

  /**
   * 决定 launch 要用哪个 GUI 身份，**配置优先**：
   *   ① 配置原始值里有 `sudo -u <user>` → 用它，绝不探测
   *   ② 配置为空 → 看运行值 this.imsgCmd（可能是探测/兜底值）
   *   ③ 都没有 sudo 前缀 → 才探测控制台所有者
   * 返回 { ok, guiUser, uid, source }，source ∈ config | probe | self | none。
   */
  async _resolveLaunchTarget({ isRoot = false } = {}) {
    const configured = this._effectiveConfigImsgCmd();
    const cfgUser = parseSudoUser(configured) || parseSudoUser(this.imsgCmd);
    if (cfgUser) {
      const uid = this._lookupUid(cfgUser);
      if (uid === null) return { ok: false, guiUser: cfgUser, uid: null, source: "config" };
      return { ok: true, guiUser: cfgUser, uid, source: "config" };
    }
    const probed = await this._resolveGuiUser();
    if (probed?.user) return { ok: true, guiUser: probed.user, uid: probed.uid, source: "probe" };
    if (!isRoot) {
      // 非 root 无需切用户，asuser 沿用本进程 uid 即可（console 无人登录时也能跑）
      const uid = typeof process.getuid === "function" ? process.getuid() : null;
      return { ok: true, guiUser: null, uid, source: "self" };
    }
    return { ok: false, guiUser: null, uid: null, source: "none" };
  }

  async ensureImsgCmd() {
    const configured = this._effectiveConfigImsgCmd().trim();
    if (configured) return { probed: false, ok: true, cmd: configured };
    const r = await this._probeImsgCommand();
    if (!r.ok) {
      this.log?.error?.(`imessage: imsg 命令首次探测失败：${r.reason}；配置保持为空，暂用默认裸名 imsg。可在设置页「iMessage 网关」里手工填写或点「探测」重试`);
      return { probed: true, ok: false, reason: r.reason };
    }
    // 探测期间配置可能已就绪（启动链时序变动、设置页同时保存等）：
    // 此时**绝不写盘**，否则会把用户写好的配置覆盖成探测值。
    const late = this._effectiveConfigImsgCmd().trim();
    if (late) {
      this.log?.warn?.(`imessage: 探测期间配置已就绪（${late}），保留用户配置，放弃写盘`);
      return { probed: true, ok: true, skipped: true, cmd: late };
    }
    this.imsgCmd = r.cmd;
    this._configuredImsgCmd = r.cmd;
    this.log?.info?.(`imessage: imsg 命令首次探测成功：${r.cmd}（GUI 用户 ${r.guiUser ?? "?"}，二进制 ${r.imsgBin}）`);
    if (this._saveConfig) {
      try {
        await this._saveConfig({ imsgCmd: r.cmd });
        this.log?.info?.(`imessage: imsg 命令已保存到配置，之后重启不再探测`);
      } catch (e) {
        this.log?.error?.(`imessage: imsg 命令保存失败（本次运行仍用探测值）：${e instanceof Error ? e.message : e}`);
      }
    } else {
      this.log?.warn?.(`imessage: 没有配置保存通道，imsg 命令只在本次运行生效`);
    }
    return { probed: true, ok: true, cmd: r.cmd };
  }

  async _launchInjection() {
    // launch 必须在该 GUI 用户的会话上下文执行：root 直接 sudo -u 会因无 GUI 上下文
    // 而超时失败（2026-09-09 实测：launchctl asuser <uid> 一次成功，root→sudo 两次失败）。
    // 用户名不写死，来源优先级（单一真相永远在配置）：
    //   ① 配置 imsgCmd 里已经写了 `sudo -u <user>` → 就用它，不再探测（否则两边打架）
    //   ② 没有 sudo 前缀 → 才去探测控制台所有者（见 _resolveGuiUser）
    const isRoot = typeof process.geteuid === "function" && process.geteuid() === 0;
    const target = await this._resolveLaunchTarget({ isRoot });
    if (!target.ok) {
      this.log?.error?.(target.source === "config"
        ? `imessage: 配置里的 GUI 用户 ${target.guiUser} 取不到 uid，拒绝猜；请到设置页核对「imsg 命令」`
        : `imessage: 找不到可用的 GUI 身份（uid 未知），拒绝猜，放弃 launch`);
      return false;
    }
    const guiUser = target.guiUser;
    const uid = target.uid;
    if (target.source === "config") {
      this.log?.info?.(`imessage: 按配置解析出 GUI 用户 ${guiUser}（uid=${uid}），本次不再探测`);
    } else if (target.source === "self") {
      this.log?.warn?.(`imessage: 未探测到 GUI 用户，以本进程身份执行 launch（uid=${uid ?? "null"}，非 root 不切用户）`);
    }
    // imsg 可执行文件与命令全部走绝对路径：launchd 服务 PATH=/usr/bin:/bin:/usr/sbin:/sbin
    //（无 /usr/local/bin），相对命令名会 posix_spawn ENOENT（2026-09-09 实测 launch exit=2）。
    const built = buildLaunchArgv({ imsgCmd: this.imsgCmd, imsgBin: findImsgBinary(), guiUser, uid, isRoot });
    if (!built.ok) {
      this.log?.error?.(`imessage: launch 命令构造失败：${built.reason}（imsgCmd=${JSON.stringify(this.imsgCmd ?? "")} GUI 用户=${guiUser ?? "?"} uid=${uid ?? "?"}）`);
      return false;
    }
    if (built.userSuppliedSudo && !built.usedSudo) {
      this.log?.info?.(`imessage: imsg 命令已自带 sudo，按配置原样执行，不再套 sudo -u`);
    }
    // 构造出的完整命令（只含用户名与路径，无敏感信息）
    this.log?.info?.(`imessage: launch 实际命令 ${JSON.stringify(built.argv)}`);
    for (let attempt = 1; attempt <= 3; attempt++) {
      await new Promise((resolve) => {
        const child = spawn(built.argv[0], built.argv.slice(1), { stdio: ["ignore", "pipe", "pipe"] });
        let out = "", err = "";
        child.stdout?.setEncoding("utf8");
        child.stdout?.on("data", (c) => { out += c; });
        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", (c) => { err += c; });
        child.on("error", (e) => { this.log?.error?.(`imessage: launch spawn 错误: ${e.message}`); resolve(); });
        child.on("close", (code) => {
          this.log?.info?.(`imessage: launch exit=${code} out=${out.trim().slice(0, 200)} err=${err.trim().slice(0, 200)}`);
          resolve();
        });
      });
      // 等注入生效（launch 超时常见，注入可能已生效或需重试）
      await new Promise((r) => setTimeout(r, 5000));
      if (await this._probeInjection()) {
        if (attempt > 1) this.log?.info?.(`imessage: imsg launch 第 ${attempt} 次成功（前次超时，重试生效）`);
        return true;
      }
      this.log?.info?.(`imessage: imsg launch 第 ${attempt} 次后注入未生效${attempt < 3 ? "，重试" : "，放弃"}`);
    }
    // 全部失败：清掉探测缓存，下次重探（控制台登录用户可能已换人）
    this._guiUser = null;
    return false;
  }

  /** 同步健康检查定时器：autoLaunch 开 → 启动/重置（每 healthIntervalMin 分钟）；关 → 清除。 */
  syncHealthTimer() {
    if (this._healthTimer) { clearInterval(this._healthTimer); this._healthTimer = null; }
    if (!this.autoLaunch) return;
    this._healthTimer = setInterval(() => {
      this.checkInjectionHealth().then((ok) => {
        if (!ok) this.log?.info?.(`imessage: 注入健康检查（${this.healthIntervalMin}min 周期）: 异常`);
      }).catch((e) => this.log?.warn?.(`imessage: 健康检查异常: ${e instanceof Error ? e.message : e}`));
    }, this.healthIntervalMin * 60_000);
    if (this._healthTimer.unref) this._healthTimer.unref();
  }

  /** 处理 stdout 数据：积累并按行解析 JSON-RPC。 */
  _onData(chunk) {
    this._buffer += chunk;
    let idx;
    while ((idx = this._buffer.indexOf("\n")) !== -1) {
      const line = this._buffer.slice(0, idx).trim();
      this._buffer = this._buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg && msg.id !== undefined && this._pending.has(msg.id)) {
        const { resolve, reject } = this._pending.get(msg.id);
        this._pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg && msg.method) {
        // 通知（订阅推送）
        this._onNotification(msg.method, msg.params);
      }
    }
  }

  /** 发一个 JSON-RPC 请求。 */
  _rpc(method, params) {
    return new Promise((resolve, reject) => {
      const id = this._msgId++;
      this._pending.set(id, { resolve, reject });
      const req = { jsonrpc: "2.0", id, method, params: params || {} };
      this.child?.stdin?.write(JSON.stringify(req) + "\n");
    });
  }

  /** 处理服务端推送通知。 */
  async _onNotification(method, params) {
    // 订阅推送的新消息（方法名依实际推送而定，常见 watch.message / message / message.added 等）。
    const msg = params ?? {};
    if (!msg || typeof msg !== "object") return;
    // 兼容多种推送封装：消息可能在 params.message / params.data / 本身
    const m = msg.message || msg.data || msg;
    if (!m || typeof m !== "object") return;
    // 过滤自己发的（避免回环）
    if (m.is_from_me) return;
    const sender = m.sender || m.handle || m.from || null;

    // 文本：去掉 iMessage 图片消息的对象替换符（U+FFFC "￼"）等无意义占位。
    const rawText = String(m.text || m.body || "");
    const text = rawText.replace(/\uFFFC/g, "").trim();
    // 图片等附件：取本机真实路径（chat.db 附件目录），投递给 agent 供 modlens 等工具读取。
    const atts = Array.isArray(m.attachments) ? m.attachments : [];
    const images = atts
      .filter((a) => a && !a.missing && a.original_path && /^image\//i.test(a.mime_type || ""))
      .map((a) => a.original_path);

    // 无文本且无图片附件（纯垃圾/占位消息）→ 不投递。
    if (!sender || (!text && images.length === 0)) return;
    if (!this.autoReply) return;

    let content = text;
    if (images.length > 0) {
      const imgRef = images.map((p) => `[图片: ${p}]`).join(" ");
      content = content ? `${content} ${imgRef}` : `用户发来图片：${images.join("、")}`;
    }
    // 队列长度 = 本条入队后的总数（含本条）：1=正常处理，>1=前面还有 N-1 条在排队。
    const queueLen = (this._deliverPending.get(this.workspaceFor(sender)) ?? 0) + 1;
    this.log?.info?.(`imessage: 收到来自 ${sender}: ${String(content).slice(0, 80)}...（队列 ${queueLen}）`);
    try {
      const feats = await this.probeFeatures();
      // 已读回执：收到外部消息后立即标记该会话已读。
      if (feats.readReceipts) await this.markRead(sender);
      // typing 由 startTyping 的 keepalive 统一管理：收到消息即开、每 3s 续发、
      // deliver 的 finally 里 stopTyping 关。不再跟随 step/start / step/end。
      const workspace = this.workspaceFor(sender);
      const reply = await this.deliver(sender, workspace, content);
      if (reply && this.autoReply) {
        const t0 = Date.now();
        await this.send(sender, reply);
        this.log?.info?.(`imessage: send ok ${Date.now() - t0}ms`);
      }
    } catch (e) {
      this.log?.error?.(`imessage: 处理消息失败 ${e instanceof Error ? e.message : e}`);
    }
  }

  /**
   * 按 workspace 生成稳定可读的会话 id：`imessage-<工作区目录名>`。
   *
   * 这是 iMessage 会话的默认锚点：同一工作区的所有发起 handle 共用一个会话。
   * 该 id 一旦被归档或被占用就不再复用，改由 allocateSessionId 生成带时间戳的新 id。
   * 旧版是 workspace 哈希（gateway-<hex16>-gw），2026-12-17 起改为可读形式。
   */
  sessionIdFor(workspace) {
    const trimmed = String(workspace ?? "").trim().replace(/[\\/]+$/, "");
    const base = basename(trimmed);
    const slug = base.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
    return SessionId(`imessage-${slug || "workspace"}`);
  }

  /**
   * 分配一个可用于新建的会话 id：未被归档、不是 live、也不在持久化里。
   * 规则：稳定 id `imessage-<工作区>` 空闲就用它；已归档或被占用则生成
   * `imessage-<工作区>-<YYYYMMDD-HHmmss>`（本地时间、小写、无冒号），仍冲突就追加 -2、-3…
   * @returns {Promise<string>} 会话 id
   */
  async allocateSessionId(workspace) {
    const stableId = this.sessionIdFor(workspace);
    const taken = async (id) => this.isArchived(id) || !!this.agents.get(id) || await this.isPersisted(id);
    if (!(await taken(stableId))) return stableId;
    const d = new Date();
    const p = (n) => String(n).padStart(2, "0");
    const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
    const base = `${String(stableId)}-${stamp}`;
    let candidate = base;
    for (let n = 2; await taken(candidate); n++) {
      candidate = `${base}-${n}`;
    }
    return SessionId(candidate);
  }

  /**
   * 记录 dsh 的 AgentHandle（{ agent, dispose() }）并取出裸 agent。
   * 兼容旧版 dsh：返回值没有 .agent 字段（直接是裸 agent）时不入 handle 表，原样返回。
   */
  _adoptAgentHandle(id, result) {
    if (!result) return null;
    if (result.agent && typeof result.agent === "object" && typeof result.dispose === "function") {
      this._agentHandles.set(String(id), result);
      return result.agent;
    }
    return result.agent ?? result;
  }

  /**
   * 投递入口：同一 sender 的 deliver 串行执行（iMessage 同一会话无并发必要）。
   * 串行保证同一号码连发的多条消息按到达顺序进入对话，回复顺序与提问顺序一致。
   * （2026-11-25 起流式发送改由 session/event 事件驱动，不再有轮询共享的 seen 状态，
   *   原先「并发 deliver 互相覆盖序号表、导致从 seq 0 全量重发历史」的隐患随之消失。）
   * @returns 该条消息的 deliver 结果（streamReplies 开启时为 null）。
   */
  deliver(sender, workspace, message) {
    // 停止指令优先拦截：必须在入链之前判断——串行链会让"停止"排队等前一条
    // deliver 完成，等轮到它时 agent 已 idle、拦截条件失效（8/26 实测翻车根因）。
    // 收到"停止"时立即检查当前活跃会话的 agent：忙碌且整条精确命中 → 中断 + 回执，不排队。
    // 同时递增该 sender 的 deliver 代次：作废已在串行链上排队的旧消息（停止前发的
    // 其它消息不再投递，OpenClaw /stop 的"连排队消息一起丢弃"语义）。
    const busyAgent = this.sessionMap[workspace] ? this.agents.get(this.sessionMap[workspace]) : null;
    if (busyAgent?.status === "running" && this.isStopRequest(message)) {
      this.log?.info?.(`imessage: ${sender} 发送停止指令（${String(message).slice(0, 20)}），中断当前轮并作废排队消息`);
      // 🐞 2026-09-24 修：同 L536 —— 必须传 AgentCancelCause 对象，否则
      // abortedCancelCause() 抛 assertNever，导致 turn/end 的 reason 落盘为 null。
      busyAgent.cancel({ kind: "user" });
      this._deliverGeneration.set(workspace, (this._deliverGeneration.get(workspace) ?? 0) + 1);
      this.send(sender, "⏹ 已停止（已清理排队消息）").catch(() => {});
      return Promise.resolve(null);
    }
    // 会话重建指令：同样必须在入链之前拦截——排队的话要等前一条 deliver 跑完（可能几十秒），
    // 而它本身不投递给 agent：这条消息不进对话、不消耗轮次，命中即执行。
    // 与停止指令不同，**不要求 agent 忙碌**：任何时刻都可以翻新会话。
    if (this.isRebuildRequest(message)) {
      this.log?.info?.(`imessage: ${sender} 发送重建指令（${String(message).slice(0, 20)}），归档当前会话并翻新`);
      // 作废串行链上排队的旧消息：它们属于即将被归档的会话，投递只会写进一个用户再也看不到的会话。
      this._deliverGeneration.set(workspace, (this._deliverGeneration.get(workspace) ?? 0) + 1);
      this.rebuildSession(sender, workspace)
        .then((result) => this.send(sender, result.report))
        .catch((error) => this.send(sender, `⚠️ 会话重建失败：${error instanceof Error ? error.message : error}`))
        .catch(() => {});
      return Promise.resolve(null);
    }
    const generation = this._deliverGeneration.get(workspace) ?? 0;
    const pending = (this._deliverPending.get(workspace) ?? 0) + 1;
    this._deliverPending.set(workspace, pending);
    const chain = this._deliverChains.get(workspace) ?? Promise.resolve();
    const task = chain.then(() => this._deliver(sender, workspace, message, generation));
    // 链尾吞错：前一条失败不阻塞后续消息。
    this._deliverChains.set(workspace, task.then(() => void 0, () => void 0));
    // 任务 settle 后递减排队计数（失败也清理）。
    // ⚠️ 2026-09-24 修复：原写法 `task.finally(cb)` 会把 task 的 rejection **原样传播**
    // 到它返回的那个 promise 上，而此处无人接收 —— 于是「iMessage 发『停止』」这类
    // 会话中断场景下，_deliver 抛出的 TypeError 虽已被 deliver 的 try/catch 捕获并打印
    // 「处理消息失败」，却仍以**未处理的 promise rejection** 二次升级为
    // `dsh: fatal load failure` → 进程退出 → launchd 重拉整个 dsh（用户看到"重启"）。
    // 改用 then(noop, noop) 先行吞错：清理逻辑照常执行，且不再泄漏 rejection。
    task.then(() => void 0, () => void 0).then(() => {
      const left = (this._deliverPending.get(workspace) ?? 1) - 1;
      if (left <= 0) this._deliverPending.delete(workspace);
      else this._deliverPending.set(workspace, left);
    });
    return task;
  }

  /**
   * 投递一条用户消息到工作区，返回 agent 回复（deliver 串行链内的实际执行体）。
   * 会话选择：sessionMap[workspace] 未归档且 live/persisted 时复用；否则由 allocateSessionId
   * 分配新 id（稳定 id 空闲则沿用，否则 imessage-<工作区>-<时间戳>），再 resume 或 create。
   * create/resume 拿到的 AgentHandle 记入 _agentHandles，供重建会话时释放。
   */
  async _deliver(sender, workspace, message, generation) {
    // 停止指令作废检查：本条消息入链后被该 sender 的停止指令作废（代次已过期）→ 直接丢弃，不投递。
    // 串行链上停止前排队的其它消息由此被清掉，agent 不受干扰。
    if (generation < (this._deliverGeneration.get(workspace) ?? 0)) {
      this.log?.info?.(`imessage: 丢弃停止后作废的排队消息 from ${sender}`);
      return null;
    }
    const selection = this.defaultModel.currentSelection();
    const agentOptionsArg = { provider: selection.provider, model: selection.model };

    // 映射 id（未归档且 live/persisted）优先复用；否则申请一个全新可用 id（绝不复用已归档的旧 id）。
    let id = null;
    const mapped = this.sessionMap[workspace];
    if (mapped && !this.isArchived(mapped) && (this.agents.get(mapped) || await this.isPersisted(mapped))) {
      id = mapped;
    }
    if (id === null) {
      id = await this.allocateSessionId(workspace);
      this.log?.info?.(`imessage: sender=${sender} 映射会话不可用，分配会话 id ${id}`);
    }
    let dirty = false;
    if (this.sessionMap[workspace] !== id) {
      this.sessionMap[workspace] = id;
      dirty = true;
    }
    // 记录该会话最近一次说话的 sender，流式回复/session 事件按它回发。
    if (this.sessionSenders[id] !== sender) {
      this.sessionSenders[id] = sender;
      dirty = true;
    }
    if (dirty) await this.saveState();

    let agent = this.agents.get(id);

    if (!agent) {
      const composition = await this.composeSetup(undefined);
      // 权威判断：查持久化，已有同 id 记录则 resume，否则 create（避免 create 同 id 造成持久冲突）。
      if (await this.isPersisted(id)) {
        const resumed = await this.agents.resume({
          resumeSessionId: id,
          agentOptions: agentOptionsArg,
          setup: composition.setup,
        });
        agent = this._adoptAgentHandle(id, resumed);
      } else {
        const created = await this.agents.create({
          sessionId: id,
          meta: {
            cwd: workspace,
            ...(composition.agentPreset === void 0 ? {} : { agentPreset: composition.agentPreset }),
          },
          agentOptions: agentOptionsArg,
          setup: composition.setup,
        });
        agent = this._adoptAgentHandle(id, created);
      }
    }

    // iMessage 会话禁止 ask_user_question：提问卡片渲染在 Web GUI，iMessage 用户看不到，
    // 调用会挂起等一个永远不来的回答。per-agent restrict 只影响本会话，web 会话不受影响。
    // 每次投递都确保执行（live 复用/持久化恢复/新建都覆盖），agent 对象上挂标记幂等。
    if (agent && !agent.__askUserRestricted) {
      try {
        agent.ctx.tools.restrict({ deny: ["ask_user_question"] });
        agent.__askUserRestricted = true;
      } catch (e) {
        this.log?.warn?.(`imessage: 禁用 ask_user_question 失败: ${e instanceof Error ? e.message : e}`);
      }
    }

    // turn 级单步超时配置（dsh-turn-guard 读取）：从 settings 的 stepTimeoutSec 读值（单位秒），
    // 挂到 agent 上的通用扩展容器 __pluginConfig（不可枚举、不持久化、分区）。
    // 幂等：每次投递都挂（live 复用/恢复/新建都覆盖）；无配置不挂（turn-guard 不干预）。
    if (agent && !agent.__pluginConfig) {
      try {
        Object.defineProperty(agent, "__pluginConfig", {
          enumerable: false,
          writable: true,
          configurable: true,
          value: {},
        });
      } catch (e) {
        this.log?.warn?.(`imessage: 初始化 __pluginConfig 失败: ${e instanceof Error ? e.message : e}`);
      }
    }
    const stepSec = this.stepTimeoutSec > 0 ? this.stepTimeoutSec : 0;
    if (agent?.__pluginConfig) {
      if (stepSec > 0) agent.__pluginConfig.turnGuard = { stepSec };
      else delete agent.__pluginConfig.turnGuard; // 配置清零 → 不干预
    }

    // 归属到对应工作区（幂等；创建/复用/恢复都尝试）。
    await this.attachWorkspace(id, workspace);

    // 标题固定为 "iMessage"（同一 workspace 的多个 handle 共用一个主会话，不随 sender 变）。
    try {
      const st = this.sessionTitle;
      if (st && agent?.session) {
        st.rename(agent.session, IMESSAGE_SESSION_TITLE);
      }
    } catch (e) {
      this.log?.warn?.(`imessage: 设置标题失败: ${e instanceof Error ? e.message : e}`);
    }

    // 收到消息即开始 typing（keepalive 每 3s 续发，OpenClaw 同款机制）。
    this.startTyping(sender).catch(() => {});

    try {
      // 停止指令拦截：agent 正在运行时，整条消息规范化后精确命中停止词表 → 中断当前轮并回执，
      // 不投递、不排队（参考 OpenClaw /stop 语义：仅 busy 时拦截，空闲时当作普通消息）。
      if (agent?.status === "running" && this.isStopRequest(message)) {
        this.log?.info?.(`imessage: ${sender} 发送停止指令（${String(message).slice(0, 20)}），中断当前轮`);
        // 🐞 2026-09-24 修：同 L536 —— 用户停止必须传 { kind: "user" }。
        agent.cancel({ kind: "user" });
        await this.send(sender, "⏹ 已停止");
        return null;
      }
      await agent.whenIdle();
      // 入站消息时间戳注入：投递前加 `[周三 YYYY-MM-DD HH:MM UTC+8] ` 前缀（开关可配，默认开）。
      // 一次性打戳并随消息持久化——历史重放字节固定，prompt 缓存不受影响（OpenClaw issue #3658 同款结论）。
      const injectedText = this.injectTimestamp ? injectTimestampPrefix(message, this.userTimezone) : message;

      // ── 投递 + 空回复重试循环（2026-11-15 从 dsh-turn-guard 移入） ──
      // 为什么归投递方：只有单向通道（iMessage）看不见"停没停"；Web 空回复是能直接被看到的，
      // 不该让通用守卫替它兜底。原实现在 turn-guard 里 followup，投递链早已收工、监听者已清，
      // 正文白产出（11-15 16:33 实测：重试产出 1979 字，用户一个字没收到）。
      //
      // 只重试 reason.kind === "completed" 且正文为空的情形：
      //   - 超时(hook) / 被中断(interrupted/aborted) / 进程关闭(disposed) → 不重试，会再撞一次；
      //   - max-tokens 有专门的截断提示，不算空。
      // 不退避（代码东 2026-11-15 定）：这机制是治模型退化的，不是治网络抖动，退避对访问问题无效。
      // 重试期间来了新消息就放弃（generation 前进），让新消息优先，别把它卡在串行链后面。
      let text = "";
      let reason = null;
      let tailHasText = false;
      for (let attempt = 0; ; attempt++) {
        const firstSeq = agent.session.seq;
        agent.followup(createUserMessage({
          content: [{ type: "text", text: attempt === 0 ? injectedText : EMPTY_RETRY_PROMPT }],
          source: { kind: "user" },
        }));
        await agent.whenIdle();
        await this.sessions.flush(agent.session);
        ({ text, reason, lastHasText: tailHasText } = summarizeReply(agent.session.snapshotEvents(), firstSeq));

        const got = typeof text === "string" ? text.trim() : ""; // 本轮有没有可见正文
        // got 只说明「本轮出现过正文」，会把过程播报当成结论 —— 退化轮的特征恰恰是
        // 「有播报，但最后一步只有思考、没落笔」。两个条件同时成立才算真回复。
        if (got && tailHasText) break;                             // 有正文且末条落笔 → 收工
        if (reason?.kind !== "completed") break;                   // 非正常结束 → 不重试
        if (attempt >= this.emptyRetryMax) break;                  // 次数用尽 → 走兜底
        if (generation < (this._deliverGeneration.get(workspace) ?? 0)) {
          this.log?.info?.(`imessage: ${sender} 重试期间收到停止/重建指令，放弃重试`);
          break;
        }
        // 串行链上还有排队的消息（_deliverPending 含自己）→ 用户等不及又发了一条，
        // 让新消息优先，别把它卡在重试后面一起等。
        if ((this._deliverPending.get(workspace) ?? 0) > 1) {
          this.log?.info?.(`imessage: ${sender} 重试期间来了新消息，放弃重试`);
          break;
        }
        this.log?.warn?.(`imessage: ${sender} 末条没有正文（got=${got ? "有" : "无"} tail=${tailHasText ? "有" : "无"}），重试 ${attempt + 1}/${this.emptyRetryMax}`);
      }
      const truncated = reason?.kind === "max-tokens";
      // 会话中断提示（2026-09-13 加，代码东要求）：turn 非正常结束（单步超时 / 被中断 /
      // 异常中止）时，回一条提示给【本会话的发送者】——就当正常对话的一部分，回给当前来源
      // 号码，不固定号码、不带具体单步。正常完成与 max-tokens（已有专门截断提示）不打扰。
      // "disposed" 是进程正在关闭，此时发送未必成功，但尝试无害（失败静默）。
      //
      // 🐞 2026-09-24 修（代码东报障「iMessage 发『停止』→ 整个 dsh 重启」）：
      // summarizeReply 在“停止指令中断、本轮没有 turn/end 事件”时会返回 reason = null，
      // 而原判断写的是 `reason !== undefined`——**放行了 null**，随后 `reason.kind` 抛
      // TypeError: Cannot read properties of null (reading 'kind')。该异常发生在 _deliver
      // 内且未被捕获，冒泡成 `dsh: fatal load failure` → 进程退出 → launchd KeepAlive 拉起，
      // 表现为“发个停止把 dsh 弄重启了”。1280 行的日志模板串里有第二处同样的裸解引用。
      // 修法：只从可选链取一次 kind，用它同时做判断与插值。
      const reasonKind = reason?.kind;
      // 重试用尽仍是空（且确实正常结束）：单向通道上"没反应"比"一句说明"更让人困惑。
      // emptyRetryMax = 0 表示用户主动关闭该机制，此时保持静默，不擅自打扰。
      // 串行链上还有排队消息时不发——那条消息马上会被处理，此刻插一句说明只会更乱。
      // 2026-11-18：判据同步为「末条没落笔」—— 有过程播报但没结论同样算，见 summarizeReply 注释。
      if (
        reasonKind === "completed"
        && (!(typeof text === "string" ? text.trim() : "") || !tailHasText)
        && this.emptyRetryMax > 0
        && (this._deliverPending.get(workspace) ?? 0) <= 1
      ) {
        this.log?.warn?.(`imessage: ${sender} 连续 ${this.emptyRetryMax + 1} 轮无可见正文，发兜底提示`);
        this.send(sender, EMPTY_EXHAUSTED_NOTICE.replace("%d", String(this.emptyRetryMax))).catch(() => {});
      }
      if (reasonKind !== undefined && reasonKind !== "completed" && reasonKind !== "max-tokens") {
        const why = reason?.reason?.reason ?? reason?.reason?.kind ?? "";
        const detail = reasonKind === "aborted" && why ? `（${reasonKind}: ${why}）`
          : reasonKind === "interrupted" ? "（被中断）"
          : `（${reasonKind}）`;
        this.log?.warn?.(`imessage: ${sender} 会话中断 kind=${reasonKind}${why ? ` reason=${why}` : ""}，回送提示`);
        this.send(sender, `⚠️ 会话中断了${detail}。回复「继续」可以接着来。`).catch(() => {});
      }
      const reply = this.streamReplies ? null : (truncated && text ? `${text}\n\n${MAX_TOKENS_NOTICE}` : text);
      this.log?.info?.(`deliver 完成 id=${id} reply=${text?.length ?? 0}字 stream=${this.streamReplies}${truncated ? " truncated=max-tokens" : ""}${reasonKind !== undefined && reasonKind !== "completed" ? ` reason=${reasonKind}` : ""}`);
      return reply;
    } finally {
      // 停止 typing：清 keepalive + 发送一次 stop。引用计数保证同一 sender
      // 并发 deliver 全部结束后才真正 stop（setTyping 内部自带能力检查）。
      await this.stopTyping(sender);
    }
  }

  /** 通过 RPC send 回复（真实发送）。plainText 开启时出口统一做 Markdown→纯文本清洗（两条发送链路都经过这里）。 */
  async send(to, text) {
    const payload = this.plainText ? sanitizeForIM(text) : text;
    const r = await this._rpc("send", { to, text: payload });
    return r;
  }
}

/** 从 settings.yaml 的 `imessage:` 段解析配置。 */
export function parseConfigYaml(yaml) {
  const cfg = {};
  const lines = yaml.split(/\r?\n/);
  let inGateway = false;
  let inRoutes = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^#/.test(trimmed)) {
      // 段首注释（`# imessage:`）不算配置行；其他注释直接跳过。
      if (/^imessage\s*:/.test(trimmed.replace(/^#+\s*/, ""))) continue;
      continue;
    }
    const indent = line.match(/^\s*/)?.[0]?.length ?? 0;
    if (!inGateway) {
      if (/^imessage\s*:/.test(trimmed)) { inGateway = true; continue; }
      continue;
    }
    if (indent === 0) break;
    if (/^routes\s*:/.test(trimmed)) { inRoutes = true; continue; }
    if (/^imsgCmd\s*:/.test(trimmed)) { cfg.imsgCmd = trimmed.slice(trimmed.indexOf(":") + 1).trim().replace(/^["']|["']$/g, ""); continue; }
    if (/^autoReply\s*:/.test(trimmed)) { cfg.autoReply = trimmed.slice(trimmed.indexOf(":") + 1).trim() === "true"; continue; }
    if (/^streamReplies\s*:/.test(trimmed)) { cfg.streamReplies = trimmed.slice(trimmed.indexOf(":") + 1).trim() === "true"; continue; }
    if (/^toolCallReplies\s*:/.test(trimmed)) { cfg.toolCallReplies = trimmed.slice(trimmed.indexOf(":") + 1).trim() === "true"; continue; }
    if (/^plainText\s*:/.test(trimmed)) { cfg.plainText = trimmed.slice(trimmed.indexOf(":") + 1).trim() === "true"; continue; }
    if (/^injectTimestamp\s*:/.test(trimmed)) { cfg.injectTimestamp = trimmed.slice(trimmed.indexOf(":") + 1).trim() === "true"; continue; }
    if (/^userTimezone\s*:/.test(trimmed)) { cfg.userTimezone = trimmed.slice(trimmed.indexOf(":") + 1).trim().replace(/^["']|["']$/g, ""); continue; }
    if (/^stepTimeoutSec\s*:/.test(trimmed)) { cfg.stepTimeoutSec = Number(trimmed.slice(trimmed.indexOf(":") + 1).trim()); continue; }
    if (/^emptyRetryMax\s*:/.test(trimmed)) { cfg.emptyRetryMax = Number(trimmed.slice(trimmed.indexOf(":") + 1).trim().replace(/\s*#.*$/, "")); continue; }
    if (/^autoLaunch\s*:/.test(trimmed)) { cfg.autoLaunch = trimmed.slice(trimmed.indexOf(":") + 1).trim() === "true"; continue; }
    if (/^healthIntervalMin\s*:/.test(trimmed)) { cfg.healthIntervalMin = Number(trimmed.slice(trimmed.indexOf(":") + 1).trim().replace(/\s*#.*$/, "")); continue; }
    if (inRoutes) {
      const idx = trimmed.indexOf(":");
      if (idx > 0) {
        const k = trimmed.slice(0, idx).trim().replace(/^["']|["']$/g, "");
        const v = trimmed.slice(idx + 1).trim().replace(/^["']|["']$/g, "").replace(/\s*#.*$/, "").trim();
        if (k && v) { cfg.routes = cfg.routes || {}; cfg.routes[k] = v; }
      }
    }
  }
  return cfg;
}
