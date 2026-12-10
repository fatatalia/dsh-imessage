/**
 * dsh-imessage — client 半部分（浏览器 bundle，Typert Remote 版）
 *
 * 在 dsh Settings 页注册一个 `settings.section` 卡片，渲染 imessage 配置：
 * handle→workspace 路由表 + imsgCmd 命令 + autoReply 开关。
 *
 * 数据通路：Typert Remote Service —— host 注册 "imessageGateway" remote
 * service（getConfig/setConfig），client 通过 `ctx.remote.$mount` +
 * `ctx.get("remote.imessageGateway")` 调用。落盘在 settings.yaml 的
 * `imessage` 段，网关照常读取。
 *
 * 浏览器可直接执行（`__ModuleLoader__.load`），React.createElement 手写。
 */
window.__ModuleLoader__.load({
  id: "dsh-imessage",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    const React = require("react");
    const S = require("react/jsx-runtime");

    // ── remote 贡献：声明 host remote service 的方法签名 ─────────────────────
    // 0.1.7：客户端 typert registry 同样严格校验 strict codec，必须带 create() 工厂
    // （dsh-typert-registry/lib/client.js:1357），否则设置卡片报
    // "typert: <id> result strict codec has no create() factory"。
    const identity = (value) => value;
    const codec = (symbol) => ({ mode: "strict", typeSymbol: symbol, schema: { parse: identity }, create: () => ({ parse: identity }) });

    const CONTRIBUTION = {
      package: "dsh-imessage",
      descriptors: [
        {
          id: "dsh-imessage#imessageGateway/getConfig",
          service: "imessageGateway",
          namespace: "imessageGateway",
          method: "getConfig",
          invocation: { kind: "direct" },
          parameters: [],
          result: codec("dsh-imessage#GatewayConfig")
        },
        {
          id: "dsh-imessage#imessageGateway/setConfig",
          service: "imessageGateway",
          namespace: "imessageGateway",
          method: "setConfig",
          invocation: { kind: "direct" },
          parameters: [
            { name: "payload", wire: "payload", source: "json", codec: codec("dsh-imessage#SetPayload") }
          ],
          result: codec("dsh-imessage#SetResult")
        },
        {
          // 「探测」按钮：重新探测 imsg 路径 + GUI 用户，只返回建议命令，不落盘。
          id: "dsh-imessage#imessageGateway/probeImsgCmd",
          service: "imessageGateway",
          namespace: "imessageGateway",
          method: "probeImsgCmd",
          invocation: { kind: "direct" },
          parameters: [],
          result: codec("dsh-imessage#ProbeResult")
        }
      ]
    };

    /** 路由表的一行可编辑输入。 */
    function RouteRow({ handle, workspace, onChange, onRemove, disabled }) {
      return S.jsxs("div", {
        style: { display: "flex", gap: 8, alignItems: "center", marginBottom: 6 },
        children: [
          S.jsx("input", {
            style: { flex: "0 0 200px", padding: "4px 8px", borderRadius: 6, border: "1px solid var(--dsw-alias-divider, #ddd)" },
            placeholder: "iMessage handle，如 +8613800000000",
            value: handle,
            disabled,
            onChange: (e) => onChange("handle", e.target.value),
          }),
          S.jsx("input", {
            style: { flex: 1, padding: "4px 8px", borderRadius: 6, border: "1px solid var(--dsw-alias-divider, #ddd)" },
            placeholder: "工作区绝对路径，如 /Users/<you>/dsh/mayacode",
            value: workspace,
            disabled,
            onChange: (e) => onChange("workspace", e.target.value),
          }),
          S.jsx("button", {
            type: "button",
            disabled,
            onClick: onRemove,
            style: { padding: "4px 8px", color: "#c0392b", background: "none", border: "none", cursor: disabled ? "default" : "pointer" },
            children: "✕",
          }),
        ],
      });
    }

    /**
     * Settings section 主组件。
     * 数据经 props（getConfig/setConfig remote 调用）异步拉取 + 保存。
     */
    function GatewaySection(props) {
      const { getConfig, setConfig, probeImsgCmd } = props;
      const [state, setState] = React.useState({ status: "loading", writable: true });
      const [rows, setRows] = React.useState([]);
      const [cmd, setCmd] = React.useState("");
      /** 「探测」按钮：进行中标记 + 失败原因 + 成功提示（回填后要用户自己点保存）。 */
      const [probing, setProbing] = React.useState(false);
      const [probeError, setProbeError] = React.useState("");
      const [probeHint, setProbeHint] = React.useState("");
      const [autoReply, setAutoReply] = React.useState(true);
      const [streamReplies, setStreamReplies] = React.useState(true);
      const [toolCallReplies, setToolCallReplies] = React.useState(true);
      const [compactionNotice, setCompactionNotice] = React.useState(true);
      const [plainText, setPlainText] = React.useState(true);
      const [injectTimestamp, setInjectTimestamp] = React.useState(true);
      const [stepTimeoutSec, setStepTimeoutSec] = React.useState(0);
      const [autoLaunch, setAutoLaunch] = React.useState(true);
      const [healthIntervalMin, setHealthIntervalMin] = React.useState(5);
      const [saved, setSaved] = React.useState(false);
      const [saveError, setSaveError] = React.useState("");
      const [loadTick, setLoadTick] = React.useState(0);

      // 初始加载：调 host remote 拉配置。
      React.useEffect(() => {
        let current = true;
        setState((prev) => (prev.status === "ready" ? prev : { status: "loading", writable: true }));
        Promise.resolve()
          .then(() => getConfig())
          .then((cfg) => {
            if (!current) return;
            const routes = cfg && cfg.routes ? cfg.routes : {};
            setRows(Object.entries(routes).map(([k, v]) => ({ handle: k, workspace: v })));
            setCmd(typeof cfg?.imsgCmd === "string" ? cfg.imsgCmd : "");
            if (typeof cfg?.autoReply === "boolean") setAutoReply(cfg.autoReply);
            if (typeof cfg?.streamReplies === "boolean") setStreamReplies(cfg.streamReplies);
            if (typeof cfg?.toolCallReplies === "boolean") setToolCallReplies(cfg.toolCallReplies);
            if (typeof cfg?.compactionNotice === "boolean") setCompactionNotice(cfg.compactionNotice);
            if (typeof cfg?.plainText === "boolean") setPlainText(cfg.plainText);
            if (typeof cfg?.injectTimestamp === "boolean") setInjectTimestamp(cfg.injectTimestamp);
            if (typeof cfg?.stepTimeoutSec === "number") setStepTimeoutSec(cfg.stepTimeoutSec);
            if (typeof cfg?.autoLaunch === "boolean") setAutoLaunch(cfg.autoLaunch);
            if (typeof cfg?.healthIntervalMin === "number") setHealthIntervalMin(cfg.healthIntervalMin);
            setState({ status: "ready", writable: cfg?.writable !== false });
          }, () => {
            if (current) setState({ status: "error", writable: true });
          });
        return () => { current = false; };
      }, [getConfig, loadTick]);

      const updateRow = (i, field, v) =>
        setRows((prev) => prev.map((r, idx) => (idx === i ? { ...r, [field]: v } : r)));
      const removeRow = (i) => setRows((prev) => prev.filter((_, idx) => idx !== i));
      const addRow = () => setRows((prev) => [...prev, { handle: "", workspace: "" }]);

      const buildRoutes = () => {
        const out = {};
        for (const r of rows) {
          const h = String(r.handle ?? "").trim();
          const w = String(r.workspace ?? "").trim();
          if (h && w) out[h] = w;
        }
        return out;
      };

      const save = () => {
        const payload = { routes: buildRoutes(), autoReply, streamReplies, toolCallReplies, compactionNotice, plainText, injectTimestamp, stepTimeoutSec, autoLaunch, healthIntervalMin };
        if (cmd.trim()) payload.imsgCmd = cmd.trim();
        else payload.clearImsgCmd = true;
        setSaveError("");
        Promise.resolve()
          .then(() => setConfig(payload))
          .then(() => {
            setSaved(true);
            setTimeout(() => setSaved(false), 1500);
          })
          .catch((e) => {
            // 2026-09-30：原来只 console.error —— 保存失败时界面毫无提示（按钮文案照旧），
            // 用户以为存上了，重开设置才发现还是旧值。失败必须写在脸上。
            setSaveError(e instanceof Error ? e.message : String(e));
            console.error("dsh-imessage save failed", e);
          });
      };

      /** 「探测」：让后端重新探测 imsg 路径 + GUI 用户，结果只回填输入框，不自动保存。 */
      const probe = () => {
        if (probing) return;
        setProbing(true);
        setProbeError("");
        setProbeHint("");
        Promise.resolve()
          .then(() => probeImsgCmd())
          .then((r) => {
            if (!r || r.probeOk !== true) {
              setProbeError((r && r.reason) ? r.reason : "探测失败（后端未返回原因）");
              return;
            }
            setCmd(r.cmd || "");
            setProbeHint(`已探测到 ${r.cmd}（GUI 用户 ${r.guiUser || "?"}）——核对无误后点「保存」才写入配置`);
          })
          .catch((e) => {
            setProbeError(e instanceof Error ? e.message : String(e));
            console.error("dsh-imessage probe failed", e);
          })
          .finally(() => setProbing(false));
      };

      const discard = () => { setLoadTick((t) => t + 1); setProbeError(""); setProbeHint(""); };
      const writable = state.writable;
      const count = rows.filter((r) => r.handle.trim() && r.workspace.trim()).length;

      if (state.status === "loading") {
        return S.jsx("p", { style: { color: "var(--dsw-alias-label-tertiary)" }, children: "正在读取配置…" });
      }
      if (state.status === "error") {
        return S.jsxs("div", { children: [
          S.jsx("p", { style: { color: "var(--dsw-alias-state-error-primary)" }, children: "暂时无法读取配置。" }),
          S.jsx("button", { onClick: discard, style: { marginTop: 8, padding: "4px 10px" }, children: "重试" }),
        ] });
      }

      return S.jsxs("div", {
        style: { maxWidth: 640, fontFamily: "inherit", fontSize: 14, lineHeight: 1.6 },
        children: [
          S.jsx("p", {
            style: { color: "var(--dsw-alias-label-secondary)", margin: "0 0 12px" },
            children: `按 iMessage 发送者 handle 路由到不同工作区（共 ${count} 条）。保存到当前 profile 的 cordis.patch.yml（插件 Config）。`,
          }),
          S.jsx("div", {
            children: [
              S.jsx("div", { style: { fontWeight: 500, marginBottom: 6 }, children: "路由表（handle → 工作区）" }),
              rows.map((r, i) =>
                S.jsx(RouteRow, {
                  handle: r.handle,
                  workspace: r.workspace,
                  disabled: !writable,
                  onChange: (field, v) => updateRow(i, field, v),
                  onRemove: () => removeRow(i),
                }, `row-${i}`),
              ),
              S.jsx("button", {
                type: "button",
                disabled: !writable,
                onClick: addRow,
                style: { margin: "6px 0", padding: "4px 10px", cursor: writable ? "pointer" : "default" },
                children: "+ 添加路由",
              }),
            ],
          }),
          S.jsxs("div", {
            style: { marginTop: 16 },
            children: [
              S.jsx("div", { style: { fontWeight: 500, marginBottom: 6 }, children: "imsg 命令（首次使用自动探测并保存；配错可点「探测」重新生成）" }),
              S.jsxs("div", {
                style: { display: "flex", gap: 8, alignItems: "center" },
                children: [
                  S.jsx("input", {
                    style: { flex: 1, minWidth: 0, padding: "4px 8px", borderRadius: 6, border: "1px solid var(--dsw-alias-divider, #ddd)" },
                    placeholder: "如 sudo -u <你的用户名> /opt/homebrew/bin/imsg；留空则下次启动自动探测",
                    value: cmd,
                    disabled: !writable,
                    onChange: (e) => setCmd(e.target.value),
                  }),
                  S.jsx("button", {
                    type: "button",
                    disabled: !writable || probing,
                    onClick: probe,
                    style: { flex: "0 0 auto", padding: "4px 12px", borderRadius: 6, cursor: (!writable || probing) ? "default" : "pointer", whiteSpace: "nowrap" },
                    children: probing ? "探测中…" : "探测",
                  }),
                ],
              }),
              probeError
                ? S.jsx("div", {
                    style: { color: "var(--dsw-alias-state-error-primary)", fontSize: 13, marginTop: 6 },
                    children: `✗ 探测失败：${probeError}`,
                  })
                : null,
              probeHint
                ? S.jsx("div", {
                    style: { color: "var(--dsw-alias-label-tertiary)", fontSize: 12, marginTop: 6 },
                    children: probeHint,
                  })
                : null,
            ],
          }),
          S.jsxs("label", {
            style: { marginTop: 16, display: "flex", alignItems: "center", gap: 8, cursor: writable ? "pointer" : "default" },
            children: [
              S.jsx("input", {
                type: "checkbox",
                checked: autoReply,
                disabled: !writable,
                onChange: (e) => setAutoReply(e.target.checked),
              }),
              S.jsx("span", { children: "自动回复（收到外部 iMessage 后自动路由并回复 sender）" }),
            ],
          }),
          S.jsxs("label", {
            style: { marginTop: 10, display: "flex", alignItems: "center", gap: 8, cursor: writable ? "pointer" : "default" },
            children: [
              S.jsx("input", {
                type: "checkbox",
                checked: streamReplies,
                disabled: !writable,
                onChange: (e) => setStreamReplies(e.target.checked),
              }),
              S.jsx("span", { children: "流式发送（处理过程中每条回复即时发出，不等全部完成）" }),
            ],
          }),
          S.jsxs("label", {
            style: { marginTop: 10, display: "flex", alignItems: "center", gap: 8, cursor: writable ? "pointer" : "default" },
            children: [
              S.jsx("input", {
                type: "checkbox",
                checked: toolCallReplies,
                disabled: !writable,
                onChange: (e) => setToolCallReplies(e.target.checked),
              }),
              S.jsx("span", { children: "工具执行提示（执行工具时即时发送 🔧 描述，如 bash 的 description）" }),
            ],
          }),
          S.jsxs("label", {
            style: { marginTop: 10, display: "flex", alignItems: "center", gap: 8, cursor: writable ? "pointer" : "default" },
            children: [
              S.jsx("input", {
                type: "checkbox",
                checked: compactionNotice,
                disabled: !writable,
                onChange: (e) => setCompactionNotice(e.target.checked),
              }),
              S.jsx("span", { children: "压缩通知（上下文压缩时提示「正在压缩」与压缩量；失败时报原因。关闭后这些异常将无任何提示）" }),
            ],
          }),
          S.jsxs("label", {
            style: { marginTop: 10, display: "flex", alignItems: "center", gap: 8, cursor: writable ? "pointer" : "default" },
            children: [
              S.jsx("input", {
                type: "checkbox",
                checked: plainText,
                disabled: !writable,
                onChange: (e) => setPlainText(e.target.checked),
              }),
              S.jsx("span", { children: "纯文本发送（iMessage 不支持 Markdown，发送前自动去除 **、#、列表等语法标记）" }),
            ],
          }),
          S.jsxs("label", {
            style: { marginTop: 10, display: "flex", alignItems: "center", gap: 8, cursor: writable ? "pointer" : "default" },
            children: [
              S.jsx("input", {
                type: "checkbox",
                checked: injectTimestamp,
                disabled: !writable,
                onChange: (e) => setInjectTimestamp(e.target.checked),
              }),
              S.jsx("span", { children: "入站消息时间戳（投递前加 [周三 2026-09-03 02:30 UTC+8] 前缀，让模型感知当前时间）" }),
            ],
          }),
          S.jsxs("div", {
            style: { marginTop: 12, display: "flex", alignItems: "center", gap: 8 },
            children: [
              S.jsx("label", { style: { flex: "0 0 auto" }, children: "单步超时（秒）" }),
              S.jsx("input", {
                type: "number",
                min: 0,
                step: 1,
                style: { width: 140, padding: "4px 8px", borderRadius: 6, border: "1px solid var(--dsw-alias-divider, #ddd)" },
                placeholder: "0 = 不限制",
                value: stepTimeoutSec,
                disabled: !writable,
                onChange: (e) => setStepTimeoutSec(Number(e.target.value) || 0),
              }),
              S.jsx("span", {
                style: { color: "var(--dsw-alias-label-tertiary)", fontSize: 12 },
                children: "秒，单步（一次模型请求+工具执行）超过该时长强制中断，0/留空 = 不限制",
              }),
            ],
          }),
          S.jsxs("label", {
            style: { marginTop: 10, display: "flex", alignItems: "center", gap: 8, cursor: writable ? "pointer" : "default" },
            children: [
              S.jsx("input", {
                type: "checkbox",
                checked: autoLaunch,
                disabled: !writable,
                onChange: (e) => setAutoLaunch(e.target.checked),
              }),
              S.jsx("span", { children: "imsg 自动注入（开启后启动时 + 定时检查注入状态，异常自动 imsg launch 重新注入；关闭则不检查也不自动注入）" }),
            ],
          }),
          S.jsx("div", {
            style: { marginTop: 6, display: "flex", alignItems: "center", gap: 8 },
            children: [
              S.jsx("label", { style: { flex: "0 0 auto" }, children: "注入检查间隔（分钟）" }),
              S.jsx("input", {
                type: "number",
                min: 1,
                max: 60,
                step: 1,
                style: { width: 90, padding: "4px 8px", borderRadius: 6, border: "1px solid var(--dsw-alias-divider, #ddd)" },
                value: healthIntervalMin,
                disabled: !writable,
                onChange: (e) => setHealthIntervalMin(Math.max(1, Math.min(60, Number(e.target.value) || 5))),
              }),
              S.jsx("span", {
                style: { color: "var(--dsw-alias-label-tertiary)", fontSize: 12 },
                children: "1-60，默认 5；imsg 自动注入开启时生效",
              }),
            ],
          }),
          S.jsxs("div", {
            style: { marginTop: 16, display: "flex", gap: 8, alignItems: "center" },
            children: [
              S.jsx("button", {
                type: "button",
                disabled: !writable,
                onClick: save,
                style: { padding: "6px 14px", borderRadius: 8, cursor: writable ? "pointer" : "default", fontWeight: 500 },
                children: saved ? "✓ 已保存" : "保存",
              }),
              S.jsx("button", {
                type: "button",
                disabled: !writable,
                onClick: discard,
                style: { padding: "6px 14px", borderRadius: 8, cursor: writable ? "pointer" : "default" },
                children: "放弃修改",
              }),
              saveError
                ? S.jsx("span", {
                    style: { color: "var(--dsw-alias-state-error-primary)", fontSize: 13 },
                    children: `✗ 保存失败：${saveError}`,
                  })
                : null,
            ],
          }),
        ],
      });
    }

    /** 需要 slots（注册设置项）+ remote（调用 host remote service）。 */
    const inject = ["slots", "remote"];

    function apply(ctx) {
      // 挂载远程贡献，所有 remote 调用等待挂载完成。
      const mount = ctx.remote.$mount(CONTRIBUTION);
      const callRemote = async (method, ...args) => {
        await mount;
        const remote = ctx.get("remote.imessageGateway");
        if (remote === void 0) throw new Error("remote.imessageGateway 不可用");
        const result = await remote[method](...args);
        if (!result || !result.ok) {
          throw new Error(`imessageGateway.${method} failed: ${result?.error?.code ?? "?"}: ${result?.error?.message ?? "?"}`);
        }
        return result.value;
      };
      const getConfig = () => callRemote("getConfig");
      const setConfig = (payload) => callRemote("setConfig", payload);
      const probeImsgCmd = () => callRemote("probeImsgCmd");

      ctx.slots.inject("settings.section", () =>
        ctx.slots.register(
          {
            name: "settings.section",
            id: "imessage",
            order: 20,
            label: () => "iMessage 网关",
            inject: () => ({ getConfig, setConfig, probeImsgCmd }),
          },
          GatewaySection,
        ),
      );
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
