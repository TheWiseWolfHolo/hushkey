// Hushkey Desktop Control Center — Atelier Gallery (v1.2.0)
// Pure DOM + SVG frontend (zero HTML string injection; prefs persisted via set-prefs).
(() => {
  const { $ } = hk;
  const canSave = Boolean(req.canSave);
  const canRename = Boolean(req.canRename);
  const canRevoke = Boolean(req.canRevoke);
  const canRevokeAll = Boolean(req.canRevokeAll);
  const canStatus = Boolean(req.canStatus);
  const canRelock = Boolean(req.canRelock);
  const canActivity = Boolean(req.canActivity);
  const canBatchRemove = Boolean(req.canBatchRemove);
  const canBatchUpdate = Boolean(req.canBatchUpdate);
  const canRevealPath = Boolean(req.canRevealPath);
  const canImportEnv = Boolean(req.canImportEnv);
  const canSecurity = Boolean(req.canSecurity);
  const canLock = Boolean(req.canLock);
  const canBackup = Boolean(req.canBackup);
  const canKeygen = Boolean(req.canKeygen);
  const canImportBackup = Boolean(req.canImportBackup);
  const canMigrate = Boolean(req.canMigrate);
  const canCleanStale = Boolean(req.canCleanStale);
  const canRecover = Boolean(req.canRecover);
  const canClients = Boolean(req.canClients);
  const canSetup = Boolean(req.canSetup);
  const canDoctor = Boolean(req.canDoctor);
  const canHttpStatus = Boolean(req.canHttpStatus);
  const canAutostart = Boolean(req.canAutostart);
  const backendCopy = Boolean(req.backendCopy);
  const choices = req.choices || ["1h", "1d", "7d", "30d", "never"];

  const prepHello = () => {
    try { hk.allowForeground?.(); } catch {}
  };

  const SVG_NS = "http://www.w3.org/2000/svg";
  const ICONS = {
    key: [
      ["circle", { cx: "8", cy: "15", r: "4" }],
      ["path", { d: "M10.85 12.15 19 4" }],
      ["path", { d: "m18 5 2 2" }],
      ["path", { d: "m15 8 2 2" }],
    ],
    upload: [
      ["path", { d: "M12 16V4" }],
      ["path", { d: "m7 9 5-5 5 5" }],
      ["path", { d: "M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" }],
    ],
    activity: [
      ["path", { d: "M3 12h4l3-7 4 14 3-7h4" }],
    ],
    shield: [
      ["path", { d: "M12 3 5 6v6c0 5 3.4 8.4 7 9 3.6-.6 7-4 7-9V6l-7-3Z" }],
    ],
    shieldCheck: [
      ["path", { d: "M12 3 5 6v6c0 5 3.4 8.4 7 9 3.6-.6 7-4 7-9V6l-7-3Z" }],
      ["path", { d: "m9 12 2 2 4-4" }],
    ],
    plug: [
      ["path", { d: "M12 22v-5" }],
      ["path", { d: "M9 8V2" }],
      ["path", { d: "M15 8V2" }],
      ["path", { d: "M18 8v5a6 6 0 0 1-12 0V8h12Z" }],
    ],
    lock: [
      ["rect", { x: "5", y: "11", width: "14", height: "10", rx: "2" }],
      ["path", { d: "M8 11V7a4 4 0 0 1 8 0v4" }],
    ],
    unlock: [
      ["rect", { x: "5", y: "11", width: "14", height: "10", rx: "2" }],
      ["path", { d: "M8 11V7a4 4 0 0 1 7.4-2" }],
    ],
    refresh: [
      ["path", { d: "M21 12a9 9 0 1 1-2.64-6.36" }],
      ["path", { d: "M21 3v6h-6" }],
    ],
    command: [
      ["path", { d: "M15 6v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3" }],
    ],
    search: [
      ["circle", { cx: "11", cy: "11", r: "7" }],
      ["path", { d: "m20 20-3.5-3.5" }],
    ],
    filter: [
      ["path", { d: "M4 6h16M7 12h10M10 18h4" }],
    ],
    sort: [
      ["path", { d: "M4 7h11M4 12h7M4 17h4" }],
      ["path", { d: "m16 15 3 3 3-3M19 6v12" }],
    ],
    sun: [
      ["circle", { cx: "12", cy: "12", r: "4" }],
      ["path", { d: "M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" }],
    ],
    moon: [
      ["path", { d: "M20 14.5A8.5 8.5 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5Z" }],
    ],
    monitor: [
      ["rect", { x: "3", y: "4", width: "18", height: "12", rx: "2" }],
      ["path", { d: "M8 20h8M12 16v4" }],
    ],
    maximize: [
      ["rect", { x: "5", y: "5", width: "14", height: "14", rx: "2" }],
    ],
    restore: [
      ["rect", { x: "4", y: "8", width: "12", height: "12", rx: "2" }],
      ["path", { d: "M8 8V6a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2" }],
    ],
    plus: [
      ["path", { d: "M12 5v14M5 12h14" }],
    ],
    edit: [
      ["path", { d: "M12 20h9" }],
      ["path", { d: "M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" }],
    ],
    eye: [
      ["path", { d: "M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z" }],
      ["circle", { cx: "12", cy: "12", r: "3" }],
    ],
    eyeOff: [
      ["path", { d: "M10.7 5.1A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-2.2 3.1" }],
      ["path", { d: "M6.6 6.6C3.8 8.4 2 12 2 12s3.6 7 10 7a9.7 9.7 0 0 0 5.4-1.6" }],
      ["path", { d: "M9.9 9.9a3 3 0 0 0 4.2 4.2" }],
      ["path", { d: "m2 2 20 20" }],
    ],
    copy: [
      ["rect", { x: "9", y: "9", width: "12", height: "12", rx: "2" }],
      ["path", { d: "M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1" }],
    ],
    check: [
      ["path", { d: "m5 12 5 5L20 7" }],
    ],
    checkSquare: [
      ["rect", { x: "4", y: "4", width: "16", height: "16", rx: "2.5" }],
      ["path", { d: "m9 12 2 2 4-4" }],
    ],
    trash: [
      ["path", { d: "M3 6h18" }],
      ["path", { d: "M8 6V4h8v2" }],
      ["path", { d: "m19 6-1 14H6L5 6" }],
    ],
    chevronDown: [
      ["path", { d: "m6 9 6 6 6-6" }],
    ],
    arrowLeft: [
      ["path", { d: "M19 12H5" }],
      ["path", { d: "m11 6-6 6 6 6" }],
    ],
    alert: [
      ["path", { d: "M10.3 3.9 1.8 18.5A2 2 0 0 0 3.5 21.5h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" }],
      ["path", { d: "M12 9v4" }],
      ["path", { d: "M12 17h.01" }],
    ],
    info: [
      ["circle", { cx: "12", cy: "12", r: "9" }],
      ["path", { d: "M12 16v-4" }],
      ["path", { d: "M12 8h.01" }],
    ],
    x: [
      ["path", { d: "M6 6l12 12M18 6 6 18" }],
    ],
    download: [
      ["path", { d: "M12 4v12" }],
      ["path", { d: "m7 11 5 5 5-5" }],
      ["path", { d: "M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" }],
    ],
    globe: [
      ["circle", { cx: "12", cy: "12", r: "9" }],
      ["path", { d: "M3.6 9h16.8M3.6 15h16.8" }],
      ["path", { d: "M12 3a13 13 0 0 0 0 18M12 3a13 13 0 0 1 0 18" }],
    ],
    folder: [
      ["path", { d: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" }],
    ],
    terminal: [
      ["path", { d: "m5 7 5 5-5 5" }],
      ["path", { d: "M12 17h7" }],
    ],
    rowsComfort: [
      ["rect", { x: "3", y: "4", width: "18", height: "6", rx: "1.5" }],
      ["rect", { x: "3", y: "14", width: "18", height: "6", rx: "1.5" }],
    ],
    rowsCompact: [
      ["path", { d: "M4 6h16M4 10h16M4 14h16M4 18h16" }],
    ],
    grid: [
      ["rect", { x: "3", y: "3", width: "7", height: "7", rx: "1.5" }],
      ["rect", { x: "14", y: "3", width: "7", height: "7", rx: "1.5" }],
      ["rect", { x: "3", y: "14", width: "7", height: "7", rx: "1.5" }],
      ["rect", { x: "14", y: "14", width: "7", height: "7", rx: "1.5" }],
    ],
    columns: [
      ["rect", { x: "3", y: "4", width: "18", height: "16", rx: "2" }],
      ["path", { d: "M10 4v16" }],
    ],
    star: [
      ["path", { d: "m12 2.8 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-2.9-5.6 2.9 1.1-6.2-4.5-4.4 6.2-.9L12 2.8Z" }],
    ],
    starFilled: [
      ["path", { d: "m12 2.8 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-2.9-5.6 2.9 1.1-6.2-4.5-4.4 6.2-.9L12 2.8Z", fill: "currentColor" }],
    ],
    spark: [
      ["path", { d: "m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z" }],
    ],
    tag: [
      ["path", { d: "M12 3H5a2 2 0 0 0-2 2v7l9 9 9-9-9-9Z" }],
      ["path", { d: "M7.5 7.5h.01" }],
    ],
  };

  const svgIcon = (name, size = 15, extraClass = "") => {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("width", String(size));
    svg.setAttribute("height", String(size));
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.75");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    if (extraClass) svg.setAttribute("class", extraClass);
    for (const [tag, attrs] of ICONS[name] || []) {
      const node = document.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
      svg.append(node);
    }
    return svg;
  };

  const svgNode = (tag, attrs = {}) => {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    return node;
  };

  const el = (tag, props = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") node.className = v;
      else if (k === "text") node.textContent = v;
      else if (k === "dataset") {
        for (const [dk, dv] of Object.entries(v)) node.dataset[dk] = String(dv);
      } else if (k.startsWith("on") && typeof v === "function") {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (
        k === "checked" ||
        k === "disabled" ||
        k === "hidden" ||
        k === "value" ||
        k === "type" ||
        k === "placeholder" ||
        k === "title" ||
        k === "id" ||
        k === "htmlFor" ||
        k === "tabIndex"
      ) {
        node[k] = v;
      } else {
        node.setAttribute(k, String(v));
      }
    }
    for (const child of children) {
      if (child === undefined || child === null || child === false) continue;
      node.append(typeof child === "string" ? document.createTextNode(child) : child);
    }
    return node;
  };

  const copySwapIcons = (size = 14) =>
    el("span", { class: "copy-swap", "aria-hidden": "true" },
      svgIcon("copy", size, "copy-icon"),
      svgIcon("check", size, "check-icon"),
    );

  // Deterministic 2-letter etched Service Monogram (calm architectural metal, ZERO rainbow dots)
  const MONOGRAM_RULES = [
    [/^(CLOUDFLARE|CF)(_|$)/, "CF"],
    [/^(OPENAI)(_|$)/, "OA"],
    [/^(ANTHROPIC|CLAUDE)(_|$)/, "AN"],
    [/^(GEMINI|GOOGLE|GCP)(_|$)/, "GG"],
    [/^(GITHUB|GH)(_|$)/, "GH"],
    [/^(GITLAB|GL)(_|$)/, "GL"],
    [/^(STRIPE)(_|$)/, "ST"],
    [/^(AWS|AMAZON|S3)(_|$)/, "AW"],
    [/^(AZURE)(_|$)/, "AZ"],
    [/^(VERCEL)(_|$)/, "VC"],
    [/^(SUPABASE)(_|$)/, "SB"],
    [/^(POSTGRES|PG|DATABASE|DB|MYSQL|REDIS|MONGO)(_|$)/, "DB"],
    [/^(RESEND|SENDGRID|SMTP|MAIL|POSTMARK)(_|$)/, "ML"],
    [/^(SLACK)(_|$)/, "SL"],
    [/^(DISCORD)(_|$)/, "DC"],
    [/^(TELEGRAM|TG)(_|$)/, "TG"],
    [/^(NPM)(_|$)/, "NP"],
    [/^(DOCKER)(_|$)/, "DK"],
    [/^(TWILIO)(_|$)/, "TW"],
    [/^(SENTRY)(_|$)/, "SN"],
    [/^(LINEAR)(_|$)/, "LN"],
    [/^(NOTION)(_|$)/, "NT"],
    [/^(FIGMA)(_|$)/, "FG"],
    [/^(HUGGINGFACE|HF)(_|$)/, "HF"],
    [/^(DEEPSEEK)(_|$)/, "DS"],
    [/^(ALIBABA|ALIYUN|OSS)(_|$)/, "AL"],
    [/^(TENCENT|WECHAT|WX)(_|$)/, "TX"],
    [/^(BAIDU)(_|$)/, "BD"],
    [/^(R2)(_|$)/, "R2"],
  ];

  const serviceMonogram = (name) => {
    const up = String(name || "").trim().toUpperCase();
    for (const [re, code] of MONOGRAM_RULES) {
      if (re.test(up)) return code;
    }
    const parts = up.split(/[^A-Z0-9]+/).filter(Boolean);
    if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`;
    if (parts.length === 1) return parts[0].slice(0, 2);
    return "HK";
  };

  // Canonical case-insensitive group normalization
  const canonicalGroup = (raw) => String(raw || "").trim().toLowerCase();

  // ---- Shared Contract Helpers ----
  const runWithoutTransitions = (fn) => {
    if (typeof hk.withoutTransitions === "function") return hk.withoutTransitions(fn);
    return fn();
  };

  const createSlidingIndicator = (container, activeSelector, opts = {}) => {
    if (typeof hk.slidingIndicator === "function") {
      return hk.slidingIndicator(container, activeSelector, opts);
    }
    const indicator = el("div", { class: opts.className || "nav-indicator", "aria-hidden": "true" });
    indicator.style.opacity = "0";
    container.prepend(indicator);
    const sync = (animate = true) => {
      const target = container.querySelector(activeSelector);
      if (!target || target.offsetParent === null) {
        indicator.style.opacity = "0";
        return;
      }
      const cRect = container.getBoundingClientRect();
      const tRect = target.getBoundingClientRect();
      const x = tRect.left - cRect.left + container.scrollLeft;
      const y = tRect.top - cRect.top + container.scrollTop;
      if (!animate) indicator.style.transition = "none";
      indicator.style.width = `${tRect.width}px`;
      indicator.style.height = `${tRect.height}px`;
      indicator.style.transform = `translate3d(${x}px, ${y}px, 0)`;
      indicator.style.opacity = "1";
      if (!animate) {
        void indicator.offsetWidth;
        indicator.style.transition = "";
      }
    };
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => sync(false)) : null;
    ro?.observe(container);
    return { sync, el: indicator, destroy: () => { ro?.disconnect(); indicator.remove(); } };
  };

  // Calm syntax-contrasted plaintext renderer (strict partition -> textContent === rawValue!)
  const renderSyntaxPlaintext = (container, rawValue) => {
    container.replaceChildren();
    const text = String(rawValue ?? "");
    if (!text) return;
    if (text.length > 4096) {
      container.textContent = text;
      return;
    }
    const frag = document.createDocumentFragment();
    const re = /([0-9]+)|([!-/:-@\[-`{-~]+)|([^0-9!-/:-@\[-`{-~]+)/g;
    let match;
    while ((match = re.exec(text)) !== null) {
      if (match[1]) frag.append(el("span", { class: "tok-num", text: match[1] }));
      else if (match[2]) frag.append(el("span", { class: "tok-sym", text: match[2] }));
      else frag.append(document.createTextNode(match[3]));
    }
    container.append(frag);
  };

  const renderRefCode = (codeEl, langId, name) => {
    if (langId === "sh") {
      codeEl.replaceChildren(
        el("span", { class: "ref-kw", text: "$" }),
        el("span", { class: "ref-var", text: name }),
      );
    } else if (langId === "js") {
      codeEl.replaceChildren(
        el("span", { class: "ref-kw", text: "process.env." }),
        el("span", { class: "ref-var", text: name }),
      );
    } else if (langId === "py") {
      codeEl.replaceChildren(
        el("span", { class: "ref-kw", text: "os.environ[" }),
        el("span", { class: "ref-str", text: `"${name}"` }),
        el("span", { class: "ref-kw", text: "]" }),
      );
    } else {
      codeEl.replaceChildren(
        el("span", { class: "ref-kw", text: "$env:" }),
        el("span", { class: "ref-var", text: name }),
      );
    }
  };

  const prefersReducedMotion = () =>
    typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const desktopSplitMQ = window.matchMedia("(min-width: 980px)");

  // ---- Application State (hydrated strictly from req) ----
  const initLang = () => {
    if (req.lang) return /^zh/i.test(req.lang) ? "zh" : "en";
    if (req.prefLang === "zh" || req.prefLang === "en") return req.prefLang;
    return hk.zh ? "zh" : "en";
  };
  let lang = initLang();
  document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
  const tr = () => manageI18n.get(lang);
  const isZh = () => lang === "zh";

  let themeMode = (req.theme === "light" || req.theme === "dark" || req.theme === "auto") ? req.theme : "auto";
  let density = (req.density === "compact" || req.density === "comfortable") ? req.density : "comfortable";
  const pinnedNames = new Set(Array.isArray(req.pinned) ? req.pinned.filter((x) => typeof x === "string") : []);

  let isMaximized = false;
  let initialLoading = true;
  let view = "secrets";
  let secretsLayout = "workbench"; // "workbench" | "panorama"
  let allSecrets = [];
  let allEvents = [];
  let activityLoadedOnce = false;
  let activityHasMore = false;
  let activityLoadingMore = false;
  let vaultStatusData = null;
  let clientsData = null;
  let doctorData = null;
  let httpStatusData = null;
  let autostartData = null;
  let autostartBusy = false;
  let setupSummary = null;
  let setupBusy = false;
  let recentBackupsData = null;
  let pendingScrollToBackup = false;

  // Secrets view state
  let filterMode = "all";
  let groupFilter = ""; // "" | "__pinned__" | "__ungrouped__" | canonical lowercase group
  const SORT_MODES = ["az", "recent", "updated", "expiring"];
  let sortMode = "az";
  let sortActive = false;
  let selectMode = false;
  const selectedNames = new Set();
  let lastSelectedIndex = -1;
  let batchConfirmTimer = null;
  let batchArmTimer = null;
  let batchConfirming = false;
  let batchGroupOpen = false;
  let batchGroupDraft = "";
  let selectedSecretName = null;
  let lastRenderedInspectorKey = "";
  let inspectorSheetOpen = false;
  let selectedRefLang = "ps";
  let inlineRotateActive = false;
  let secretActivityEpoch = 0;

  // Activity view state
  let activityCat = "all";
  let activityOnlyBad = false;
  let activityClientFilter = "";
  let activitySecretFilter = "";
  let activitySearchTimer = null;
  let selectedEventKey = null;
  const seenActivityClients = new Set();

  // Editor drawer state
  let editing = null;
  let field = null;
  let expiryCtrl = null;
  let confirmCtrl = null;
  let pendingOverwrite = false;
  let edSnapshot = null;
  let lastFocusedBeforeDrawer = null;

  // Active revealed secret (exclusive + epoch guarded)
  let revealEpoch = 0;
  let activePlain = null;

  const syncVaultMood = () => {
    let mood = "calm";
    const toastEl = $("toast");
    const hasGrant = Array.isArray(allSecrets) && allSecrets.some((s) => (Array.isArray(s.grants) && s.grants.length > 0) || Boolean(s.allowedUntil));
    if (vaultStatusData?.damaged || (toastEl && !toastEl.hidden && toastEl.classList.contains("err"))) {
      mood = "alert";
    } else if (activePlain !== null || hasGrant) {
      mood = "revealed";
    }
    if (typeof hk.setVaultMood === "function") hk.setVaultMood(mood);
    else document.documentElement.dataset.vaultMood = mood;
  };

  const hideActivePlain = () => {
    revealEpoch += 1;
    if (!activePlain) return;
    const fn = activePlain.hide;
    activePlain = null;
    fn();
    syncVaultMood();
  };

  // Import panel draft state
  const impState = {
    text: "",
    group: "",
    purpose: "",
    expires: "never",
    confirm: true,
    overwrite: false,
    preview: null,
    lastResult: null,
  };

  // Security panel state
  const secState = {
    lockModeChoice: "hybrid",
    backupTab: "create",
    backupMode: "passphrase",
    pubKeyName: "",
    pubKeyContent: "",
    signKeyName: "",
    signKeyContent: "",
    lastBackup: null,
    keygenOpen: false,
    keygenName: "hushkey-pqc",
    lastKeygen: null,
    restoreFileName: "",
    restoreContent: "",
    restoreInspection: null,
    restoreInspectError: "",
    restorePrivName: "",
    restorePrivContent: "",
    restoreVerifyName: "",
    restoreVerifyContent: "",
    restoreOverwrite: false,
    lastRestore: null,
  };

  // Command palette, duplicate modal, context menu state
  let cmdActiveIndex = 0;
  let cmdItems = [];
  let lastFocusedBeforePalette = null;
  let dupeSeedName = null;
  let lastFocusedBeforeDupe = null;
  let ctxSecretName = null;
  let fittedOnce = false;

  // Persistent Sliding Indicators
  let navIndicator = null;
  let modeIndicator = null;
  let activityIndicator = null;

  // ---- Utilities ----
  const span = (iso) => {
    const t = tr();
    const seconds = Math.abs(Date.parse(iso) - Date.now()) / 1000;
    for (const [unit, size] of t.units) {
      if (seconds >= size) return isZh() ? `${Math.floor(seconds / size)} ${unit}` : `${Math.floor(seconds / size)}${unit}`;
    }
    return t.less;
  };

  const formatBytes = (bytes) => {
    if (typeof bytes !== "number" || Number.isNaN(bytes)) return "";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  const normalizeNamePreview = (raw) => raw.trim().replace(/[\s-]+/g, "_").toUpperCase();

  const announce = (msg) => {
    const box = $("sr-status");
    box.textContent = "";
    requestAnimationFrame(() => { box.textContent = msg; });
  };

  const appendHighlightedText = (container, text, query) => {
    if (!text) return;
    const phrase = (query || "").trim();
    if (!phrase) {
      container.append(document.createTextNode(text));
      return;
    }
    const lower = text.toLowerCase();
    const phraseLower = phrase.toLowerCase();
    let ranges = [];
    if (lower.includes(phraseLower)) {
      let pos = 0;
      while (pos < lower.length) {
        const idx = lower.indexOf(phraseLower, pos);
        if (idx === -1) break;
        ranges.push([idx, idx + phraseLower.length]);
        pos = idx + phraseLower.length;
      }
    } else {
      const words = [...new Set(phraseLower.split(/[\s,;，、]+/).filter((w) => w.length >= 2))];
      const rawRanges = [];
      for (const w of words) {
        let pos = 0;
        while (pos < lower.length) {
          const idx = lower.indexOf(w, pos);
          if (idx === -1) break;
          rawRanges.push([idx, idx + w.length]);
          pos = idx + w.length;
        }
      }
      rawRanges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
      for (const r of rawRanges) {
        if (!ranges.length || r[0] >= ranges[ranges.length - 1][1]) ranges.push(r);
      }
    }
    if (!ranges.length) {
      container.append(document.createTextNode(text));
      return;
    }
    let cursor = 0;
    for (const [start, end] of ranges) {
      if (start > cursor) container.append(document.createTextNode(text.slice(cursor, start)));
      container.append(el("mark", { class: "hl", text: text.slice(start, end) }));
      cursor = end;
    }
    if (cursor < text.length) container.append(document.createTextNode(text.slice(cursor)));
  };

  let toastTimer = null;
  const clearToast = () => {
    clearTimeout(toastTimer);
    $("toast").hidden = true;
    syncVaultMood();
  };
  const hideToast = clearToast;
  const showToast = (msg, kind = "info") => {
    const box = $("toast");
    clearTimeout(toastTimer);
    const ico = kind === "ok" ? "check" : kind === "err" ? "alert" : "info";
    const children = [
      svgIcon(ico, 14),
      el("span", { class: "toast-msg", text: msg }),
    ];
    let progressBar = null;
    if (kind !== "err") {
      progressBar = el("div", { class: "toast-bar" });
      children.push(el("div", { class: "toast-track", "aria-hidden": "true" }, progressBar));
    }
    box.replaceChildren(...children);
    box.className = `toast${kind === "err" ? " err" : kind === "ok" ? " ok" : ""}`;
    box.hidden = false;
    syncVaultMood();
    if (progressBar) {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (progressBar.isConnected) progressBar.style.transform = "scaleX(0)";
        });
      });
      toastTimer = setTimeout(() => {
        box.hidden = true;
        syncVaultMood();
      }, 4000);
    }
  };
  $("toast").addEventListener("click", clearToast);

  // Non-sensitive clipboard copy (passes sensitive: false so secret names / $env refs are never wiped in 30s!)
  const copyPlainText = async (text) => {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      try {
        await hk.call("copy", { value: text, sensitive: false });
        return true;
      } catch {
        return false;
      }
    }
  };

  const copySecretByName = async (secretName) => {
    let clearSec = 30;
    prepHello();
    if (backendCopy) {
      const res = await hk.call("copy", { name: secretName });
      clearSec = res?.autoClearSeconds || 30;
      showToast(tr().secrets.copiedToast(secretName, clearSec), "ok");
    } else {
      const { value } = await hk.call("reveal", { name: secretName });
      try {
        await navigator.clipboard.writeText(value);
      } catch {
        await hk.call("copy", { value });
      }
    }
    announce(tr().secrets.copiedToast(secretName, clearSec));
    refreshStatus().catch(() => {});
    return clearSec;
  };

  const generateSecretValue = (kind) => {
    if (typeof hk.generateSecret === "function") return hk.generateSecret(kind);
    const rng = (len) => {
      const arr = new Uint8Array(len);
      crypto.getRandomValues(arr);
      return arr;
    };
    if (kind === "uuid") return crypto.randomUUID?.() || "";
    if (kind === "hex") return Array.from(rng(32), (x) => x.toString(16).padStart(2, "0")).join("");
    let bin = "";
    for (const byte of rng(32)) bin += String.fromCharCode(byte);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  };

  const getFocusable = (root) =>
    [...root.querySelectorAll('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])')]
      .filter((node) => !node.hidden && node.offsetParent !== null);

  const persistPrefs = () => {
    hk.call("set-prefs", {
      theme: themeMode,
      lang,
      density,
      pinned: [...pinnedNames],
    }).catch(() => {});
  };

  const togglePinSecret = (secretName) => {
    const t = tr().secrets;
    if (pinnedNames.has(secretName)) {
      pinnedNames.delete(secretName);
      showToast(t.unpinnedToast(secretName), "info");
    } else {
      pinnedNames.add(secretName);
      showToast(t.pinnedToast(secretName), "ok");
    }
    persistPrefs();
    renderGroupStrip();
    if (view === "secrets") renderSecretsList();
  };

  const doMinimize = () => (typeof hk.minimize === "function" ? hk.minimize() : window.ipc?.postMessage?.("minimize"));
  const doMaximize = () => (typeof hk.maximize === "function" ? hk.maximize() : window.ipc?.postMessage?.("maximize"));

  // ---- Theme & Density ----
  const applyTheme = () => {
    if (themeMode === "auto") delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = themeMode;
    hk.setTheme?.(themeMode);
    const t = tr().titlebar;
    const btn = $("theme-btn");
    const iconName = themeMode === "light" ? "sun" : themeMode === "dark" ? "moon" : "monitor";
    const label = themeMode === "light" ? t.themeLight : themeMode === "dark" ? t.themeDark : t.themeAuto;
    btn.replaceChildren(svgIcon(iconName, 14));
    btn.title = label;
    btn.setAttribute("aria-label", label);
  };

  const cycleTheme = () => {
    themeMode = themeMode === "auto" ? "light" : themeMode === "light" ? "dark" : "auto";
    runWithoutTransitions(() => applyTheme());
    persistPrefs();
  };
  $("theme-btn").addEventListener("click", cycleTheme);

  const applyDensity = () => {
    document.documentElement.dataset.density = density;
    const t = tr().titlebar;
    const btn = $("density-btn");
    if (btn) {
      btn.replaceChildren(
        svgIcon(density === "compact" ? "rowsCompact" : "rowsComfort", 13),
        document.createTextNode(t.densityShort[density]),
      );
      const tip = t.densityTip(t.densityShort[density]);
      btn.title = tip;
      btn.setAttribute("aria-label", tip);
    }
  };

  const toggleDensity = () => {
    density = density === "compact" ? "comfortable" : "compact";
    applyDensity();
    persistPrefs();
    showToast(tr().titlebar.densityToast(tr().titlebar.densityShort[density]), "info");
  };
  $("density-btn").addEventListener("click", toggleDensity);

  const syncMaxButton = () => {
    const tb = tr().titlebar;
    const btn = $("max-btn");
    const label = isMaximized ? tb.restore : tb.maximize;
    btn.replaceChildren(svgIcon(isMaximized ? "restore" : "maximize", 13));
    btn.title = label;
    btn.setAttribute("aria-label", label);
  };

  window.__hkSetMaximized = (max) => {
    isMaximized = Boolean(max);
    syncMaxButton();
  };

  // ---- Titlebar Wiring ----
  $("min-btn").addEventListener("click", () => doMinimize());
  $("max-btn").addEventListener("click", () => doMaximize());
  $("titlebar").addEventListener("dblclick", (e) => {
    if (!document.body.classList.contains("native")) return;
    if (e.target.closest("[data-no-drag], button, input")) return;
    doMaximize();
  });

  $("cmd-btn").addEventListener("click", () => openCmdPalette());

  const runRelock = async () => {
    if (!canRelock) return;
    $("relock-btn").disabled = true;
    try {
      await hk.call("relock");
      hideActivePlain();
      showToast(tr().titlebar.relocked, "ok");
      await refreshStatus();
      if (view === "security") renderSecurityPanel();
    } catch (err) {
      showToast(err?.message || tr().actionFailed, "err");
    } finally {
      $("relock-btn").disabled = false;
    }
  };
  $("relock-btn").addEventListener("click", runRelock);

  const switchLang = () => {
    lang = lang === "zh" ? "en" : "zh";
    document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
    clearToast();
    persistPrefs();
    applyChromeLabels();
    renderStatus();
    renderNav();
    renderViewModeSeg();
    renderHealthRibbon();
    renderGroupStrip();
    renderFilterPopover();
    renderSortPopover();
    renderActivityFilterChips();
    if (!$("editor").hidden) syncEditorLabels();
    if (!$("cmd-palette").hidden) renderCmdPalette();
    if (!$("dupe-modal").hidden) renderDupeModal();
    renderView();
  };
  $("lang-btn").addEventListener("click", switchLang);

  const applyChromeLabels = () => {
    const t = tr();
    const tb = t.titlebar;

    // Compact command trigger (icon + Ctrl+K — zero duplicate "搜索" text!)
    $("cmd-btn").replaceChildren(
      svgIcon("command", 13),
      el("kbd", { class: "tb-kbd", text: "Ctrl+K" }),
    );
    $("cmd-btn").title = tb.cmdPaletteTip;
    $("cmd-btn").setAttribute("aria-label", tb.cmdPaletteTip);

    $("lang-btn").textContent = tb.langSwitch;
    $("lang-btn").title = tb.langTip;
    $("lang-btn").setAttribute("aria-label", tb.langTip);

    $("relock-btn").replaceChildren(
      svgIcon("lock", 13),
      document.createTextNode(tb.relock),
    );
    $("relock-btn").title = tb.relockTip;
    $("relock-btn").setAttribute("aria-label", tb.relockTip);

    $("search-clear").title = t.secrets.clearSearch;
    $("search-clear").setAttribute("aria-label", t.secrets.clearSearch);

    $("inspector").setAttribute("aria-label", t.inspector.label);

    $("min-btn").title = tb.minimize;
    $("min-btn").setAttribute("aria-label", tb.minimize);
    syncMaxButton();
    $("x").title = tb.close;
    $("x").setAttribute("aria-label", tb.close);
    $("ed-close").title = tb.close;
    $("ed-close").setAttribute("aria-label", tb.close);
    $("dupe-close").title = tb.close;
    $("dupe-close").setAttribute("aria-label", tb.close);

    applyTheme();
    applyDensity();
  };

  // ---- Borderless Vault Status, Version & Damage Banner ----
  const renderStatus = () => {
    const elStatus = $("vault-status");
    const verEl = $("masthead-ver");
    const s = vaultStatusData;
    const t = tr();
    if (!s) {
      elStatus.hidden = true;
      $("relock-btn").hidden = true;
      verEl.hidden = true;
      renderDamageBanner();
      renderHealthRibbon();
      return;
    }
    const ver = `v${s.vaultVersion ?? 2}`;
    const lockLabel = s.damaged
      ? (isZh() ? "已损坏" : "Damaged")
      : (t.locks[s.lockMode] ?? s.lockMode ?? t.locks.none);

    elStatus.replaceChildren(
      el("span", { class: "dot", "aria-hidden": "true" }),
      el("span", { class: "status-text", text: `${ver} · ${lockLabel}` }),
    );
    elStatus.className = "status-inline";
    if (s.damaged) elStatus.classList.add("damaged");
    else if (s.lockMode && s.lockMode !== "none") elStatus.classList.add("locked");
    if (s.unlockedCached) elStatus.classList.add("cached");
    elStatus.title = t.statusTip(s);
    elStatus.hidden = false;

    verEl.textContent = s.version ? `v${s.version}` : "v1.2.0";
    verEl.hidden = false;

    $("relock-btn").hidden = !(s.unlockedCached && canRelock);
    renderDamageBanner();
    renderHealthRibbon();
    syncVaultMood();
  };

  const renderDamageBanner = () => {
    const box = $("damage-banner");
    const s = vaultStatusData;
    if (!s?.damaged) {
      box.hidden = true;
      box.replaceChildren();
      syncVaultMood();
      return;
    }
    const d = tr().damaged;
    const textWrap = el("div", { class: "dmg-text" },
      svgIcon("alert", 16),
      el("div", {},
        el("strong", { text: d.title }),
        el("span", { text: s.damaged }),
      ),
    );
    const children = [textWrap];
    if (s.canRecover && canRecover) {
      const btn = el("button", {
        type: "button",
        class: "btn compact danger",
        text: d.recover,
        onClick: async () => {
          btn.disabled = true;
          btn.textContent = d.recovering;
          try {
            const res = await hk.call("recover");
            showToast(d.recovered(res?.restored ?? 0), "ok");
            await loadSecretsAndStatus();
          } catch (err) {
            btn.disabled = false;
            btn.textContent = d.recover;
            showToast(err?.message || tr().actionFailed, "err");
          }
        },
      });
      children.push(btn);
    }
    box.replaceChildren(...children);
    box.hidden = false;
  };

  // ---- Whisper-Slim On-Demand Vault Health & Grants Ribbon ----
  const countTotalGrants = () =>
    allSecrets.reduce((sum, s) => {
      if (Array.isArray(s.grants) && s.grants.length > 0) return sum + s.grants.length;
      return sum + (s.allowedUntil ? 1 : 0);
    }, 0);

  const jumpToBackupDeck = async () => {
    secState.backupTab = "create";
    pendingScrollToBackup = true;
    if (view === "security") {
      renderSecurityPanel();
    } else {
      await switchView("security");
    }
  };

  const focusBackupDeckIfPending = () => {
    if (!pendingScrollToBackup) return;
    pendingScrollToBackup = false;
    requestAnimationFrame(() => {
      const deck = $("backup-deck");
      if (!deck) return;
      deck.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "start" });
      deck.classList.remove("deck-flash");
      void deck.offsetWidth;
      deck.classList.add("deck-flash");
      const target = deck.querySelector('input:not([type="file"]):not([hidden]):not(:disabled), button:not(:disabled)');
      target?.focus();
    });
  };

  const triggerFilterHarden = () => {
    filterMode = "auto";
    groupFilter = "";
    secretsLayout = "workbench";
    selectMode = true;
    selectedNames.clear();
    lastSelectedIndex = -1;
    batchGroupOpen = false;
    resetBatchConfirm();
    renderViewModeSeg();
    renderGroupStrip();
    renderFilterPopover();
    renderSecretsList();
  };

  const renderHealthRibbon = () => {
    const ribbon = $("health-ribbon");
    const itemsBox = $("health-ribbon-items");
    const grantStrip = $("grant-strip");

    if (view !== "secrets" || allSecrets.length === 0) {
      ribbon.hidden = true;
      grantStrip.hidden = true;
      itemsBox.replaceChildren();
      return;
    }

    const th = tr().health;
    const ts = tr().secrets;
    const chips = [];

    const unbacked = vaultStatusData?.changedSinceBackup ?? 0;
    if (canSecurity && canBackup && unbacked > 0) {
      chips.push(
        el("span", { class: "health-chip" },
          el("span", { class: "health-dot", "aria-hidden": "true" }),
          el("span", { text: th.unbacked(unbacked) }),
          el("button", {
            type: "button",
            class: "health-action",
            text: th.backupNow,
            onClick: jumpToBackupDeck,
          }),
        ),
      );
    }

    const unguarded = allSecrets.filter((s) => s.confirm === false).length;
    if (unguarded > 0 && (canBatchUpdate || canSave)) {
      chips.push(
        el("span", { class: "health-chip" },
          el("span", { class: "health-dot signal", "aria-hidden": "true" }),
          el("span", { text: th.unguarded(unguarded) }),
          el("button", {
            type: "button",
            class: "health-action",
            text: th.filterHarden,
            onClick: triggerFilterHarden,
          }),
        ),
      );
    }

    itemsBox.replaceChildren(...chips);

    const totalGrants = countTotalGrants();
    const showGrants = totalGrants > 0 && canRevokeAll;
    if (showGrants) {
      $("grant-strip-text").textContent = ts.grantsBanner(totalGrants);
      $("revoke-all-btn").textContent = ts.revokeAllShort;
      grantStrip.hidden = false;
    } else {
      grantStrip.hidden = true;
    }

    ribbon.hidden = chips.length === 0 && !showGrants;
  };

  // ---- Floema Floating Liquid-Pill Navigation Bar (#views in Titlebar Center) ----
  const hasSecurityAlert = () => {
    const s = vaultStatusData;
    if (!s) return false;
    return Boolean(
      s.damaged ||
      (s.changedSinceBackup ?? 0) > 0 ||
      (Array.isArray(s.staleCopies) && s.staleCopies.length > 0) ||
      (s.v1Entries ?? 0) > 0 ||
      (s.unfingerprinted ?? 0) > 0,
    );
  };

  const hasClientsAlert = () =>
    Boolean(
      (Array.isArray(doctorData?.warnings) && doctorData.warnings.length > 0) ||
      httpStatusData?.versionMismatch,
    );

  const navSpec = () => {
    const items = [{ id: "secrets", icon: "key" }];
    if (canImportEnv) items.push({ id: "import", icon: "upload" });
    if (canActivity) items.push({ id: "activity", icon: "activity" });
    if (canSecurity) items.push({ id: "security", icon: "shield", alert: hasSecurityAlert });
    if (canClients) items.push({ id: "clients", icon: "plug", alert: hasClientsAlert });
    return items;
  };

  const syncNavIndicator = (animate = true) => {
    const nav = $("views");
    if (!nav || nav.hidden) return;
    if (!navIndicator) {
      navIndicator = createSlidingIndicator(nav, ".is-active", {
        className: "nav-indicator",
      });
    }
    requestAnimationFrame(() => navIndicator?.sync(animate));
  };

  const closeFilterPopovers = () => {
    $("filter-popover").hidden = true;
    $("filter-btn").setAttribute("aria-expanded", "false");
    $("sort-popover").hidden = true;
    $("sort-btn").setAttribute("aria-expanded", "false");
  };

  const closeInspectorSheet = () => {
    if (!inspectorSheetOpen) return;
    hideActivePlain();
    inlineRotateActive = false;
    inspectorSheetOpen = false;
    syncWorkbenchSplit();
  };

  const switchView = async (next) => {
    if (view === next) {
      if (next === "secrets" && groupFilter) {
        groupFilter = "";
        renderGroupStrip();
        renderFilterPopover();
        renderSecretsList();
      }
      return;
    }
    hideActivePlain();
    inlineRotateActive = false;
    hideToast();
    closeCtxMenu();
    closeFilterPopovers();
    closeEditor(false);
    exitSelectMode(false);
    inspectorSheetOpen = false;
    lastRenderedInspectorKey = "";
    view = next;
    $("search").value = "";
    syncSearchClear();
    $("scroll").scrollTop = 0;
    renderNav(true, true);
    renderView();
    if (next === "secrets") {
      await loadSecretsAndStatus();
    } else if (next === "activity") {
      await loadActivity(true);
      syncActivityIndicator(false);
    } else if (next === "security") {
      await Promise.all([
        refreshStatus(),
        canDoctor && !doctorData ? hk.call("doctor").then((d) => { if (d) doctorData = d; }).catch(() => {}) : null,
        hk.call("list-backups").then((b) => { if (Array.isArray(b)) recentBackupsData = b; else if (Array.isArray(b?.backups)) recentBackupsData = b.backups; }).catch(() => {}),
      ]);
      renderNav(false, true);
      if (view === "security") renderSecurityPanel();
    } else if (next === "clients") {
      await loadClientsAndDoctor();
      renderNav(false, true);
    }
  };

  let navSignature = "";
  const navNodes = new Map();

  const renderNav = (animate = false, doSync = true) => {
    const nav = $("views");
    const items = navSpec();
    const t = tr().nav;
    const tAria = tr().navAria || t;
    if (items.length <= 1) {
      nav.hidden = true;
      return;
    }
    nav.hidden = false;

    const sig = items.map((i) => i.id).join("|");
    if (sig !== navSignature) {
      navSignature = sig;
      navNodes.clear();
      navIndicator?.destroy();
      navIndicator = null;
      nav.replaceChildren();
      for (const item of items) {
        const labelEl = el("span", { class: "nav-label" });
        const dotEl = el("span", { class: "nav-dot", "aria-hidden": "true", hidden: true });
        const btn = el("button", {
          type: "button",
          class: "nav-item",
          role: "radio",
          dataset: { view: item.id },
          onClick: () => switchView(item.id),
        }, svgIcon(item.icon, 14), labelEl, dotEl);
        nav.append(btn);
        navNodes.set(item.id, { btn, labelEl, dotEl });
      }
    }

    for (const item of items) {
      const refs = navNodes.get(item.id);
      if (!refs) continue;
      const isActive = view === item.id;
      const hasAlert = item.alert ? item.alert() : false;
      refs.btn.setAttribute("aria-checked", String(isActive));
      refs.btn.setAttribute("aria-label", tAria[item.id] || t[item.id]);
      refs.btn.tabIndex = isActive ? 0 : -1;
      refs.btn.classList.toggle("is-active", isActive);
      refs.labelEl.textContent = t[item.id];
      refs.dotEl.hidden = !hasAlert;
    }
    if (doSync) syncNavIndicator(animate);
  };

  $("views").addEventListener("keydown", (e) => {
    const items = navSpec().map((i) => i.id);
    if (items.length <= 1) return;
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    let target = null;
    if (step) {
      e.preventDefault();
      target = items[(items.indexOf(view) + step + items.length) % items.length];
    } else if (e.key === "Home") {
      e.preventDefault();
      target = items[0];
    } else if (e.key === "End") {
      e.preventDefault();
      target = items[items.length - 1];
    }
    if (target) {
      switchView(target).then(() => {
        $("views").querySelector(`[data-view="${target}"]`)?.focus();
      });
    }
  });

  // ---- View Mode Segmented Toggle (Workbench vs Panorama Grid) ----
  let modeSegBuilt = false;
  const modeNodes = new Map();

  const setSecretsLayout = (nextLayout) => {
    if (secretsLayout === nextLayout) return;
    hideActivePlain();
    inlineRotateActive = false;
    inspectorSheetOpen = false;
    secretsLayout = nextLayout;
    renderViewModeSeg(true);
    if (view === "secrets") renderSecretsList();
  };

  const renderViewModeSeg = (animate = false) => {
    const box = $("view-mode-seg");
    const t = tr().secrets;
    const show = view === "secrets" && allSecrets.length > 0;
    box.hidden = !show;
    if (!show) return;

    const specs = [
      ["workbench", "columns", t.modeWorkbench],
      ["panorama", "grid", t.modePanorama],
    ];
    if (!modeSegBuilt) {
      modeSegBuilt = true;
      for (const [id, ico] of specs) {
        const lbl = el("span");
        const btn = el("button", {
          type: "button",
          role: "radio",
          dataset: { mode: id },
          onClick: () => setSecretsLayout(id),
        }, svgIcon(ico, 13), lbl);
        box.append(btn);
        modeNodes.set(id, { btn, lbl });
      }
      modeIndicator = createSlidingIndicator(box, '[aria-checked="true"]', { className: "mode-indicator" });
    }
    for (const [id, , label] of specs) {
      const ref = modeNodes.get(id);
      if (!ref) continue;
      const on = secretsLayout === id;
      ref.btn.setAttribute("aria-checked", String(on));
      ref.btn.tabIndex = on ? 0 : -1;
      ref.lbl.textContent = label;
    }
    requestAnimationFrame(() => modeIndicator?.sync(animate));
  };

  // ---- Horizontal Floema Group Index Strip (All, ★ Pinned, Canonical Groups, Ungrouped) ----
  const getCanonicalGroupCounts = () => {
    const counts = new Map();
    let ungrouped = 0;
    for (const s of allSecrets) {
      const g = canonicalGroup(s.group);
      if (!g) ungrouped += 1;
      else counts.set(g, (counts.get(g) || 0) + 1);
    }
    return { counts, ungrouped };
  };

  const countPinnedVisibleInVault = () =>
    allSecrets.filter((s) => pinnedNames.has(s.name)).length;

  const selectGroupFilter = (next) => {
    groupFilter = groupFilter === next && next !== "" ? "" : next;
    renderGroupStrip();
    renderFilterPopover();
    renderSecretsList();
  };

  const renderGroupStrip = () => {
    const wrap = $("group-strip-wrap");
    const strip = $("group-strip");
    if (view !== "secrets" || allSecrets.length === 0) {
      wrap.hidden = true;
      strip.replaceChildren();
      return;
    }

    const t = tr().secrets;
    const { counts, ungrouped } = getCanonicalGroupCounts();
    const pinnedCount = countPinnedVisibleInVault();

    if (groupFilter && groupFilter !== "__pinned__" && groupFilter !== "__ungrouped__" && !counts.has(groupFilter)) {
      groupFilter = "";
    }
    if (groupFilter === "__ungrouped__" && ungrouped === 0) groupFilter = "";

    const pills = [];
    const makePill = (id, label, count, star = false) =>
      el("button", {
        type: "button",
        role: "tab",
        class: `grp-pill${groupFilter === id ? " is-active" : ""}`,
        "aria-selected": String(groupFilter === id),
        dataset: { groupFilter: id },
        onClick: () => selectGroupFilter(id),
      },
        star ? svgIcon("starFilled", 11, "grp-pill-star") : null,
        el("span", { text: label }),
        el("span", { class: "grp-pill-n", text: String(count) }),
      );

    pills.push(makePill("", t.groupAll, allSecrets.length));
    if (pinnedCount > 0 || groupFilter === "__pinned__") {
      pills.push(makePill("__pinned__", t.groupPinned, pinnedCount, true));
    }

    const sortedGroups = [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    for (const [grp, n] of sortedGroups) {
      pills.push(makePill(grp, grp, n));
    }
    if (ungrouped > 0 && sortedGroups.length > 0) {
      pills.push(makePill("__ungrouped__", t.groupUngrouped, ungrouped));
    }

    // Only show strip when there are groups or pins to slice by
    if (pills.length <= 1) {
      wrap.hidden = true;
      strip.replaceChildren();
      return;
    }

    strip.replaceChildren(...pills);
    wrap.hidden = false;
  };

  // ---- Responsive Split State Coordinator ----
  const syncWorkbenchSplit = () => {
    const wb = $("workbench");
    wb.dataset.view = view;
    wb.dataset.layout = view === "secrets" ? secretsLayout : "workbench";

    const hasSplitContent =
      (view === "secrets" && allSecrets.length > 0) ||
      (view === "activity" && allEvents.length > 0);
    wb.classList.toggle("has-split", hasSplitContent);

    const isDesktopSplit = desktopSplitMQ.matches && !(view === "secrets" && secretsLayout === "panorama");
    if (isDesktopSplit) {
      $("inspector-backdrop").hidden = true;
      $("inspector").hidden = !hasSplitContent;
    } else {
      const open = hasSplitContent && inspectorSheetOpen;
      $("inspector-backdrop").hidden = !open;
      $("inspector").hidden = !open;
    }
  };

  desktopSplitMQ.addEventListener("change", () => {
    inspectorSheetOpen = false;
    syncWorkbenchSplit();
    if (desktopSplitMQ.matches && !(view === "secrets" && secretsLayout === "panorama")) {
      if (view === "secrets") renderInspector();
      else if (view === "activity") renderActivityInspector();
    }
    syncNavIndicator(false);
  });

  window.addEventListener("resize", () => {
    closeFilterPopovers();
    closeCtxMenu();
    syncNavIndicator(false);
    modeIndicator?.sync(false);
  }, { passive: true });

  $("inspector-backdrop").addEventListener("click", closeInspectorSheet);

  // ---- Search, Filter Popover & Sort Popover ----
  const syncSearchClear = () => {
    $("search-clear").hidden = !$("search").value;
  };

  $("search-clear").addEventListener("click", () => {
    $("search").value = "";
    syncSearchClear();
    if (view === "secrets") renderSecretsList();
    else if (view === "activity") loadActivity(true);
    $("search").focus();
  });

  const hasActiveGrant = (s) => (Array.isArray(s.grants) && s.grants.length > 0) || Boolean(s.allowedUntil);

  const searchSecretsList = (list, query) => {
    const phrase = query.trim().toLowerCase();
    if (!phrase) return list;
    const text = (item) => `${item.name} ${item.name.replace(/_/g, " ")} ${item.purpose || ""} ${item.group || ""} ${item.client || ""}`.toLowerCase();
    const whole = list.filter((item) => text(item).includes(phrase));
    if (whole.length > 0) return whole;
    const words = [...new Set(phrase.split(/[\s,;，、]+/).filter((w) => w.length >= 2))];
    if (words.length < 2) return [];
    const scored = list.map((item) => ({ item, hits: words.filter((w) => text(item).includes(w)).length }));
    const every = scored.filter((e) => e.hits === words.length);
    if (every.length > 0) return every.map((e) => e.item);
    return scored.filter((e) => e.hits > 0).sort((a, b) => b.hits - a.hits).map((e) => e.item);
  };

  const countByFilter = (key) => {
    if (key === "all") return allSecrets.length;
    if (key === "ask") return allSecrets.filter((s) => s.confirm !== false).length;
    if (key === "auto") return allSecrets.filter((s) => s.confirm === false).length;
    if (key === "granted") return allSecrets.filter(hasActiveGrant).length;
    if (key === "expiring") return allSecrets.filter((s) => Boolean(s.expiresAt)).length;
    if (key === "duplicates") return allSecrets.filter((s) => Array.isArray(s.duplicateOf) && s.duplicateOf.length > 0).length;
    return 0;
  };

  const renderFilterPopover = () => {
    const box = $("filters");
    const t = tr().secrets;
    const keys = ["all", "ask", "auto", "granted", "expiring", "duplicates"];
    box.replaceChildren();
    for (const key of keys) {
      const cnt = countByFilter(key);
      const pressed = key === filterMode;
      box.append(
        el("button", {
          type: "button",
          class: "chip",
          role: "menuitemradio",
          dataset: { filter: key },
          "aria-pressed": String(pressed),
          "aria-checked": String(pressed),
          onClick: () => {
            filterMode = key;
            closeFilterPopovers();
            renderFilterPopover();
            renderSecretsList();
          },
        },
          el("span", { class: "chip-left" },
            el("span", { class: "chip-check" }, svgIcon("check", 12)),
            el("span", { text: t.filters[key] }),
          ),
          el("span", { class: "chip-n", text: String(cnt) }),
        ),
      );
    }

    const grpBox = $("popover-groups");
    const { counts, ungrouped } = getCanonicalGroupCounts();
    if (counts.size > 0) {
      const sorted = [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]));
      const grpItems = [
        el("div", { class: "popover-label", text: tr().sidebarGroups }),
        el("button", {
          type: "button",
          class: "chip",
          role: "menuitemradio",
          "aria-pressed": String(groupFilter === ""),
          "aria-checked": String(groupFilter === ""),
          onClick: () => {
            groupFilter = "";
            closeFilterPopovers();
            renderGroupStrip();
            renderFilterPopover();
            renderSecretsList();
          },
        },
          el("span", { class: "chip-left" },
            el("span", { class: "chip-check" }, svgIcon("check", 12)),
            el("span", { text: t.allGroups }),
          ),
          el("span", { class: "chip-n", text: String(allSecrets.length) }),
        ),
        ...sorted.map(([grp, n]) =>
          el("button", {
            type: "button",
            class: "chip",
            role: "menuitemradio",
            "aria-pressed": String(groupFilter === grp),
            "aria-checked": String(groupFilter === grp),
            onClick: () => {
              groupFilter = groupFilter === grp ? "" : grp;
              closeFilterPopovers();
              renderGroupStrip();
              renderFilterPopover();
              renderSecretsList();
            },
          },
            el("span", { class: "chip-left" },
              el("span", { class: "chip-check" }, svgIcon("check", 12)),
              el("span", { text: grp }),
            ),
            el("span", { class: "chip-n", text: String(n) }),
          ),
        ),
      ];
      if (ungrouped > 0) {
        grpItems.push(
          el("button", {
            type: "button",
            class: "chip",
            role: "menuitemradio",
            "aria-pressed": String(groupFilter === "__ungrouped__"),
            "aria-checked": String(groupFilter === "__ungrouped__"),
            onClick: () => {
              groupFilter = groupFilter === "__ungrouped__" ? "" : "__ungrouped__";
              closeFilterPopovers();
              renderGroupStrip();
              renderFilterPopover();
              renderSecretsList();
            },
          },
            el("span", { class: "chip-left" },
              el("span", { class: "chip-check" }, svgIcon("check", 12)),
              el("span", { text: t.groupUngrouped }),
            ),
            el("span", { class: "chip-n", text: String(ungrouped) }),
          ),
        );
      }
      grpBox.replaceChildren(...grpItems);
      grpBox.hidden = false;
    } else {
      grpBox.hidden = true;
      grpBox.replaceChildren();
    }

    const filterBtn = $("filter-btn");
    const active = filterMode !== "all" || Boolean(groupFilter);
    filterBtn.classList.toggle("has-active", active);
    filterBtn.title = t.filterLabel;
    filterBtn.setAttribute("aria-label", t.filterLabel);
    const filterChildren = [svgIcon("filter", 14)];
    if (active) filterChildren.push(el("span", { class: "ctrl-dot", "aria-hidden": "true" }));
    filterBtn.replaceChildren(...filterChildren);
  };

  const renderSortPopover = () => {
    const t = tr().secrets;
    const pop = $("sort-popover");
    pop.replaceChildren(
      ...SORT_MODES.map((mode) =>
        el("button", {
          type: "button",
          class: "sort-opt",
          role: "menuitemradio",
          dataset: { sort: mode },
          "aria-checked": String(sortMode === mode),
          onClick: () => {
            sortMode = mode;
            sortActive = true;
            closeFilterPopovers();
            renderSortPopover();
            renderSecretsList();
          },
        },
          el("span", { class: "chip-left" },
            el("span", { class: "chip-check" }, svgIcon("check", 12)),
            el("span", { text: t.sorts[mode] }),
          ),
        ),
      ),
    );

    const sortBtn = $("sort-btn");
    sortBtn.classList.toggle("has-active", sortActive && sortMode !== "az");
    sortBtn.title = `${t.sortLabel}: ${t.sorts[sortMode]}`;
    sortBtn.setAttribute("aria-label", `${t.sortLabel}: ${t.sorts[sortMode]}`);
    sortBtn.replaceChildren(svgIcon("sort", 14));
  };

  const positionPopover = (popover, anchorBtn) => {
    popover.style.left = "0px";
    popover.style.top = "0px";
    const anchorRect = anchorBtn.getBoundingClientRect();
    const popW = popover.offsetWidth || popover.getBoundingClientRect().width;
    const popH = popover.offsetHeight || popover.getBoundingClientRect().height;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 8;
    const gap = 6;

    const preferredLeft = anchorRect.right - popW;
    const maxLeft = Math.max(margin, vw - popW - margin);
    const left = Math.max(margin, Math.min(preferredLeft, maxLeft));

    let top = anchorRect.bottom + gap;
    let originY = "top";
    if (top + popH > vh - margin && anchorRect.top - gap - popH >= 52) {
      top = anchorRect.top - gap - popH;
      originY = "bottom";
    } else {
      const maxTop = Math.max(52, vh - popH - margin);
      top = Math.max(52, Math.min(top, maxTop));
    }

    const originX = left + popW >= anchorRect.right - 4 ? "right" : "left";
    popover.style.left = `${Math.round(left)}px`;
    popover.style.top = `${Math.round(top)}px`;
    popover.style.transformOrigin = `${originY} ${originX}`;
  };

  $("filter-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    const opening = $("filter-popover").hidden;
    closeCtxMenu();
    closeFilterPopovers();
    if (opening) {
      renderFilterPopover();
      const pop = $("filter-popover");
      pop.hidden = false;
      positionPopover(pop, $("filter-btn"));
      $("filter-btn").setAttribute("aria-expanded", "true");
    }
  });

  $("sort-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    const opening = $("sort-popover").hidden;
    closeCtxMenu();
    closeFilterPopovers();
    if (opening) {
      renderSortPopover();
      const pop = $("sort-popover");
      pop.hidden = false;
      positionPopover(pop, $("sort-btn"));
      $("sort-btn").setAttribute("aria-expanded", "true");
    }
  });

  document.addEventListener("click", (e) => {
    if (!$("filter-popover").hidden && !e.target.closest("#filter-popover, #filter-btn")) {
      $("filter-popover").hidden = true;
      $("filter-btn").setAttribute("aria-expanded", "false");
    }
    if (!$("sort-popover").hidden && !e.target.closest("#sort-popover, #sort-btn")) {
      $("sort-popover").hidden = true;
      $("sort-btn").setAttribute("aria-expanded", "false");
    }
  });
  $("scroll").addEventListener("scroll", closeFilterPopovers, { passive: true });

  // ---- Batch Select Mode (IMMEDIATELY shows #batch-bar even at 0 selected!) ----
  const resetBatchConfirm = () => {
    clearTimeout(batchConfirmTimer);
    clearTimeout(batchArmTimer);
    batchConfirming = false;
  };

  const exitSelectMode = (rerender = true) => {
    if (!selectMode && selectedNames.size === 0) return;
    selectMode = false;
    selectedNames.clear();
    lastSelectedIndex = -1;
    batchGroupOpen = false;
    batchGroupDraft = "";
    resetBatchConfirm();
    if (rerender && view === "secrets") renderSecretsList();
  };

  $("select-mode-btn").addEventListener("click", () => {
    if (selectMode) {
      exitSelectMode(true);
    } else {
      if (secretsLayout === "panorama") secretsLayout = "workbench";
      selectMode = true;
      selectedNames.clear();
      lastSelectedIndex = -1;
      batchGroupOpen = false;
      batchGroupDraft = "";
      resetBatchConfirm();
      renderViewModeSeg();
      renderSecretsList();
    }
  });

  const runRevokeAll = async () => {
    if (!canRevokeAll) return;
    const btn = $("revoke-all-btn");
    btn.disabled = true;
    prepHello();
    try {
      const res = await hk.call("revoke", { all: true });
      showToast(tr().secrets.revokedAll(res?.count ?? 0), "ok");
      await loadSecretsAndStatus();
    } catch (err) {
      showToast(err?.message || tr().actionFailed, "err");
    } finally {
      btn.disabled = false;
    }
  };
  $("revoke-all-btn").addEventListener("click", runRevokeAll);

  const runBatchUpdate = async (patch) => {
    if (!canBatchUpdate || selectedNames.size === 0) return;
    const names = [...selectedNames];
    prepHello();
    try {
      const res = await hk.call("batch-update", { names, ...patch });
      const updatedCount = Array.isArray(res?.updated)
        ? res.updated.length
        : (typeof res?.count === "number" ? res.count : names.length);
      batchGroupOpen = false;
      batchGroupDraft = "";
      showToast(tr().secrets.batchUpdated(updatedCount), "ok");
      await loadSecretsAndStatus();
    } catch (err) {
      showToast(err?.message || tr().actionFailed, "err");
    }
  };

  const renderBatchBar = (visibleSecrets) => {
    const bar = $("batch-bar");
    if (!selectMode || view !== "secrets") {
      bar.hidden = true;
      bar.replaceChildren();
      return;
    }
    const t = tr().secrets;
    const count = selectedNames.size;
    const hasAny = count > 0;
    const visibleSet = new Set(visibleSecrets.map((s) => s.name));
    let hiddenCount = 0;
    for (const n of selectedNames) {
      if (!visibleSet.has(n)) hiddenCount += 1;
    }

    const delBtn = el("button", {
      type: "button",
      disabled: !hasAny,
      class: batchConfirming ? "btn compact danger batch-del-btn" : "btn compact ghost-danger batch-del-btn",
      text: batchConfirming ? t.confirmDeleteSelected(count) : t.deleteSelected(count),
      onClick: async () => {
        if (!hasAny) return;
        if (!batchConfirming) {
          batchConfirming = true;
          renderBatchBar(visibleSecrets);
          const confirmEl = $("batch-bar").querySelector(".batch-del-btn");
          if (confirmEl) {
            confirmEl.disabled = true;
            batchArmTimer = setTimeout(() => { confirmEl.disabled = false; }, 350);
          }
          batchConfirmTimer = setTimeout(() => {
            batchConfirming = false;
            renderBatchBar(visibleSecrets);
          }, 4500);
          return;
        }
        resetBatchConfirm();
        delBtn.disabled = true;
        try {
          const names = [...selectedNames];
          const res = await hk.call("remove", { names });
          const removed = Array.isArray(res?.deleted) ? res.deleted.length : names.length;
          exitSelectMode(false);
          showToast(t.deletedMany(removed), "ok");
          await loadSecretsAndStatus();
        } catch (err) {
          delBtn.disabled = false;
          showToast(err?.message || tr().actionFailed, "err");
        }
      },
    });

    const meta = el("span", { class: "batch-meta" },
      el("span", { class: "batch-count", text: t.selectedCount(count) }),
      hiddenCount > 0 ? el("span", { class: "batch-hidden-note", text: t.hiddenSelected(hiddenCount) }) : null,
    );

    const kids = [
      // First prominent action: Select all visible (N) so guarding 91 unguarded items takes 2 clicks!
      el("button", {
        type: "button",
        class: "btn compact cta",
        disabled: visibleSecrets.length === 0,
        text: t.selectAllFiltered(visibleSecrets.length),
        onClick: () => {
          for (const s of visibleSecrets) selectedNames.add(s.name);
          resetBatchConfirm();
          renderSecretsList();
        },
      }),
      meta,
      hasAny ? el("button", {
        type: "button",
        class: "btn compact ghost-btn",
        text: t.clearSelection,
        onClick: () => {
          selectedNames.clear();
          lastSelectedIndex = -1;
          batchGroupOpen = false;
          resetBatchConfirm();
          renderSecretsList();
        },
      }) : null,
    ];

    if (canBatchUpdate) {
      kids.push(
        el("button", {
          type: "button",
          class: "btn compact ghost-btn",
          disabled: !hasAny,
          text: t.batchConfirmOn,
          onClick: () => runBatchUpdate({ confirm: true }),
        }),
        el("button", {
          type: "button",
          class: "btn compact ghost-btn",
          disabled: !hasAny,
          text: t.batchConfirmOff,
          onClick: () => runBatchUpdate({ confirm: false }),
        }),
        el("button", {
          type: "button",
          class: `btn compact ghost-btn${batchGroupOpen ? " active-toggle" : ""}`,
          disabled: !hasAny,
          onClick: () => {
            batchGroupOpen = !batchGroupOpen;
            refreshGroupDatalist();
            renderBatchBar(visibleSecrets);
            if (batchGroupOpen) bar.querySelector(".batch-group-input")?.focus();
          },
        }, svgIcon("tag", 13), document.createTextNode(t.batchSetGroup)),
      );
    }

    kids.push(delBtn);

    if (canBatchUpdate && batchGroupOpen && hasAny) {
      const grpInput = el("input", {
        type: "text",
        class: "batch-group-input",
        list: "group-list",
        value: batchGroupDraft,
        placeholder: t.batchGroupPlaceholder,
        onInput: (e) => { batchGroupDraft = e.target.value; },
        onKeydown: (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            runBatchUpdate({ group: batchGroupDraft.trim() });
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            batchGroupOpen = false;
            renderBatchBar(visibleSecrets);
          }
        },
      });
      kids.push(
        el("div", { class: "batch-group-popover" },
          grpInput,
          el("button", {
            type: "button",
            class: "btn compact cta",
            text: t.batchGroupApply,
            onClick: () => runBatchUpdate({ group: batchGroupDraft.trim() }),
          }),
          el("button", {
            type: "button",
            class: "btn compact ghost-btn",
            text: t.batchGroupClear,
            onClick: () => runBatchUpdate({ group: "" }),
          }),
        ),
      );
    }

    bar.replaceChildren(...kids.filter(Boolean));
    bar.hidden = false;
  };

  const applySelectionToggle = (visibleSecrets, rowIndex, nextChecked, shiftKey) => {
    if (shiftKey && lastSelectedIndex >= 0 && lastSelectedIndex < visibleSecrets.length) {
      const start = Math.min(lastSelectedIndex, rowIndex);
      const end = Math.max(lastSelectedIndex, rowIndex);
      for (let i = start; i <= end; i++) {
        const nm = visibleSecrets[i]?.name;
        if (!nm) continue;
        if (nextChecked) selectedNames.add(nm);
        else selectedNames.delete(nm);
      }
      lastSelectedIndex = rowIndex;
      resetBatchConfirm();
      renderSecretsList();
      return;
    }
    const nm = visibleSecrets[rowIndex]?.name;
    if (!nm) return;
    if (nextChecked) selectedNames.add(nm);
    else selectedNames.delete(nm);
    lastSelectedIndex = rowIndex;
    resetBatchConfirm();
    const rows = $("list").querySelectorAll(".item");
    const targetRow = rows[rowIndex];
    if (targetRow) {
      targetRow.classList.toggle("selected", nextChecked);
      const cb = targetRow.querySelector(".row-check");
      if (cb) cb.checked = nextChecked;
    }
    renderBatchBar(visibleSecrets);
  };

  // ---- Selection & Atelier Gallery Detail Inspector ----
  const selectActiveSecret = (secretName, { scrollRow = false, openSheet = false } = {}) => {
    const changed = selectedSecretName !== secretName;
    if (changed) {
      if (activePlain?.source === "inspector") hideActivePlain();
      inlineRotateActive = false;
    }
    selectedSecretName = secretName;
    for (const row of $("list").querySelectorAll(".item")) {
      const on = row.dataset.secretName === secretName;
      row.classList.toggle("active-item", on);
      if (on && scrollRow) row.scrollIntoView({ block: "nearest" });
    }
    for (const card of $("panorama-grid").querySelectorAll(".pano-card")) {
      card.classList.toggle("active-card", card.dataset.secretName === secretName);
    }
    if ((!desktopSplitMQ.matches || secretsLayout === "panorama") && openSheet) {
      inspectorSheetOpen = true;
    }
    if (changed || ((!desktopSplitMQ.matches || secretsLayout === "panorama") && openSheet)) {
      renderInspector();
    }
  };

  const jumpToActivityForSecret = async (secretName) => {
    if (!canActivity) return;
    activitySecretFilter = secretName;
    activityCat = "all";
    activityOnlyBad = false;
    activityClientFilter = "";
    $("activity-bad-switch").setAttribute("aria-checked", "false");
    renderActivityFilterChips();
    inspectorSheetOpen = false;
    if (view !== "activity") {
      await switchView("activity");
    } else {
      await loadActivity(true);
    }
  };

  const buildRefExpression = (langId, name) => {
    if (langId === "sh") return `$${name}`;
    if (langId === "js") return `process.env.${name}`;
    if (langId === "py") return `os.environ["${name}"]`;
    return `$env:${name}`;
  };

  // 45°-chamfered inner bronze corner brackets SVG (ERA Residence signature plate motif)
  const buildChamberBrackets = () => {
    const corners = ["tl", "tr", "bl", "br"].map((pos) => {
      const svg = svgNode("svg", { class: `chamber-corner ${pos}`, viewBox: "0 0 14 14", width: "12", height: "12", fill: "none", "aria-hidden": "true" });
      svg.append(svgNode("path", { d: "M1 13V5L5 1H13", stroke: "currentColor", "stroke-width": "1.35", "stroke-linecap": "square" }));
      return svg;
    });
    return el("div", { class: "chamber-brackets", "aria-hidden": "true" }, ...corners);
  };

  // ---- Atelier Gallery Two-Column Instrument Inspector + Recessed Obsidian Optical Shutter Chamber ----
  const renderInspector = (visibleSecretsOverride = null) => {
    const pane = $("inspector");
    syncWorkbenchSplit();
    if (view !== "secrets" || allSecrets.length === 0) {
      pane.replaceChildren();
      lastRenderedInspectorKey = "";
      return;
    }

    const t = tr().inspector;
    const ts = tr().secrets;
    const visible = visibleSecretsOverride ?? getFilteredSecrets();
    const secret = visible.find((s) => s.name === selectedSecretName) || (visible.length ? visible[0] : null);

    if (!secret) {
      if (activePlain?.source === "inspector") hideActivePlain();
      lastRenderedInspectorKey = "";
      pane.replaceChildren(
        el("div", { class: "insp-empty" },
          el("div", { class: "insp-empty-ico" }, svgIcon("key", 18)),
          el("h3", { text: t.emptyTitle }),
          el("p", { text: t.emptyDesc }),
        ),
      );
      return;
    }

    selectedSecretName = secret.name;
    const animateSwitch = Boolean(lastRenderedInspectorKey && lastRenderedInspectorKey !== `secret:${secret.name}`);
    lastRenderedInspectorKey = `secret:${secret.name}`;

    const guarded = secret.confirm !== false;
    const pinned = pinnedNames.has(secret.name);
    const grants = Array.isArray(secret.grants) ? secret.grants : [];
    const dupes = Array.isArray(secret.duplicateOf) ? secret.duplicateOf : [];
    const canonGrp = canonicalGroup(secret.group);

    // 1. Top Utility Hairline Strip
    const policyTextNode = el("span", { class: "insp-policy-text" },
      svgIcon(guarded ? "shield" : "unlock", 12),
      el("span", { text: guarded ? t.policyAsk : t.policyAuto }),
    );

    const topLeft = el("div", { class: "insp-topbar-left" },
      el("button", {
        type: "button",
        class: "insp-back-btn",
        onClick: closeInspectorSheet,
      }, svgIcon("arrowLeft", 14), document.createTextNode(t.back)),
    );
    if (canonGrp) {
      topLeft.append(
        el("button", {
          type: "button",
          class: "insp-group-btn",
          title: secret.group,
          onClick: () => {
            selectGroupFilter(canonGrp);
          },
        },
          el("span", { class: "insp-hash", "aria-hidden": "true", text: "#" }),
          el("span", { class: "insp-group-name", text: canonGrp }),
        ),
        el("span", { class: "insp-crumb-sep", "aria-hidden": "true", text: "·" }),
      );
    }
    topLeft.append(policyTextNode);

    const topRight = el("div", { class: "insp-topbar-right" });
    topRight.append(
      el("button", {
        type: "button",
        class: `insp-action-btn insp-pin-btn${pinned ? " is-pinned" : ""}`,
        title: pinned ? ts.unpinTip : ts.pinTip,
        "aria-label": pinned ? ts.unpinTip : ts.pinTip,
        "aria-pressed": String(pinned),
        onClick: () => togglePinSecret(secret.name),
      }, svgIcon(pinned ? "starFilled" : "star", 13)),
    );
    if (canSave) {
      topRight.append(
        el("button", {
          type: "button",
          class: "insp-action-btn insp-edit-btn",
          onClick: () => openEditor(secret),
        }, svgIcon("edit", 13), document.createTextNode(t.editShort)),
      );
    }
    if (canActivity) {
      topRight.append(
        el("button", {
          type: "button",
          class: "insp-action-btn insp-activity-btn",
          onClick: () => jumpToActivityForSecret(secret.name),
        }, svgIcon("activity", 13), document.createTextNode(t.activityShort)),
      );
    }

    let delArmed = false;
    let delArmTimer = null;
    let delResetTimer = null;
    const delBtn = el("button", {
      type: "button",
      class: "insp-action-btn insp-delete-btn",
      onClick: async () => {
        if (!delArmed) {
          delArmed = true;
          delBtn.classList.add("confirm-delete");
          delBtn.replaceChildren(document.createTextNode(ts.sure));
          delBtn.disabled = true;
          delArmTimer = setTimeout(() => { delBtn.disabled = false; }, 350);
          delResetTimer = setTimeout(() => {
            delArmed = false;
            if (delBtn.isConnected) {
              delBtn.classList.remove("confirm-delete");
              delBtn.replaceChildren(svgIcon("trash", 13), document.createTextNode(t.deleteShort));
              delBtn.disabled = false;
            }
          }, 3600);
          return;
        }
        clearTimeout(delArmTimer);
        clearTimeout(delResetTimer);
        hideActivePlain();
        delBtn.disabled = true;
        try {
          await hk.call("remove", { name: secret.name });
          selectedNames.delete(secret.name);
          pinnedNames.delete(secret.name);
          if (selectedSecretName === secret.name) selectedSecretName = null;
          inspectorSheetOpen = false;
          await loadSecretsAndStatus();
        } catch (err) {
          delArmed = false;
          delBtn.classList.remove("confirm-delete");
          delBtn.replaceChildren(svgIcon("trash", 13), document.createTextNode(t.deleteShort));
          delBtn.disabled = false;
          showToast(err?.message || tr().actionFailed, "err");
        }
      },
    }, svgIcon("trash", 13), document.createTextNode(t.deleteShort));
    topRight.append(delBtn);

    const topbar = el("div", { class: "insp-topbar" },
      el("div", { class: "insp-topbar-inner" }, topLeft, topRight),
    );

    // 2. Editorial Secret Masthead
    let nameCopyTimer = null;
    const nameCopyBtn = el("button", {
      type: "button",
      class: "kp-name-copy-btn",
      title: t.copyNameTip,
      "aria-label": t.copyNameTip,
      onClick: async () => {
        if (await copyPlainText(secret.name)) {
          nameCopyBtn.classList.add("copied");
          showToast(ts.copiedNameToast(secret.name), "ok");
          clearTimeout(nameCopyTimer);
          nameCopyTimer = setTimeout(() => {
            if (nameCopyBtn.isConnected) nameCopyBtn.classList.remove("copied");
          }, 1400);
        }
      },
    }, copySwapIcons(14));

    const mastheadKids = [
      el("div", { class: "insp-masthead-top" },
        el("div", { class: "kp-name-row" },
          el("span", { class: "insp-monogram", "aria-hidden": "true", text: serviceMonogram(secret.name) }),
          el("span", { class: "kp-name-text", text: secret.name }),
          nameCopyBtn,
        ),
        el("span", { class: "insp-spec-tag mono", text: t.cardSpec }),
      ),
      el("p", {
        class: `kp-purpose${secret.purpose ? "" : " muted-empty"}`,
        text: secret.purpose || t.noPurpose,
      }),
    ];

    if (dupes.length > 0) {
      mastheadKids.push(
        el("button", {
          type: "button",
          class: "dupe-badge",
          onClick: () => openDupeModal(secret.name),
        }, el("span", { class: "dupe-dot", "aria-hidden": "true" }), document.createTextNode(ts.duplicateNotice(dupes))),
      );
    }

    const masthead = el("div", { class: "insp-hero insp-masthead" }, ...mastheadKids);

    // 3. THE SIGNATURE SHOWPIECE: ERA 45°-Chamfered Recessed Obsidian Optical Shutter Chamber
    const chamberStatusText = el("span", { text: t.chamberSealed });
    const chamberHeader = el("div", { class: "chamber-header" },
      el("span", { class: "chamber-plate-label", text: t.chamberPlate }),
      el("span", { class: "chamber-status-pill" },
        el("span", { class: "chamber-led", "aria-hidden": "true" }),
        chamberStatusText,
      ),
    );
    const shutterInner = el("div", { class: "shutter-inner" });
    const vernierNeedle = el("div", { class: "vernier-needle" });
    const vernierScale = el("div", { class: "vernier-scale", hidden: true },
      el("div", { class: "vernier-track" }, vernierNeedle),
      el("div", { class: "vernier-ticks", "aria-hidden": "true" },
        ...["30", "25", "20", "15", "10", "5", "0"].map((n) => el("span", { text: n })),
      ),
    );
    const well = el("div", { class: "insp-well" },
      buildChamberBrackets(),
      chamberHeader,
      shutterInner,
      vernierScale,
    );

    let inspHideTimer = null;
    let inspTickTimer = null;
    let inspRevealed = false;

    const makeChamberCopyBtn = (primary = true) => {
      let timer = null;
      const labelSpan = el("span", { text: t.copyPrimary });
      const btn = el("button", {
        type: "button",
        class: `chamber-btn ${primary ? "chamber-cta" : ""} insp-copy-btn`,
        onClick: async () => {
          try {
            await copySecretByName(secret.name);
            btn.classList.add("copied");
            labelSpan.textContent = tr().secrets.copied;
            clearTimeout(timer);
            timer = setTimeout(() => {
              if (!btn.isConnected) return;
              btn.classList.remove("copied");
              labelSpan.textContent = tr().inspector.copyPrimary;
            }, 1500);
          } catch (err) {
            showToast(err?.message || tr().actionFailed, "err");
          }
        },
      }, copySwapIcons(13), labelSpan);
      return btn;
    };

    const renderRotateChamber = () => {
      inlineRotateActive = true;
      chamberStatusText.textContent = t.chamberRotate;
      vernierScale.hidden = true;
      let peekShown = false;
      const rotInput = el("input", {
        type: "password",
        class: "rotate-input",
        autocomplete: "new-password",
        spellcheck: false,
        placeholder: t.rotatePlaceholder,
      });
      const errP = el("p", { class: "rotate-err", role: "alert" });

      const peekBtn = el("button", {
        type: "button",
        class: "rotate-icon-btn",
        title: ts.show,
        "aria-label": ts.show,
        onClick: () => {
          peekShown = !peekShown;
          rotInput.type = peekShown ? "text" : "password";
          peekBtn.replaceChildren(svgIcon(peekShown ? "eyeOff" : "eye", 14));
          rotInput.focus();
        },
      }, svgIcon("eye", 14));

      const genBtn = el("button", {
        type: "button",
        class: "rotate-icon-btn",
        title: t.rotateGen,
        "aria-label": t.rotateGen,
        onClick: () => {
          rotInput.value = generateSecretValue("base64url");
          errP.textContent = "";
          rotInput.focus();
        },
      }, svgIcon("spark", 14));

      const saveBtn = el("button", {
        type: "button",
        class: "chamber-btn chamber-cta",
        text: t.rotateSave,
        onClick: async () => {
          const val = rotInput.value;
          if (!val.trim()) {
            errP.textContent = t.rotateEmpty;
            rotInput.focus();
            return;
          }
          saveBtn.disabled = true;
          errP.textContent = "";
          prepHello();
          try {
            await hk.call("save", {
              name: secret.name,
              value: val,
              purpose: secret.purpose ?? "",
              confirm: secret.confirm !== false,
            });
            rotInput.value = "";
            inlineRotateActive = false;
            showToast(ts.rotated(secret.name), "ok");
            await loadSecretsAndStatus();
          } catch (err) {
            errP.textContent = err?.message || tr().actionFailed;
            saveBtn.disabled = false;
          }
        },
      });

      const cancelBtn = el("button", {
        type: "button",
        class: "chamber-btn",
        text: t.rotateCancel,
        onClick: () => {
          rotInput.value = "";
          inlineRotateActive = false;
          renderWellRest();
        },
      });

      rotInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          saveBtn.click();
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          cancelBtn.click();
        }
      });

      shutterInner.replaceChildren(
        el("div", { class: "rotate-panel" },
          el("div", { class: "rotate-input-row" }, rotInput, genBtn, peekBtn),
          errP,
          el("div", { class: "rotate-foot" },
            el("span", { style: "font-size:11.5px;color:var(--chamber-muted)", text: t.rotateTitle }),
            el("div", { class: "insp-well-actions" }, cancelBtn, saveBtn),
          ),
        ),
      );
      rotInput.focus();
    };

    const triggerReveal = async () => {
      if (inspRevealed) return hideActivePlain();
      hideActivePlain();
      inlineRotateActive = false;
      const myEpoch = revealEpoch;
      prepHello();
      try {
        const { value } = await hk.call("reveal", { name: secret.name });
        if (myEpoch !== revealEpoch || !well.isConnected || document.hidden) return;
        refreshStatus().catch(() => {});
        inspRevealed = true;
        well.classList.add("is-revealed");
        well.classList.remove("is-urgent");
        chamberStatusText.textContent = t.chamberLive;
        vernierScale.hidden = false;
        vernierNeedle.classList.remove("draining");

        let left = 30;
        const secText = el("span", { class: "insp-chrono-sec", text: `${left}s` });
        const liveTag = el("span", { class: "plain-live-tag", text: tr().inspector.plainLive });
        const chrono = el("div", { class: "insp-chrono" }, secText, liveTag);

        const hideBtn = el("button", {
          type: "button",
          class: "chamber-btn insp-reveal-btn",
          "aria-pressed": "true",
          onClick: hideActivePlain,
        }, svgIcon("eyeOff", 13), document.createTextNode(tr().inspector.hideBtn));

        const head = el("div", { class: "insp-plain-head" },
          chrono,
          el("div", { class: "insp-plain-actions" }, makeChamberCopyBtn(true), hideBtn),
        );

        const plainVal = el("div", { class: "insp-plain-val" });
        renderSyntaxPlaintext(plainVal, value);
        if (prefersReducedMotion()) plainVal.classList.add("revealed");

        shutterInner.replaceChildren(head, el("div", { class: "plain-stage" }, plainVal));

        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            if (!well.isConnected || myEpoch !== revealEpoch) return;
            plainVal.classList.add("revealed");
            vernierNeedle.classList.add("draining");
          });
        });

        activePlain = { source: "inspector", name: secret.name, hide: hideInspPlain };
        syncVaultMood();
        inspTickTimer = setInterval(() => {
          if (!well.isConnected || myEpoch !== revealEpoch) {
            hideInspPlain();
            return;
          }
          left -= 1;
          if (left <= 0) {
            hideActivePlain();
          } else {
            secText.textContent = `${left}s`;
            if (left <= 5) {
              chrono.classList.add("reveal-urgent");
              well.classList.add("is-urgent");
            }
          }
        }, 1000);
        inspHideTimer = setTimeout(hideActivePlain, 30_000);
      } catch (err) {
        if (myEpoch === revealEpoch) showToast(err?.message || tr().actionFailed, "err");
      }
    };

    const renderWellRest = () => {
      chamberStatusText.textContent = t.chamberSealed;
      vernierScale.hidden = true;
      vernierNeedle.classList.remove("draining");

      const revealBtn = el("button", {
        type: "button",
        class: "chamber-btn insp-reveal-btn",
        "aria-pressed": "false",
        onClick: triggerReveal,
      }, svgIcon("eye", 13), document.createTextNode(tr().inspector.revealBtn));

      const actions = [revealBtn, makeChamberCopyBtn(true)];
      if (canSave) {
        actions.push(
          el("button", {
            type: "button",
            class: "chamber-btn chamber-bronze insp-rotate-btn",
            onClick: renderRotateChamber,
          }, svgIcon("refresh", 12), document.createTextNode(t.chamberRotate)),
        );
      }

      // Precision laser-etched dot-matrix redaction tape
      const tape = el("div", { class: "cipher-tape", "aria-hidden": "true" },
        el("span", { class: "cipher-group" }, ...[0, 1, 2, 3].map(() => el("span", { class: "cipher-pip" }))),
        el("span", { class: "cipher-tick" }),
        el("span", { class: "cipher-group" }, ...[0, 1, 2, 3].map(() => el("span", { class: "cipher-pip" }))),
        el("span", { class: "cipher-tick" }),
        el("span", { class: "cipher-group" }, ...[0, 1, 2, 3].map(() => el("span", { class: "cipher-pip" }))),
      );

      shutterInner.replaceChildren(
        el("div", { class: "insp-well-rest" },
          tape,
          el("div", { class: "insp-well-actions" }, ...actions),
        ),
      );
    };

    const hideInspPlain = () => {
      clearTimeout(inspHideTimer);
      clearInterval(inspTickTimer);
      inspHideTimer = null;
      inspTickTimer = null;
      inspRevealed = false;
      well.classList.remove("is-revealed", "is-urgent");
      vernierNeedle.classList.remove("draining");
      if (well.isConnected) renderWellRest();
      if (activePlain?.source === "inspector" && activePlain.name === secret.name) activePlain = null;
      syncVaultMood();
    };

    if (inlineRotateActive && canSave) renderRotateChamber();
    else renderWellRest();

    // 4. Quick Invocation Strip (PS | sh | js | py)
    const refLangOpts = [["ps", "PS"], ["sh", "sh"], ["js", "js"], ["py", "py"]];
    const refCode = el("code", { class: "snippet-code" });
    renderRefCode(refCode, selectedRefLang, secret.name);
    let refCopyTimer = null;
    const refCopyLabel = el("span", { text: t.copySnippet });
    const refCopyBtn = el("button", {
      type: "button",
      class: "snippet-copy-btn",
      onClick: async () => {
        const expr = buildRefExpression(selectedRefLang, secret.name);
        if (await copyPlainText(expr)) {
          refCopyBtn.classList.add("copied");
          refCopyLabel.textContent = tr().secrets.copied;
          showToast(ts.copiedSnippetToast(expr), "ok");
          clearTimeout(refCopyTimer);
          refCopyTimer = setTimeout(() => {
            if (!refCopyBtn.isConnected) return;
            refCopyBtn.classList.remove("copied");
            refCopyLabel.textContent = tr().inspector.copySnippet;
          }, 1400);
        }
      },
    }, copySwapIcons(13), refCopyLabel);

    const refTabs = el("div", { class: "snippet-tabs", role: "radiogroup", "aria-label": t.snippetsTitle });
    const selectRefTab = (langId, shouldFocus = false) => {
      selectedRefLang = langId;
      for (const tabBtn of refTabs.querySelectorAll(".snippet-tab")) {
        const on = tabBtn.dataset.lang === langId;
        tabBtn.setAttribute("aria-checked", String(on));
        tabBtn.tabIndex = on ? 0 : -1;
        if (on && shouldFocus) tabBtn.focus();
      }
      renderRefCode(refCode, langId, secret.name);
    };
    for (const [id, label] of refLangOpts) {
      const active = selectedRefLang === id;
      refTabs.append(
        el("button", {
          type: "button",
          class: "snippet-tab",
          role: "radio",
          dataset: { lang: id, value: id },
          "aria-checked": String(active),
          tabIndex: active ? 0 : -1,
          text: label,
          onClick: () => selectRefTab(id, false),
        }),
      );
    }
    refTabs.addEventListener("keydown", (e) => {
      const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
      const ids = refLangOpts.map(([id]) => id);
      if (step) {
        e.preventDefault();
        selectRefTab(ids[(ids.indexOf(selectedRefLang) + step + ids.length) % ids.length], true);
      } else if (e.key === "Home") {
        e.preventDefault();
        selectRefTab(ids[0], true);
      } else if (e.key === "End") {
        e.preventDefault();
        selectRefTab(ids[ids.length - 1], true);
      }
    });

    const refSection = el("div", { class: "insp-section insp-ref-section" },
      el("div", { class: "insp-sec-head" },
        el("span", { class: "insp-section-title", text: t.snippetsTitle }),
        refTabs,
      ),
      el("div", { class: "snippet-bar" }, refCode, refCopyBtn),
    );

    // 5. Inline Per-Secret Recent Activity (Top 5 Calls for THIS Secret)
    const mainColKids = [masthead, well, refSection];
    if (canActivity) {
      const recentBox = el("div", { class: "recent-list" },
        el("div", { class: "recent-empty", text: t.recentLoading }),
      );
      const recentSec = el("div", { class: "insp-section insp-recent-section" },
        el("div", { class: "insp-sec-head" },
          el("span", { class: "insp-section-title", text: t.recentTitle }),
          el("button", {
            type: "button",
            class: "btn-link",
            text: t.recentViewAll,
            onClick: () => jumpToActivityForSecret(secret.name),
          }),
        ),
        recentBox,
      );
      mainColKids.push(recentSec);

      const myActEpoch = ++secretActivityEpoch;
      hk.call("activity", { name: secret.name, limit: 5 })
        .then((res) => {
          if (myActEpoch !== secretActivityEpoch || !recentBox.isConnected) return;
          const rawList = Array.isArray(res) ? res : [];
          // Defensively filter client-side too in case a minimal mock ignores `{ name }`
          const matching = rawList
            .filter((ev) => !Array.isArray(ev.secrets) || ev.secrets.length === 0 || ev.secrets.includes(secret.name))
            .slice(0, 5);
          if (matching.length === 0) {
            recentBox.replaceChildren(el("div", { class: "recent-empty", text: tr().inspector.recentEmpty }));
            return;
          }
          const ta = tr().activity;
          recentBox.replaceChildren(
            ...matching.map((ev) => {
              const bad = isEventBad(ev);
              const age = ev.at ? Date.now() - Date.parse(ev.at) : 0;
              const timeStr = ev.at ? (age < 60_000 ? tr().now : tr().ago(span(ev.at))) : "";
              let outcome = ta.events[ev.event] ?? ev.event;
              if (ev.event === "run") {
                outcome = ev.timedOut ? ta.timedOut : ev.aborted ? ta.aborted : ta.exit(ev.exitCode ?? 0);
              }
              return el("div", { class: "recent-row" },
                el("span", { class: "recent-row-left" },
                  el("span", { class: `ev-dot ${eventDotClass(ev)}` }),
                  el("span", { class: "recent-client", text: ev.client || "hushkey" }),
                  ev.shell ? el("span", { class: "recent-shell", text: ev.shell }) : null,
                  ev.event !== "run" ? el("span", { class: "recent-event", text: ta.events[ev.event] ?? ev.event }) : null,
                ),
                el("span", { class: "recent-row-right" },
                  timeStr ? el("span", { text: timeStr }) : null,
                  el("span", { class: `recent-outcome${bad ? " bad" : ""}`, text: outcome }),
                ),
              );
            }),
          );
        })
        .catch(() => {
          if (myActEpoch === secretActivityEpoch && recentBox.isConnected) {
            recentBox.replaceChildren(el("div", { class: "recent-empty", text: tr().inspector.recentEmpty }));
          }
        });
    }

    // ---- Right Column (42% on 1536px Maximized): Policy Shield + Grants + Cryptographic Metadata Ledger ----
    const sideColKids = [];

    let inspSwitchBusy = false;
    const inspSwitch = el("button", { type: "button", class: "switch small insp-confirm-switch" });
    const policyDescEl = el("p", {
      class: "insp-policy-card-desc",
      text: guarded ? t.policyAskDesc : t.policyAutoDesc,
    });
    const policyCardTitle = el("span", {
      class: "insp-policy-card-title",
      text: guarded ? t.policyAsk : t.policyAuto,
    });

    hk.toggle(inspSwitch, guarded, async (on) => {
      if (inspSwitchBusy) {
        inspSwitch.setAttribute("aria-checked", String(secret.confirm !== false));
        return;
      }
      inspSwitchBusy = true;
      inspSwitch.disabled = true;
      const prev = secret.confirm !== false;
      secret.confirm = on;
      policyTextNode.replaceChildren(
        svgIcon(on ? "shield" : "unlock", 12),
        el("span", { text: on ? tr().inspector.policyAsk : tr().inspector.policyAuto }),
      );
      policyCardTitle.textContent = on ? tr().inspector.policyAsk : tr().inspector.policyAuto;
      policyDescEl.textContent = on ? tr().inspector.policyAskDesc : tr().inspector.policyAutoDesc;

      const row = [...$("list").querySelectorAll(".item")].find((n) => n.dataset.secretName === secret.name);
      if (row) {
        row.dataset.confirm = String(on);
        const signals = row.querySelector(".row-signals");
        const existingShield = signals?.querySelector(".sig-shield");
        if (on && !existingShield && signals) {
          const shieldNode = el("span", { class: "sig-shield", title: ts.ask }, svgIcon("shield", 12));
          const grpTag = signals.querySelector(".row-group-inline");
          if (grpTag) grpTag.after(shieldNode);
          else signals.prepend(shieldNode);
        } else if (!on && existingShield) {
          existingShield.remove();
        }
      }
      prepHello();
      try {
        await hk.call("update", { name: secret.name, confirm: on });
        renderHealthRibbon();
        if (filterMode === "ask" || filterMode === "auto") {
          renderSecretsList();
        } else {
          renderFilterPopover();
        }
        refreshStatus().catch(() => {});
      } catch (err) {
        secret.confirm = prev;
        inspSwitch.setAttribute("aria-checked", String(prev));
        policyTextNode.replaceChildren(
          svgIcon(prev ? "shield" : "unlock", 12),
          el("span", { text: prev ? tr().inspector.policyAsk : tr().inspector.policyAuto }),
        );
        policyCardTitle.textContent = prev ? tr().inspector.policyAsk : tr().inspector.policyAuto;
        policyDescEl.textContent = prev ? tr().inspector.policyAskDesc : tr().inspector.policyAutoDesc;
        showToast(err?.message || tr().actionFailed, "err");
        await loadSecretsAndStatus();
      } finally {
        inspSwitchBusy = false;
        if (inspSwitch.isConnected) inspSwitch.disabled = false;
      }
    });

    sideColKids.push(
      el("div", { class: "insp-section" },
        el("div", { class: "insp-sec-head" },
          el("span", { class: "insp-section-title", text: t.policySection }),
        ),
        el("div", { class: "insp-policy-card" },
          el("div", { class: "insp-policy-card-head" }, policyCardTitle, inspSwitch),
          policyDescEl,
        ),
      ),
    );

    if (grants.length > 0 || (secret.allowedUntil && canRevoke)) {
      const grantsList = el("div", { class: "grants-list" });
      if (grants.length > 0) {
        for (const g of grants) {
          const gRow = el("div", { class: "grant-row" },
            el("div", { class: "grant-info" },
              el("div", { class: "grant-client-line" },
                el("span", { class: "grant-client", text: g.client || "client" }),
                el("span", { class: "grant-left", text: ts.tempAllow(span(g.until)) }),
              ),
              g.cwd ? el("span", { class: "grant-cwd", text: g.cwd }) : null,
            ),
          );
          if (canRevoke) {
            const rev = el("button", {
              type: "button",
              class: "revoke-btn",
              text: ts.revoke,
              onClick: async () => {
                rev.disabled = true;
                prepHello();
                try {
                  await hk.call("revoke", { name: secret.name, target: { client: g.client, cwd: g.cwd } });
                  announce(tr().secrets.revoked);
                  await loadSecretsAndStatus();
                } catch (err) {
                  rev.disabled = false;
                  showToast(err?.message || tr().actionFailed, "err");
                }
              },
            });
            gRow.append(rev);
          }
          grantsList.append(gRow);
        }
      } else if (secret.allowedUntil && canRevoke) {
        const rev = el("button", {
          type: "button",
          class: "revoke-btn",
          text: ts.revoke,
          onClick: async () => {
            rev.disabled = true;
            prepHello();
            try {
              await hk.call("revoke", { name: secret.name });
              announce(tr().secrets.revoked);
              await loadSecretsAndStatus();
            } catch (err) {
              rev.disabled = false;
              showToast(err?.message || tr().actionFailed, "err");
            }
          },
        });
        grantsList.append(
          el("div", { class: "grant-row" },
            el("div", { class: "grant-info" }, el("span", { class: "grant-left", text: ts.tempAllow(span(secret.allowedUntil)) })),
            rev,
          ),
        );
      }
      sideColKids.push(
        el("div", { class: "insp-section" },
          el("div", { class: "insp-sec-head" },
            el("span", { class: "insp-section-title" },
              el("span", { text: t.grantsTitle }),
              el("span", { class: "mono grant-count-pill", text: String(grants.length || 1) }),
            ),
          ),
          grantsList,
        ),
      );
    }

    const updatedStr = secret.updatedAt ? new Date(secret.updatedAt).toLocaleDateString() : t.fieldDash;
    const kvList = el("div", { class: "insp-kv" },
      el("div", { class: "insp-kv-row" },
        el("span", { class: "insp-kv-k", text: t.fieldClient }),
        el("span", { class: "insp-kv-v sans", text: secret.client || t.fieldDash }),
      ),
      el("div", { class: "insp-kv-row" },
        el("span", { class: "insp-kv-k", text: t.fieldGroup }),
        el("span", { class: "insp-kv-v", text: canonGrp || t.fieldDash }),
      ),
      el("div", { class: "insp-kv-row" },
        el("span", { class: "insp-kv-k", text: t.fieldExpires }),
        el("span", { class: "insp-kv-v sans", text: secret.expiresAt ? ts.expires(span(secret.expiresAt)) : ts.never }),
      ),
      el("div", { class: "insp-kv-row" },
        el("span", { class: "insp-kv-k", text: t.fieldLastUsed }),
        el("span", { class: "insp-kv-v sans", text: secret.lastUsedAt ? ts.used(span(secret.lastUsedAt)) : ts.unused }),
      ),
      el("div", { class: "insp-kv-row" },
        el("span", { class: "insp-kv-k", text: t.fieldUpdated }),
        el("span", { class: "insp-kv-v", text: updatedStr }),
      ),
      el("div", { class: "insp-kv-row" },
        el("span", { class: "insp-kv-k", text: t.fieldCrypto }),
        el("span", { class: "insp-kv-v", text: "AES-256-GCM · v2" }),
      ),
    );

    sideColKids.push(
      el("div", { class: "insp-section" },
        el("div", { class: "insp-sec-head" },
          el("span", { class: "insp-section-title", text: t.metaTitle }),
        ),
        kvList,
      ),
    );

    const stageGrid = el("div", { class: "insp-stage-grid" },
      el("div", { class: "insp-col-main" }, ...mainColKids),
      el("div", { class: "insp-col-side" }, ...sideColKids),
    );

    const keyplate = el("div", { class: `keyplate${animateSwitch ? " insp-entering" : ""}` },
      topbar,
      el("div", { class: "insp-body" }, stageGrid),
    );
    pane.replaceChildren(keyplate);
  };

  const triggerSelectedReveal = () => {
    if (!selectedSecretName) return;
    if ((!desktopSplitMQ.matches || secretsLayout === "panorama") && !inspectorSheetOpen) {
      selectActiveSecret(selectedSecretName, { openSheet: true });
    }
    $("inspector").querySelector(".insp-reveal-btn")?.click();
  };

  // ---- Right-Click Context Menu ----
  $("ctx-menu").addEventListener("transitionend", () => {
    if ($("ctx-menu").hidden) $("ctx-menu").replaceChildren();
  });

  const closeCtxMenu = () => {
    if ($("ctx-menu").hidden) return;
    $("ctx-menu").hidden = true;
    ctxSecretName = null;
  };

  const openCtxMenu = (secret, clientX, clientY) => {
    closeGenMenu();
    closeFilterPopovers();
    ctxSecretName = secret.name;
    const t = tr().ctx;
    const menu = $("ctx-menu");
    const isPinned = pinnedNames.has(secret.name);

    const addItem = ({ icon, label, kbd, danger, onClick }) =>
      el("button", {
        type: "button",
        class: `ctx-item${danger ? " danger" : ""}`,
        role: "menuitem",
        onClick: (e) => {
          e.stopPropagation();
          closeCtxMenu();
          onClick();
        },
      },
        svgIcon(icon, 14),
        el("span", { class: "ctx-label", text: label }),
        kbd ? el("span", { class: "ctx-kbd", text: kbd }) : null,
      );

    const nodes = [
      addItem({
        icon: "copy",
        label: t.copyVal,
        kbd: "C",
        onClick: () => copySecretByName(secret.name).catch((err) => showToast(err?.message || tr().actionFailed, "err")),
      }),
      addItem({
        icon: "eye",
        label: t.reveal,
        kbd: "V",
        onClick: () => {
          selectActiveSecret(secret.name, { openSheet: true });
          triggerSelectedReveal();
        },
      }),
      addItem({
        icon: isPinned ? "starFilled" : "star",
        label: isPinned ? t.unpin : t.pin,
        onClick: () => togglePinSecret(secret.name),
      }),
    ];

    if (canSave) {
      nodes.push(
        addItem({
          icon: "edit",
          label: t.edit,
          kbd: "E",
          onClick: () => openEditor(secret),
        }),
      );
    }

    nodes.push(
      el("div", { class: "ctx-sep", role: "separator" }),
      addItem({
        icon: "tag",
        label: t.copyName,
        onClick: async () => {
          if (await copyPlainText(secret.name)) showToast(tr().secrets.copiedNameToast(secret.name), "ok");
        },
      }),
      addItem({
        icon: "terminal",
        label: t.copyPsEnv(secret.name),
        kbd: "⇧C",
        onClick: async () => {
          const expr = `$env:${secret.name}`;
          if (await copyPlainText(expr)) showToast(tr().secrets.copiedSnippetToast(expr), "ok");
        },
      }),
    );

    if (canActivity) {
      nodes.push(
        addItem({
          icon: "activity",
          label: t.viewActivity,
          kbd: "G",
          onClick: () => jumpToActivityForSecret(secret.name),
        }),
      );
    }

    nodes.push(
      el("div", { class: "ctx-sep", role: "separator" }),
      addItem({
        icon: "trash",
        label: t.remove,
        danger: true,
        onClick: () => {
          selectActiveSecret(secret.name, { openSheet: true });
          $("inspector").querySelector(".insp-delete-btn")?.click();
        },
      }),
    );

    menu.replaceChildren(...nodes);
    menu.hidden = false;

    const rect = menu.getBoundingClientRect();
    const x = Math.max(8, Math.min(clientX, window.innerWidth - rect.width - 8));
    const y = Math.max(52, Math.min(clientY, window.innerHeight - rect.height - 8));
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
  };

  document.addEventListener("click", (e) => {
    if (!$("ctx-menu").hidden && !e.target.closest("#ctx-menu")) closeCtxMenu();
  });
  $("scroll").addEventListener("scroll", closeCtxMenu, { passive: true });

  // ---- Mode 1: Editorial Secret Row Builder (Etched Monogram + Dual Hover Actions WITHOUT Hiding Status!) ----
  const buildSecretRow = (secret, rowIndex, visibleSecrets, searchQuery) => {
    const t = tr().secrets;
    const grants = Array.isArray(secret.grants) ? secret.grants : [];
    const dupes = Array.isArray(secret.duplicateOf) ? secret.duplicateOf : [];
    const guarded = secret.confirm !== false;
    const pinned = pinnedNames.has(secret.name);
    const canonGrp = canonicalGroup(secret.group);
    const isSelected = selectMode && selectedNames.has(secret.name);
    const isActive = !selectMode && selectedSecretName === secret.name;

    const item = el("div", {
      class: `item${isSelected ? " selected" : ""}${isActive ? " active-item" : ""}`,
      dataset: { secretName: secret.name, confirm: String(guarded) },
    });

    item.addEventListener("click", (e) => {
      if (e.target.closest("button, input")) return;
      if (String(getSelection())) return;
      if (selectMode) {
        applySelectionToggle(visibleSecrets, rowIndex, !selectedNames.has(secret.name), e.shiftKey);
      } else {
        selectActiveSecret(secret.name, { openSheet: true });
      }
    });

    item.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      selectActiveSecret(secret.name, { openSheet: false });
      openCtxMenu(secret, e.clientX, e.clientY);
    });

    if (selectMode) {
      item.append(
        el("input", {
          type: "checkbox",
          class: "row-check",
          checked: isSelected,
          "aria-label": secret.name,
          onClick: (e) => {
            e.stopPropagation();
            applySelectionToggle(visibleSecrets, rowIndex, e.target.checked, e.shiftKey);
          },
        }),
      );
    }

    item.append(el("span", { class: "row-mono-badge", "aria-hidden": "true", text: serviceMonogram(secret.name) }));

    const nameEl = el("span", { class: "name" });
    appendHighlightedText(nameEl, secret.name, searchQuery);

    const signals = el("span", { class: "row-signals" });
    if (canonGrp && !groupFilter) {
      const grpTag = el("span", { class: "row-group-inline" });
      appendHighlightedText(grpTag, canonGrp, searchQuery);
      signals.append(grpTag);
    }
    if (guarded) {
      signals.append(el("span", { class: "sig-shield", title: t.ask }, svgIcon("shield", 12)));
    }
    if (grants.length > 0 || secret.allowedUntil) {
      signals.append(el("span", { class: "sig-dot grant", title: t.filters.granted }));
    } else if (dupes.length > 0 || secret.expiresAt) {
      const tip = dupes.length > 0 ? t.duplicateOf(dupes) : t.expires(span(secret.expiresAt));
      signals.append(el("span", { class: "sig-dot warn", title: tip }));
    }

    const rowTop = el("div", { class: "row-top" }, nameEl, signals);

    const subLeft = el("span", { class: `row-sub-left${secret.purpose ? "" : " muted-empty"}` });
    if (secret.purpose) {
      appendHighlightedText(subLeft, secret.purpose, searchQuery);
    } else {
      subLeft.textContent = tr().inspector.noPurpose;
    }

    let timeStr = "";
    if (sortActive && sortMode === "expiring" && secret.expiresAt) {
      timeStr = span(secret.expiresAt);
    } else if (sortActive && sortMode === "updated" && secret.updatedAt) {
      timeStr = span(secret.updatedAt);
    } else if (sortActive && sortMode === "recent" && secret.lastUsedAt) {
      timeStr = span(secret.lastUsedAt);
    }

    const rowSub = el("div", { class: "row-sub" },
      subLeft,
      timeStr ? el("span", { class: "row-time", text: timeStr }) : null,
    );

    const pinBtn = el("button", {
      type: "button",
      class: `row-pin-btn${pinned ? " is-pinned" : ""}`,
      title: pinned ? t.unpinTip : t.pinTip,
      "aria-label": pinned ? t.unpinTip : t.pinTip,
      onClick: (e) => {
        e.stopPropagation();
        togglePinSecret(secret.name);
      },
    }, svgIcon(pinned ? "starFilled" : "star", 12));

    let envTimer = null;
    const envBtn = el("button", {
      type: "button",
      class: "row-env-btn",
      title: t.copyEnvTip(secret.name),
      "aria-label": t.copyEnvTip(secret.name),
      text: t.copyEnvShort,
      onClick: async (e) => {
        e.stopPropagation();
        const expr = `$env:${secret.name}`;
        if (await copyPlainText(expr)) {
          envBtn.classList.add("copied");
          showToast(t.copiedSnippetToast(expr), "ok");
          clearTimeout(envTimer);
          envTimer = setTimeout(() => {
            if (envBtn.isConnected) envBtn.classList.remove("copied");
          }, 1300);
        }
      },
    });

    let copyTimer = null;
    const copyBtn = el("button", {
      type: "button",
      class: "copy",
      title: t.copy,
      "aria-label": t.copy,
      onClick: async (e) => {
        e.stopPropagation();
        try {
          await copySecretByName(secret.name);
          copyBtn.classList.add("copied");
          copyBtn.title = tr().secrets.copied;
          copyBtn.setAttribute("aria-label", tr().secrets.copied);
          clearTimeout(copyTimer);
          copyTimer = setTimeout(() => {
            if (!copyBtn.isConnected) return;
            copyBtn.classList.remove("copied");
            copyBtn.title = tr().secrets.copy;
            copyBtn.setAttribute("aria-label", tr().secrets.copy);
          }, 1500);
        } catch (err) {
          showToast(err?.message || tr().actionFailed, "err");
        }
      },
    }, copySwapIcons(13));

    const actions = el("div", { class: "row-actions" }, pinBtn, envBtn, copyBtn);
    item.append(el("div", { class: "row-body" }, rowTop, rowSub), actions);
    return item;
  };

  // ---- Mode 2: Grouped Panorama Grid Renderer (Floema Borderless Tonal Cards) ----
  const renderPanoramaGrid = (visibleSecrets, searchQuery) => {
    const grid = $("panorama-grid");
    const t = tr().secrets;

    if (visibleSecrets.length === 0) {
      grid.replaceChildren(el("div", { class: "empty", text: t.noMatch }));
      return;
    }

    const buckets = new Map();
    const pinnedBucket = [];
    const ungroupedBucket = [];

    for (const s of visibleSecrets) {
      if (!groupFilter && pinnedNames.has(s.name)) pinnedBucket.push(s);
      const g = canonicalGroup(s.group);
      if (!g) {
        ungroupedBucket.push(s);
      } else {
        if (!buckets.has(g)) buckets.set(g, []);
        buckets.get(g).push(s);
      }
    }

    const sections = [];
    if (pinnedBucket.length > 0 && !groupFilter) {
      sections.push({ key: "__pinned__", title: `★ ${t.groupPinned}`, items: pinnedBucket });
    }
    for (const [grp, list] of [...buckets.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      sections.push({ key: grp, title: grp, items: list });
    }
    if (ungroupedBucket.length > 0) {
      sections.push({ key: "__ungrouped__", title: t.groupUngrouped, items: ungroupedBucket });
    }

    const buildCard = (s) => {
      const pinned = pinnedNames.has(s.name);
      const guarded = s.confirm !== false;
      const hasGrant = hasActiveGrant(s);

      const nameEl = el("span", { class: "pano-card-name" });
      appendHighlightedText(nameEl, s.name, searchQuery);

      const purposeEl = el("div", { class: `pano-card-purpose${s.purpose ? "" : " muted-empty"}` });
      if (s.purpose) appendHighlightedText(purposeEl, s.purpose, searchQuery);
      else purposeEl.textContent = tr().inspector.noPurpose;

      let envTimer = null;
      const envBtn = el("button", {
        type: "button",
        title: t.copyEnvTip(s.name),
        text: t.copyEnvShort,
        onClick: async (e) => {
          e.stopPropagation();
          const expr = `$env:${s.name}`;
          if (await copyPlainText(expr)) {
            envBtn.style.color = "var(--bronze)";
            showToast(t.copiedSnippetToast(expr), "ok");
            clearTimeout(envTimer);
            envTimer = setTimeout(() => { if (envBtn.isConnected) envBtn.style.color = ""; }, 1200);
          }
        },
      });

      const pinBtn = el("button", {
        type: "button",
        class: pinned ? "is-pinned" : "",
        title: pinned ? t.unpinTip : t.pinTip,
        onClick: (e) => {
          e.stopPropagation();
          togglePinSecret(s.name);
        },
      }, svgIcon(pinned ? "starFilled" : "star", 12));

      let cpTimer = null;
      const cpBtn = el("button", {
        type: "button",
        class: "copy",
        title: t.copy,
        onClick: async (e) => {
          e.stopPropagation();
          try {
            await copySecretByName(s.name);
            cpBtn.classList.add("copied");
            clearTimeout(cpTimer);
            cpTimer = setTimeout(() => { if (cpBtn.isConnected) cpBtn.classList.remove("copied"); }, 1400);
          } catch (err) {
            showToast(err?.message || tr().actionFailed, "err");
          }
        },
      }, copySwapIcons(12));

      const card = el("div", {
        class: `pano-card${selectedSecretName === s.name ? " active-card" : ""}`,
        dataset: { secretName: s.name },
        onClick: (e) => {
          if (e.target.closest("button")) return;
          selectActiveSecret(s.name, { openSheet: true });
        },
        onContextmenu: (e) => {
          e.preventDefault();
          selectActiveSecret(s.name, { openSheet: false });
          openCtxMenu(s, e.clientX, e.clientY);
        },
      },
        el("div", { class: "pano-card-top" },
          el("span", { class: "row-mono-badge", "aria-hidden": "true", text: serviceMonogram(s.name) }),
          nameEl,
        ),
        purposeEl,
        el("div", { class: "pano-card-foot" },
          el("span", { class: "pano-card-meta" },
            guarded ? svgIcon("shield", 11) : svgIcon("unlock", 11),
            el("span", { text: guarded ? tr().inspector.policyAsk : tr().inspector.policyAuto }),
            hasGrant ? el("span", { class: "sig-dot grant", title: t.filters.granted }) : null,
          ),
          el("span", { class: "pano-card-actions" }, pinBtn, envBtn, cpBtn),
        ),
      );
      return card;
    };

    grid.replaceChildren(
      ...sections.map((sec, idx) =>
        el("section", { class: "pano-group" },
          el("div", { class: "pano-group-head" },
            el("span", { class: "pano-idx", text: String(idx + 1).padStart(2, "0") }),
            el("span", { class: "pano-group-title", text: sec.title }),
            el("span", { class: "pano-rule", "aria-hidden": "true" }),
            el("span", { class: "pano-count", text: String(sec.items.length) }),
          ),
          el("div", { class: "pano-cards" }, ...sec.items.map(buildCard)),
        ),
      ),
    );
  };

  const getFilteredSecrets = () => {
    const query = $("search-wrap").hidden ? "" : $("search").value;
    let shown = searchSecretsList(allSecrets, query);
    shown = shown.filter((s) => {
      if (groupFilter === "__pinned__") {
        if (!pinnedNames.has(s.name)) return false;
      } else if (groupFilter === "__ungrouped__") {
        if (canonicalGroup(s.group) !== "") return false;
      } else if (groupFilter) {
        if (canonicalGroup(s.group) !== groupFilter) return false;
      }
      if (filterMode === "ask") return s.confirm !== false;
      if (filterMode === "auto") return s.confirm === false;
      if (filterMode === "granted") return hasActiveGrant(s);
      if (filterMode === "expiring") return Boolean(s.expiresAt);
      if (filterMode === "duplicates") return Array.isArray(s.duplicateOf) && s.duplicateOf.length > 0;
      return true;
    });
    if (sortActive) {
      shown = [...shown].sort((a, b) => {
        if (sortMode === "recent") {
          const ta = Date.parse(a.lastUsedAt || a.updatedAt || "") || 0;
          const tb = Date.parse(b.lastUsedAt || b.updatedAt || "") || 0;
          if (tb !== ta) return tb - ta;
        } else if (sortMode === "updated") {
          const ta = Date.parse(a.updatedAt || "") || 0;
          const tb = Date.parse(b.updatedAt || "") || 0;
          if (tb !== ta) return tb - ta;
        } else if (sortMode === "expiring") {
          const ta = a.expiresAt ? Date.parse(a.expiresAt) : Infinity;
          const tb = b.expiresAt ? Date.parse(b.expiresAt) : Infinity;
          if (ta !== tb) return ta - tb;
        }
        return a.name.localeCompare(b.name);
      });
    }
    return shown;
  };

  const buildSkeletonRows = () =>
    [0, 1, 2, 3].map(() =>
      el("div", { class: "skeleton-row", "aria-hidden": "true" },
        el("div", { class: "skel-line w-title" }),
        el("div", { class: "skel-line w-sub" }),
      ),
    );

  const buildEmptyVaultState = () => {
    const t = tr().secrets;
    const actions = [];
    if (canSave) {
      actions.push(
        el("button", {
          type: "button",
          class: "btn compact cta",
          onClick: () => openEditor(null),
        }, svgIcon("plus", 14), document.createTextNode(t.emptyAdd)),
      );
    }
    if (canImportEnv) {
      actions.push(
        el("button", {
          type: "button",
          class: "btn compact",
          onClick: () => switchView("import"),
        }, svgIcon("upload", 14), document.createTextNode(t.emptyImport)),
      );
    }
    return el("div", { class: "empty-state" },
      el("div", { class: "empty-icon" }, svgIcon("key", 18)),
      el("h3", { text: t.empty }),
      el("p", { text: t.emptyDesc }),
      actions.length ? el("div", { class: "empty-actions" }, ...actions) : null,
    );
  };

  const renderSecretsList = () => {
    hideActivePlain();
    const t = tr().secrets;

    let headingText = t.title;
    if (groupFilter === "__pinned__") headingText = `★ ${t.groupPinned}`;
    else if (groupFilter === "__ungrouped__") headingText = t.groupUngrouped;
    else if (groupFilter) headingText = groupFilter;
    $("title").textContent = headingText;

    const hasItems = allSecrets.length > 0;
    const isPanorama = hasItems && secretsLayout === "panorama";

    renderViewModeSeg();
    renderHealthRibbon();
    renderGroupStrip();

    $("density-btn").hidden = !(hasItems && !isPanorama);
    $("select-mode-btn").hidden = !(canBatchRemove && hasItems);
    $("select-mode-btn").replaceChildren(
      selectMode ? svgIcon("x", 13) : svgIcon("checkSquare", 13),
      document.createTextNode(selectMode ? t.exitSelect : t.selectMode),
    );
    $("select-mode-btn").classList.toggle("active-toggle", selectMode);

    $("add-btn").hidden = !canSave;
    $("add-btn").replaceChildren(svgIcon("plus", 14), document.createTextNode(t.add));

    $("filter-bar").hidden = !hasItems;
    $("search-wrap").hidden = !hasItems;
    $("filter-controls").hidden = !hasItems;
    $("search").placeholder = t.search;
    syncSearchClear();
    $("activity-toolbar").hidden = true;
    $("activity-secret-banner").hidden = true;
    renderFilterPopover();
    renderSortPopover();

    const query = $("search-wrap").hidden ? "" : $("search").value;
    const shown = getFilteredSecrets();
    const isFiltered = Boolean(query.trim()) || filterMode !== "all" || Boolean(groupFilter);
    $("count").textContent = allSecrets.length ? (isFiltered ? `${shown.length} / ${allSecrets.length}` : String(allSecrets.length)) : "";

    if (shown.length === 0) {
      selectedSecretName = null;
    } else if (!selectedSecretName || !shown.some((s) => s.name === selectedSecretName)) {
      selectedSecretName = shown[0].name;
    }

    renderBatchBar(shown);

    const scrollEl = $("scroll");
    const prevScroll = scrollEl.scrollTop;

    if (isPanorama) {
      $("list").hidden = true;
      $("panorama-grid").hidden = false;
      renderPanoramaGrid(shown, query);
    } else {
      $("panorama-grid").hidden = true;
      $("panorama-grid").replaceChildren();
      $("list").hidden = false;
      if (initialLoading && allSecrets.length === 0) {
        $("list").replaceChildren(...buildSkeletonRows());
      } else if (allSecrets.length === 0) {
        $("list").replaceChildren(buildEmptyVaultState());
      } else if (shown.length === 0) {
        $("list").replaceChildren(
          el("div", { class: "empty" },
            el("div", { text: t.noMatch }),
            isFiltered ? el("button", {
              type: "button",
              class: "btn compact ghost-btn",
              style: "margin-top:8px",
              text: t.clearFilters,
              onClick: () => {
                filterMode = "all";
                groupFilter = "";
                $("search").value = "";
                syncSearchClear();
                renderGroupStrip();
                renderSecretsList();
              },
            }) : null,
          ),
        );
      } else {
        $("list").replaceChildren(...shown.map((s, idx) => buildSecretRow(s, idx, shown, query)));
      }
    }

    $("activity-more-wrap").hidden = true;
    renderInspector(shown);
    syncVaultMood();
    if (fittedOnce) scrollEl.scrollTop = prevScroll;
  };

  // ---- Slide-Over Editor Drawer ----
  const hideDirtyBox = () => {
    $("ed-dirty-box").hidden = true;
  };

  const updateEditorSpaceWarn = (text) => {
    const show = Boolean(text.trim()) && /^[ \t]|[ \t]$/.test(text);
    $("ed-space-warn").hidden = !show;
  };

  if (canSave) {
    field = hk.valueField({
      single: $("ed-value"),
      multi: $("ed-value-multi"),
      entry: $("ed-value-entry"),
      label: $("ed-value-field"),
      peekButton: $("ed-peek"),
      counter: $("ed-value-count"),
      onInput: (text) => {
        updateEditorSpaceWarn(text);
        hideDirtyBox();
      },
      getWords: () => ({
        show: tr().secrets.show,
        hide: tr().secrets.hide,
        count: tr().countChars,
      }),
    });
    confirmCtrl = hk.toggle($("ed-confirm"), true, () => hideDirtyBox());
  }

  $("ed-space-trim").addEventListener("click", (e) => {
    e.preventDefault();
    if (!field) return;
    field.setValue(field.value().replace(/^[ \t]+|[ \t]+$/g, ""));
    field.focus();
  });

  const closeGenMenu = () => {
    $("ed-gen-menu").hidden = true;
    $("ed-gen-btn").setAttribute("aria-expanded", "false");
  };

  const renderGenMenu = () => {
    const t = tr().secrets;
    $("ed-gen-btn").title = t.genTitle;
    $("ed-gen-btn").setAttribute("aria-label", t.genTitle);
    const menu = $("ed-gen-menu");
    menu.replaceChildren(
      ...t.genItems.map(([kind, label]) =>
        el("button", {
          type: "button",
          class: "gen-item",
          role: "menuitem",
          text: label,
          onClick: (e) => {
            e.preventDefault();
            e.stopPropagation();
            const val = generateSecretValue(kind);
            if (field?.multi) field.reset();
            $("ed-value").value = val;
            $("ed-value").dispatchEvent(new Event("input", { bubbles: true }));
            closeGenMenu();
            $("ed-value").focus();
          },
        }),
      ),
    );
  };

  $("ed-gen-btn").addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const opening = $("ed-gen-menu").hidden;
    if (opening) {
      renderGenMenu();
      $("ed-gen-menu").hidden = false;
      $("ed-gen-btn").setAttribute("aria-expanded", "true");
    } else {
      closeGenMenu();
    }
  });

  document.addEventListener("click", (e) => {
    if ($("ed-gen-menu").hidden) return;
    if (!e.target.closest("#ed-gen-menu, #ed-gen-btn")) closeGenMenu();
  });

  const resetValueFieldVisibility = () => {
    field?.reset();
    $("ed-value").type = "password";
    $("ed-value-multi").classList.add("masked");
    $("ed-peek").setAttribute("aria-pressed", "false");
    $("ed-peek").setAttribute("aria-label", tr().secrets.show);
    $("ed-space-warn").hidden = true;
  };

  const updateNamePreview = () => {
    const raw = $("ed-name").value.trim();
    const norm = normalizeNamePreview(raw);
    const box = $("ed-name-preview");
    if (raw && norm && norm !== raw) {
      box.textContent = tr().secrets.normPreview(norm);
      box.hidden = false;
    } else {
      box.hidden = true;
      box.textContent = "";
    }
  };
  $("ed-name").addEventListener("input", () => {
    updateNamePreview();
    hideDirtyBox();
    if (pendingOverwrite) {
      pendingOverwrite = false;
      $("ed-overwrite-box").hidden = true;
    }
  });
  $("ed-purpose").addEventListener("input", hideDirtyBox);
  $("ed-group").addEventListener("input", hideDirtyBox);

  const refreshGroupDatalist = () => {
    const groups = [...new Set(allSecrets.map((s) => canonicalGroup(s.group)).filter(Boolean))].sort();
    $("group-list").replaceChildren(...groups.map((g) => el("option", { value: g })));
  };

  const syncEditorLabels = () => {
    const t = tr().secrets;
    const cMap = tr().choices;
    $("ed-title").textContent = editing ? t.editTitle : t.addTitle;
    $("ed-name-label").textContent = t.nameLabel;
    $("ed-name").placeholder = t.nameHint;
    $("ed-value-label").textContent = t.valueLabel;
    $("ed-value").placeholder = editing ? t.valueKeep : t.valueHint;
    $("ed-space-warn-text").textContent = t.spaceWarn;
    $("ed-space-trim").textContent = t.spaceTrim;
    $("ed-purpose-label").textContent = t.purposeLabel;
    $("ed-purpose").placeholder = t.purposeHint;
    $("ed-group-label").textContent = t.groupLabel;
    $("ed-group").placeholder = t.groupHint;
    $("ed-expiry-label").textContent = t.expiryLabel;
    $("ed-confirm-label").textContent = t.confirmLabel;
    $("ed-cancel").textContent = t.cancel;
    $("ed-save").textContent = t.save;
    $("ed-shortcut-hint").textContent = t.shortcutSave;
    $("ed-overwrite-cancel").textContent = t.cancel;
    $("ed-overwrite-confirm").textContent = t.overwriteConfirm;
    $("ed-dirty-msg").textContent = t.dirtyMsg;
    $("ed-dirty-stay").textContent = t.dirtyStay;
    $("ed-dirty-discard").textContent = t.dirtyDiscard;

    field?.syncLabels?.();
    const peekPressed = $("ed-peek").getAttribute("aria-pressed") === "true";
    $("ed-peek").setAttribute("aria-label", peekPressed ? t.hide : t.show);
    $("ed-peek").title = peekPressed ? t.hide : t.show;
    const val = field ? field.value() : "";
    $("ed-value-count").textContent = val ? tr().countChars([...val].length, val.split("\n").length) : "";

    renderGenMenu();

    if (pendingOverwrite && !$("ed-overwrite-box").hidden) {
      $("ed-overwrite-msg").textContent = t.overwriteMsg(normalizeNamePreview($("ed-name").value.trim()));
    }

    const currentExpiry = expiryCtrl?.value ?? (editing && editing.expiresAt ? "keep" : "never");
    const opts = editing && editing.expiresAt
      ? [["keep", t.keepExpiry], ...choices.map((c) => [c, cMap[c] ?? c])]
      : choices.map((c) => [c, cMap[c] ?? c]);
    expiryCtrl = hk.segmented($("ed-seg"), opts, currentExpiry, () => hideDirtyBox());
    updateNamePreview();
  };

  const captureEditorSnapshot = () => ({
    name: $("ed-name").value,
    value: field ? field.value() : "",
    purpose: $("ed-purpose").value,
    group: $("ed-group").value,
    expiry: expiryCtrl?.value || "",
    confirm: confirmCtrl ? confirmCtrl() : true,
  });

  const isEditorDirty = () => {
    if (!edSnapshot) return false;
    const cur = captureEditorSnapshot();
    return (
      cur.name !== edSnapshot.name ||
      cur.value !== edSnapshot.value ||
      cur.purpose !== edSnapshot.purpose ||
      cur.group !== edSnapshot.group ||
      cur.expiry !== edSnapshot.expiry ||
      cur.confirm !== edSnapshot.confirm
    );
  };

  const openEditor = (existing = null) => {
    if (!canSave) return;
    hideActivePlain();
    hideToast();
    closeCtxMenu();
    closeFilterPopovers();
    closeGenMenu();
    lastFocusedBeforeDrawer = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    editing = existing;
    pendingOverwrite = false;
    $("ed-error").textContent = "";
    $("ed-overwrite-box").hidden = true;
    $("ed-dirty-box").hidden = true;
    refreshGroupDatalist();
    $("ed-name").value = existing ? existing.name : "";
    $("ed-name").disabled = Boolean(existing && !canRename);
    resetValueFieldVisibility();
    $("ed-purpose").value = existing?.purpose ?? "";
    // Auto-prefill #ed-group when clicking + New while a real group filter is active!
    const prefillGroup = !existing && groupFilter && !groupFilter.startsWith("__") ? groupFilter : "";
    $("ed-group").value = existing?.group ?? prefillGroup;
    $("ed-confirm").setAttribute("aria-checked", String(existing ? existing.confirm !== false : true));
    expiryCtrl = null;
    syncEditorLabels();
    edSnapshot = captureEditorSnapshot();
    $("editor-backdrop").hidden = false;
    $("editor").hidden = false;
    requestAnimationFrame(() => expiryCtrl?.sync?.(false));
    (existing ? $("ed-value") : $("ed-name")).focus();
  };

  const closeEditor = (restoreFocus = true) => {
    if ($("editor").hidden) return;
    closeGenMenu();
    $("editor").hidden = true;
    $("editor-backdrop").hidden = true;
    $("ed-overwrite-box").hidden = true;
    $("ed-dirty-box").hidden = true;
    pendingOverwrite = false;
    edSnapshot = null;
    resetValueFieldVisibility();
    editing = null;
    const prev = lastFocusedBeforeDrawer;
    lastFocusedBeforeDrawer = null;
    if (restoreFocus && prev && prev.isConnected) prev.focus();
  };

  const requestCloseEditor = (restoreFocus = true) => {
    if ($("editor").hidden) return;
    if (!isEditorDirty() || !$("ed-dirty-box").hidden) {
      closeEditor(restoreFocus);
      return;
    }
    $("ed-dirty-box").hidden = false;
    $("ed-dirty-box").scrollIntoView({ block: "nearest" });
    $("ed-dirty-discard").focus();
  };

  $("editor").addEventListener("keydown", (e) => {
    if ($("editor").hidden) return;
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      e.stopPropagation();
      saveEditor(pendingOverwrite);
      return;
    }
    if (e.key === "Tab") {
      const focusables = getFocusable($("editor"));
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey) {
        if (document.activeElement === first || !$("editor").contains(document.activeElement)) {
          e.preventDefault();
          last.focus();
        }
      } else if (document.activeElement === last || !$("editor").contains(document.activeElement)) {
        e.preventDefault();
        first.focus();
      }
    }
  });

  $("add-btn").addEventListener("click", () => openEditor(null));
  $("ed-cancel").addEventListener("click", () => closeEditor(true));
  $("ed-close").addEventListener("click", () => requestCloseEditor(true));
  $("editor-backdrop").addEventListener("click", () => requestCloseEditor(true));
  $("ed-dirty-stay").addEventListener("click", () => {
    $("ed-dirty-box").hidden = true;
    $("ed-value").focus();
  });
  $("ed-dirty-discard").addEventListener("click", () => closeEditor(true));
  $("ed-overwrite-cancel").addEventListener("click", () => {
    pendingOverwrite = false;
    $("ed-overwrite-box").hidden = true;
  });

  const saveEditor = async (overwrite = false) => {
    const rawName = $("ed-name").value.trim();
    const rawVal = field.value();
    const rawPurpose = $("ed-purpose").value.trim();
    const rawGroup = $("ed-group").value.trim();
    const confirmVal = confirmCtrl ? confirmCtrl() : true;
    const t = tr().secrets;

    if (!rawName || (!editing && !rawVal.trim())) {
      $("ed-error").textContent = t.badInput;
      return;
    }

    $("ed-save").disabled = true;
    $("ed-overwrite-confirm").disabled = true;
    $("ed-error").textContent = "";
    prepHello();

    try {
      const rawChosenExpiry = expiryCtrl?.value && expiryCtrl.value !== "keep" ? expiryCtrl.value : undefined;
      // Fix dead rename branch: treat "never" as unchanged when editing a permanent secret (expiresAt === null)!
      const chosenExpiry = editing && !editing.expiresAt && rawChosenExpiry === "never" ? undefined : rawChosenExpiry;
      let targetName = normalizeNamePreview(rawName);
      if (editing) {
        const nameChanged = canRename && rawName !== editing.name;
        const otherChanged =
          Boolean(rawVal.trim()) ||
          rawPurpose !== (editing.purpose ?? "") ||
          rawGroup !== (editing.group ?? "") ||
          chosenExpiry !== undefined ||
          confirmVal !== (editing.confirm !== false);

        if (nameChanged && !otherChanged) {
          const meta = await hk.call("rename", { from: editing.name, to: rawName });
          targetName = meta?.name || rawName;
          if (pinnedNames.has(editing.name)) {
            pinnedNames.delete(editing.name);
            pinnedNames.add(targetName);
            persistPrefs();
          }
          showToast(t.renamed(editing.name, targetName), "ok");
        } else {
          const groupChanged = rawGroup !== (editing.group ?? "");
          await hk.call("save", {
            name: editing.name,
            ...(nameChanged ? { newName: rawName } : {}),
            ...(rawVal.trim() ? { value: rawVal } : {}),
            purpose: rawPurpose,
            ...(groupChanged ? { group: rawGroup } : {}),
            ...(chosenExpiry ? { expires: chosenExpiry } : {}),
            confirm: confirmVal,
          });
          targetName = nameChanged ? normalizeNamePreview(rawName) : editing.name;
          if (nameChanged && pinnedNames.has(editing.name)) {
            pinnedNames.delete(editing.name);
            pinnedNames.add(targetName);
            persistPrefs();
          }
          showToast(t.saved(targetName), "ok");
        }
      } else {
        await hk.call("save", {
          name: rawName,
          value: rawVal,
          purpose: rawPurpose,
          ...(rawGroup ? { group: rawGroup } : {}),
          expires: rawChosenExpiry || "never",
          confirm: confirmVal,
          create: true,
          ...(overwrite ? { overwrite: true } : {}),
        });
        showToast(t.saved(targetName), "ok");
      }
      selectedSecretName = targetName;
      closeEditor(true);
      await loadSecretsAndStatus();
    } catch (err) {
      if (!editing && (err?.code === "exists" || err?.message === "exists")) {
        pendingOverwrite = true;
        $("ed-overwrite-msg").textContent = t.overwriteMsg(normalizeNamePreview(rawName));
        $("ed-overwrite-box").hidden = false;
      } else {
        $("ed-error").textContent = err?.message && err.message !== "failed" ? err.message : t.badInput;
      }
    } finally {
      $("ed-save").disabled = false;
      $("ed-overwrite-confirm").disabled = false;
    }
  };

  $("ed-save").addEventListener("click", () => saveEditor(false));
  $("ed-overwrite-confirm").addEventListener("click", () => saveEditor(true));

  // ---- Duplicate Comparison Modal ----
  const getDuplicateCluster = (seedName) => {
    const byName = new Map(allSecrets.map((s) => [s.name, s]));
    const visited = new Set();
    const queue = [seedName];
    while (queue.length > 0) {
      const cur = queue.shift();
      if (!cur || visited.has(cur)) continue;
      visited.add(cur);
      const item = byName.get(cur);
      if (item && Array.isArray(item.duplicateOf)) {
        for (const other of item.duplicateOf) {
          if (!visited.has(other)) queue.push(other);
        }
      }
      for (const s of allSecrets) {
        if (Array.isArray(s.duplicateOf) && s.duplicateOf.includes(cur) && !visited.has(s.name)) {
          queue.push(s.name);
        }
      }
    }
    return [...visited].map((n) => byName.get(n)).filter(Boolean).sort((a, b) => a.name.localeCompare(b.name));
  };

  const renderDupeModal = () => {
    if (!dupeSeedName) return;
    const t = tr().secrets;
    const cluster = getDuplicateCluster(dupeSeedName);
    if (cluster.length <= 1) {
      closeDupeModal(true);
      return;
    }
    $("dupe-title").textContent = t.dupeModalTitle;
    $("dupe-sub").textContent = t.dupeModalSub(cluster.length);

    const body = $("dupe-body");
    body.replaceChildren(
      ...cluster.map((s) => {
        const metaParts = [
          s.expiresAt ? t.expires(span(s.expiresAt)) : t.never,
          s.lastUsedAt ? t.used(span(s.lastUsedAt)) : t.unused,
        ];
        const row = el("div", { class: "dupe-item" },
          el("div", { class: "dupe-item-info" },
            el("div", { class: "dupe-item-head" },
              el("span", { class: "dupe-item-name", text: s.name }),
              el("span", { class: "dupe-item-tag", text: canonicalGroup(s.group) || t.dupeNoGroup }),
              el("span", { class: "dupe-item-tag", text: s.confirm !== false ? t.dupeAskYes : t.dupeAskNo }),
            ),
            el("div", { class: "dupe-item-purpose", text: s.purpose || t.dupeNoPurpose }),
            el("div", { class: "dupe-item-meta", text: metaParts.join(tr().join) }),
          ),
        );

        let armed = false;
        let armTimer = null;
        let resetTimer = null;
        const delBtn = el("button", {
          type: "button",
          class: "btn compact dupe-del-btn",
          text: t.remove,
          onClick: async () => {
            if (!armed) {
              armed = true;
              delBtn.textContent = tr().secrets.sure;
              delBtn.className = "btn compact danger";
              delBtn.disabled = true;
              armTimer = setTimeout(() => { delBtn.disabled = false; }, 350);
              resetTimer = setTimeout(() => {
                armed = false;
                if (delBtn.isConnected) {
                  delBtn.textContent = tr().secrets.remove;
                  delBtn.className = "btn compact dupe-del-btn";
                  delBtn.disabled = false;
                }
              }, 4000);
              return;
            }
            clearTimeout(armTimer);
            clearTimeout(resetTimer);
            delBtn.disabled = true;
            try {
              await hk.call("remove", { name: s.name });
              selectedNames.delete(s.name);
              pinnedNames.delete(s.name);
              showToast(t.dupeRemoved(s.name), "ok");
              const remaining = cluster.find((c) => c.name !== s.name);
              dupeSeedName = remaining ? remaining.name : null;
              await loadSecretsAndStatus();
              if (!$("dupe-modal").hidden) renderDupeModal();
            } catch (err) {
              delBtn.disabled = false;
              showToast(err?.message || tr().actionFailed, "err");
            }
          },
        });
        row.append(delBtn);
        return row;
      }),
    );

    $("dupe-foot").replaceChildren(
      el("button", {
        type: "button",
        class: "btn compact ghost-btn dupe-filter-btn",
        text: t.dupeFilterAll,
        onClick: () => {
          closeDupeModal(false);
          filterMode = "duplicates";
          renderFilterPopover();
          renderSecretsList();
        },
      }),
      el("button", {
        type: "button",
        class: "btn compact",
        text: tr().titlebar.close,
        onClick: () => closeDupeModal(true),
      }),
    );
  };

  const openDupeModal = (seedName) => {
    hideToast();
    closeCtxMenu();
    closeFilterPopovers();
    dupeSeedName = seedName;
    lastFocusedBeforeDupe = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    $("dupe-backdrop").hidden = false;
    $("dupe-modal").hidden = false;
    renderDupeModal();
    $("dupe-close").focus();
  };

  const closeDupeModal = (restoreFocus = true) => {
    if ($("dupe-modal").hidden) return;
    $("dupe-modal").hidden = true;
    $("dupe-backdrop").hidden = true;
    dupeSeedName = null;
    const prev = lastFocusedBeforeDupe;
    lastFocusedBeforeDupe = null;
    if (restoreFocus && prev && prev.isConnected) prev.focus();
  };

  $("dupe-close").addEventListener("click", () => closeDupeModal(true));
  $("dupe-backdrop").addEventListener("click", () => closeDupeModal(true));

  // ---- Global Command Palette (Ctrl+K) ----
  let palettePointerX = -1;
  let palettePointerY = -1;

  const fuzzyScore = (haystack, needle) => {
    if (!needle) return 1;
    const h = haystack.toLowerCase();
    const n = needle.toLowerCase();
    const idx = h.indexOf(n);
    if (idx !== -1) return 1000 - idx;
    let hi = 0;
    let score = 0;
    for (let ni = 0; ni < n.length; ni++) {
      const found = h.indexOf(n[ni], hi);
      if (found === -1) return 0;
      score += found === hi ? 15 : 5;
      hi = found + 1;
    }
    return score;
  };

  const scoreFields = (fields, needle) => {
    if (!needle) return 1;
    let best = 0;
    for (const f of fields) {
      if (!f) continue;
      const sc = fuzzyScore(f, needle);
      if (sc > best) best = sc;
    }
    return best;
  };

  const locateSecretInList = async (secretName) => {
    if (view !== "secrets") await switchView("secrets");
    secretsLayout = "workbench";
    filterMode = "all";
    groupFilter = "";
    $("search").value = "";
    syncSearchClear();
    selectedSecretName = secretName;
    renderViewModeSeg();
    renderGroupStrip();
    renderFilterPopover();
    renderSecretsList();
    const row = [...$("list").querySelectorAll(".item")].find((node) => node.dataset.secretName === secretName);
    if (row) {
      row.scrollIntoView({ block: "center", behavior: "smooth" });
      row.classList.remove("highlight-flash");
      void row.offsetWidth;
      row.classList.add("highlight-flash");
    }
  };

  const buildPaletteEntries = (query) => {
    const p = tr().palette;
    const navT = tr().nav;
    const entries = [];

    const q = query.trim();
    const secretHits = allSecrets
      .map((s) => ({
        s,
        score: scoreFields([s.name, s.name.replace(/_/g, " "), s.purpose, s.group], q),
      }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.s.name.localeCompare(b.s.name))
      .slice(0, q ? 12 : 4);

    for (const { s } of secretHits) {
      entries.push({
        kind: "secret",
        group: p.groupSecrets,
        icon: "key",
        title: s.name,
        sub: [canonicalGroup(s.group), s.purpose].filter(Boolean).join(" · "),
        hint: `${p.actionCopy} ↵`,
        secret: s,
      });
    }

    const cmds = [];
    if (canSave) {
      cmds.push({
        id: "add",
        icon: "plus",
        title: p.cmdAdd,
        keywords: "add new secret create 添加 新建 密钥",
        run: async () => {
          if (view !== "secrets") await switchView("secrets");
          openEditor(null);
        },
      });
    }
    if (allSecrets.length > 0) {
      cmds.push({
        id: "panorama",
        icon: secretsLayout === "panorama" ? "columns" : "grid",
        title: p.cmdPanorama(secretsLayout === "panorama"),
        keywords: "panorama grid workbench view 全景 分组 工作台",
        run: async () => {
          if (view !== "secrets") await switchView("secrets");
          setSecretsLayout(secretsLayout === "panorama" ? "workbench" : "panorama");
        },
      });
    }
    cmds.push({
      id: "refresh",
      icon: "refresh",
      title: p.cmdRefresh,
      keywords: "refresh reload sync 刷新 重新加载",
      run: () => reloadCurrentView(true),
    });
    if (canSecurity && canBackup) {
      cmds.push({
        id: "backup",
        icon: "download",
        title: p.cmdBackup,
        keywords: "backup export encrypted pqc 创建 加密 备份 导出",
        run: jumpToBackupDeck,
      });
    }
    if (canRelock && vaultStatusData?.unlockedCached) {
      cmds.push({
        id: "relock",
        icon: "lock",
        title: p.cmdRelock,
        keywords: "relock lock cache master key 锁定 缓存",
        run: runRelock,
      });
    }
    const grantsTotal = countTotalGrants();
    if (canRevokeAll && grantsTotal > 0) {
      cmds.push({
        id: "revoke-all",
        icon: "shield",
        title: p.cmdRevokeAll(grantsTotal),
        keywords: "revoke all grants 撤销 放行",
        run: runRevokeAll,
      });
    }
    for (const nav of navSpec()) {
      cmds.push({
        id: `view-${nav.id}`,
        icon: nav.icon,
        title: p.cmdView(navT[nav.id]),
        keywords: `${nav.id} ${navT[nav.id]}`,
        run: () => switchView(nav.id),
      });
    }
    cmds.push({
      id: "density",
      icon: density === "compact" ? "rowsCompact" : "rowsComfort",
      title: p.cmdDensity(tr().titlebar.densityShort[density]),
      keywords: "density compact comfortable rows 密度 紧凑 舒适",
      run: () => toggleDensity(),
    });
    cmds.push({
      id: "theme",
      icon: themeMode === "light" ? "sun" : themeMode === "dark" ? "moon" : "monitor",
      title: p.cmdTheme(tr().titlebar.themeShort[themeMode]),
      keywords: "theme dark light auto 主题 深色 浅色",
      run: () => cycleTheme(),
    });
    cmds.push({
      id: "lang",
      icon: "globe",
      title: p.cmdLang,
      keywords: "language english chinese zh en 语言 中文 英文",
      run: () => switchLang(),
    });

    const cmdHits = cmds
      .map((c) => ({ c, score: scoreFields([c.title, c.keywords], q) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score);

    for (const { c } of cmdHits) {
      entries.push({
        kind: "cmd",
        group: p.groupCommands,
        icon: c.icon,
        title: c.title,
        sub: "",
        hint: "↵",
        run: c.run,
      });
    }

    return entries;
  };

  const executePaletteEntry = async (entry, mode = "default") => {
    if (!entry) return;
    closeCmdPalette(false);
    if (entry.kind === "secret") {
      if (mode === "edit" && canSave) {
        if (view !== "secrets") await switchView("secrets");
        openEditor(entry.secret);
      } else if (mode === "locate") {
        await locateSecretInList(entry.secret.name);
      } else {
        try {
          await copySecretByName(entry.secret.name);
        } catch (err) {
          showToast(err?.message || tr().actionFailed, "err");
        }
      }
      return;
    }
    await entry.run?.();
  };

  const renderCmdPalette = () => {
    const p = tr().palette;
    $("cmd-input").placeholder = p.placeholder;
    cmdItems = buildPaletteEntries($("cmd-input").value);
    if (cmdActiveIndex >= cmdItems.length) cmdActiveIndex = Math.max(0, cmdItems.length - 1);

    const listEl = $("cmd-list");
    listEl.replaceChildren();
    if (cmdItems.length === 0) {
      listEl.append(el("div", { class: "cmd-empty", text: p.empty }));
    } else {
      let lastGroup = "";
      cmdItems.forEach((item, idx) => {
        if (item.group !== lastGroup) {
          lastGroup = item.group;
          listEl.append(el("div", { class: "cmd-group-label", text: item.group }));
        }
        const opt = el("button", {
          type: "button",
          class: `cmd-option${idx === cmdActiveIndex ? " active" : ""}`,
          role: "option",
          "aria-selected": String(idx === cmdActiveIndex),
          onMousemove: (e) => {
            if (e.clientX === palettePointerX && e.clientY === palettePointerY) return;
            palettePointerX = e.clientX;
            palettePointerY = e.clientY;
            if (cmdActiveIndex !== idx) {
              cmdActiveIndex = idx;
              updateCmdActiveClass();
            }
          },
          onClick: (e) => {
            const mode = e.shiftKey ? "edit" : e.altKey ? "locate" : "default";
            executePaletteEntry(item, mode);
          },
        },
          svgIcon(item.icon, 14),
          el("span", { class: "cmd-opt-main" },
            el("span", { class: `cmd-opt-title${item.kind === "secret" ? " mono" : ""}`, text: item.title }),
            item.sub ? el("span", { class: "cmd-opt-sub", text: item.sub }) : null,
          ),
          el("span", { class: "cmd-opt-hint", text: item.hint }),
        );
        listEl.append(opt);
      });
    }

    const renderCmdFootHint = (text) => {
      const sp = text.indexOf(" ");
      if (sp === -1) return el("span", { class: "cmd-foot-item", text });
      return el("span", { class: "cmd-foot-item" },
        el("kbd", { class: "kbd", text: text.slice(0, sp) }),
        el("span", { text: text.slice(sp + 1) }),
      );
    };

    $("cmd-foot").replaceChildren(
      renderCmdFootHint(p.hintNav),
      renderCmdFootHint(p.hintCopy),
      renderCmdFootHint(p.hintEdit),
      renderCmdFootHint(p.hintJump),
      renderCmdFootHint(p.hintClose),
    );
  };

  const updateCmdActiveClass = () => {
    const opts = $("cmd-list").querySelectorAll(".cmd-option");
    opts.forEach((node, idx) => {
      const on = idx === cmdActiveIndex;
      node.classList.toggle("active", on);
      node.setAttribute("aria-selected", String(on));
      if (on) node.scrollIntoView({ block: "nearest" });
    });
  };

  const openCmdPalette = () => {
    if (!$("cmd-palette").hidden) {
      closeCmdPalette(true);
      return;
    }
    hideToast();
    closeCtxMenu();
    closeFilterPopovers();
    closeGenMenu();
    lastFocusedBeforePalette = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    $("cmd-input").value = "";
    cmdActiveIndex = 0;
    $("cmd-backdrop").hidden = false;
    $("cmd-palette").hidden = false;
    renderCmdPalette();
    $("cmd-input").focus();
  };

  const closeCmdPalette = (restoreFocus = true) => {
    if ($("cmd-palette").hidden) return;
    $("cmd-palette").hidden = true;
    $("cmd-backdrop").hidden = true;
    const prev = lastFocusedBeforePalette;
    lastFocusedBeforePalette = null;
    if (restoreFocus && prev && prev.isConnected) prev.focus();
  };

  $("cmd-backdrop").addEventListener("click", () => closeCmdPalette(true));
  $("cmd-input").addEventListener("input", () => {
    cmdActiveIndex = 0;
    renderCmdPalette();
  });
  $("cmd-palette").addEventListener("keydown", (e) => {
    if ($("cmd-palette").hidden) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (cmdItems.length) {
        cmdActiveIndex = (cmdActiveIndex + 1) % cmdItems.length;
        updateCmdActiveClass();
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (cmdItems.length) {
        cmdActiveIndex = (cmdActiveIndex - 1 + cmdItems.length) % cmdItems.length;
        updateCmdActiveClass();
      }
    } else if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      const chosen = cmdItems[cmdActiveIndex];
      const mode = e.shiftKey ? "edit" : e.altKey ? "locate" : "default";
      executePaletteEntry(chosen, mode);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeCmdPalette(true);
    }
  });

  // ---- Activity View (Backend-Forwarded Filters + Client Filter + Clickable Secret Jumps!) ----
  const ACTIVITY_CATS = {
    all: null,
    run: new Set(["run"]),
    denied: new Set(["denied"]),
    changes: new Set(["store", "delete", "rename", "import", "update", "revoke", "expire"]),
    reveal: new Set(["reveal"]),
    security: new Set(["export", "lock", "unlock", "migrate"]),
  };

  const activityFilterNodes = new Map();
  let activityFiltersBuilt = false;

  const syncActivityIndicator = (animate = true) => {
    if (!activityIndicator) {
      activityIndicator = createSlidingIndicator($("activity-filters"), '[aria-pressed="true"]', {
        className: "chip-indicator",
      });
    }
    requestAnimationFrame(() => activityIndicator?.sync(animate));
  };

  const renderActivityFilterChips = (animate = false) => {
    const box = $("activity-filters");
    const t = tr().activity.cats;
    if (!activityFiltersBuilt) {
      activityFiltersBuilt = true;
      for (const key of Object.keys(ACTIVITY_CATS)) {
        const btn = el("button", {
          type: "button",
          class: "chip",
          dataset: { cat: key },
          onClick: () => {
            activityCat = key;
            renderActivityFilterChips(true);
            loadActivity(true);
          },
        });
        box.append(btn);
        activityFilterNodes.set(key, btn);
      }
    }
    for (const [key, btn] of activityFilterNodes) {
      btn.textContent = t[key];
      btn.setAttribute("aria-pressed", String(activityCat === key));
    }
    $("activity-bad-label").textContent = tr().activity.onlyBad;
    syncActivityIndicator(animate);
  };

  hk.toggle($("activity-bad-switch"), false, (on) => {
    activityOnlyBad = on;
    loadActivity(true);
  });

  $("activity-client-select").addEventListener("change", (e) => {
    activityClientFilter = e.target.value || "";
    loadActivity(true);
  });

  const renderActivityClientSelect = () => {
    const sel = $("activity-client-select");
    for (const ev of allEvents) {
      if (ev.client) seenActivityClients.add(ev.client);
    }
    if (activityClientFilter) seenActivityClients.add(activityClientFilter);
    const clients = [...seenActivityClients].sort((a, b) => a.localeCompare(b));
    if (clients.length <= 1 && !activityClientFilter) {
      sel.hidden = true;
      return;
    }
    sel.replaceChildren(
      el("option", { value: "", text: tr().activity.allClients }),
      ...clients.map((c) => el("option", { value: c, text: c })),
    );
    sel.value = activityClientFilter;
    sel.hidden = false;
  };

  const isEventBad = (entry) =>
    entry.event === "denied" ||
    Boolean(entry.timedOut) ||
    Boolean(entry.aborted) ||
    (typeof entry.exitCode === "number" && entry.exitCode !== 0);

  const eventId = (entry, idx) => `${entry.at || ""}|${entry.event || ""}|${idx}`;

  const localDateKey = (iso) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };

  const formatDateGroupLabel = (iso) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const t = tr().activity;
    const now = new Date();
    const todayKey = localDateKey(now.toISOString());
    const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    const yestKey = localDateKey(yest.toISOString());
    const key = localDateKey(iso);
    const sameYear = d.getFullYear() === now.getFullYear();

    const shortDate = isZh()
      ? (sameYear ? `${d.getMonth() + 1}月${d.getDate()}日` : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`)
      : d.toLocaleDateString("en-US", sameYear ? { month: "short", day: "numeric" } : { year: "numeric", month: "short", day: "numeric" });

    if (key === todayKey) return `${t.today} · ${shortDate}`;
    if (key === yestKey) return `${t.yesterday} · ${shortDate}`;
    return shortDate;
  };

  const getFilteredEvents = () => {
    const t = tr().activity;
    const query = $("search").value.trim().toLowerCase();
    const allowedSet = ACTIVITY_CATS[activityCat];
    return allEvents.filter((e) => {
      if (activitySecretFilter) {
        const list = Array.isArray(e.secrets) ? e.secrets : [];
        if (!list.includes(activitySecretFilter)) return false;
      }
      if (activityClientFilter && e.client !== activityClientFilter) return false;
      if (allowedSet && !allowedSet.has(e.event)) return false;
      if (activityOnlyBad && !isEventBad(e)) return false;
      if (!query) return true;
      const fields = [...(e.secrets || []), e.command, e.stdin, e.detail, e.client, e.cwd, e.shell, t.events[e.event]];
      return fields.some((f) => (f || "").toLowerCase().includes(query));
    });
  };

  const makeInlineCopyBtn = (text) => {
    let copyTimer = null;
    const btn = el("button", {
      type: "button",
      class: "cmd-copy-btn",
      title: tr().activity.copyCmd,
      "aria-label": tr().activity.copyCmd,
      onClick: async (e) => {
        e.stopPropagation();
        if (await copyPlainText(text)) {
          btn.classList.add("copied");
          showToast(tr().activity.cmdCopied, "ok");
          clearTimeout(copyTimer);
          copyTimer = setTimeout(() => {
            if (btn.isConnected) btn.classList.remove("copied");
          }, 1400);
        }
      },
    }, copySwapIcons(13));
    return btn;
  };

  const selectActiveEvent = (key, openSheet = false) => {
    selectedEventKey = key;
    for (const row of $("list").querySelectorAll(".event")) {
      row.classList.toggle("active-event", row.dataset.eventKey === key);
    }
    if (!desktopSplitMQ.matches && openSheet) inspectorSheetOpen = true;
    renderActivityInspector();
  };

  const eventDotClass = (entry) => {
    if (isEventBad(entry)) return "is-bad";
    if (entry.event === "export" || entry.event === "lock" || entry.event === "unlock" || entry.event === "migrate" || entry.event === "revoke" || entry.event === "expire") return "is-brass";
    if (entry.event === "reveal") return "is-signal";
    return "is-neutral";
  };

  const renderActivityInspector = (shownOverride = null) => {
    const pane = $("inspector");
    syncWorkbenchSplit();
    if (view !== "activity" || allEvents.length === 0) {
      pane.replaceChildren();
      return;
    }

    const t = tr().activity;
    const ti = tr().inspector;
    const shown = shownOverride ?? getFilteredEvents();
    let entry = null;
    let chosenKey = null;
    for (let i = 0; i < shown.length; i++) {
      const k = eventId(shown[i], i);
      if (k === selectedEventKey) {
        entry = shown[i];
        chosenKey = k;
        break;
      }
    }
    if (!entry && shown.length > 0) {
      entry = shown[0];
      chosenKey = eventId(entry, 0);
    }
    selectedEventKey = chosenKey;

    if (!entry) {
      pane.replaceChildren(
        el("div", { class: "insp-empty" },
          el("div", { class: "insp-empty-ico" }, svgIcon("activity", 18)),
          el("h3", { text: t.emptyInspectTitle }),
          el("p", { text: t.emptyInspectDesc }),
        ),
      );
      return;
    }

    const bad = isEventBad(entry);
    const refused = entry.event === "denied";
    const evLabel = t.events[entry.event] ?? entry.event;
    const secretList = Array.isArray(entry.secrets) ? entry.secrets : [];

    const topbar = el("div", { class: "insp-topbar" },
      el("div", { class: "insp-topbar-inner" },
        el("div", { class: "insp-topbar-left" },
          el("button", {
            type: "button",
            class: "insp-back-btn",
            onClick: closeInspectorSheet,
          }, svgIcon("arrowLeft", 14), document.createTextNode(ti.back)),
          el("span", { class: `ev-dot ${eventDotClass(entry)}` }),
          el("span", { class: "insp-policy-text", text: evLabel }),
        ),
        el("span", { class: "mono", style: "font-size:11.5px;color:var(--ink-3)", text: entry.at ? new Date(entry.at).toLocaleString() : "" }),
      ),
    );

    const kids = [];

    // Clickable Secret Chips — jump straight back to that secret in the Vault!
    if (secretList.length > 0) {
      kids.push(
        el("div", { class: "insp-section" },
          el("span", { class: "insp-section-title", text: t.fieldSecrets }),
          el("div", { class: "ev-secret-chips" },
            ...secretList.map((secName) =>
              el("button", {
                type: "button",
                class: "ev-secret-link",
                title: t.jumpSecretTip(secName),
                onClick: () => locateSecretInList(secName),
              }, svgIcon("key", 12), el("span", { text: secName })),
            ),
          ),
        ),
      );
    } else {
      kids.push(
        el("div", { class: "insp-hero" },
          el("span", { class: "kp-name-text", style: "font-size:16px", text: "vault" }),
        ),
      );
    }

    if (entry.command) {
      kids.push(
        el("div", { class: "insp-section" },
          el("div", { class: "ev-code-block" },
            el("div", { class: "ev-code-head" },
              el("span", { text: t.fieldCommand }),
              makeInlineCopyBtn(entry.command),
            ),
            el("pre", { class: "ev-code-pre", text: entry.command }),
          ),
        ),
      );
    }

    if (entry.stdin) {
      const stdinHeader = entry.stdinSha256 ? `${t.fieldStdin} · ${entry.stdinSha256.slice(0, 12)}` : t.fieldStdin;
      kids.push(
        el("div", { class: "insp-section" },
          el("div", { class: "ev-code-block" },
            el("div", { class: "ev-code-head" },
              el("span", { text: stdinHeader }),
              makeInlineCopyBtn(entry.stdin),
            ),
            el("pre", { class: "ev-code-pre", text: entry.stdin }),
          ),
        ),
      );
    }

    if (entry.detail) {
      kids.push(
        el("div", { class: "insp-section" },
          el("div", { class: "ev-code-block" },
            el("div", { class: "ev-code-head" }, el("span", { text: t.fieldDetail })),
            el("pre", { class: "ev-code-pre", text: entry.detail }),
          ),
        ),
      );
    }

    const kvRows = [];
    if (entry.client) kvRows.push([t.fieldClient, entry.client, true, false]);
    if (entry.shell) kvRows.push([t.fieldShell, entry.shell, false, false]);
    if (entry.cwd) kvRows.push([t.fieldCwd, entry.cwd, false, false]);
    if (entry.approval) kvRows.push([t.fieldApproval, t.approvals[entry.approval] ?? entry.approval, true, refused]);
    if (entry.event === "run") {
      const outcome = entry.timedOut ? t.timedOut : entry.aborted ? t.aborted : t.exit(entry.exitCode ?? "?");
      kvRows.push([t.fieldOutcome, outcome, true, bad]);
      if (typeof entry.ms === "number") {
        kvRows.push([t.fieldDuration, t.took((entry.ms / 1000).toFixed(entry.ms < 10_000 ? 1 : 0)), false, false]);
      }
    }

    if (kvRows.length > 0) {
      kids.push(
        el("div", { class: "insp-section" },
          el("div", { class: "insp-kv" },
            ...kvRows.map(([k, v, sans, isBadVal]) =>
              el("div", { class: "insp-kv-row" },
                el("span", { class: "insp-kv-k", text: k }),
                el("span", {
                  class: `insp-kv-v${sans ? " sans" : ""}`,
                  style: isBadVal ? "color:var(--danger);font-weight:560" : undefined,
                  text: v,
                }),
              ),
            ),
          ),
        ),
      );
    }

    pane.replaceChildren(
      el("div", { class: "keyplate" },
        topbar,
        el("div", { class: "insp-body" }, el("div", { class: "insp-col-main" }, ...kids)),
      ),
    );
  };

  const buildEventRow = (entry, idx) => {
    const t = tr().activity;
    const key = eventId(entry, idx);
    const bad = isEventBad(entry);
    const refused = entry.event === "denied";
    const row = el("div", {
      class: `event${selectedEventKey === key ? " active-event" : ""}`,
      dataset: { eventKey: key },
    });

    row.addEventListener("click", (e) => {
      if (e.target.closest("button")) return;
      if (String(getSelection())) return;
      selectActiveEvent(key, true);
    });

    const head = el("div", { class: "head" },
      el("span", { class: `ev-dot ${eventDotClass(entry)}` }),
    );

    const namesWrap = el("span", { class: "mono names" });
    const secretList = Array.isArray(entry.secrets) ? entry.secrets : [];
    if (secretList.length > 4) {
      let expanded = false;
      const btn = el("button", {
        type: "button",
        class: "names-toggle",
        "aria-expanded": "false",
        text: t.secretCount(secretList.length),
        onClick: (e) => {
          e.stopPropagation();
          expanded = !expanded;
          btn.setAttribute("aria-expanded", String(expanded));
          btn.textContent = expanded ? secretList.join(", ") : t.secretCount(secretList.length);
        },
      });
      namesWrap.append(btn);
    } else if (secretList.length > 0) {
      namesWrap.textContent = secretList.join(entry.event === "rename" ? " → " : ", ");
    } else {
      namesWrap.textContent = "vault";
    }
    head.append(namesWrap);

    const evLabel = t.events[entry.event] ?? entry.event;
    head.append(el("span", { class: `what${refused ? " bad" : ""}`, text: evLabel }));

    const age = Date.now() - Date.parse(entry.at);
    head.append(
      el("time", {
        dateTime: entry.at,
        title: new Date(entry.at).toLocaleString(),
        text: age < 60_000 ? tr().now : tr().ago(span(entry.at)),
      }),
    );
    row.append(head);

    if (entry.command) {
      row.append(
        el("div", { class: "event-preview" },
          el("span", { class: "event-cmd-inline", text: entry.command.replace(/\s+/g, " ").trim() }),
          makeInlineCopyBtn(entry.command),
        ),
      );
    }
    if (entry.stdin) {
      const snippet = entry.stdin.replace(/\s+/g, " ").trim();
      row.append(
        el("div", { class: "event-preview" },
          el("span", { class: "event-stdin-tag", text: t.stdinTag }),
          el("span", { class: "event-cmd-inline", text: snippet }),
          !entry.command ? makeInlineCopyBtn(entry.stdin) : null,
        ),
      );
    }
    if (entry.detail) {
      row.append(el("div", { class: "detail-line", text: entry.detail }));
    }

    const meta = el("div", { class: "meta" });
    const addMeta = (text, cls = "") => {
      if (!text) return;
      if (meta.childNodes.length) meta.append(document.createTextNode(tr().join));
      meta.append(el("span", { class: cls, text }));
    };
    addMeta(entry.client);
    addMeta(entry.shell, "mono");
    if (entry.approval) addMeta(t.approvals[entry.approval] ?? entry.approval, refused ? "bad" : "");
    if (entry.event === "run") {
      const outcome = entry.timedOut ? t.timedOut : entry.aborted ? t.aborted : t.exit(entry.exitCode ?? "?");
      addMeta(outcome, bad ? "bad" : "");
      if (typeof entry.ms === "number") addMeta(t.took((entry.ms / 1000).toFixed(entry.ms < 10_000 ? 1 : 0)));
    }
    if (meta.childNodes.length) row.append(meta);
    return row;
  };

  const renderActivitySecretBanner = () => {
    const box = $("activity-secret-banner");
    if (!activitySecretFilter || view !== "activity") {
      box.hidden = true;
      box.replaceChildren();
      return;
    }
    const t = tr().activity;
    box.replaceChildren(
      el("span", { class: "secret-filter-pill" },
        el("span", { text: `${t.filterSecretPrefix}:` }),
        el("code", { text: activitySecretFilter }),
        el("button", {
          type: "button",
          class: "secret-filter-clear",
          title: t.clearSecretFilter,
          "aria-label": t.clearSecretFilter,
          onClick: async () => {
            activitySecretFilter = "";
            await loadActivity(true);
          },
        }, svgIcon("x", 12)),
      ),
    );
    box.hidden = false;
  };

  const renderActivityList = () => {
    const t = tr().activity;
    $("title").textContent = t.title;
    $("view-mode-seg").hidden = true;
    $("density-btn").hidden = true;
    $("select-mode-btn").hidden = true;
    $("add-btn").hidden = true;
    $("batch-bar").hidden = true;
    $("health-ribbon").hidden = true;
    $("group-strip-wrap").hidden = true;
    $("panorama-grid").hidden = true;
    $("filter-controls").hidden = true;

    const hasFilterActive = Boolean($("search").value.trim()) || activityCat !== "all" || activityOnlyBad || Boolean(activitySecretFilter) || Boolean(activityClientFilter);
    const hasItems = allEvents.length > 0 || hasFilterActive;
    $("filter-bar").hidden = !hasItems;
    $("search-wrap").hidden = !hasItems;
    $("search").placeholder = t.search;
    syncSearchClear();
    $("activity-toolbar").hidden = !hasItems;
    renderActivityClientSelect();
    renderActivitySecretBanner();

    const shown = getFilteredEvents();
    $("count").textContent = allEvents.length ? (hasFilterActive && shown.length !== allEvents.length ? `${shown.length} / ${allEvents.length}` : String(shown.length)) : "";

    if (shown.length === 0) {
      selectedEventKey = null;
    } else if (!selectedEventKey || !shown.some((e, i) => eventId(e, i) === selectedEventKey)) {
      selectedEventKey = eventId(shown[0], 0);
    }

    const nodes = [];
    if (shown.length === 0) {
      nodes.push(el("div", { class: "empty", text: hasFilterActive ? t.noMatch : t.empty }));
    } else {
      const groups = [];
      shown.forEach((entry, idx) => {
        const key = localDateKey(entry.at);
        const last = groups[groups.length - 1];
        if (last && last.key === key) last.items.push({ entry, idx });
        else groups.push({ key, iso: entry.at, items: [{ entry, idx }] });
      });
      for (const grp of groups) {
        const label = formatDateGroupLabel(grp.iso);
        if (label) {
          nodes.push(
            el("div", { class: "date-divider" },
              el("span", { text: label }),
              el("span", { class: "date-divider-rule", "aria-hidden": "true" }),
              el("span", { class: "date-divider-count", text: t.dateCount(grp.items.length) }),
            ),
          );
        }
        for (const { entry, idx } of grp.items) nodes.push(buildEventRow(entry, idx));
      }
    }

    $("list").hidden = false;
    $("list").replaceChildren(...nodes);

    $("activity-more-wrap").hidden = !activityHasMore;
    $("activity-more-btn").textContent = activityLoadingMore ? t.loading : t.loadMore;
    $("activity-more-btn").disabled = activityLoadingMore;

    if (hasItems && !activityIndicator) syncActivityIndicator(false);
    renderActivityInspector(shown);
  };

  $("activity-more-btn").addEventListener("click", () => loadActivity(false));

  // ---- Batch Import Broadsheet Panel (2-Column >= 1040px) ----
  const renderImportPanel = () => {
    const panel = $("panel-import");
    const t = tr().imp;
    const cMap = tr().choices;
    $("title").textContent = t.title;
    $("count").textContent = "";
    $("view-mode-seg").hidden = true;
    $("density-btn").hidden = true;
    $("select-mode-btn").hidden = true;
    $("add-btn").hidden = true;
    $("health-ribbon").hidden = true;
    $("group-strip-wrap").hidden = true;
    $("filter-bar").hidden = true;
    $("batch-bar").hidden = true;
    $("list").hidden = true;
    $("panorama-grid").hidden = true;
    $("activity-more-wrap").hidden = true;
    syncWorkbenchSplit();

    const fileInput = el("input", {
      type: "file",
      accept: ".env,.txt,.json",
      hidden: true,
      onChange: async (e) => {
        const f = e.target.files?.[0];
        if (!f) return;
        impState.text = await f.text();
        impState.preview = null;
        impState.lastResult = null;
        renderImportPanel();
      },
    });

    const textarea = el("textarea", {
      class: "code-input",
      placeholder: t.placeholder,
      value: impState.text,
      onInput: (e) => {
        impState.text = e.target.value;
        if (impState.preview || impState.lastResult) {
          impState.preview = null;
          impState.lastResult = null;
          renderImportPreviewArea();
        }
      },
    });

    const dropzone = el("div", { class: "dropzone" },
      el("div", { class: "dropzone-top" },
        el("span", { class: "dropzone-hint", text: t.dropHint }),
        el("button", {
          type: "button",
          class: "btn compact",
          onClick: () => fileInput.click(),
        }, svgIcon("upload", 14), document.createTextNode(t.chooseFile)),
        fileInput,
      ),
      textarea,
    );

    dropzone.addEventListener("dragover", (e) => {
      e.preventDefault();
      dropzone.classList.add("dragover");
    });
    dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
    dropzone.addEventListener("drop", async (e) => {
      e.preventDefault();
      dropzone.classList.remove("dragover");
      const f = e.dataTransfer?.files?.[0];
      if (!f) return;
      impState.text = await f.text();
      impState.preview = null;
      impState.lastResult = null;
      renderImportPanel();
    });

    const groupInput = el("input", {
      type: "text",
      value: impState.group,
      placeholder: t.groupHint,
      onInput: (e) => { impState.group = e.target.value; },
    });
    const purposeInput = el("input", {
      type: "text",
      value: impState.purpose,
      placeholder: t.purposeHint,
      onInput: (e) => { impState.purpose = e.target.value; },
    });

    const expSeg = el("div", { class: "seg", role: "radiogroup" });
    const expSegCtrl = hk.segmented(expSeg, choices.map((c) => [c, cMap[c] ?? c]), impState.expires, (val) => {
      impState.expires = val;
    });

    const confirmSw = el("button", { type: "button", class: "switch" });
    hk.toggle(confirmSw, impState.confirm, (on) => { impState.confirm = on; });

    const overwriteSw = el("button", { type: "button", class: "switch" });
    hk.toggle(overwriteSw, impState.overwrite, (on) => {
      impState.overwrite = on;
      if (impState.preview) {
        impState.preview = null;
        renderImportPreviewArea();
      }
    });

    const previewBox = el("div", { id: "imp-preview-area" });
    const previewBtn = el("button", {
      type: "button",
      class: "btn compact",
      text: t.previewBtn,
      onClick: async () => {
        if (!impState.text.trim()) {
          showToast(t.needContent, "err");
          return;
        }
        previewBtn.disabled = true;
        prepHello();
        try {
          impState.preview = await hk.call("import-env-preview", {
            text: impState.text,
            group: impState.group.trim(),
            purpose: impState.purpose.trim(),
            expires: impState.expires,
            confirm: impState.confirm,
            overwrite: impState.overwrite,
          });
          impState.lastResult = null;
          renderImportPreviewArea();
        } catch (err) {
          showToast(err?.message || tr().actionFailed, "err");
        } finally {
          previewBtn.disabled = false;
        }
      },
    });

    const applyBtn = el("button", {
      type: "button",
      class: "btn compact cta",
      hidden: true,
      onClick: async () => {
        applyBtn.disabled = true;
        prepHello();
        try {
          const res = await hk.call("import-env-apply", {
            text: impState.text,
            group: impState.group.trim(),
            purpose: impState.purpose.trim(),
            expires: impState.expires,
            confirm: impState.confirm,
            overwrite: impState.overwrite,
          });
          impState.lastResult = res;
          impState.preview = null;
          impState.text = "";
          showToast(t.doneMsg(res), "ok");
          await loadSecretsAndStatus();
          renderImportPanel();
        } catch (err) {
          applyBtn.disabled = false;
          showToast(err?.message || tr().actionFailed, "err");
        }
      },
    });

    const renderImportPreviewArea = () => {
      previewBox.replaceChildren();
      const p = impState.preview;
      if (p) {
        const writeCount = (p.added?.length || 0) + (p.replaced?.length || 0);
        applyBtn.hidden = writeCount === 0;
        applyBtn.disabled = false;
        applyBtn.textContent = t.applyBtn(writeCount);

        const rows = [
          ...(p.added || []).map((name) => ({ name, kind: "add" })),
          ...(p.replaced || []).map((name) => ({ name, kind: "replace" })),
          ...(p.skipped || []).map((name) => ({ name, kind: "skip" })),
        ];

        if ((p.total ?? rows.length) === 0 && rows.length === 0) {
          previewBox.append(el("div", { class: "callout warn", text: t.emptyParse }));
        } else {
          previewBox.append(el("div", { class: "callout", text: t.previewSummary(p) }));
        }

        if (Array.isArray(p.invalid) && p.invalid.length > 0) {
          previewBox.append(el("div", { class: "callout warn", text: t.invalidNote(p.invalid) }));
        }
        if (rows.length > 0) {
          const tbody = el("tbody");
          for (const r of rows) {
            const dupes = p.duplicates?.[r.name];
            const stCls = r.kind === "add" ? "ok" : r.kind === "replace" ? "warn" : "";
            const stText = r.kind === "add" ? t.actAdd : r.kind === "replace" ? t.actReplace : t.actSkip;
            tbody.append(
              el("tr", {},
                el("td", { class: "mono-strong", text: r.name }),
                el("td", {}, el("span", { class: `inline-status ${stCls}` }, el("span", { class: "dot" }), document.createTextNode(stText))),
                el("td", {}, dupes?.length ? el("span", { class: "inline-status warn", text: t.dupNote(dupes) }) : null),
              ),
            );
          }
          previewBox.append(
            el("table", { class: "preview-table" },
              el("thead", {},
                el("tr", {},
                  el("th", { text: t.colName }),
                  el("th", { text: t.colAction }),
                  el("th", { text: t.colNote }),
                ),
              ),
              tbody,
            ),
          );
        }
      } else {
        applyBtn.hidden = true;
      }
      if (impState.lastResult) {
        previewBox.append(el("div", { class: "callout ok", text: t.doneMsg(impState.lastResult) }));
      }
    };

    const leftCol = el("div", { class: "broadsheet-col" },
      el("div", { class: "atelier-card" },
        el("div", { class: "section-head" }, el("h2", { text: t.sourceTitle })),
        el("p", { class: "section-desc", text: t.desc }),
        dropzone,
        el("div", { class: "btn-row" }, previewBtn, applyBtn),
      ),
    );

    const rightCol = el("div", { class: "broadsheet-col" },
      el("div", { class: "atelier-card" },
        el("div", { class: "section-head" }, el("h2", { text: t.optionsTitle })),
        el("div", { class: "form-grid" },
          el("div", { class: "mini-field" }, el("label", { text: t.groupLabel }), groupInput),
          el("div", { class: "mini-field" }, el("label", { text: t.purposeLabel }), purposeInput),
        ),
        el("div", { class: "opt-row" }, el("span", { class: "opt-label", text: t.expiryLabel }), expSeg),
        el("div", { class: "opt-pair" },
          el("div", { class: "opt-pair-item" }, el("span", { class: "opt-label", text: t.confirmLabel }), confirmSw),
          el("div", { class: "opt-pair-item" }, el("span", { class: "opt-label", text: t.overwriteLabel }), overwriteSw),
        ),
      ),
      previewBox,
    );

    panel.replaceChildren(el("div", { class: "broadsheet-grid" }, leftCol, rightCol));
    renderImportPreviewArea();
    panel.hidden = false;
    requestAnimationFrame(() => expSegCtrl?.sync?.(false));
  };

  // ---- Security & Backup Broadsheet Panel (2-Column >= 1040px) ----
  const buildPasswordField = ({ labelText, autocomplete = "new-password", minLength = 0, onEnter, singleWidth = false }) => {
    const t = tr().security;
    const lenEl = el("span", { class: "pw-len", text: "" });
    const capsEl = el("span", { class: "caps-hint", text: t.capsLockOn, hidden: true });
    let shown = false;

    const input = el("input", {
      type: "password",
      autocomplete,
      onInput: () => {
        const len = input.value.length;
        lenEl.textContent = len > 0 ? t.passLenHint(len, minLength) : "";
        lenEl.classList.toggle("ok", minLength > 0 && len >= minLength);
      },
      onKeydown: (e) => {
        if (typeof e.getModifierState === "function") capsEl.hidden = !e.getModifierState("CapsLock");
        if (e.key === "Enter" && onEnter) {
          e.preventDefault();
          onEnter();
        }
      },
      onKeyup: (e) => {
        if (typeof e.getModifierState === "function") capsEl.hidden = !e.getModifierState("CapsLock");
      },
      onBlur: () => { capsEl.hidden = true; },
    });

    const peekBtn = el("button", {
      type: "button",
      class: "pw-peek",
      "aria-pressed": "false",
      "aria-label": tr().secrets.show,
      title: tr().secrets.show,
      onClick: (e) => {
        e.preventDefault();
        shown = !shown;
        input.type = shown ? "text" : "password";
        peekBtn.setAttribute("aria-pressed", String(shown));
        const lbl = shown ? tr().secrets.hide : tr().secrets.show;
        peekBtn.setAttribute("aria-label", lbl);
        peekBtn.title = lbl;
        peekBtn.replaceChildren(svgIcon(shown ? "eyeOff" : "eye", 14));
        input.focus();
      },
    }, svgIcon("eye", 14));

    const wrap = el("div", { class: `mini-field${singleWidth ? " pw-single" : ""}` },
      el("div", { class: "pw-label-row" }, el("label", { text: labelText }), lenEl),
      el("div", { class: "pw-input-wrap" }, input, peekBtn),
      capsEl,
    );

    const clear = () => {
      input.value = "";
      shown = false;
      input.type = "password";
      peekBtn.setAttribute("aria-pressed", "false");
      peekBtn.replaceChildren(svgIcon("eye", 14));
      lenEl.textContent = "";
      lenEl.classList.remove("ok");
      capsEl.hidden = true;
    };

    return { wrap, input, clear };
  };

  const buildFilePickerRow = (labelText, accept, currentName, onPick, onClear) => {
    const input = el("input", {
      type: "file",
      accept,
      hidden: true,
      onChange: async (e) => {
        const f = e.target.files?.[0];
        if (!f) return;
        const content = await f.text();
        onPick(f.name, content);
      },
    });
    return el("div", { class: "mini-field" },
      el("label", { text: labelText }),
      el("div", { class: "file-pick-row" },
        el("button", {
          type: "button",
          class: "btn compact",
          onClick: () => input.click(),
        }, svgIcon("upload", 14), document.createTextNode(tr().security.chooseFile)),
        currentName ? el("span", { class: "file-name", text: currentName }) : null,
        currentName && onClear ? el("button", {
          type: "button",
          class: "btn compact ghost-btn",
          text: tr().security.clearFile,
          onClick: onClear,
        }) : null,
        input,
      ),
    );
  };

  const buildStatStrip = (stats) =>
    el("div", { class: "stat-strip" },
      ...stats.map(([label, val, sans]) =>
        el("div", { class: "stat-item" },
          el("span", { class: "stat-label", text: label }),
          el("span", { class: `stat-val${sans ? " sans" : ""}`, text: val }),
        ),
      ),
    );

  const buildRevealFolderBtn = (filePath) => {
    if (!canRevealPath || !filePath) return null;
    return el("button", {
      type: "button",
      class: "btn compact",
      onClick: async () => {
        try {
          await hk.call("reveal-path", { path: filePath });
        } catch (err) {
          showToast(err?.message || tr().actionFailed, "err");
        }
      },
    }, svgIcon("folder", 13), document.createTextNode(tr().security.revealInFolder));
  };

  const buildVaultEmblemSvg = (isUnlockedVault) => {
    const svg = svgNode("svg", {
      class: "spec-emblem",
      viewBox: "0 0 36 36",
      width: "36",
      height: "36",
      fill: "none",
      "aria-hidden": "true",
    });
    svg.append(svgNode("rect", { x: "2.75", y: "2.75", width: "30.5", height: "30.5", rx: "6", class: "emblem-frame" }));
    svg.append(svgNode("rect", { x: "9.75", y: "9.75", width: "16.5", height: "16.5", rx: "3", class: "emblem-inner" }));
    svg.append(svgNode("path", { d: "M18 3v4M18 29v4M3 18h4M29 18h4", class: "emblem-tick" }));
    svg.append(svgNode("circle", { cx: "18", cy: "17", r: "2.4", class: "emblem-core" }));
    svg.append(svgNode("path", { d: "M18 19.4V22.5", class: "emblem-core" }));
    svg.append(svgNode("circle", { cx: "27.5", cy: "8.5", r: "2.2", class: isUnlockedVault ? "emblem-pip warn" : "emblem-pip active" }));
    return svg;
  };

  const renderSecurityPanel = () => {
    const panel = $("panel-security");
    const t = tr().security;
    const s = vaultStatusData || { vaultVersion: 2, lockMode: "none", v1Entries: 0, v2Entries: 0 };

    $("title").textContent = t.title;
    $("count").textContent = "";
    $("view-mode-seg").hidden = true;
    $("density-btn").hidden = true;
    $("select-mode-btn").hidden = true;
    $("add-btn").hidden = true;
    $("health-ribbon").hidden = true;
    $("group-strip-wrap").hidden = true;
    $("filter-bar").hidden = true;
    $("batch-bar").hidden = true;
    $("list").hidden = true;
    $("panorama-grid").hidden = true;
    $("activity-more-wrap").hidden = true;
    syncWorkbenchSplit();

    const leftKids = [];
    const rightKids = [];
    const segCtrlsToSync = [];

    // Left 1: ERA 45°-Chamfered Cryptographic Vault Plate (reflects real status/doctor PQC state!)
    const lockMode = s.lockMode || "none";
    const isUnlockedVault = lockMode === "none";
    const sealPostureLabel = isUnlockedVault ? t.sealStatusOff : t.sealStatusActive;
    const v2Num = s.v2Entries ?? 0;
    const v1Num = s.v1Entries ?? 0;
    const unfpNum = s.unfingerprinted ?? 0;
    const entriesText = t.entriesValue(v2Num, v1Num, unfpNum);
    const hasBackup = Boolean(s.latestBackupAt);
    const latestBkText = hasBackup
      ? `${new Date(s.latestBackupAt).toLocaleDateString()}${s.changedSinceBackup ? ` (${t.changedSince(s.changedSinceBackup)})` : ""}`
      : t.noBackup;
    const subIsProse = lockMode === "none" || lockMode === "hello-v1";

    const docCrypto = doctorData?.crypto;
    const kemOk = docCrypto ? Boolean(docCrypto.mlKem1024) : (s.pqcReady !== false);
    const dsaOk = docCrypto ? Boolean(docCrypto.mlDsa87) : (s.pqcReady !== false);
    const helloBound = lockMode === "hybrid" || lockMode === "hello-v2" || lockMode === "hello-v1";
    const argonActive = lockMode === "hybrid" || lockMode === "passphrase";

    const pqStates = t.pqStates || { bound: "Bound", active: "Active", ready: "Ready", missing: "Unavailable", off: "Inactive" };
    const matrixSpecs = [
      { idx: "01", key: "hello", engaged: helloBound, missing: false, state: helloBound ? pqStates.bound : pqStates.off },
      { idx: "02", key: "argon", engaged: argonActive, missing: false, state: argonActive ? pqStates.active : pqStates.off },
      { idx: "03", key: "kem", engaged: kemOk, missing: !kemOk, state: kemOk ? pqStates.ready : pqStates.missing },
      { idx: "04", key: "dsa", engaged: dsaOk, missing: !dsaOk, state: dsaOk ? pqStates.ready : pqStates.missing },
    ];

    const plateActions = el("div", { class: "spec-plate-actions" },
      el("span", { class: `seal-status${isUnlockedVault ? " warn" : ""}` },
        el("span", { class: "dot", "aria-hidden": "true" }),
        document.createTextNode(sealPostureLabel),
      ),
    );
    if (canLock && lockMode !== "none" && s.unlockedCached && canRelock) {
      plateActions.append(
        el("button", {
          type: "button",
          class: "btn compact",
          text: t.relockNow,
          onClick: runRelock,
        }),
      );
    }

    const specMatrix = el("div", { class: "spec-matrix" },
      ...matrixSpecs.map((cell) =>
        el("div", {
          class: `spec-cell${cell.engaged ? " is-engaged" : ""}${cell.missing ? " is-missing" : ""}`,
          dataset: { layer: cell.key },
          title: t.pqPillTips?.[cell.key] || "",
        },
          el("div", { class: "spec-cell-top" },
            el("span", { class: "spec-cell-idx mono", text: cell.idx }),
            el("span", { class: "spec-cell-pip", "aria-hidden": "true" }),
          ),
          el("div", { class: "spec-cell-name mono", text: t.pqPills?.[cell.key] || cell.key }),
          el("div", { class: "spec-cell-state", text: cell.state }),
        ),
      ),
    );

    leftKids.push(
      el("div", {
        class: `vault-seal-strip spec-plate${isUnlockedVault ? " is-unlocked-vault" : ""}`,
        dataset: { lockMode },
      },
        el("div", { class: "spec-plate-head" },
          el("div", { class: "spec-plate-id" },
            buildVaultEmblemSvg(isUnlockedVault),
            el("div", { class: "spec-plate-copy" },
              el("span", { class: "vault-seal-eyebrow mono", text: t.sealEyebrow }),
              el("div", { class: "vault-seal-title", text: t.sealTitle(lockMode) }),
              el("div", { class: `vault-seal-sub${subIsProse ? " sans" : ""}`, text: t.sealSub(lockMode) }),
            ),
          ),
          plateActions,
        ),
        specMatrix,
        buildStatStrip([
          [t.entriesLabel, entriesText, true],
          [t.cacheStatus, s.unlockedCached ? t.cachedYes : t.cachedNo, true],
          [t.latestBackup, latestBkText, !hasBackup || Boolean(s.changedSinceBackup)],
        ]),
      ),
    );

    const buildStaleCallout = () => {
      if (!Array.isArray(s.staleCopies) || s.staleCopies.length === 0) return null;
      let cleanArmed = false;
      let cleanArmTimer = null;
      let cleanResetTimer = null;
      const staleRow = el("div", { class: "callout warn callout-row stale-callout" },
        el("span", { text: t.staleWarn(s.staleCopies) }),
      );
      if (canCleanStale) {
        const cleanBtn = el("button", {
          type: "button",
          class: "btn compact",
          text: t.cleanStaleBtn,
          onClick: async () => {
            if (!cleanArmed) {
              cleanArmed = true;
              cleanBtn.textContent = t.cleanStaleConfirm;
              cleanBtn.className = "btn compact danger";
              cleanBtn.disabled = true;
              cleanArmTimer = setTimeout(() => { cleanBtn.disabled = false; }, 350);
              cleanResetTimer = setTimeout(() => {
                cleanArmed = false;
                if (cleanBtn.isConnected) {
                  cleanBtn.textContent = t.cleanStaleBtn;
                  cleanBtn.className = "btn compact";
                  cleanBtn.disabled = false;
                }
              }, 4500);
              return;
            }
            clearTimeout(cleanArmTimer);
            clearTimeout(cleanResetTimer);
            cleanBtn.disabled = true;
            try {
              const res = await hk.call("clean-stale");
              const removedCount = Array.isArray(res?.removed) ? res.removed.length : s.staleCopies.length;
              showToast(t.cleanStaleDone(removedCount), "ok");
              await refreshStatus();
              renderNav();
              renderSecurityPanel();
            } catch (err) {
              cleanArmed = false;
              cleanBtn.textContent = t.cleanStaleBtn;
              cleanBtn.className = "btn compact";
              cleanBtn.disabled = false;
              showToast(err?.message || tr().actionFailed, "err");
            }
          },
        });
        staleRow.append(cleanBtn);
      }
      return staleRow;
    };

    const needsVaultUpgrade = v1Num > 0 || unfpNum > 0;
    const staleCallout = buildStaleCallout();
    if (!needsVaultUpgrade && staleCallout) leftKids.push(staleCallout);

    // Left 2: Master Key Lock Controls Card
    const lockSec = el("div", { class: "atelier-card" },
      el("div", { class: "section-head" }, el("h2", { text: t.lockSection })),
    );

    if (canLock) {
      if (lockMode === "none") {
        const lockBody = el("div", { style: "display:flex;flex-direction:column;gap:12px" });
        const modeSeg = el("div", { class: "seg subtabs", role: "radiogroup" });

        const renderLockEnableBody = () => {
          const mode = secState.lockModeChoice;
          const errP = el("p", { class: "error", role: "alert" });
          const submitEnable = async () => {
            errP.textContent = "";
            if (mode !== "hello") {
              if (pw1.input.value.length < 8) { errP.textContent = t.passTooShort; return; }
              if (pw1.input.value !== pw2.input.value) { errP.textContent = t.passMismatch; return; }
            }
            enableBtn.disabled = true;
            prepHello();
            try {
              await hk.call("lock", {
                mode,
                ...(mode !== "hello" ? { passphrase: pw1.input.value } : {}),
              });
              pw1?.clear();
              pw2?.clear();
              showToast(t.lockDone, "ok");
              await refreshStatus();
              renderNav();
              renderSecurityPanel();
            } catch (err) {
              errP.textContent = err?.message || tr().actionFailed;
              enableBtn.disabled = false;
            }
          };

          const pw1 = buildPasswordField({ labelText: t.passLabel, autocomplete: "new-password", minLength: 8, onEnter: submitEnable });
          const pw2 = buildPasswordField({ labelText: t.passConfirmLabel, autocomplete: "new-password", minLength: 8, onEnter: submitEnable });
          const enableBtn = el("button", {
            type: "button",
            class: "btn compact cta",
            text: t.enableLock,
            onClick: submitEnable,
          });

          const kids = [el("p", { class: "section-desc", text: t.modeDesc[mode] })];
          if (mode !== "hello") kids.push(el("div", { class: "form-grid" }, pw1.wrap, pw2.wrap));
          kids.push(
            el("div", { class: "callout warn", text: t.lockWarn }),
            errP,
            el("div", { class: "btn-row" }, enableBtn),
          );
          lockBody.replaceChildren(...kids);
        };

        segCtrlsToSync.push(
          hk.segmented(modeSeg, [
            ["hello", t.modeHello],
            ["passphrase", t.modePassphrase],
            ["hybrid", t.modeHybrid],
          ], secState.lockModeChoice, (val) => {
            secState.lockModeChoice = val;
            renderLockEnableBody();
          }),
        );
        renderLockEnableBody();
        lockSec.append(modeSeg, lockBody);
      } else {
        const descKey = lockMode === "passphrase" ? "passphrase" : lockMode === "hybrid" ? "hybrid" : "hello";
        lockSec.append(el("p", { class: "section-desc", text: t.modeDesc[descKey] }));
        const needsPass = lockMode === "passphrase" || lockMode === "hybrid";
        const errP = el("p", { class: "error", role: "alert" });

        let helloArmed = false;
        let helloArmTimer = null;
        let helloResetTimer = null;

        const doUnlock = async () => {
          errP.textContent = "";
          if (needsPass) {
            if (!unlockPw.input.value) { errP.textContent = t.passRequired; return; }
          } else if (!helloArmed) {
            helloArmed = true;
            unlockBtn.textContent = t.disableLockConfirm;
            unlockBtn.className = "btn compact danger";
            unlockBtn.disabled = true;
            helloArmTimer = setTimeout(() => { unlockBtn.disabled = false; }, 350);
            helloResetTimer = setTimeout(() => {
              helloArmed = false;
              if (unlockBtn.isConnected) {
                unlockBtn.textContent = t.disableLock;
                unlockBtn.className = "btn compact outline-danger";
                unlockBtn.disabled = false;
              }
            }, 5000);
            return;
          }
          clearTimeout(helloArmTimer);
          clearTimeout(helloResetTimer);
          unlockBtn.disabled = true;
          prepHello();
          try {
            await hk.call("unlock", needsPass ? { passphrase: unlockPw.input.value } : {});
            unlockPw?.clear();
            showToast(t.unlockDone, "ok");
            await refreshStatus();
            renderNav();
            renderSecurityPanel();
          } catch (err) {
            errP.textContent = err?.message || tr().actionFailed;
            helloArmed = false;
            unlockBtn.textContent = t.disableLock;
            unlockBtn.className = "btn compact outline-danger";
            unlockBtn.disabled = false;
          }
        };

        const unlockPw = needsPass
          ? buildPasswordField({ labelText: t.passUnlockLabel, autocomplete: "current-password", onEnter: doUnlock, singleWidth: true })
          : null;
        if (unlockPw) lockSec.append(unlockPw.wrap);

        const unlockBtn = el("button", {
          type: "button",
          class: "btn compact outline-danger",
          text: t.disableLock,
          onClick: doUnlock,
        });
        lockSec.append(errP, el("div", { class: "btn-row" }, unlockBtn));
      }
    }
    leftKids.push(lockSec);

    if (needsVaultUpgrade) {
      const vaultSec = el("div", { class: "atelier-card" },
        el("div", { class: "section-head" }, el("h2", { text: t.vaultSection })),
        buildStatStrip([
          [t.v2Count, String(v2Num), false],
          [t.v1Count, String(v1Num), false],
          [t.unfpCount, String(unfpNum), false],
        ]),
      );
      if (staleCallout) vaultSec.append(staleCallout);
      if (canMigrate) {
        const migBtn = el("button", {
          type: "button",
          class: "btn compact cta",
          text: t.migrateBtn,
          onClick: async () => {
            migBtn.disabled = true;
            prepHello();
            try {
              const res = await hk.call("migrate");
              showToast(t.migrateDone(res), "ok");
              await loadSecretsAndStatus();
              renderSecurityPanel();
            } catch (err) {
              migBtn.disabled = false;
              showToast(err?.message || tr().actionFailed, "err");
            }
          },
        });
        vaultSec.append(el("div", { class: "btn-row" }, migBtn));
      }
      leftKids.push(vaultSec);
    }

    // Right Column: Always-Visible Encrypted Backup & Restore Deck (#backup-deck)
    if (canBackup || canImportBackup || canKeygen) {
      const bkHead = el("div", { class: "section-head" }, el("h2", { text: t.backupSection }));
      const bkSec = el("div", { class: "atelier-card", id: "backup-deck" }, bkHead);

      const tabOpts = [];
      if (canBackup) tabOpts.push(["create", t.tabCreate]);
      if (canImportBackup) tabOpts.push(["restore", t.tabRestore]);
      if (tabOpts.length > 0 && !tabOpts.some(([k]) => k === secState.backupTab)) {
        secState.backupTab = tabOpts[0][0];
      }

      const bkBody = el("div", { style: "display:flex;flex-direction:column;gap:12px" });

      const renderCreateTab = () => {
        const modeSeg = el("div", { class: "seg subtabs", role: "radiogroup" });
        const createBody = el("div", { style: "display:flex;flex-direction:column;gap:12px" });

        const renderCreateForm = () => {
          const kids = [];
          const errP = el("p", { class: "error", role: "alert" });
          const submitBackup = async () => {
            errP.textContent = "";
            if (secState.backupMode === "passphrase") {
              if (pw1.input.value.length < 8) { errP.textContent = t.passTooShort; return; }
              if (pw1.input.value !== pw2.input.value) { errP.textContent = t.passMismatch; return; }
            }
            createBtn.disabled = true;
            prepHello();
            try {
              const res = await hk.call("backup", {
                mode: secState.backupMode,
                ...(secState.backupMode === "passphrase"
                  ? { passphrase: pw1.input.value }
                  : { pubKeyContent: secState.pubKeyContent || undefined, signKeyContent: secState.signKeyContent || undefined }),
              });
              pw1?.clear();
              pw2?.clear();
              secState.lastBackup = res;
              showToast(t.backupCreated(res), "ok");
              await Promise.all([
                refreshStatus(),
                hk.call("list-backups").then((b) => { if (Array.isArray(b)) recentBackupsData = b; else if (Array.isArray(b?.backups)) recentBackupsData = b.backups; }).catch(() => {}),
              ]);
              renderNav();
              renderSecurityPanel();
            } catch (err) {
              errP.textContent = err?.message || tr().actionFailed;
              createBtn.disabled = false;
            }
          };

          const pw1 = buildPasswordField({ labelText: t.bkPassLabel, autocomplete: "new-password", minLength: 8, onEnter: submitBackup });
          const pw2 = buildPasswordField({ labelText: t.bkPassConfirmLabel, autocomplete: "new-password", minLength: 8, onEnter: submitBackup });

          if (secState.backupMode === "passphrase") {
            kids.push(el("div", { class: "form-grid" }, pw1.wrap, pw2.wrap));
          } else {
            if (s.defaultBackupPubKey) {
              kids.push(el("div", { class: "callout ok mono", text: t.bkDefaultPubDetected(s.defaultBackupPubKey) }));
            }
            kids.push(
              el("div", { class: "form-grid" },
                buildFilePickerRow(t.bkPubLabel, ".json,.pub.json", secState.pubKeyName, (name, content) => {
                  secState.pubKeyName = name;
                  secState.pubKeyContent = content;
                  renderCreateForm();
                }, () => {
                  secState.pubKeyName = "";
                  secState.pubKeyContent = "";
                  renderCreateForm();
                }),
                buildFilePickerRow(t.bkSignLabel, ".json,.key.json", secState.signKeyName, (name, content) => {
                  secState.signKeyName = name;
                  secState.signKeyContent = content;
                  renderCreateForm();
                }, () => {
                  secState.signKeyName = "";
                  secState.signKeyContent = "";
                  renderCreateForm();
                }),
              ),
            );
          }

          const createBtn = el("button", {
            type: "button",
            class: "btn compact cta",
            onClick: submitBackup,
          }, svgIcon("download", 14), document.createTextNode(t.createBackupBtn));

          kids.push(errP, el("div", { class: "btn-row" }, createBtn));

          if (secState.lastBackup) {
            kids.push(
              el("div", { class: "callout ok" },
                el("div", { text: t.backupCreated(secState.lastBackup) }),
                el("div", { class: "path-line" },
                  el("span", { class: "path-code", text: secState.lastBackup.file }),
                  el("button", {
                    type: "button",
                    class: "btn compact",
                    text: t.copyPath,
                    onClick: async () => {
                      if (await copyPlainText(secState.lastBackup.file)) showToast(t.pathCopied, "ok");
                    },
                  }),
                  buildRevealFolderBtn(secState.lastBackup.file),
                ),
              ),
            );
          }
          createBody.replaceChildren(...kids);
        };

        const createModeCtrl = hk.segmented(modeSeg, [
          ["passphrase", t.bkPassMode],
          ["pqc", t.bkPqcMode],
        ], secState.backupMode, (val) => {
          secState.backupMode = val;
          renderCreateForm();
        });
        segCtrlsToSync.push(createModeCtrl);
        renderCreateForm();
        bkBody.replaceChildren(modeSeg, createBody);
        requestAnimationFrame(() => createModeCtrl?.sync?.(false));
      };

      const renderRestoreTab = () => {
        const kids = [];
        const handleBackupFile = async (fileName, content) => {
          secState.restoreFileName = fileName;
          secState.restoreContent = content;
          secState.restoreInspection = null;
          secState.restoreInspectError = "";
          secState.lastRestore = null;
          renderRestoreTab();
          try {
            secState.restoreInspection = await hk.call("inspect-backup", { content });
          } catch (err) {
            secState.restoreInspectError = err?.message || tr().actionFailed;
          }
          renderRestoreTab();
        };

        const bkFileInput = el("input", {
          type: "file",
          accept: ".json",
          hidden: true,
          onChange: async (e) => {
            const f = e.target.files?.[0];
            if (!f) return;
            await handleBackupFile(f.name, await f.text());
          },
        });
        const dropBox = el("div", { class: "dropzone" },
          el("div", { class: "dropzone-top" },
            el("span", { class: "dropzone-hint", text: secState.restoreFileName || t.restoreFileLabel }),
            el("button", {
              type: "button",
              class: "btn compact",
              onClick: () => bkFileInput.click(),
            }, svgIcon("upload", 14), document.createTextNode(t.chooseFile)),
            bkFileInput,
          ),
        );
        dropBox.addEventListener("dragover", (e) => { e.preventDefault(); dropBox.classList.add("dragover"); });
        dropBox.addEventListener("dragleave", () => dropBox.classList.remove("dragover"));
        dropBox.addEventListener("drop", async (e) => {
          e.preventDefault();
          dropBox.classList.remove("dragover");
          const f = e.dataTransfer?.files?.[0];
          if (!f) return;
          await handleBackupFile(f.name, await f.text());
        });
        kids.push(dropBox);

        if (secState.restoreInspectError) {
          kids.push(el("div", { class: "callout err", text: secState.restoreInspectError }));
        } else if (secState.restoreContent && !secState.restoreInspection) {
          kids.push(el("div", { class: "callout", text: t.inspecting }));
        } else if (secState.restoreInspection) {
          const info = secState.restoreInspection;
          const metaParts = [
            t.inspectVersion(info.version),
            info.mode,
            info.signed ? t.inspectSigned : t.inspectUnsigned,
            info.recipientFingerprint ? t.inspectRecipient(info.recipientFingerprint) : "",
            info.signerFingerprint ? t.inspectSigner(info.signerFingerprint) : "",
          ].filter(Boolean);
          kids.push(el("div", { class: "callout mono", text: metaParts.join(" · ") }));

          const errP = el("p", { class: "error", role: "alert" });
          const submitRestore = async () => {
            errP.textContent = "";
            if (info.mode === "passphrase") {
              if (!restorePw.input.value) {
                errP.textContent = t.passRequired;
                restorePw.input.focus();
                return;
              }
            } else if (!secState.restorePrivContent) {
              errP.textContent = t.privKeyRequired;
              return;
            }
            goBtn.disabled = true;
            prepHello();
            try {
              const res = await hk.call("import-backup", {
                content: secState.restoreContent,
                ...(info.mode === "passphrase"
                  ? { passphrase: restorePw.input.value }
                  : {
                      privateKeyContent: secState.restorePrivContent || undefined,
                      verifyPubKeyContent: secState.restoreVerifyContent || undefined,
                    }),
                overwrite: secState.restoreOverwrite,
              });
              restorePw?.clear();
              secState.lastRestore = res;
              showToast(t.restoreDone(res), "ok");
              await loadSecretsAndStatus();
              renderSecurityPanel();
            } catch (err) {
              errP.textContent = err?.message || tr().actionFailed;
              goBtn.disabled = false;
            }
          };

          const restorePw = info.mode === "passphrase"
            ? buildPasswordField({ labelText: t.restorePassLabel, autocomplete: "current-password", onEnter: submitRestore, singleWidth: true })
            : null;

          if (restorePw) {
            kids.push(restorePw.wrap);
          } else {
            kids.push(
              el("div", { class: "form-grid" },
                buildFilePickerRow(t.restorePrivLabel, ".json,.key.json", secState.restorePrivName, (name, content) => {
                  secState.restorePrivName = name;
                  secState.restorePrivContent = content;
                  renderRestoreTab();
                }, () => {
                  secState.restorePrivName = "";
                  secState.restorePrivContent = "";
                  renderRestoreTab();
                }),
                info.signed ? buildFilePickerRow(t.restoreVerifyLabel, ".json,.pub.json", secState.restoreVerifyName, (name, content) => {
                  secState.restoreVerifyName = name;
                  secState.restoreVerifyContent = content;
                  renderRestoreTab();
                }, () => {
                  secState.restoreVerifyName = "";
                  secState.restoreVerifyContent = "";
                  renderRestoreTab();
                }) : null,
              ),
            );
          }

          const owSw = el("button", { type: "button", class: "switch" });
          hk.toggle(owSw, secState.restoreOverwrite, (on) => { secState.restoreOverwrite = on; });
          kids.push(el("div", { class: "opt-row" }, el("span", { class: "opt-label", text: t.restoreOverwrite }), owSw));

          const goBtn = el("button", {
            type: "button",
            class: "btn compact cta",
            text: t.restoreBtn,
            onClick: submitRestore,
          });
          kids.push(errP, el("div", { class: "btn-row" }, goBtn));
        }

        if (secState.lastRestore) {
          kids.push(el("div", { class: "callout ok", text: t.restoreDone(secState.lastRestore) }));
        }
        bkBody.replaceChildren(...kids);
      };

      const renderActiveBackupTab = () => {
        if (secState.backupTab === "create" && canBackup) renderCreateTab();
        else if (secState.backupTab === "restore" && canImportBackup) renderRestoreTab();
      };

      if (tabOpts.length > 1) {
        const subSeg = el("div", { class: "seg subtabs", role: "radiogroup" });
        segCtrlsToSync.push(
          hk.segmented(subSeg, tabOpts, secState.backupTab, (val) => {
            secState.backupTab = val;
            renderActiveBackupTab();
          }),
        );
        bkHead.append(subSeg);
      }
      renderActiveBackupTab();
      bkSec.append(bkBody);

      // Recent Backups Ledger (gracefully shown only if backend list-backups returned files)
      if (Array.isArray(recentBackupsData) && recentBackupsData.length > 0) {
        const rows = recentBackupsData.slice(0, 6).map((b) => {
          const fname = b.name || (b.path ? b.path.split(/[\\/]/).pop() : "backup.json");
          const metaParts = [
            b.mtime ? new Date(b.mtime).toLocaleString() : (b.at ? new Date(b.at).toLocaleString() : ""),
            typeof b.size === "number" ? formatBytes(b.size) : "",
          ].filter(Boolean);
          const row = el("div", {
            class: "backup-file-row",
            style: b.path ? "cursor:pointer" : undefined,
            title: b.path || fname,
            onClick: async (e) => {
              if (e.target.closest("button") || !b.path) return;
              if (canRevealPath) {
                try {
                  await hk.call("reveal-path", { path: b.path });
                } catch (err) {
                  showToast(err?.message || tr().actionFailed, "err");
                }
              } else if (await copyPlainText(b.path)) {
                showToast(t.pathCopied, "ok");
              }
            },
          },
            el("div", { class: "backup-file-meta" },
              el("span", { class: "backup-file-name", text: fname }),
              metaParts.length ? el("span", { class: "backup-file-sub", text: metaParts.join(" · ") }) : null,
            ),
            b.path ? buildRevealFolderBtn(b.path) : null,
          );
          return row;
        });
        bkSec.append(
          el("div", { class: "recent-backups" },
            el("span", { class: "recent-backups-head", text: t.recentBackupsTitle }),
            ...rows,
          ),
        );
      }

      // Collapsible CNSA 2.0 PQC Keypair Generator
      if (canKeygen) {
        const kgBody = el("div", { class: "keygen-body", hidden: !secState.keygenOpen });
        const kgToggle = el("button", {
          type: "button",
          class: "disclosure-btn",
          "aria-expanded": String(secState.keygenOpen),
          onClick: () => {
            secState.keygenOpen = !secState.keygenOpen;
            kgToggle.setAttribute("aria-expanded", String(secState.keygenOpen));
            kgBody.hidden = !secState.keygenOpen;
          },
        },
          el("span", { text: t.keygenToggle }),
          svgIcon("chevronDown", 15),
        );

        const renderKeygenBody = () => {
          const errP = el("p", { class: "error", role: "alert" });
          const submitKeygen = async () => {
            errP.textContent = "";
            const prefix = nameInput.value.trim() || "hushkey-pqc";
            secState.keygenName = prefix;
            genBtn.disabled = true;
            try {
              const res = await hk.call("keygen", { name: prefix });
              secState.lastKeygen = res;
              showToast(t.keygenDone, "ok");
              renderKeygenBody();
            } catch (err) {
              errP.textContent = err?.message || tr().actionFailed;
              genBtn.disabled = false;
            }
          };

          const nameInput = el("input", {
            type: "text",
            class: "mono-input",
            value: secState.keygenName,
            placeholder: t.keygenNameHint,
            onInput: (e) => { secState.keygenName = e.target.value; },
            onKeydown: (e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                submitKeygen();
              }
            },
          });

          const genBtn = el("button", {
            type: "button",
            class: "btn compact",
            onClick: submitKeygen,
          }, svgIcon("key", 14), document.createTextNode(t.keygenBtn));

          const kgKids = [
            el("p", { class: "section-desc", text: t.keygenDesc }),
            el("div", { class: "mini-field pw-single" }, el("label", { text: t.keygenNameLabel }), nameInput),
            errP,
            el("div", { class: "btn-row" }, genBtn),
          ];

          if (secState.lastKeygen) {
            const res = secState.lastKeygen;
            const copyLine = (label, val, btnLabel, toastMsg, allowReveal) =>
              el("div", {},
                el("div", { class: "keygen-result-label", text: label }),
                el("div", { class: "path-line" },
                  el("span", { class: "path-code", text: val }),
                  el("button", {
                    type: "button",
                    class: "btn compact",
                    text: btnLabel,
                    onClick: async () => {
                      if (await copyPlainText(val)) showToast(toastMsg, "ok");
                    },
                  }),
                  allowReveal ? buildRevealFolderBtn(val) : null,
                ),
              );

            kgKids.push(
              el("div", { class: "callout ok keygen-result" },
                el("div", { text: t.keygenDone }),
                res.fingerprint ? copyLine(t.keygenFpLabel, res.fingerprint, t.copyFp, t.fpCopied, false) : null,
                res.publicPath ? copyLine(t.keygenPubLabel, res.publicPath, t.copyPath, t.pathCopied, true) : null,
                res.privatePath ? copyLine(t.keygenPrivLabel, res.privatePath, t.copyPath, t.pathCopied, true) : null,
              ),
            );
          }

          kgBody.replaceChildren(...kgKids);
        };

        renderKeygenBody();
        bkSec.append(el("div", { class: "keygen-wrap" }, kgToggle, kgBody));
      }

      rightKids.push(bkSec);
    }

    const grid = rightKids.length > 0
      ? el("div", { class: "broadsheet-grid" },
          el("div", { class: "broadsheet-col" }, ...leftKids),
          el("div", { class: "broadsheet-col" }, ...rightKids),
        )
      : el("div", { class: "broadsheet-col" }, ...leftKids);

    panel.replaceChildren(grid);
    panel.hidden = false;
    requestAnimationFrame(() => {
      for (const ctrl of segCtrlsToSync) ctrl?.sync?.(false);
      focusBackupDeckIfPending();
    });
  };

  // ---- Clients & Diagnostics Broadsheet Panel (2-Column >= 1040px + Collapsed CNSA 2.0 Bar) ----
  const runSetupAction = async (payload) => {
    if (setupBusy) return;
    setupBusy = true;
    if (view === "clients") renderClientsPanel();
    try {
      setupSummary = await hk.call("setup", payload);
      await loadClientsAndDoctor();
      renderNav();
    } catch (err) {
      showToast(err?.message || tr().actionFailed, "err");
    } finally {
      setupBusy = false;
      if (view === "clients") renderClientsPanel();
    }
  };

  const buildHttpStatusStrip = () => {
    const t = tr().clients;
    const h = httpStatusData;
    const up = Boolean(h?.reachable);
    let hostLabel = "127.0.0.1:18488";
    if (h?.url) {
      try { hostLabel = new URL(h.url).host; } catch {}
    }

    const left = el("div", { class: "http-strip-left" },
      el("span", { class: `http-dot${up ? " up" : ""}`, "aria-hidden": "true" }),
      el("span", { class: "http-title", text: t.httpTitle }),
      !up ? el("span", { style: "font-size:12px;color:var(--ink-3)", text: t.httpIdle }) : null,
    );

    const meta = el("div", { class: "http-meta" });
    if (up) {
      const parts = [el("span", { text: hostLabel })];
      if (h.version) {
        parts.push(
          el("span", {
            class: h.versionMismatch ? "warn" : "",
            text: h.versionMismatch ? t.httpVersionDrift(h.version) : `v${h.version}`,
          }),
        );
      }
      if (typeof h.hardened === "boolean") {
        parts.push(el("span", { class: h.hardened ? "" : "warn", text: h.hardened ? t.hardenedOk : t.hardenedMissing }));
      }
      if (typeof h.activeRequests === "number" && h.activeRequests > 0) {
        parts.push(el("span", { text: t.httpActive(h.activeRequests) }));
      }
      parts.forEach((p, idx) => {
        if (idx > 0) meta.append(document.createTextNode(" · "));
        meta.append(p);
      });
    }

    return el("div", { class: "http-strip" }, left, up ? meta : null);
  };

  const buildAutostartStrip = () => {
    const t = tr().clients;
    const enabled = Boolean(autostartData?.enabled);
    const sw = el("button", {
      type: "button",
      id: "autostart-switch",
      class: "switch",
      disabled: autostartBusy,
      "aria-labelledby": "autostart-title",
      "aria-describedby": "autostart-desc",
      title: enabled ? t.autostartOn : t.autostartOff,
    });
    hk.toggle(sw, enabled, async (on) => {
      if (autostartBusy) {
        sw.setAttribute("aria-checked", String(enabled));
        return;
      }
      autostartBusy = true;
      sw.disabled = true;
      try {
        const res = await hk.call("autostart", { enabled: on });
        autostartData = res && typeof res.supported === "boolean"
          ? res
          : { ...(autostartData || { supported: true }), enabled: on };
        if (autostartData?.supported !== false) {
          const msg = autostartData?.enabled ? tr().clients.autostartEnabledToast : tr().clients.autostartDisabledToast;
          showToast(msg, "ok");
          announce(msg);
        }
      } catch (err) {
        sw.setAttribute("aria-checked", String(enabled));
        showToast(err?.message || tr().actionFailed, "err");
      } finally {
        autostartBusy = false;
        if (view === "clients") {
          const hadFocus = document.activeElement === sw;
          renderClientsPanel();
          if (hadFocus) $("autostart-switch")?.focus();
        }
      }
    });

    return el("div", { class: "autostart-strip" },
      el("div", { class: "autostart-copy" },
        el("span", { class: "autostart-title", id: "autostart-title", text: t.autostartTitle }),
        el("p", { class: "autostart-desc", id: "autostart-desc", text: t.autostartDesc }),
      ),
      sw,
    );
  };

  const renderClientsPanel = () => {
    const panel = $("panel-clients");
    const t = tr().clients;

    $("title").textContent = t.title;
    $("count").textContent = "";
    $("view-mode-seg").hidden = true;
    $("density-btn").hidden = true;
    $("select-mode-btn").hidden = true;
    $("add-btn").hidden = true;
    $("health-ribbon").hidden = true;
    $("group-strip-wrap").hidden = true;
    $("filter-bar").hidden = true;
    $("batch-bar").hidden = true;
    $("list").hidden = true;
    $("panorama-grid").hidden = true;
    $("activity-more-wrap").hidden = true;
    syncWorkbenchSplit();

    const leftKids = [];
    const rightKids = [];

    if (canHttpStatus) leftKids.push(buildHttpStatusStrip());
    if (canAutostart && autostartData?.supported) leftKids.push(buildAutostartStrip());

    // AI Clients Ledger Card
    const clientsSec = el("div", { class: "atelier-card" });
    const headRow = el("div", { class: "section-head" }, el("h2", { text: t.clientsSection }));
    if (canSetup) {
      headRow.append(
        el("div", { class: "btn-row" },
          el("button", {
            type: "button",
            class: "btn compact ghost-btn",
            disabled: setupBusy,
            text: t.previewAll,
            onClick: () => runSetupAction({ all: true, repair: true, dryRun: true }),
          }),
          el("button", {
            type: "button",
            class: "btn compact cta",
            disabled: setupBusy,
            text: t.setupAll,
            onClick: () => runSetupAction({ all: true, repair: true }),
          }),
        ),
      );
    }
    clientsSec.append(headRow, el("p", { class: "section-desc", text: t.clientsDesc }));

    const list = Array.isArray(clientsData) ? clientsData : Array.isArray(doctorData?.clients) ? doctorData.clients : [];
    if (list.length === 0) {
      clientsSec.append(el("div", { class: "empty", text: t.noClients }));
    } else {
      for (const c of list) {
        const stateCls = c.state === "here" ? "ok" : c.state === "elsewhere" ? "warn" : "";
        const stateText = c.state === "here" ? t.stateHere : c.state === "elsewhere" ? t.stateElsewhere : t.stateAbsent;
        const transport = c.transport ? String(c.transport).toUpperCase() : c.isHttp ? "HTTP" : (c.state !== "absent" ? "STDIO" : "");

        const rowHead = el("div", { class: "client-head" },
          el("span", { class: "client-name", text: c.client }),
          el("span", { class: `inline-status ${stateCls}` }, el("span", { class: "dot" }), document.createTextNode(stateText)),
          transport ? el("span", { class: `client-tag${transport === "HTTP" ? " is-http" : " is-stdio"}`, text: transport }) : null,
          c.state === "here" && !c.hardened
            ? el("span", { class: "inline-status warn", text: t.hardenedMissing })
            : null,
        );

        const row = el("div", { class: "client-row" },
          el("div", { class: "client-info" },
            rowHead,
            el("div", { class: "client-path", text: c.path, title: c.path }),
          ),
        );

        if (canSetup && (c.state !== "here" || !c.hardened)) {
          const isRepair = c.state === "elsewhere" || (c.state === "here" && !c.hardened);
          row.append(
            el("button", {
              type: "button",
              class: "btn compact",
              disabled: setupBusy,
              text: isRepair ? t.btnRepair : t.btnRegister,
              onClick: () => runSetupAction({ client: c.client, repair: isRepair }),
            }),
          );
        }
        clientsSec.append(row);
      }
    }

    if (setupSummary) {
      const prefix = setupSummary.dryRun ? t.dryRunPrefix : t.appliedPrefix;
      const lines = (setupSummary.results || []).map((r) => {
        const act = t.actLabels[r.action] || r.action;
        return `${r.client}: ${act}${r.detail ? ` (${r.detail})` : ""}`;
      });
      clientsSec.append(el("div", { class: "callout ok", text: `${prefix}: ${lines.join(" · ")}` }));
    }
    leftKids.push(clientsSec);

    // Right Column: Collapsed Single-Bar CNSA 2.0 Readiness + Environment Diagnostics & Warnings
    if (canDoctor && doctorData) {
      const doc = doctorData;
      const docSec = el("div", { class: "atelier-card" },
        el("div", { class: "section-head" },
          el("h2", { text: t.doctorSection }),
          el("span", { class: `inline-status ${doc.healthy ? "ok" : "err"}` },
            el("span", { class: "dot" }),
            document.createTextNode(doc.healthy ? t.healthy : t.unhealthy),
          ),
        ),
      );

      const c = doc.crypto || {};
      const algos = [
        ["AES-256-GCM", c.aes256Gcm],
        ["SHA-512", c.sha512],
        ["Argon2id", c.argon2id],
        ["ML-KEM-1024", c.mlKem1024],
        ["ML-DSA-87", c.mlDsa87],
      ];
      const allReady = algos.every(([, ok]) => Boolean(ok));

      docSec.append(
        el("div", { class: "cnsa-bar" },
          el("div", { class: "cnsa-bar-head" },
            el("span", { class: "cnsa-bar-title", text: t.cnsaTitle }),
            el("span", { class: `inline-status ${allReady ? "ok" : "warn"}` },
              el("span", { class: "dot" }),
              document.createTextNode(allReady ? t.cnsaReady : t.cnsaPartial),
            ),
          ),
          el("div", { class: "cnsa-algos" },
            ...algos.map(([algoName, ok]) =>
              el("span", { class: `cnsa-algo${ok ? "" : " missing"}`, title: ok ? t.statusOk : t.statusMissing },
                el("span", { class: "cnsa-algo-dot", "aria-hidden": "true" }),
                el("span", { text: algoName }),
              ),
            ),
          ),
        ),
      );

      const winInfo = doc.window || {};
      const winText = winInfo.kind === "native"
        ? `native${winInfo.version ? ` v${winInfo.version}` : ""}`
        : (winInfo.kind || "default");
      const shellsText = Array.isArray(doc.shells?.available)
        ? doc.shells.available.map((sh) => (sh === doc.shells.default ? `${sh} (${t.defaultTag})` : sh)).join(", ")
        : "-";

      const envRows = [
        [t.openssl, `${doc.openssl || "-"}${doc.openssl35Plus ? " (3.5+)" : ""}`],
        [t.node, `v${doc.node || "-"}`],
        [t.windowBackend, winText],
        [t.shells, shellsText],
        [t.activityTotal, String(doc.activityCount ?? 0)],
      ];
      if (vaultStatusData?.dataDir) envRows.push([t.dataDir, vaultStatusData.dataDir]);

      const tbody = el("tbody", {},
        ...envRows.map(([k, v]) => el("tr", {}, el("th", { text: k }), el("td", { text: v }))),
      );
      docSec.append(el("table", { class: "spec-table" }, tbody));

      if (winInfo.versionMismatch) {
        docSec.append(el("div", { class: "callout warn", text: t.windowMismatch(winInfo.version, doc.version) }));
      }
      if (Array.isArray(doc.warnings) && doc.warnings.length > 0) {
        docSec.append(el("ul", { class: "warn-list" }, ...doc.warnings.map((w) => el("li", { text: w }))));
      } else {
        docSec.append(el("div", { class: "callout", text: t.noWarnings }));
      }
      rightKids.push(docSec);
    }

    const layout = rightKids.length > 0
      ? el("div", { class: "broadsheet-grid" },
          el("div", { class: "broadsheet-col" }, ...leftKids),
          el("div", { class: "broadsheet-col" }, ...rightKids),
        )
      : el("div", { class: "broadsheet-col" }, ...leftKids);

    panel.replaceChildren(layout);
    panel.hidden = false;
  };

  // ---- View Dispatcher ----
  const renderView = () => {
    $("panel-import").hidden = view !== "import";
    $("panel-security").hidden = view !== "security";
    $("panel-clients").hidden = view !== "clients";
    if (view === "secrets") renderSecretsList();
    else if (view === "activity") renderActivityList();
    else if (view === "import") renderImportPanel();
    else if (view === "security") renderSecurityPanel();
    else if (view === "clients") renderClientsPanel();
  };

  // ---- Data Loading ----
  const refreshStatus = async () => {
    if (!canStatus) return;
    vaultStatusData = await hk.call("status").catch(() => null);
    renderStatus();
  };

  const loadSecretsAndStatus = async () => {
    try {
      const [secrets, status] = await Promise.all([
        hk.call("list"),
        canStatus ? hk.call("status").catch(() => null) : null,
      ]);
      allSecrets = Array.isArray(secrets) ? secrets : [];
      if (canStatus) vaultStatusData = status;
    } catch (err) {
      showToast(err?.message || tr().actionFailed, "err");
    } finally {
      initialLoading = false;
      renderStatus();
      renderNav();
      renderGroupStrip();
      renderFilterPopover();
      renderSortPopover();
      if (view === "secrets") renderSecretsList();
      syncVaultMood();
    }
  };

  const PAGE_SIZE = 100;
  const loadActivity = async (reset = true) => {
    if (!canActivity) return;
    if (!reset && activityLoadingMore) return;
    activityLoadingMore = !reset;
    if (!reset && view === "activity") renderActivityList();
    try {
      const offset = reset ? 0 : allEvents.length;
      const q = $("search").value.trim();
      const params = { limit: PAGE_SIZE, offset };
      if (activitySecretFilter) params.name = activitySecretFilter;
      if (activityCat !== "all") params.category = activityCat;
      if (activityOnlyBad) params.badOnly = true;
      if (activityClientFilter) params.client = activityClientFilter;
      if (q) params.query = q;
      const batch = await hk.call("activity", params);
      const items = Array.isArray(batch) ? batch : [];
      if (reset) allEvents = items;
      else allEvents = [...allEvents, ...items];
      activityLoadedOnce = true;
      activityHasMore = items.length >= PAGE_SIZE;
    } catch (err) {
      showToast(err?.message || tr().actionFailed, "err");
    } finally {
      activityLoadingMore = false;
      if (view === "activity") renderActivityList();
    }
  };

  const loadClientsAndDoctor = async () => {
    try {
      const [clients, doc, http, autostart] = await Promise.all([
        canClients ? hk.call("clients").catch(() => null) : null,
        canDoctor ? hk.call("doctor").catch(() => null) : null,
        canHttpStatus ? hk.call("http-status").catch(() => null) : null,
        canAutostart ? hk.call("autostart-status").catch(() => null) : null,
      ]);
      if (Array.isArray(clients)) clientsData = clients;
      if (doc) doctorData = doc;
      if (canHttpStatus) httpStatusData = http;
      if (canAutostart) autostartData = autostart;
      renderNav();
      if (view === "clients") renderClientsPanel();
    } catch (err) {
      showToast(err?.message || tr().actionFailed, "err");
    }
  };

  const reloadCurrentView = async (notify = false) => {
    await refreshStatus();
    renderNav();
    if (view === "secrets") await loadSecretsAndStatus();
    else if (view === "activity") await loadActivity(true);
    else if (view === "security") renderSecurityPanel();
    else if (view === "clients") await loadClientsAndDoctor();
    else if (view === "import") renderImportPanel();
    if (notify) showToast(tr().titlebar.refreshed, "ok");
  };

  // ---- Search Input & Global Shortcuts ----
  $("search").addEventListener("input", () => {
    syncSearchClear();
    if (view === "secrets") {
      renderSecretsList();
    } else if (view === "activity") {
      renderActivityList();
      clearTimeout(activitySearchTimer);
      activitySearchTimer = setTimeout(() => {
        if (view === "activity") loadActivity(true);
      }, 180);
    }
  });

  window.addEventListener("keydown", (e) => {
    if (hk.finished || e.isComposing) return;
    const mod = e.ctrlKey || e.metaKey;
    const k = (e.key || "").toLowerCase();
    if (e.key === "F5" || (mod && k === "r")) {
      e.preventDefault();
      e.stopPropagation();
      reloadCurrentView(true);
    }
  }, { capture: true });

  document.addEventListener("keydown", (e) => {
    if (hk.finished || e.isComposing) return;
    const k = (e.key || "").toLowerCase();
    const inEditable = Boolean(e.target?.closest?.("input, textarea, select"));

    if ((e.ctrlKey || e.metaKey) && k === "k") {
      e.preventDefault();
      openCmdPalette();
      return;
    }

    if (((e.ctrlKey || e.metaKey) && k === "f") || (e.key === "/" && !inEditable && !e.ctrlKey && !e.metaKey && !e.altKey)) {
      if (!$("search-wrap").hidden && $("editor").hidden && $("cmd-palette").hidden && $("dupe-modal").hidden && $("ctx-menu").hidden) {
        e.preventDefault();
        $("search").focus();
        $("search").select();
      }
      return;
    }

    if (
      view === "secrets" &&
      !inEditable &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      $("editor").hidden &&
      $("cmd-palette").hidden &&
      $("dupe-modal").hidden &&
      $("ctx-menu").hidden &&
      $("filter-popover").hidden &&
      $("sort-popover").hidden &&
      !e.target?.closest?.("#views, .seg, .mode-seg")
    ) {
      const visible = getFilteredSecrets();
      if (!visible.length) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const curIdx = visible.findIndex((s) => s.name === selectedSecretName);
        const delta = e.key === "ArrowDown" ? 1 : -1;
        const nextIdx = curIdx === -1 ? 0 : (curIdx + delta + visible.length) % visible.length;
        selectActiveSecret(visible[nextIdx].name, { scrollRow: true, openSheet: false });
        return;
      }
      const activeSecret = visible.find((s) => s.name === selectedSecretName) || visible[0];
      if (!activeSecret) return;

      // Shift+C: instant zero-unlock copy of $env:<NAME>
      if (e.shiftKey && k === "c") {
        e.preventDefault();
        const expr = `$env:${activeSecret.name}`;
        copyPlainText(expr).then((ok) => {
          if (ok) showToast(tr().secrets.copiedSnippetToast(expr), "ok");
        });
        return;
      }
      if (e.shiftKey) return;

      if (k === "c") {
        e.preventDefault();
        copySecretByName(activeSecret.name).catch((err) => showToast(err?.message || tr().actionFailed, "err"));
      } else if (k === "v") {
        e.preventDefault();
        selectActiveSecret(activeSecret.name, { openSheet: true });
        triggerSelectedReveal();
      } else if (k === "e" && canSave) {
        e.preventDefault();
        openEditor(activeSecret);
      } else if (k === "g" && canActivity) {
        e.preventDefault();
        jumpToActivityForSecret(activeSecret.name);
      }
    }
  });

  // Security & desktop presence: auto-hide plaintext and dismiss floating menus on blur
  window.addEventListener("blur", () => {
    document.body.classList.add("unfocused");
    hideActivePlain();
    hideToast();
    closeCtxMenu();
    closeFilterPopovers();
  });
  window.addEventListener("focus", () => {
    document.body.classList.remove("unfocused");
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      hideActivePlain();
      closeCtxMenu();
      closeFilterPopovers();
    }
  });

  // Layered Enter & Escape handling
  hk.keys(
    () => {
      if (!$("cmd-palette").hidden || !$("dupe-modal").hidden || !$("ctx-menu").hidden) return;
      if (!$("editor").hidden && $("editor").contains(document.activeElement)) {
        saveEditor(pendingOverwrite);
        return;
      }
      // On Secrets list, Enter focuses the Inspector's reveal/copy action!
      if (
        view === "secrets" &&
        $("editor").hidden &&
        $("filter-popover").hidden &&
        $("sort-popover").hidden &&
        selectedSecretName &&
        !document.activeElement?.closest?.("input, textarea, select, #views, .seg, .mode-seg, #inspector")
      ) {
        if (!desktopSplitMQ.matches || secretsLayout === "panorama") {
          selectActiveSecret(selectedSecretName, { openSheet: true });
        }
        const target = $("inspector").querySelector(".insp-reveal-btn, .insp-copy-btn");
        target?.focus();
      }
    },
    () => {
      if (!$("ctx-menu").hidden) return closeCtxMenu();
      if (!$("filter-popover").hidden || !$("sort-popover").hidden) return closeFilterPopovers();
      if (!$("cmd-palette").hidden) return closeCmdPalette(true);
      if (!$("dupe-modal").hidden) return closeDupeModal(true);
      if (!$("ed-gen-menu").hidden) return closeGenMenu();
      if (!$("editor").hidden) return requestCloseEditor(true);
      if (inlineRotateActive) {
        inlineRotateActive = false;
        renderInspector();
        return;
      }
      if ((!desktopSplitMQ.matches || secretsLayout === "panorama") && inspectorSheetOpen) return closeInspectorSheet();
      if (batchGroupOpen) {
        batchGroupOpen = false;
        renderSecretsList();
        return;
      }
      if (selectMode) return exitSelectMode(true);
      if (view === "activity" && activitySecretFilter) {
        activitySecretFilter = "";
        loadActivity(true);
        return;
      }
      if (!$("search-wrap").hidden && $("search").value) {
        $("search").value = "";
        syncSearchClear();
        if (view === "secrets") renderSecretsList();
        else if (view === "activity") loadActivity(true);
        return;
      }
      hk.decline();
    },
  );

  // ---- Instant Startup Bootstrap ----
  const showWindowFast = () => {
    if (fittedOnce) return;
    fittedOnce = true;
    const maxH = Math.min(720, Math.round((screen.availHeight || 900) * 0.86));
    if (typeof hk.showFast === "function") {
      hk.showFast(1080, maxH);
    } else {
      hk.fit(1080, maxH);
    }
    document.body.classList.add("fitted");
  };

  applyChromeLabels();
  renderNav();
  renderFilterPopover();
  renderSortPopover();
  renderActivityFilterChips();
  renderSecretsList();
  showWindowFast();
  loadSecretsAndStatus().then(() => {
    if (view === "activity" && !activityLoadedOnce) loadActivity(true);
  });
})();
