/**
 * ZCode 状态栏：TPS 统计胶囊 —— 事件流实现（唯一方案）
 * ==================================================
 * 输入框常驻胶囊：● tok/s · 思考 · 第 N 轮 · 总用 · 输入/命中 · 累思 · 累出（本轮 + 会话累计）
 *
 * 数据源（ZCode 主进程经 window.postMessage 转交的 ServicePort 事件流）：
 *   - version:1 事件流：usage.delta（真实 outputTokens/inputTokens）、stream.chunk
 *   - conversation 行事件：turnHeader / userInput / reasoning / assistantText / row.delta
 * 由此得到精确的 tok/s（4s 滑动窗口）、out（本轮累计输出）与各项会话累计。
 *
 * ⚠️ 关键约束：**绝不调用 port.start()**
 *   MessagePort 队列一旦启用，消息只派发给"启用瞬间已注册的监听器"。本脚本是普通
 *   script（早于 type=module 的应用主包执行），若先 start() 就会消费掉服务端的
 *   Initialize 启动握手 → 应用的协议客户端永远收不到握手 → ZCode 3.12.2 卡在启动界面。
 *   因此只 addEventListener，把 start() 留给应用；届时双方都能收到消息。
 *
 *   真实 Chrome 实测（MessageChannel，双方持有同一 port）：
 *     我们先 start()          → 我们 ["Initialize"]，应用 []            ✗ 卡启动
 *     我们不 start、应用 start → 我们 ["Initialize"]，应用 ["Initialize"] ✓ 正常
 *   注意：不能用 Node 验证此语义——Node 的 MessagePort 在 addEventListener 时隐式
 *   start，会让"不 start"也失败，从而得出错误结论。
 *
 * 已知特性：tok/s 在开始生成后约 1~4 秒才出现（需要滑动窗口内 ≥2 个采样点，且首块到达
 *   前的思考阶段无文本增量可算），期间只显示 ● 绿点，属预期。
 *
 * 基于社区分享版本实现，仅删除 port.start() 一行并补充诊断，计算逻辑与原版一致。
 *
 * 安全：只读事件流、只写自己的 host 元素；异常静默；找不到工具栏行时自清理。
 * 位置切换：胶囊右键菜单可在「输入框下方(默认) / 输入框工具栏 / 会话顶部(sticky)」间切换，
 *   localStorage 记忆（键 ztps-pos）；数据层零改动，仅挂载点不同。
 * 显示项配置：同一右键菜单按「本轮 / 会话累计」分组逐项开关（首 token / tok/s /
 *   耗时 / 输入 / 本轮输出 / 轮数 / 总用 / 输入命中 / 累思 / 累出），localStorage 记忆（键 ztps-show）；
 * 宽度策略：胶囊恒为单行，溢出按持久档位逐级降级（输入/命中文字→首 token→tok/s→总用，
 *   输入/命中段只留「命中率 xx%」，只降不升）——rAF 事后删段会与每帧全量重建形成删-建
 *   循环（左右跳动闪烁），故档位在重建时直接生效；窗口 resize/模式/会话切换时重置重适配，
 *   分隔符按存活段动态重插；全量明细看 hover 浮层。
 * 回滚：脚本/补丁异常时用 scripts/restore_clean.py --latest 秒级还原，无需重装。
 */
(() => {
  if (window.__ztps) return;
  window.__ztps = true;
  const dec = new TextDecoder();
  const MARK = "data-ztps";

  // ---------- 位置切换(胶囊右键菜单,localStorage 记忆) ----------
  const POS_KEY = "ztps-pos";
  const POSITIONS = [
    { id: "composer-below", label: "输入框下方" },
    { id: "toolbar", label: "输入框工具栏" },
    { id: "session-top", label: "会话顶部" },
  ];
  const getPos = () => {
    try {
      const v = localStorage.getItem(POS_KEY);
      return POSITIONS.some((p) => p.id === v) ? v : "composer-below";
    } catch (err) { return "composer-below"; }
  };
  const setPos = (id) => { try { localStorage.setItem(POS_KEY, id); } catch (err) { /* 静默 */ } };

  // ---------- 显示项开关(同一右键菜单,localStorage 记忆) ----------
  // 与 renderBar 的 segs 构建一一对应;group 决定菜单分组,def 为缺省开关(改动新段默认关,不扰现有视图)
  const SHOW_KEY = "ztps-show";
  const SHOW_ITEMS = [
    { id: "ttft",          label: "首 token",  group: "本轮",     def: false },
    { id: "tps",           label: "tok/s",     group: "本轮",     def: true },
    { id: "dur",           label: "耗时",      group: "本轮",     def: false },
    { id: "in",            label: "输入",      group: "本轮",     def: false },
    { id: "out",           label: "本轮输出",  group: "本轮",     def: false },
    { id: "rounds",        label: "第 N 轮",   group: "会话累计", def: true },
    { id: "total",         label: "总用",      group: "会话累计", def: true },
    { id: "input",         label: "输入/命中", group: "会话累计", def: true },
    { id: "aggReasoning",  label: "累思",      group: "会话累计", def: true },
    { id: "aggOutput",     label: "累出",      group: "会话累计", def: true },
  ];
  const SHOW_MAP = Object.fromEntries(SHOW_ITEMS.map((it) => [it.id, it]));
  const getShow = () => {
    try { return JSON.parse(localStorage.getItem(SHOW_KEY) || "{}") || {}; }
    catch (err) { return {}; }
  };
  const setShowFlags = (o) => { try { localStorage.setItem(SHOW_KEY, JSON.stringify(o)); } catch (err) { /* 静默 */ } };

  // ---------- 侧边栏/辅助对话与主会话边界判定 ----------
  // 核心诉求：无论何时只挂载在主界面对话框，绝不在侧边栏（辅助对话）来回跳动。
  function isInsideSidePane(el) {
    if (!el || typeof el.closest !== "function") return false;
    try {
      return !!el.closest(
        "[data-workspace-side-frame], " +
        "[data-side-pane-tabs-content], " +
        "[data-side-pane-tab-content], " +
        "[data-side-pane-tabs-viewport], " +
        "[data-workspace-sidebar-panel], " +
        "[data-mobile-side-pane-overlay], " +
        "[data-side-pane-terminal-stash], " +
        "aside, " +
        "[class*='side-pane'], [class*='sidePane'], [class*='sidebar-panel'], [class*='sidebarPanel']"
      );
    } catch (err) { return false; }
  }

  function isInsideMainConversation(el) {
    if (!el || typeof el.closest !== "function") return false;
    try {
      return !!el.closest("[data-workspace-conversation-frame]");
    } catch (err) { return false; }
  }

  // 会话顶部 sticky 的挂载点:当前会话消息区的滚动容器。
  // 从轮次 section 向上找第一个纵向可滚动的祖先(主内容区特征:overflow auto/scroll 且足够高)。
  function findSessionScroller() {
    const mainFrame = document.querySelector("[data-workspace-conversation-frame]");
    const scope = mainFrame || document;
    let secs = Array.from(scope.querySelectorAll("section[data-turn-id]")).filter((s) => !isInsideSidePane(s));
    const sec = secs[0];
    let cur = sec ? sec.parentElement : null;
    while (cur && cur !== document.body) {
      if (isInsideSidePane(cur)) break;
      let oy = "";
      try { oy = getComputedStyle(cur).overflowY; } catch (err) { /* ignore */ }
      if (/(auto|scroll)/.test(oy) && cur.clientHeight > 120) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  let posMenu = null;
  function closePosMenu() {
    if (posMenu) {
      posMenu.remove();
      posMenu = null;
      document.removeEventListener("pointerdown", onDocDownClose, true);
    }
  }
  // 点击菜单项的时序:pointerdown(此监听)→ pointerup → click。若 pointerdown 就关菜单,
  // click 会在已移除的元素上落空、永远选不中——故菜单内部点击不关,交给 click 处理
  function onDocDownClose(e) {
    if (posMenu && posMenu.contains(e.target)) return;
    closePosMenu();
  }
  function openPosMenu(x, y) {
    closePosMenu();
    renderBar();   // 刷新各段数据可用性，保证「暂无数据」标注新鲜
    const m = document.createElement("div");
    m.setAttribute("data-ztps-menu", "1");
    Object.assign(m.style, {
      position: "fixed", left: x + "px", top: y + "px", zIndex: "2147483000",
      background: "var(--color-background, var(--ztps-bg, #ffffff))",
      color: "var(--color-foreground, var(--ztps-fg, #1b1f24))",
      border: "1px solid rgba(127,127,127,0.3)", borderRadius: "10px",
      padding: "4px", display: "flex", flexDirection: "column", gap: "2px",
      fontSize: "12px", lineHeight: "1.4", boxShadow: "0 8px 24px rgba(0,0,0,0.35)",
      userSelect: "none", maxHeight: "70vh", overflowY: "auto",
    });
    const cur = getPos();
    for (const p of POSITIONS) {
      const it = document.createElement("div");
      Object.assign(it.style, { padding: "5px 12px", borderRadius: "6px", cursor: "pointer", whiteSpace: "nowrap" });
      it.textContent = (p.id === cur ? "● " : "○ ") + p.label;
      it.addEventListener("pointerenter", () => { it.style.background = "rgba(127,127,127,0.18)"; });
      it.addEventListener("pointerleave", () => { it.style.background = "transparent"; });
      it.addEventListener("click", (e) => {
        e.stopPropagation();
        closePosMenu();
        if (p.id !== cur) { setPos(p.id); renderBar(); }
      });
      m.appendChild(it);
    }
    // 分隔线 + 显示项开关区：点击即切换并立即生效，菜单保持打开便于连续配置
    const sepLine = document.createElement("div");
    Object.assign(sepLine.style, { height: "1px", background: "rgba(127,127,127,0.25)", margin: "4px 8px" });
    m.appendChild(sepLine);
    const cap = document.createElement("div");
    Object.assign(cap.style, { padding: "3px 12px", fontSize: "11px", opacity: "0.6", whiteSpace: "nowrap" });
    cap.textContent = "显示项（点击切换）";
    m.appendChild(cap);
    const flags = getShow();
    let lastGroup = null;
    for (const si of SHOW_ITEMS) {
      // 分组标题 = 整体开关：● 全开 / ◐ 部分开(显示 x/y) / ○ 全关；点击整组切换
      if (si.group !== lastGroup) {
        lastGroup = si.group;
        const gItems = SHOW_ITEMS.filter((x) => x.group === si.group);
        const grow = document.createElement("div");
        Object.assign(grow.style, { padding: "4px 12px", fontSize: "12px", fontWeight: "600",
                                    borderRadius: "6px", cursor: "pointer", whiteSpace: "nowrap",
                                    opacity: "0.9", marginTop: "3px" });
        const gOnCnt = () => gItems.filter((x) => (flags[x.id] != null ? flags[x.id] : x.def)).length;
        const gPaint = () => {
          const n = gOnCnt();
          const mark = n === gItems.length ? "● " : n === 0 ? "○ " : "◐ ";
          grow.textContent = mark + si.group + (n < gItems.length ? "（" + n + "/" + gItems.length + "）" : "");
          grow.title = "点击整体" + (n === gItems.length ? "关闭" : "开启") + "本组显示项";
        };
        gPaint();
        grow.addEventListener("pointerenter", () => { grow.style.background = "rgba(127,127,127,0.18)"; });
        grow.addEventListener("pointerleave", () => { grow.style.background = "transparent"; });
        grow.addEventListener("click", (e) => {
          e.stopPropagation();
          const allOn = gOnCnt() === gItems.length;
          for (const x of gItems) flags[x.id] = !allOn;   // 全开→全关；全关/部分开→全开
          setShowFlags(flags);
          renderBar();
          // 以原菜单位置重建（不能用鼠标坐标，否则菜单锚点漂移）
          const r = posMenu ? posMenu.getBoundingClientRect() : null;
          closePosMenu();
          openPosMenu(r ? r.left : e.clientX, r ? r.top : e.clientY);
        });
        m.appendChild(grow);
      }
      const row = document.createElement("div");
      Object.assign(row.style, { padding: "4px 12px 4px 26px", borderRadius: "6px",
                                 cursor: "pointer", whiteSpace: "nowrap" });
      const isOn = () => (flags[si.id] != null ? flags[si.id] : si.def);   // 缺省按段定义
      const paint = () => {
        const noData = segAvail[si.id] !== true;   // 该段当前无数据可显
        row.textContent = (isOn() ? "● " : "○ ") + si.label;
        row.style.opacity = noData ? "0.45" : "1";   // 无数据灰显,不堆文字
        row.title = noData ? "胶囊上暂无该段数据（产生对应数据后自动显示）" : "";
      };
      paint();
      row.addEventListener("pointerenter", () => { row.style.background = "rgba(127,127,127,0.18)"; });
      row.addEventListener("pointerleave", () => { row.style.background = "transparent"; });
      row.addEventListener("click", (e) => {
        e.stopPropagation();
        flags[si.id] = !isOn();   // 开→关 / 关→开（undefined 视为段默认）
        setShowFlags(flags);
        paint();
        renderBar();
      });
      m.appendChild(row);
    }
    document.body.appendChild(m);
    // 视口内收敛,防止贴边溢出
    const r = m.getBoundingClientRect();
    if (r.right > window.innerWidth) m.style.left = Math.max(4, window.innerWidth - r.width - 4) + "px";
    if (r.bottom > window.innerHeight) m.style.top = Math.max(4, window.innerHeight - r.height - 4) + "px";
    posMenu = m;
    // 捕获阶段监听外部按下即关闭;setTimeout 避免右键自身的 pointerdown 立刻触发关闭
    setTimeout(() => document.addEventListener("pointerdown", onDocDownClose, true), 0);
  }
  // 右键入口挂 document 捕获阶段:任何中间层 stopPropagation 都拦不住,且不随 pill 生命周期失效
  document.addEventListener("contextmenu", (e) => {
    const t = e.target;
    if (t && typeof t.closest === "function" && t.closest("[data-ztps-bar]")) {
      e.preventDefault();
      openPosMenu(e.clientX, e.clientY);
    }
  }, true);

  // ---------- hover 明细浮层:悬停胶囊展示全部指标(本轮/会话累计两区块,不受胶囊宽度与开关限制) ----------
  // 无数据项显示 – ;工具栏等窄挂载点被裁掉的段也能在这里看到完整值
  let tipEl = null, tipTimer = 0;
  function hideTip() {
    clearTimeout(tipTimer);
    if (tipEl) { tipEl.remove(); tipEl = null; }
  }
  function tipCap(text, first) {
    const c = document.createElement("div");
    Object.assign(c.style, { fontSize: "10px", opacity: "0.5", margin: first ? "0 0 2px" : "7px 0 2px" });
    c.textContent = text;
    return c;
  }
  function tipRow(label, value) {
    const r = document.createElement("div");
    Object.assign(r.style, { display: "flex", justifyContent: "space-between", gap: "12px" });
    const l = document.createElement("span");
    l.style.opacity = "0.6";
    l.textContent = label;
    const v = document.createElement("span");
    v.style.fontVariantNumeric = "tabular-nums";
    v.textContent = value == null ? "–" : value;
    r.appendChild(l);
    r.appendChild(v);
    return r;
  }
  function showTip(pill) {
    if (!lastTip || tipEl) return;
    const { s, agg } = lastTip;
    tipEl = document.createElement("div");
    tipEl.setAttribute("data-ztps-tip", "1");
    Object.assign(tipEl.style, {
      position: "fixed", zIndex: "2147482900",
      background: "var(--color-background, var(--ztps-bg, #ffffff))",
      color: "var(--color-foreground, var(--ztps-fg, #1b1f24))",
      border: "1px solid rgba(127,127,127,0.3)", borderRadius: "10px",
      padding: "6px 10px", fontSize: "12px", lineHeight: "1.5",
      boxShadow: "0 8px 24px rgba(0,0,0,0.35)", pointerEvents: "none",
      whiteSpace: "nowrap", minWidth: "170px",
    });
    // 左右两列:本轮 | 会话累计,紧凑且矮,不遮太多对话内容
    const mkCol = (title, rows) => {
      const col = document.createElement("div");
      Object.assign(col.style, { display: "flex", flexDirection: "column" });
      col.appendChild(tipCap(title, true));
      rows.forEach((r) => col.appendChild(r));
      return col;
    };
    const cols = document.createElement("div");
    Object.assign(cols.style, { display: "flex", gap: "22px" });
    cols.appendChild(mkCol("本轮", [
      tipRow("首 token", s.ttft != null && s.ttft >= 0 ? fmtLat(s.ttft) : null),
      tipRow("tok/s", s.tps != null ? fmtTps(s.tps) : null),
      tipRow("思考", s.reasoning > 0 ? fmtTok(s.reasoning) : null),
      tipRow("耗时", s.dur != null ? fmtLat(s.dur) : null),
      tipRow("输入", s.in > 0 ? fmtTok(s.in) : null),
      tipRow("输出", s.out > 0 ? fmtTok(s.out) : null),
    ]));
    const rightRows = [
      tipRow("轮数", agg.rounds > 0 ? String(agg.rounds) : null),
      tipRow("总用", agg.input + agg.output > 0 ? fmtTok(agg.input + agg.output) : null),
      tipRow("输入", agg.input > 0 ? fmtTok(agg.input) : null),
    ];
    if (agg.cache > 0) {
      rightRows.push(tipRow("缓存命中", fmtTok(agg.cache)));
      const pct = agg.input > 0 ? (agg.cache / agg.input) * 100 : 0;
      if (pct > 0) rightRows.push(tipRow("平均命中率", fmtPct(pct) + "%"));
    }
    rightRows.push(
      tipRow("累思", agg.reasoning > 0 ? fmtTok(agg.reasoning) : null),
      tipRow("累出", agg.output > 0 ? fmtTok(agg.output) : null),
    );
    cols.appendChild(mkCol("会话累计", rightRows));
    tipEl.appendChild(cols);
    document.body.appendChild(tipEl);
    tipEl.__pill = pill;
    // 定位:胶囊上方居中;上方放不下落到下方;左右收敛进视口
    const pr = pill.getBoundingClientRect();
    const tr = tipEl.getBoundingClientRect();
    const left = Math.max(4, Math.min(pr.left + pr.width / 2 - tr.width / 2, window.innerWidth - tr.width - 4));
    let top = pr.top - tr.height - 8;
    if (top < 4) top = pr.bottom + 8;
    tipEl.style.left = left + "px";
    tipEl.style.top = top + "px";
  }

  // ---------- 主题兜底 ----------
  // 颜色优先用应用自己的 CSS 变量（--color-foreground 等），一旦某个版本改了变量名，
  // 就退到我们自己的变量上；而我们的变量按「应用主题类（.dark）→ 系统偏好」两级判定，
  // 避免出现「浅色主题 + 深色兜底字色」这种看不清的组合。
  const STYLE_ID = "ztps-style";
  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    try {
      const st = document.createElement("style");
      st.id = STYLE_ID;
      st.textContent = [
        "[data-ztps-bar]{--ztps-fg:#1b1f24;--ztps-dim:#5b6470;--ztps-accent:#b45309}",
        ".dark [data-ztps-bar],html.dark [data-ztps-bar],body.dark [data-ztps-bar]",
        "{--ztps-fg:#e8e8e8;--ztps-dim:#9a9a9a;--ztps-accent:#e0983a}",
        "@media (prefers-color-scheme: dark){",
        ":root:not(.light):not([data-theme='light']) [data-ztps-bar]",
        "{--ztps-fg:#e8e8e8;--ztps-dim:#9a9a9a;--ztps-accent:#e0983a}}",
        "[data-ztps-menu],[data-ztps-tip]{--ztps-bg:#ffffff;--ztps-fg:#1b1f24}",
        ".dark [data-ztps-menu],html.dark [data-ztps-menu],body.dark [data-ztps-menu],",
        ".dark [data-ztps-tip],html.dark [data-ztps-tip],body.dark [data-ztps-tip]",
        "{--ztps-bg:#1e1e1e;--ztps-fg:#e8e8e8}",
        "@media (prefers-color-scheme: dark){",
        ":root:not(.light):not([data-theme='light']) [data-ztps-menu],",
        ":root:not(.light):not([data-theme='light']) [data-ztps-tip]",
        "{--ztps-bg:#1e1e1e;--ztps-fg:#e8e8e8}}",
        "/* 模型弹窗扁平列表宽度自适应保障 */",
        "[data-radix-popper-content-wrapper] [role='menu'].w-48,",
        "[data-radix-popper-content-wrapper] [role='listbox'].w-48,",
        "[data-radix-popper-content-wrapper] .w-48.max-h-72{width:20rem!important;min-width:20rem!important}",
      ].join("");
      document.head.appendChild(st);
    } catch (err) { /* 静默 */ }
  }

  const turns = new Map();          // turnId(msg_xxx) -> 轮统计
  const firstChunkByScid = {};
  const rowTurn = new Map();        // rowId -> turnId（row.delta 增量归属）
  const respTurn = new Map();       // assistantResponseId -> turnId（stream.chunk 的 assistantMessageId 归属）
  const scidTurn = new Map();       // sourceCommandId -> turnId（usage.delta 关联兜底）

  const get = (id) => {
    if (!turns.has(id)) turns.set(id, {
      msgId: id, sourceCommandId: null, sessionId: null,
      startedAt: null, endedAt: null, activeMs: null, modelDurationMs: null,
      firstChunkAt: null, rowFirstAt: null, lastUsageAt: null,
      outputTokens: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 0,
      textTok: 0, win: [], modelId: null, streaming: false,
      _counted: null,   // 会话累计粘性峰值(每轮已计入的最大值),轮 DOM 抖动时不减值
    });
    return turns.get(id);
  };

  // 轮复用（编辑重发/重试复用同一 turnId）时清空上一轮统计，避免旧值残留到新轮
  function resetTurnStats(t) {
    t.endedAt = null; t.activeMs = null; t.modelDurationMs = null;
    t.firstChunkAt = null; t.rowFirstAt = null; t.lastUsageAt = null;
    t.outputTokens = 0; t.inputTokens = 0; t.cacheReadTokens = 0; t.cacheWriteTokens = 0; t.reasoningTokens = 0; t.totalTokens = 0;
    t.textTok = 0; t.win = []; t.lastTps = null; t.streaming = true;
    t._counted = null;   // 重跑轮次,累计峰值一并重置,防旧值残留
  }

  // token 粗估：CJK 字符 1 字 ≈ 1 token，其余 4 字符 ≈ 1 token
  const estTok = (s) => {
    let n = 0;
    for (let i = 0; i < s.length; i++) n += s.charCodeAt(i) > 0x2e7f ? 1 : 0.25;
    return Math.round(n);
  };

  const pushWin = (t, ts, tok) => {
    t.win.push([ts, tok]);
    const floor = ts - 6000;
    while (t.win.length > 2 && t.win[0][0] < floor) t.win.shift();
  };

  let scanRaf = 0;
  function scheduleScan() {
    if (scanRaf) return;
    scanRaf = requestAnimationFrame(() => {
      scanRaf = 0;
      scan();
    });
  }

  function onRow(row) {
    if (!row) return;
    if (row.op === "row.delta") { onRowDelta(row); return; }
    if (!row.turnId) return;
    const t = get(row.turnId);
    if (row.rowId != null) rowTurn.set(row.rowId, row.turnId);
    if (row.kind === "turnHeader") {
      if ((t.endedAt != null || t.lastUsageAt != null) && row.startedAt && row.startedAt !== t.startedAt) resetTurnStats(t);
      t.startedAt = row.startedAt ?? t.startedAt;
      t.endedAt = row.endedAt ?? t.endedAt;
      t.activeMs = row.activeMs ?? t.activeMs;
      t.modelDurationMs = row.modelDurationMs ?? t.modelDurationMs;
      t.streaming = row.state != null && !/^(completedSuccess|completed|failed|stopped|cancelled)/.test(row.state);
      if (row.sourceCommandId) t.sourceCommandId = row.sourceCommandId;
      scheduleScan();
    } else if (row.kind === "userInput") {
      if ((t.endedAt != null || t.lastUsageAt != null) && row.createdAt && row.createdAt !== t.startedAt) resetTurnStats(t);
      t.startedAt = row.createdAt ?? t.startedAt;
      t.streaming = true;
      if (row.sourceCommandId) t.sourceCommandId = row.sourceCommandId;
      scheduleScan();
    } else if (row.kind === "reasoning" || row.kind === "assistantText") {
      if (row.assistantResponseId) respTurn.set(row.assistantResponseId, row.turnId);
      if (row.text && row.text.length) t.textTok = estTok(row.text);   // 全量覆盖，防增量累计漂移
      if (t.firstChunkAt == null && t.rowFirstAt == null && row.createdAt) {
        t.rowFirstAt = row.createdAt;   // 兜底首块（优先 stream.chunk）
      }
    }
  }

  function onRowDelta(row) {
    if (row.path !== "text" || !row.append) return;
    const turnId = rowTurn.get(row.rowId);
    if (!turnId) return;
    const t = turns.get(turnId);
    if (!t) return;
    t.textTok += estTok(row.append);
    pushWin(t, Date.now(), t.textTok);
  }

  function onEvent(ev) {
    if (!ev || ev.version !== 1) return;
    const scid = ev.sourceCommandId;
    if (ev.kind === "usage.delta") {
      if (!scid) return;
      const t = findByScid(scid) || turns.get(scidTurn.get(scid));
      if (!t) return;
      t.outputTokens += ev.outputTokens || 0;
      t.inputTokens += ev.inputTokens || 0;
      t.cacheReadTokens += ev.cacheReadTokens || 0;
      t.cacheWriteTokens += ev.cacheWriteTokens || 0;
      t.reasoningTokens += ev.reasoningTokens || 0;
      t.totalTokens += ev.totalTokens || 0;
      t.modelId = ev.modelId || t.modelId;
      if (t.modelId && typeof window !== "undefined") {
        window.__ztpsCurrentModelId = t.modelId;
      }
      t.sessionId = ev.sessionId || t.sessionId;
      t.lastUsageAt = ev.occurredAt ?? t.lastUsageAt;
      if (t.firstChunkAt == null && firstChunkByScid[scid] != null) {
        t.firstChunkAt = firstChunkByScid[scid];
      }
      scheduleScan();
    } else if (ev.kind === "stream.chunk") {
      if (firstChunkByScid[scid] == null) firstChunkByScid[scid] = ev.occurredAt;
      let t = findByScid(scid);
      if (!t && ev.assistantMessageId) {
        const tid = respTurn.get(ev.assistantMessageId);
        if (tid) { t = turns.get(tid); if (t && scid) scidTurn.set(scid, tid); }
      }
      if (!t && scid && scidTurn.has(scid)) t = turns.get(scidTurn.get(scid));
      if (!t) return;
      if (t.firstChunkAt == null) t.firstChunkAt = firstChunkByScid[scid];
      t.sessionId = ev.sessionId || t.sessionId;
      t.streaming = true;   // turnHeader 未到时也标记生成中
      pushWin(t, ev.occurredAt || Date.now(), t.textTok);   // 心跳采样，保证窗口时间轴连续
    }
  }

  const findByScid = (scid) => {
    // 先走映射表（usage.delta 每条都要调，原来是无脑全表扫描）
    if (scidTurn.has(scid)) {
      const t = turns.get(scidTurn.get(scid));
      if (t && t.sourceCommandId === scid) return t;
    }
    for (const t of turns.values()) if (t.sourceCommandId === scid) return t;
    return null;
  };

  function handleFrame(data) {
    try {
      let d = data;
      if (d == null) return;
      if (d instanceof ArrayBuffer) d = new Uint8Array(d);
      if (!ArrayBuffer.isView(d)) return;
      const txt = dec.decode(d);
      const i = txt.indexOf("{");
      if (i < 0) return;
      const j = JSON.parse(txt.slice(i));
      if (j.version === 1) { onEvent(j); return; }
      const payload = j.frame && j.frame.payload;
      if (!payload) return;
      const evs = payload.events || payload.deltas || [];
      for (const e of evs) {
        if (e.row) onRow(e.row);
        else if (e.op === "row.appended" || e.op === "row.upserted" || e.op === "row.delta") onRow(e.row || e);
      }
    } catch (err) { /* 静默 */ }
  }

  // ---------- 格式化 ----------
  // 时长:≥90s 转分钟,其余按 <10s 一位小数 / ≥10s 取整
  const fmtLat = (ms) => {
    const s = Math.max(0, (ms || 0) / 1000);
    if (s >= 90) return String(+(s / 60).toFixed(1)) + "m";
    return s < 10 ? String(+s.toFixed(1)) + "s" : String(Math.round(s)) + "s";
  };
  const fmtTps = (v) => (v >= 10 ? String(Math.round(v)) : String(+Number(v || 0).toFixed(1)));
  const fmtTok = (v) => {
    if (v < 1e3) return String(v);
    const trim = (n) => String(+n.toFixed(n < 10 ? 1 : 0));
    if (v < 1e6) return trim(v / 1e3) + "k";
    if (v < 1e9) return trim(v / 1e6) + "m";
    return trim(v / 1e9) + "b";
  };
  // 平均命中率：固定两位小数（不足补零），四舍五入。
  // 先放大取整再回缩，规避 toFixed 的二进制表示误差（如 (1.005).toFixed(2) === "1.00"）。
  const fmtPct = (v) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return "0.00";
    return (Math.round(n * 100 + 1e-9) / 100).toFixed(2);
  };
  const fmtStamp = (ms) => {
    if (ms == null) return null;
    const d = new Date(ms), now = new Date();
    const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    return d.toDateString() === now.toDateString() ? hm
      : d.getFullYear() === now.getFullYear() ? `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`
      : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
  };

  function statsOf(t) {
    const firstAt = t.firstChunkAt ?? t.rowFirstAt ?? null;
    const ttft = firstAt != null && t.startedAt != null ? firstAt - t.startedAt : null;
    let out = t.outputTokens;
    if (out === 0 && t.textTok > 0) out = t.textTok;   // 中止/失败未报 usage：以内容估算兜底
    const reasoning = t.reasoningTokens || 0;
    let tps = null;
    if (t.streaming) {
      out = Math.max(out, t.textTok);   // 流式中 usage 未到，用内容估算补齐（精确值到达后自然切换）
      const now = Date.now();
      const win = t.win.filter((w) => now - w[0] <= 4000);
      if (win.length >= 2) {
        const dt = (win[win.length - 1][0] - win[0][0]) / 1000;
        const dtok = win[win.length - 1][1] - win[0][1];
        if (dt >= 1 && dtok > 0) tps = dtok / dt;
      }
      if (tps == null && t.lastTps != null) tps = t.lastTps;   // 工具执行等静默期：保持最近速度
    } else {
      // 优先使用官方下发的精确 modelDurationMs 校准全轮纯模型生成速率
      if (t.modelDurationMs != null && t.modelDurationMs > 500 && t.outputTokens > 0) {
        tps = t.outputTokens / (t.modelDurationMs / 1000);
      } else {
        const decodeFrom = firstAt ?? t.startedAt;
        const decodeMs = decodeFrom != null && t.lastUsageAt != null ? t.lastUsageAt - decodeFrom : null;
        tps = t.outputTokens > 0 && decodeMs > 500 ? t.outputTokens / (decodeMs / 1000) : null;
      }
      if (tps == null && t.lastTps != null) tps = t.lastTps;
    }
    if (tps != null) t.lastTps = tps;
    // 本轮耗时:结束后优先官方 modelDurationMs(纯模型),次选 activeMs,再兜底 wall 时长;
    // 0 视为无效(?? 不跳 0,曾导致结束后恒显 0s);流式中用墙钟(含排队)
    let dur = null;
    if (!t.streaming) {
      const md = t.modelDurationMs, am = t.activeMs;
      if (md != null && md > 0) dur = md;
      else if (am != null && am > 0) dur = am;
      else if (t.endedAt != null && t.startedAt != null && t.endedAt > t.startedAt) {
        dur = t.endedAt - t.startedAt;
      }
    } else if (t.startedAt != null) {
      dur = Date.now() - t.startedAt;
    }
    return {
      stamp: fmtStamp(t.endedAt || t.startedAt), ttft, tps, out, reasoning,
      streaming: t.streaming,
      dur,
      in: t.inputTokens || 0,
    };
  }

  const hasActivity = (t) => t.streaming || t.textTok > 0 || t.outputTokens > 0;

  // ---------- 渲染 ①: 输入框工具栏中央（当前会话最近一轮） ----------
  // 工具栏行的定位策略（按稳定性排序，逐级回退；不依赖任何随版本/语言变化的文案）：
  //   a) composer 容器内带 items-end 的 flex 行，且含交互控件（button/select/combobox）
  //   b) composer 容器内最后一个 items-end 的 flex 行
  // 历史：旧实现用 textContent.includes("完全访问") 判定，3.12.2 起该文案改为按 i18n key
  // 动态渲染，DOM 文本不再稳定命中 → 改为结构特征判定。
  // 诊断：window.__ztpsDiag 暴露每一环的探测结果（选择器命中数/候选行数/最终选择），
  // 版本升级后若工具栏消失，先在 console 看该对象定位失败环节。
  const COMPOSER_INPUT_SELECTORS = [
    "[data-testid='v4-composer-input']",
    "[data-testid*='composer-input']",
    "textarea[data-testid]",
    "form textarea",
    "textarea",
  ];

  function findComposerInput() {
    const tried = [];
    for (const sel of COMPOSER_INPUT_SELECTORS) {
      let hit = null;
      try {
        let els = Array.from(document.querySelectorAll(sel));
        if (els.length) {
          // ① 严格剔除侧边栏/辅助对话中的输入框，绝不将状态栏挂入侧边栏
          els = els.filter((e) => !isInsideSidePane(e));
          if (els.length) {
            // ② 优先取处于主会话容器 [data-workspace-conversation-frame] 内的输入框
            const mainEls = els.filter(isInsideMainConversation);
            const pool = mainEls.length ? mainEls : els;
            if (pool.length === 1) {
              hit = pool[0];
            } else {
              const vis = pool.filter((e) => e.offsetParent != null);
              const candidates = vis.length ? vis : pool;
              if (candidates.length === 1) {
                hit = candidates[0];
              } else {
                // ③ 排序准则：以最靠下为主要准则；但当纵向坐标极度接近（<20px，左右并排）时，
                //    绝对优先选择靠左（主工作区，left 较小）的主会话输入框，彻底杜绝跳动
                candidates.sort((a, b) => {
                  const ra = a.getBoundingClientRect();
                  const rb = b.getBoundingClientRect();
                  const dTop = rb.top - ra.top;
                  if (Math.abs(dTop) > 20) return dTop;
                  return ra.left - rb.left;
                });
                hit = candidates[0];
              }
            }
          }
        }
      } catch (err) { /* 选择器不合法，跳过 */ }
      tried.push({ selector: sel, count: hit ? 1 : 0 });
      if (hit) return { el: hit, tried };
    }
    return { el: null, tried };
  }

  // composer 卡片(v4-composer):工具栏行与「输入框下方」条共用的定位基准
  function findComposerCard() {
    const { el: ta, tried } = findComposerInput();
    if (diag) {
      diag.inputTried = tried;
      diag.inputFound = !!ta;
    }
    if (!ta) return null;
    let card = null;
    try { card = ta.closest("[data-testid='v4-composer']"); } catch (err) { /* ignore */ }
    if (!card) card = ta.closest("form") ? ta.closest("form").parentElement : null;
    if (!card) card = ta.parentElement;
    if (card && isInsideSidePane(card)) return null;   // 侧边栏卡片直接拒收
    return card || null;
  }

  function findToolbarRow() {
    const card = findComposerCard();
    if (!card || isInsideSidePane(card)) return null;

    // 从某元素向上找「工具栏行」：class 同时含 flex 与 items-end 的 div，且不得越过 card
    const rowFrom = (el, card) => {
      let cur = el;
      while (cur && cur !== card.parentElement) {
        if (cur.tagName === "DIV") {
          const c = typeof cur.className === "string" ? cur.className : "";
          if (/(^|\s)flex(\s|$)/.test(c) && /items-end/.test(c)) return cur;
        }
        cur = cur.parentElement;
      }
      return null;
    };

    // ① 首选：发送/停止按钮向上找工具栏行（生成中发送按钮会被官方切换为停止按钮 v4-stop）。
    let picked = null;
    try {
      const btn = card.querySelector("[data-testid='v4-composer-send'], [data-testid='v4-stop']");
      if (btn) picked = rowFrom(btn, card);
    } catch (err) { /* ignore */ }

    // ② 回退：card 内所有 items-end 行，取含交互控件的那一行（或最后一个）
    if (!picked) {
      const rows = Array.from(card.querySelectorAll("div")).filter((el) => {
        const c = typeof el.className === "string" ? el.className : "";
        return /(^|\s)flex(\s|$)/.test(c) && /items-end/.test(c);
      });
      if (diag) diag.rowCandidates = rows.length;
      if (!rows.length) return null;
      picked = rows.find((el) => el.querySelector("button,select,[role='combobox'],input")) ||
               rows[rows.length - 1];
    } else if (diag) {
      diag.rowCandidates = 1;
      diag.rowVia = "send-button";
    }

    if (diag) {
      diag.pickedRowText = (picked.textContent || "").slice(0, 60);
      diag.pickedRowClass = String(picked.className || "").slice(0, 120);
      diag.cardTag = card.tagName;
    }
    return picked;
  }

  // 诊断对象（console 里直接看 window.__ztpsDiag）
  let diag = null;
  try {
    diag = window.__ztpsDiag = window.__ztpsDiag || {};
    diag.scriptVersion = "3.30-resize";
    diag.loadedAt = new Date().toISOString();
  } catch (err) { /* ignore */ }

  // ---------- 挂载点 ----------
  // 三种模式共用同一个 host(含内层 pill);切换模式时搬移节点并重置样式。
  //   composer-below: composer 卡片之后的独立一行(默认),与输入框同宽,承载会话累计统计
  //   toolbar:        工具栏行内水平居中
  //   session-top:    消息区滚动容器首子元素,sticky 吸顶;负 margin-bottom 抵消文档流占位,
  //                   host 上 pointer-events:none 放行下方消息,胶囊本体恢复 auto
  function attach(host, mode) {
    const changed = host.getAttribute("data-ztps-mode") !== mode;
    // 快路径：宿主已在文档树中、模式未变、且处于正确的父/兄弟节点下，无需重新查找 composer，0开销返回
    if (!changed && host.isConnected && host._target && host._target.isConnected) {
      if (mode === "composer-below" && host.previousElementSibling === host._target) return true;
      if (mode === "session-top" && host.parentElement === host._target) return true;
      if (mode === "toolbar" && host.parentElement === host._target) return true;
    }
    if (mode === "composer-below") {
      const card = findComposerCard();
      if (!card || !card.parentElement || isInsideSidePane(card)) return false;
      if (changed || host.parentElement !== card.parentElement || host.previousElementSibling !== card) {
        card.insertAdjacentElement("afterend", host);
        host.setAttribute("data-ztps-mode", mode);
        host.style.cssText = "";
        Object.assign(host.style, {
          display: "flex", justifyContent: "center",
          alignItems: "center",
          marginTop: "6px", padding: "0",
          alignSelf: "stretch",          // 与 composer 卡片同宽
          maxWidth: "100%",              // 宽度有界,保证胶囊 maxWidth 约束有基准
          pointerEvents: "auto",
        });
      }
      host._target = card;
    } else if (mode === "session-top") {
      const sc = findSessionScroller();
      if (!sc || isInsideSidePane(sc)) return false;
      if (changed || host.parentElement !== sc) {
        sc.insertBefore(host, sc.firstChild);
        host.setAttribute("data-ztps-mode", mode);
        host.style.cssText = "";
        Object.assign(host.style, {
          position: "sticky", top: "8px", zIndex: "30",
          width: "100%", height: "22px",
          display: "flex", justifyContent: "center",
          margin: "0 0 -30px", padding: "0",
          pointerEvents: "none",
        });
      }
      host._target = sc;
    } else {
      const row = findToolbarRow();
      if (!row || isInsideSidePane(row)) return false;
      if (changed || host.parentElement !== row) {
        row.insertBefore(host, row.children[1] || null);
        host.setAttribute("data-ztps-mode", mode);
        host.style.cssText = "";
        Object.assign(host.style, {
          display: "inline-flex", flex: "0 1 auto",
          minWidth: "0", maxWidth: "50%",
          marginLeft: "auto", marginRight: "auto",   // 两侧 auto = 工具栏行内水平居中
          alignSelf: "center", height: "22px",
          margin: "0", padding: "0", position: "static",
          pointerEvents: "auto",
        });
        row.style.alignItems = "center";
      }
      host._target = row;
    }
    const pill = host.firstChild;
    if (pill) {
      pill.style.pointerEvents = "auto";
      // 不设原生 title:hover 有明细浮层,原生 tooltip 会与其叠弹
    }
    return true;
  }

  // 挂载失败宽限计数：流式中 React 重渲染 composer 会让 findComposerCard 瞬时失败，
  // 立即 remove 会造成状态栏整条消失再现（剧烈闪烁）；连续 3 次失败（约 1.5s 巡检窗口）才摘挂。
  let attachFails = 0;

  // 各段"有数据"状态（renderBar 每帧更新）——菜单用它标注「暂无数据」，
  // 避免开关项因数据门槛（如思考/累思需产生思考 token）而看起来像失灵。
  let segAvail = {};
  let lastTip = null;   // hover 明细浮层数据源（renderBar 数据态更新为 { s, agg }）
  // 溢出降级持久档位:0=全量,按 DROP_SEQ 逐级删段;只降不升(升档立即生效,不自动恢复)。
  // 关键:rAF 事后删段会与每帧全量重建形成"删-建循环"(胶囊宽度反复横跳 → 左右跳动闪),
  // 故档位在重建时直接生效,超宽时只推进档位。
  let dropLevel = 0;
  // 降级序列(用户指定优先级):输入/命中文字(保命中率) → 首 token → tok/s → 总用。
  // 末档语义:总用最后才消失;p:5 特殊分支只删「输入/命中」文字保留「命中率 xx%」
  const DROP_SEQ = [5, 1, 2, 3];
  let lastDomSess;

  // 分隔符动态插入:按实际存活段的相邻关系(组号)计算 ·/│,首尾段不带分隔符。
  // 每次重建(含降级裁段)后调用,保证删段后无悬空点、无错组样式
  function insertSeparators(pill, segs) {
    const live = segs.filter((g) => g.box && g.box.isConnected);
    let prevG = null;
    for (const g of live) {
      if (prevG != null) {
        const sep = document.createElement("span");
        const cross = prevG !== g.g;
        sep.textContent = cross ? "│" : "·";
        sep.style.opacity = cross ? "0.45" : "0.55";
        pill.insertBefore(sep, g.box);
      }
      prevG = g.g;
    }
  }

  function renderBar() {
    try {
      const mode = getPos();
      // 只认当前主会话 DOM 里可见的轮次——排除侧边栏辅助对话的轮次干扰
      const mainFrame = document.querySelector("[data-workspace-conversation-frame]");
      let domSess = null;
      if (mainFrame) {
        domSess = mainFrame.getAttribute("data-session-id");
        if (!domSess) {
          const innerSess = mainFrame.querySelector("[data-session-id]");
          if (innerSess) domSess = innerSess.getAttribute("data-session-id");
        }
      }

      const visible = new Set();
      // 只有在内存中有轮次数据时才扫描可见 DOM；若 turns 为空（新启动/仅看历史），直接跳过数百个节点的 DOM 遍历
      if (turns.size > 0) {
        if (mainFrame) {
          mainFrame.querySelectorAll("section[data-turn-id]").forEach((el) => {
            visible.add(el.getAttribute("data-turn-id"));
          });
        } else {
          document.querySelectorAll("section[data-turn-id]").forEach((el) => {
            if (!isInsideSidePane(el)) visible.add(el.getAttribute("data-turn-id"));
          });
        }
      }
      lastVisible = visible;
      // 会话累计:粘性峰值合并 —— 每轮记录已计入峰值 _counted,Σ 全部当前会话轮次的峰值。
      // 轮 DOM 短暂卸载/抖动时累计不减值(修「输入/命中率来回闪」);有 sessionId 的轮持久
      // 计入(切换会话再切回、滚动时也保持全量累计);无归属轮沿用可见性过滤,防侧边栏污染。
      const agg = { rounds: 0, input: 0, cache: 0, cacheWrite: 0, reasoning: 0, output: 0 };
      let latest = null;
      for (const t of turns.values()) {
        if (t.sessionId && domSess && t.sessionId !== domSess) continue;
        const vis = visible.has(t.msgId);
        // 本轮指标仍只从当前 DOM 可见轮里挑(需与界面轮次对应)
        if (vis && (!latest || (t.startedAt ?? 0) > (latest.startedAt ?? 0))) latest = t;
        if (!t.sessionId && !vis) continue;
        const c = t._counted || (t._counted = { rounds: false, input: 0, cache: 0, cacheWrite: 0, reasoning: 0, output: 0 });
        if (t.startedAt != null || hasActivity(t)) c.rounds = true;
        c.input = Math.max(c.input, t.inputTokens || 0);
        c.cache = Math.max(c.cache, t.cacheReadTokens || 0);
        c.cacheWrite = Math.max(c.cacheWrite, t.cacheWriteTokens || 0);
        c.reasoning = Math.max(c.reasoning, t.reasoningTokens || 0);
        // 流式中 usage 未到的轮以内容估算兜底,精确值到达后自然覆盖(只增不减)
        c.output = Math.max(c.output, Math.max(t.outputTokens || 0, t.streaming ? (t.textTok || 0) : 0));
        agg.rounds += c.rounds ? 1 : 0;
        agg.input += c.input;
        agg.cache += c.cache;
        agg.cacheWrite += c.cacheWrite;
        agg.reasoning += c.reasoning;
        agg.output += c.output;
      }
      let host = document.querySelector("[" + MARK + "-bar]");
      // 模式/会话切换时降级档位重置,重新适配新宽度
      if (host && host.getAttribute("data-ztps-mode") !== mode) dropLevel = 0;
      if (lastDomSess !== domSess) { lastDomSess = domSess; dropLevel = 0; }
      if (diag) {
        diag.domSessionId = domSess;
        diag.visibleTurns = visible.size;
        diag.turnStats = turns.size;
        diag.latestFound = !!latest;
        diag.posMode = mode;
        if (latest) {
          diag.latest = {
            msgId: latest.msgId, sessionId: latest.sessionId,
            startedAt: latest.startedAt, endedAt: latest.endedAt,
            streaming: latest.streaming, out: latest.outputTokens, textTok: latest.textTok,
            reasoning: latest.reasoningTokens,
          };
        }
        diag.hostAttached = !!host;
      }
      // 数据态:轮次有时间戳或生成活动;空态:当前会话无任何轮次(新会话/未对话)。
      // 状态栏常驻:空态显示仅绿点的胶囊(空闲静态),不拿当前时间冒充轮次时间
      const hasData = !!latest && (hasActivity(latest) || latest.endedAt != null || latest.startedAt != null);
      if (diag) diag.hiddenReason = hasData ? null : "空态(无轮次数据)";
      // 各段数据可用性:空态全 false,数据态在 statsOf 后按实际值覆盖
      segAvail = { ttft: false, tps: false, dur: false, out: false, in: false,
                   rounds: false, total: false, input: false, aggReasoning: false, aggOutput: false };
      lastTip = null;
      if (!host) {
        host = document.createElement("div");
        host.setAttribute("data-ztps-bar", "1");
        host.setAttribute("data-ztps-mode", mode);
        const pill = document.createElement("div");
        Object.assign(pill.style, {
          display: "inline-flex", alignItems: "center", gap: "6px",
          minWidth: "0", maxWidth: "100%",
          fontSize: "13px", height: "22px", userSelect: "none",
          fontVariantNumeric: "tabular-nums",
          whiteSpace: "nowrap", overflow: "hidden",
          borderRadius: "999px",
          background: "rgba(127,127,127,0.08)",
          padding: "0 10px",
        });
        pill.addEventListener("contextmenu", (e) => e.preventDefault());
        pill.addEventListener("mouseenter", () => {
          clearTimeout(tipTimer);
          tipTimer = setTimeout(() => showTip(pill), 250);   // 略停顿再弹,避免扫过即闪
        });
        pill.addEventListener("mouseleave", hideTip);
        host.appendChild(pill);
      }
      // 挂载点失效(找不到工具栏行/会话滚动容器,新建任务空态、设置页等)→ 移除,杜绝旧内容残留
      // 宽限策略:瞬时失败保留原位置,连续 ≥3 次失败才移除,防止流式期间状态栏反复消失再现
      if (!attach(host, mode)) {
        if (diag) diag.hiddenReason = "挂载点未找到(" + mode + ")";
        if (++attachFails < 3) return;
        closePosMenu();
        host.remove();
        return;
      }
      attachFails = 0;
      const pill = host.firstChild;
      if (!hasData) {
        // 空态:只显示空闲绿点;右键切位置等交互照常
        if (pill._zkey !== "empty") {
          pill._zkey = "empty";
          pill._zsegs = [];
          pill.style.background = "rgba(127,127,127,0.08)";
          pill.style.padding = "0 10px";
          pill.innerHTML = "";
          const dot = document.createElement("span");
          dot.textContent = "●";
          dot.style.color = "#4ade80";
          pill.appendChild(dot);
        }
        return;
      }
      const s = statsOf(latest);
      // 显示项开关状态参与内容签名：切换开关后 key 必变，立即触发重建
      const show = getShow();
      const showOn = (id) => { const it = SHOW_MAP[id]; const v = show[id]; return v != null ? v : (it ? it.def : true); };
      const showKey = SHOW_ITEMS.map((it) => (showOn(it.id) ? 1 : 0)).join("");
      lastTip = { s, agg };   // hover 明细浮层数据源
      if (tipEl) { const p = tipEl.__pill; tipEl.remove(); tipEl = null; showTip(p); }   // 浮层开着时实时刷新
      segAvail = {
        ttft: s.ttft != null && s.ttft >= 0, tps: s.tps != null,
        dur: s.dur != null, out: s.out > 0, in: s.in > 0,
        rounds: agg.rounds > 0, total: (agg.input || 0) + (agg.output || 0) > 0,
        input: agg.input > 0, aggReasoning: agg.reasoning > 0, aggOutput: agg.output > 0,
      };
      // 内容签名:未变化时完全跳过 DOM 写入与排版回流，达到零开销
      const key = [s.stamp, s.tps, s.out, s.streaming, s.dur, s.in,
                   agg.rounds, agg.input, agg.cache, agg.cacheWrite, agg.reasoning, agg.output, showKey].join("|");
      let segs = pill._zsegs;
      if (pill._zkey !== key) {
        pill._zkey = key;
        pill.style.background = "rgba(127,127,127,0.08)";
        pill.style.padding = "0 10px";
        pill.style.color = "var(--color-foreground-subtle, var(--ztps-dim, #5b6470))";
        // 先在离屏 fragment 中构建完整内容，再一次性原子替换 ——
        // 杜绝 innerHTML="" 造成的空帧与宽度塌缩闪烁（流式期间 key 每帧必变）
        const frag = document.createDocumentFragment();
        const ACCENT = "var(--color-warning, var(--ztps-accent, #b45309))";
        const VALUE = "var(--color-foreground, var(--ztps-fg, #1b1f24))";
        const span = (txt, cls) => {
          const sp = document.createElement("span");
          sp.textContent = txt;
          if (cls === "ACCENT") sp.style.color = ACCENT;
          else if (cls === "VALUE") sp.style.color = VALUE;
          return sp;
        };
        // 绿点常驻:生成中发亮,空闲静态
        const dot = span("●");
        dot.style.color = "#4ade80";
        if (s.streaming) dot.style.textShadow = "0 0 6px rgba(74,222,128,.8)";
        frag.appendChild(dot);
        // 段布局:本轮即时指标(g0:tok/s/思考)+ 会话累计(g1:轮/总用/输入/命中+命中率/累思/累出)。
        // 组间用竖线分隔,组内用 · ;不显示时间(用户不需要)
        segs = [];
        if (s.ttft != null && s.ttft >= 0 && showOn("ttft")) segs.push({ p: 1, g: 0, nodes: [span("首 token\u00A0"), span(fmtLat(s.ttft), "VALUE")] });
        if (s.tps != null && showOn("tps")) segs.push({ p: 2, g: 0, nodes: [span(fmtTps(s.tps) + " tok/s", "ACCENT")] });
        if (s.dur != null && showOn("dur")) segs.push({ p: 2.4, g: 0, nodes: [span("耗时\u00A0"), span(fmtLat(s.dur), "VALUE")] });
        if (s.in > 0 && showOn("in")) segs.push({ p: 2.3, g: 0, nodes: [span("入\u00A0"), span(fmtTok(s.in), "VALUE")] });
        if (s.out > 0 && showOn("out")) segs.push({ p: 2.2, g: 0, nodes: [span("出\u00A0"), span(fmtTok(s.out), "VALUE")] });
        if (agg.rounds > 0 && showOn("rounds")) segs.push({ p: 4, g: 1, nodes: [span("第 " + agg.rounds + " 轮")] });
        const totalTok = (agg.input || 0) + (agg.output || 0);
        if (totalTok > 0 && showOn("total")) segs.push({ p: 3, g: 1, nodes: [span("总用\u00A0"), span(fmtTok(totalTok), "VALUE")] });
        if (agg.input > 0 && showOn("input")) {
          // 段内三单元:输入 / 命中 / 命中率。_zdrop 标记「可牺牲」节点——
          // 空间不够的末档降级只删输入/命中文字,保留「命中率 xx%」到最后
          const nodes = [];
          const inS = span("输入\u00A0"), inV = span(fmtTok(agg.input), "VALUE");
          inS._zdrop = inV._zdrop = 1;
          nodes.push(inS, inV);
          if (agg.cache > 0) {
            const hS = span("\u00A0命中\u00A0"), hV = span(fmtTok(agg.cache), "VALUE");
            hS._zdrop = hV._zdrop = 1;
            nodes.push(hS, hV);
            const pct = agg.input > 0 ? (agg.cache / agg.input) * 100 : 0;
            if (pct > 0) nodes.push(span("\u00A0命中率\u00A0"), span(fmtPct(pct) + "%", "ACCENT"));
          }
          segs.push({ p: 5, g: 1, nodes });
        }
        if (agg.reasoning > 0 && showOn("aggReasoning")) {
          segs.push({ p: 5.5, g: 1, nodes: [span("累思\u00A0"), span(fmtTok(agg.reasoning), "VALUE")] });
        }
        if (agg.output > 0 && showOn("aggOutput")) segs.push({ p: 6, g: 1, nodes: [span("累出\u00A0"), span(fmtTok(agg.output), "VALUE")] });
        // 分隔符不再预绑进段(段被降级删掉后会留下悬空/错组的点)——
        // 改为渲染后按实际存活段动态插入,见 insertSeparators
        // 每段包一层不拆分容器：折行只发生在段与段之间，段内「标签+数值」永不被拆到两行
        segs.forEach((g) => {
          const box = document.createElement("span");
          box.style.display = "inline-flex";
          box.style.alignItems = "center";
          box.style.whiteSpace = "nowrap";
          g.nodes.forEach((n) => box.appendChild(n));
          g.box = box;
          frag.appendChild(box);
        });
        pill.replaceChildren(frag);   // 单次原子替换，整段内容仅一次回流，无空帧
        pill._zsegs = segs;
        // 持久降级档位:重建时直接按档裁段(rAF 事后删会与下帧全量重建形成删-建循环)
        for (let i = 0; i < dropLevel && i < DROP_SEQ.length; i++) {
          const g = segs.find((x) => x.p === DROP_SEQ[i]);
          if (!g) continue;
          if (DROP_SEQ[i] === 5) {
            // 末档:输入/命中段保命中率——只删「输入/命中」文字;无命中率部分则整段删
            if (g.nodes.some((n) => /命中率/.test(n.textContent || ""))) {
              g.nodes.filter((n) => n._zdrop).forEach((n) => n.remove());
            } else if (g.box) {
              g.box.remove();
            } else {
              g.nodes.forEach((n) => n.remove());
            }
          } else if (g.box) {
            g.box.remove();
          } else {
            g.nodes.forEach((n) => n.remove());
          }
        }
        // 分隔符按降级裁段后的实际存活段重插——两头不悬空、组样式随实际相邻关系
        insertSeparators(pill, segs);

        // 仅在文本内容有变动时，才在 rAF 中执行溢出检查，杜绝无意义的 scrollWidth 强制回流。
        // 超宽且还有可降级段 → 推进档位并立即重建（档位持久,最多 3 档收敛,无删-建循环）；
        // 已到底仍溢出的段靠容器裁剪；全量明细看 hover 浮层。
        try {
          requestAnimationFrame(() => {
            try {
              if (pill.scrollWidth <= pill.clientWidth + 1) return;
              if (dropLevel >= DROP_SEQ.length) return;
              dropLevel++;
              pill._zkey = null;   // 强制下一帧按新档位重建
              renderBar();
            } catch (err) { /* 静默 */ }
          });
        } catch (err) { /* 静默 */ }
      }
    } catch (err) { /* 静默 */ }
  }

  // ---------- 渲染 ②: 清理历史遗留的逐轮统计行（统计只在工具栏展示） ----------
  // 轮次表回收：turns / rowTurn / respTurn / scidTurn / firstChunkByScid 原来只增不删，
  // 长会话或长时间挂着会一直涨。规则：不在当前可见轮次里、且 30 分钟没有活动的记录删掉。
  const PRUNE_MS = 30 * 60 * 1000;
  let lastVisible = null;
  function prune() {
    const now = Date.now();
    for (const [id, t] of turns) {
      if (lastVisible && lastVisible.has(id)) continue;
      const last = t.lastUsageAt || t.endedAt || t.startedAt || 0;
      if (now - last <= PRUNE_MS) continue;
      turns.delete(id);
      if (t.sourceCommandId) scidTurn.delete(t.sourceCommandId);
      for (const [rid, tid] of rowTurn) if (tid === id) rowTurn.delete(rid);
      for (const [rid, tid] of respTurn) if (tid === id) respTurn.delete(rid);
    }
    for (const k of Object.keys(firstChunkByScid)) {
      if (!scidTurn.has(k) && now - (firstChunkByScid[k] || 0) > PRUNE_MS) delete firstChunkByScid[k];
    }
  }

  function removeLegacyFooters() {
    try {
      // 任何误落入侧边栏/辅助对话中的 bar 节点，强制摘除
      document.querySelectorAll(`[${MARK}-bar]`).forEach((el) => {
        if (isInsideSidePane(el)) el.remove();
      });
      document.querySelectorAll(`[${MARK}]:not([data-ztps-bar])`).forEach((el) => el.remove());
    } catch (err) { /* 静默 */ }
  }

  function scan() {
    renderBar();
  }

  function start() {
    ensureStyle();
    removeLegacyFooters();
    // 窗口尺寸变化:重置降级档位从全量重新适配。降级检查只挂在内容变化的重建分支上——
    // 窗口拉窄时内容没变(key 不变)不会降级,拉宽时只降不升的档位也不会恢复,故由 resize 驱动。
    // 重置后 rAF 逐档收敛(每档一帧,3-4 档 <100ms),视觉上是快速收窄而非跳动。
    let resizeTimer = 0;
    window.addEventListener("resize", () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        dropLevel = 0;
        const pillEl = document.querySelector("[" + MARK + "-bar] > div");
        if (pillEl) pillEl._zkey = null;   // 强制重建,触发逐档收敛
        renderBar();
      }, 150);
    }, { passive: true });
    // 彻底移除 document.body 的 MutationObserver，杜绝长会话挂载时的底层 C++ 监听负荷。
    // 流式生成期间 100% 由 MessagePort 消息帧事件驱动实时刷新（0 延迟）；
    // 会话常驻状态栏通过 500ms 轻量巡检维护（挂载状态下瞬时短路，零开销）。
    setInterval(() => {
      if (document.hidden) return;
      scheduleScan();
    }, 500);
    // 低频维护（5s）：清理过期轮次数据与遗留废弃节点
    setInterval(() => {
      if (document.hidden) return;
      prune();
      removeLegacyFooters();
    }, 5000);
    scan();
  }
  if (document.body) start();
  else document.addEventListener("DOMContentLoaded", start);

  // ---------- 端口获取 ----------
  function hookPort(port) {
    if (!port || port.__ztps) return;
    port.__ztps = true;
    // 关键：只注册监听，**绝不调用 port.start()**
    // start() 会让消息只派发给"启用瞬间"的监听器，从而吃掉应用的 Initialize 握手。
    // 交给应用 start；届时所有已注册监听器（含我们）同时收到消息。
    port.addEventListener("message", (ev) => handleFrame(ev.data));
    window.__ztpsPort = port;   // 调试用
    if (diag) {
      diag.portHooked = true;
      diag.portStarted = false;   // 恒为 false —— 本版本刻意不 start
      diag.portHookedAt = new Date().toISOString();
    }
  }
  // 端口转交的消息格式跨版本不同，两种都要认：
  //   旧版（≤3.11.x）：window.postMessage("zcode:service-port", "*", [port])   → data 为字符串
  //   新版（3.12.2+）：window.postMessage({type:"zcode:service-port",...}, "*", [port]) → data 为对象
  // 只比较字符串会让新版端口永远不被接管（表现为 turnStats 恒为 0、胶囊不显示）。
  function takePortIfHandoff(d) {
    if (!d) return false;
    if (d === "zcode:service-port") return true;
    if (typeof d === "object" && d.type) {
      return d.type === "zcode:service-port" || d.type === "zcode:scoped-service-port";
    }
    return false;
  }
  window.addEventListener("message", (e) => {
    if (e.source !== window) return;
    if (diag) {
      diag.lastMessage = typeof e.data === "string" ? e.data
        : (e.data && e.data.type) || Object.prototype.toString.call(e.data);
      diag.lastMessagePorts = (e.ports || []).length;
    }
    if (takePortIfHandoff(e.data)) {
      if (e.ports && e.ports[0]) hookPort(e.ports[0]);
    }
  }, true);

  window.__ztpsTurns = turns;
  window.__ztpsHook = hookPort;   // 调试用：热注入时可对存量端口手动补挂
  // 自检：加载 5s 后若仍未接管端口，把诊断信息打到 console（便于版本升级后排障）
  setTimeout(() => {
    if (diag) {
      diag.portInjectedAt = diag.portInjectedAt || null;
      diag.diagReady = true;
      if (!diag.portHooked) {
        console.warn("[zcode-tps] 未接管到服务端口，统计将不可用。window.__ztpsDiag =", diag);
      } else {
        console.info("[zcode-tps] 已接管端口，window.__ztpsDiag =", diag);
      }
    }
  }, 5000);
})();
