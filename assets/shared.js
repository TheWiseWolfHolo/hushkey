// Shared by every hushkey window. Expects `req` (the injected request) to be defined first.
const hk = (() => {
  const $ = (id) => document.getElementById(id);
  const CJK = /[㐀-鿿]/;
  const detectCjk = () => {
    if (req.purpose && CJK.test(req.purpose)) return true;
    if (req.command && CJK.test(req.command)) return true;
    const secrets = Array.isArray(req.secrets) ? req.secrets : [];
    const purposes = secrets.map((s) => s && s.purpose).filter(Boolean);
    if (!purposes.length) return false;
    if (secrets.length <= 2) return purposes.some((p) => CJK.test(p));
    // Bulk prompts (e.g. `hushkey dump` with 45 secrets): require majority CJK so one Chinese
    // description doesn't flip an English locale dialog unexpectedly.
    const hits = purposes.filter((p) => CJK.test(p)).length;
    return hits * 2 >= purposes.length;
  };
  const navLangs = Array.isArray(navigator.languages) && navigator.languages.length
    ? navigator.languages
    : navigator.language
      ? [navigator.language]
      : [];
  const primaryLocale = navLangs[0] || req.sysLang || "";
  // Follow explicit HUSHKEY_LANG and persisted UI preference first, then primary browser/host locale and weighted prompt CJK text.
  const explicitLang = (req && (req.lang || req.prefLang)) || "";
  const lang = explicitLang || (/^zh/i.test(primaryLocale) || detectCjk() ? "zh" : "en");
  const zh = /^zh/i.test(lang);
  document.documentElement.lang = zh ? "zh-CN" : "en";
  if (window.__hkNative?.dwmBorder) {
    document.documentElement.classList.add("dwm-border");
  }
  if (req && (req.theme === "light" || req.theme === "dark")) {
    document.documentElement.dataset.theme = req.theme;
  }

  const withoutTransitions = (fn) => {
    const style = document.createElement("style");
    style.textContent = "*, *::before, *::after { transition: none !important; animation: none !important; }";
    document.head.appendChild(style);
    try {
      fn();
    } finally {
      void getComputedStyle(document.documentElement).opacity;
      requestAnimationFrame(() => style.remove());
    }
  };

  // Defense-in-depth: block reload/print hotkeys so one-shot pages never hit HTTP 410 session death.
  document.addEventListener("keydown", (e) => {
    const mod = e.ctrlKey || e.metaKey;
    const k = (e.key || "").toLowerCase();
    if (e.key === "F5" || (mod && (k === "r" || k === "p"))) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, { capture: true });

  const base = location.pathname.replace(/\/$/, "");
  const post = (action, body, extra) =>
    fetch(`${base}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Hushkey-Session": req.session },
      body: JSON.stringify(body ?? {}),
      ...extra,
    });
  /** POSTs and returns the JSON reply; throws with the server's error code on failure. */
  const call = async (action, body) => {
    const res = await post(action, body);
    const data = res.status === 204 ? {} : await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || String(res.status)), { code: data.error });
    return data;
  };

  // Inside hushkey-window there is no title bar: the page drags, sizes and closes the window itself.
  const native = window.ipc && typeof window.ipc.postMessage === "function" ? window.ipc : null;
  const send = (msg) => native?.postMessage(msg);
  let revealTimer = null;
  const revealMain = () => {
    clearTimeout(revealTimer);
    revealTimer = null;
    document.documentElement.classList.remove("native-pending");
  };
  const scheduleRevealFallback = () => {
    if (!native || revealTimer || !document.documentElement.classList.contains("native-pending")) return;
    revealTimer = setTimeout(revealMain, 180);
  };
  if (native) {
    document.body.classList.add("native");
    if (window.__hkNative && !window.__hkNative.restoredBounds) {
      document.documentElement.classList.add("native-pending");
    }
    window.__hkRevealed = revealMain;
    if (req && (req.theme === "light" || req.theme === "dark")) {
      native.postMessage(`theme:${req.theme}`);
    }
  }
  window.addEventListener("blur", () => document.body.classList.toggle("unfocused", true));
  window.addEventListener("focus", () => document.body.classList.toggle("unfocused", false));
  const setTheme = (mode) => {
    const next = mode === "light" || mode === "dark" ? mode : "auto";
    withoutTransitions(() => {
      if (next === "auto") delete document.documentElement.dataset.theme;
      else document.documentElement.dataset.theme = next;
    });
    native?.postMessage(`theme:${next}`);
  };
  const setVaultMood = (mood) => {
    document.documentElement.dataset.vaultMood = mood || "calm";
  };
  const allowForeground = () => send("allow-foreground");
  const hide = () => {
    allowForeground();
    send("hide");
  };
  const unhide = () => send("unhide");
  let finished = false;
  let ping;
  let expiry;
  let countdown;
  const close = () => {
    finished = true;
    clearInterval(ping);
    clearTimeout(expiry);
    clearInterval(countdown);
    for (const el of document.querySelectorAll("input, textarea")) el.value = "";
    return native ? native.postMessage("close") : window.close();
  };
  const NO_DRAG = "input, button, textarea, select, a, label, .field, .selectable, h1, pre, .item, .event, .env-box, .uses, .toast, .editor, .drawer, .sidebar, .table-wrap, [data-no-drag]";
  const onScrollbar = (e) => {
    const el = e.target;
    if (!(el instanceof HTMLElement) || el === document.documentElement || el === document.body) return false;
    return (
      (el.scrollHeight > el.clientHeight && e.offsetX >= el.clientWidth) ||
      (el.scrollWidth > el.clientWidth && e.offsetY >= el.clientHeight)
    );
  };
  document.addEventListener("mousedown", (e) => {
    if (!native || e.button !== 0) return;
    if (onScrollbar(e)) return;
    if (e.target instanceof Element && e.target.closest(NO_DRAG)) return;
    native.postMessage("drag");
  });

  // A prompt that waits on the user makes itself heard: a system sound and a taskbar flash when
  // it appears, and once more if nobody has touched the window after a while.
  let touched = false;
  let announced = false;
  for (const type of ["pointerdown", "keydown", "wheel"]) document.addEventListener(type, () => (touched = true), { capture: true, passive: true });
  const callAttention = () => {
    if (announced || !native || !req.timeoutSeconds) return;
    announced = true;
    native.postMessage("attention");
    setTimeout(() => touched || finished || native.postMessage("attention"), 25_000);
  };

  const oneFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
  const watchResize = () => {
    let timer = 0;
    let done = () => {};
    const promise = new Promise((resolve) => {
      done = () => {
        clearTimeout(timer);
        window.removeEventListener("resize", done);
        resolve();
      };
      window.addEventListener("resize", done);
      timer = setTimeout(done, 250);
    });
    return { promise, cancel: done };
  };
  /** Sizes the window to `main`, capped at `maxHeight`, and centers it. */
  const fit = async (width = 440, maxHeight = 720) => {
    const main = $("main");
    const want = () => Math.min(maxHeight, Math.ceil(main.scrollHeight));
    if (native) {
      // A frameless window with a shadow comes out about a title bar taller than asked, and by a
      // different amount while hidden, so show it first and then correct against the real viewport.
      let ask = want();
      let pending = watchResize();
      try {
        send(`fit:${width},${ask}`);
        send("ready");
        callAttention();
        await oneFrame();
        for (let round = 0; round < 3; round++) {
          if (Math.abs(want() - window.innerHeight) <= 1) break;
          await pending.promise;
          const off = want() - window.innerHeight;
          if (Math.abs(off) <= 1) break;
          ask += off;
          pending = watchResize();
          send(`fit:${width},${ask}`);
        }
      } finally {
        pending.cancel();
      }
      send("show");
      scheduleRevealFallback();
      return;
    }
    // Browser app windows allow resizing themselves; regular tabs ignore it.
    const outerW = width + (window.outerWidth - window.innerWidth);
    const outerH = want() + (window.outerHeight - window.innerHeight);
    try {
      window.resizeTo(outerW, outerH);
      window.moveTo(
        Math.round(screen.availLeft + (screen.availWidth - outerW) / 2),
        Math.round(screen.availTop + (screen.availHeight - outerH) / 2.4),
      );
    } catch {}
  };
  const fitWhenReady = (width, maxHeight) => (document.fonts?.ready ?? Promise.resolve()).then(() => fit(width, maxHeight));

  const twoFrames = () =>
    new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

  /** Fast-path show for resizable Control Center windows: skips settled() loops and restores bounds instantly. */
  const showFast = async (width = 1080, maxHeight = 720) => {
    if (!native) return;
    if (!window.__hkNative?.restoredBounds) {
      const targetW = Math.max(520, Math.round(width));
      const targetH = Math.max(380, Math.round(maxHeight));
      native.postMessage(`fit:${targetW},${targetH}`);
    }
    native.postMessage("ready");
    callAttention();
    await twoFrames();
    native.postMessage("show");
    scheduleRevealFallback();
  };

  // The process that asked can go away (the agent was closed, or it cancelled the request). Nobody
  // is waiting for an answer then, so the window closes instead of staying on top of the screen.
  let misses = 0;
  const orphaned = () => {
    if (finished) return;
    close();
  };
  const persistent = req.timeoutSeconds == null;
  const maxMisses = persistent ? 6 : 2;
  ping = setInterval(
    () =>
      post("alive").then(
        (res) => {
          if (res.ok) {
            misses = 0;
            return;
          }
          if (!persistent || res.status === 403 || res.status === 404 || res.status === 410) {
            orphaned();
          } else if (++misses >= maxMisses) {
            orphaned();
          }
        },
        () => {
          if (++misses >= maxMisses) orphaned();
        },
      ),
    2000,
  );
  if (req.timeoutSeconds) {
    expiry = setTimeout(
      () => finish("timeout", zh ? "已超时" : "Timed out", zh ? "请让对方重新请求" : "Ask the agent to try again"),
      req.timeoutSeconds * 1000,
    );
    const timer = document.createElement("div");
    timer.className = "timer";
    timer.hidden = true;
    document.body.prepend(timer);
    const footer = document.querySelector("footer");
    let pill = footer ? footer.querySelector(".countdown-pill") : null;
    if (footer && !pill) {
      pill = document.createElement("span");
      pill.className = "countdown-pill";
      pill.setAttribute("aria-live", "off");
      pill.hidden = true;
      footer.prepend(pill);
    }
    const opened = Date.now();
    const warning = Math.min(30, req.timeoutSeconds / 2);
    countdown = setInterval(() => {
      const left = Math.max(0, req.timeoutSeconds - (Date.now() - opened) / 1000);
      const show = left <= warning;
      timer.hidden = !show;
      timer.style.transform = `scaleX(${warning > 0 ? left / warning : 0})`;
      if (pill) {
        pill.hidden = !show;
        if (show) pill.textContent = `${Math.ceil(left)}s`;
      }
    }, 1000);
  }

  // Notify the loopback server immediately when a browser tab or window closes via OS controls.
  window.addEventListener("pagehide", () => {
    if (finished) return;
    finished = true;
    clearInterval(ping);
    clearTimeout(expiry);
    clearInterval(countdown);
    post("decline", {}, { keepalive: true }).catch(() => {});
  });

  /** Covers the window with a result, then closes it (except after a timeout, which the user should see). */
  const finish = (kind, title, text = "", delay) => {
    if (finished) return;
    finished = true;
    clearInterval(ping);
    clearTimeout(expiry);
    clearInterval(countdown);
    for (const el of document.querySelectorAll("input, textarea")) el.value = "";
    const done = document.querySelector(".done");
    if (done) {
      done.classList.toggle("declined", kind !== "ok");
      if (kind !== "ok") done.querySelector("path")?.setAttribute("d", "M16 16l12 12M28 16 16 28");
      done.querySelector("strong").textContent = title;
      done.querySelector("span").textContent = text;
    }
    document.body.classList.add("finished");
    if (kind !== "timeout") setTimeout(close, delay ?? (kind === "ok" ? 1100 : 500));
  };
  let closeTitle;
  const setCloseTitle = (title) => {
    closeTitle = title;
  };
  const decline = (title) => {
    if (finished) return;
    post("decline").finally(() => finish("declined", title ?? closeTitle ?? (zh ? "已拒绝" : "Declined")));
  };
  $("x")?.addEventListener("click", () => (finished ? close() : decline(closeTitle)));

  // Timed-out or finished windows remain dismissible via Escape or Enter.
  document.addEventListener("keydown", (e) => {
    if (!finished || e.isComposing) return;
    if (e.key === "Escape" || e.key === "Enter") {
      e.preventDefault();
      close();
    }
  });

  /** Enter and Escape, ignored once the window has finished. */
  const keys = (onEnter, onEscape) =>
    document.addEventListener("keydown", (e) => {
      if (finished || e.isComposing) return;
      if (e.key === "Enter" && e.target?.tagName === "TEXTAREA" && !e.ctrlKey && !e.metaKey) return;
      // Enter on a focused action button (Decline, Copy, Delete…) presses that button, never the
      // page's default action. Switches and choices are settings, so Enter there still submits.
      const onButton = e.target.closest?.("button:not([role=switch]):not([role=radio])");
      if (e.key === "Enter" && onEnter && !onButton) {
        e.preventDefault();
        onEnter();
      }
      if (e.key === "Escape" && onEscape) {
        e.preventDefault();
        onEscape();
      }
    });

  const toggle = (el, initial, onChange) => {
    el.setAttribute("role", "switch");
    el.setAttribute("aria-checked", String(initial));
    el.addEventListener("click", () => {
      const next = el.getAttribute("aria-checked") !== "true";
      el.setAttribute("aria-checked", String(next));
      onChange?.(next);
    });
    return () => el.getAttribute("aria-checked") === "true";
  };

  const peek = (button, input, labels, onToggle) => {
    button.setAttribute("aria-label", labels[0]);
    button.addEventListener("click", (e) => {
      e.preventDefault();
      const show = button.getAttribute("aria-pressed") !== "true";
      if (input.tagName === "INPUT") input.type = show ? "text" : "password";
      else input.classList.toggle("masked", !show);
      button.setAttribute("aria-pressed", String(show));
      button.setAttribute("aria-label", labels[show ? 1 : 0]);
      onToggle?.(show);
      input.focus();
    });
  };

  /** Words every window uses. */
  const words = zh
    ? {
        choices: { "1h": "1 小时", "1d": "1 天", "7d": "7 天", "30d": "30 天", never: "永久" },
        show: "显示", hide: "隐藏", close: "关闭", paste: "粘贴或输入",
        count: (chars, lines) => (lines > 1 ? `${lines} 行 · ${chars} 字符` : `${chars} 字符`),
      }
    : {
        choices: { "1h": "1 hour", "1d": "1 day", "7d": "7 days", "30d": "30 days", never: "Never" },
        show: "Show", hide: "Hide", close: "Close", paste: "Paste or type",
        count: (chars, lines) => (lines > 1 ? `${lines} lines · ${chars} chars` : `${chars} char${chars === 1 ? "" : "s"}`),
      };

  /**
   * Pure-DOM GPU sliding indicator tracked via offsetLeft/offsetTop/offsetWidth/offsetHeight.
   * Snaps without animation on first paint and container resize; glides smoothly on user selection.
   */
  const slidingIndicator = (container, activeSelector, opts = {}) => {
    if (!container) return { sync() {}, el: null, destroy() {} };
    const className = opts.className || "seg-indicator";
    const el = document.createElement("span");
    el.className = `${className} no-anim`;
    el.setAttribute("aria-hidden", "true");
    el.style.opacity = "0";
    container.classList.add("has-indicator");
    container.prepend(el);

    let hasPainted = false;
    let rafId = 0;

    const place = (animate) => {
      const target = container.querySelector(activeSelector);
      if (!target || target.offsetWidth === 0 || target.offsetHeight === 0) {
        el.style.opacity = "0";
        return;
      }
      const shouldAnimate = animate && hasPainted;
      if (!shouldAnimate) el.classList.add("no-anim");
      else el.classList.remove("no-anim");

      let x = target.offsetLeft;
      let y = target.offsetTop;
      if (target.offsetParent && target.offsetParent !== container) {
        const cr = container.getBoundingClientRect();
        const tr = target.getBoundingClientRect();
        x = tr.left - cr.left - container.clientLeft + container.scrollLeft;
        y = tr.top - cr.top - container.clientTop + container.scrollTop;
      }

      el.style.width = `${target.offsetWidth}px`;
      el.style.height = `${target.offsetHeight}px`;
      el.style.transform = `translate3d(${x}px, ${y}px, 0)`;
      el.style.opacity = "1";

      if (!shouldAnimate) {
        void el.offsetWidth;
        el.classList.remove("no-anim");
      }
      hasPainted = true;
    };

    const sync = (animate = true) => place(animate);

    place(false);
    rafId = requestAnimationFrame(() => place(false));
    document.fonts?.ready?.then(() => {
      if (el.isConnected) place(false);
    });

    let ro = null;
    if (typeof ResizeObserver === "function") {
      ro = new ResizeObserver(() => place(false));
      ro.observe(container);
    }

    const destroy = () => {
      cancelAnimationFrame(rafId);
      ro?.disconnect();
      el.remove();
      container.classList.remove("has-indicator");
    };

    return { sync, el, destroy };
  };

  const SVG_NS = "http://www.w3.org/2000/svg";
  const countdownRing = (size = 15) => {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "countdown-ring");
    svg.setAttribute("width", String(size));
    svg.setAttribute("height", String(size));
    svg.setAttribute("viewBox", "0 0 18 18");
    svg.setAttribute("aria-hidden", "true");
    for (const cls of ["ring-track", "ring-arc"]) {
      const circle = document.createElementNS(SVG_NS, "circle");
      circle.setAttribute("class", cls);
      circle.setAttribute("cx", "9");
      circle.setAttribute("cy", "9");
      circle.setAttribute("r", "7");
      svg.appendChild(circle);
    }
    return svg;
  };

  /**
   * Fills a radiogroup with one button per option ([value, label]) and returns its state.
   * Arrow keys move the choice, as they do in a native radio group.
   */
  const segmented = (group, options, initial, onChange) => {
    group._hkSegCleanup?.();
    let current = initial;
    let indicator = null;
    const radios = () => [...group.querySelectorAll('[role="radio"]')];
    const select = (value, focus, animate = true) => {
      current = value;
      const buttons = radios();
      for (const b of buttons) {
        const on = b.dataset.value === value;
        b.setAttribute("aria-checked", String(on));
        b.tabIndex = on ? 0 : -1;
        if (on && focus) b.focus();
      }
      // With nothing chosen yet, the first option is the way in for the keyboard.
      if (!group.querySelector('[role="radio"][aria-checked="true"]') && buttons[0]) {
        buttons[0].tabIndex = 0;
      }
      indicator?.sync(animate);
    };
    group.replaceChildren();
    for (const [value, label] of options) {
      const b = document.createElement("button");
      b.type = "button";
      b.setAttribute("role", "radio");
      b.dataset.value = value;
      b.textContent = label;
      b.addEventListener("click", () => {
        select(value, false, true);
        onChange?.(value, false);
      });
      group.append(b);
    }
    const onKeyDown = (e) => {
      const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
      if (!step) return;
      e.preventDefault();
      const values = options.map(([value]) => value);
      const next = values[(values.indexOf(current) + step + values.length) % values.length];
      select(next, true, true);
      onChange?.(next, true);
    };
    group.addEventListener("keydown", onKeyDown);
    indicator = slidingIndicator(group, '[role="radio"][aria-checked="true"]', { className: "seg-indicator" });
    group._hkSegCleanup = () => {
      group.removeEventListener("keydown", onKeyDown);
      indicator?.destroy();
      delete group._hkSegCleanup;
    };
    select(initial, false, false);
    return {
      get value() { return current; },
      set: (value) => select(value, false, true),
      sync: (animate = false) => indicator?.sync(animate),
    };
  };

  const trimNewlines = (text) => text.replace(/^(?:\r?\n)+|(?:\r?\n)+$/g, "");

  /**
   * Cryptographically secure random secret generator using Web Crypto API (zero external deps).
   * Supports: "b64" (32B Base64URL), "hex" (32B lowercase hex), "pass"/"password" (24-char unbiased
   * strong passphrase covering upper/lower/digits/symbols), and "uuid" (RFC 4122 v4).
   */
  const generateSecret = (kind = "b64") => {
    const csprng = window.crypto;
    if (kind === "uuid") {
      if (typeof csprng.randomUUID === "function") return csprng.randomUUID();
      const b = new Uint8Array(16);
      csprng.getRandomValues(b);
      b[6] = (b[6] & 0x0f) | 0x40;
      b[8] = (b[8] & 0x3f) | 0x80;
      const hex = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
    if (kind === "hex") {
      const bytes = new Uint8Array(32);
      csprng.getRandomValues(bytes);
      return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    }
    if (kind === "pass" || kind === "password") {
      const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
      const LOWER = "abcdefghijklmnopqrstuvwxyz";
      const DIGITS = "0123456789";
      const SYMBOLS = "!@#$%^&*-_=+?";
      const ALL = UPPER + LOWER + DIGITS + SYMBOLS;
      const randIndex = (max) => {
        const limit = Math.floor(256 / max) * max;
        const buf = new Uint8Array(1);
        let v;
        do {
          csprng.getRandomValues(buf);
          v = buf[0];
        } while (v >= limit);
        return v % max;
      };
      const pick = (pool) => pool[randIndex(pool.length)];
      const chars = [pick(UPPER), pick(LOWER), pick(DIGITS), pick(SYMBOLS)];
      while (chars.length < 24) chars.push(pick(ALL));
      for (let i = chars.length - 1; i > 0; i--) {
        const j = randIndex(i + 1);
        [chars[i], chars[j]] = [chars[j], chars[i]];
      }
      return chars.join("");
    }
    const bytes = new Uint8Array(32);
    csprng.getRandomValues(bytes);
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  };

  /**
   * A secret value box: a one-line password input that turns into a masked text area when a
   * multi-line value (a PEM key, a JSON credential) is pasted or Shift+Enter is pressed.
   */
  const valueField = ({ single, multi, entry, label, peekButton, counter, onInput, onGrow, getWords }) => {
    const readWords = () => (typeof getWords === "function" ? getWords() : words) || words;
    let isMulti = false;
    const active = () => (isMulti ? multi : single);
    const value = () => trimNewlines(active().value);
    const showing = () => peekButton?.getAttribute("aria-pressed") === "true";
    const updateCounter = (text) => {
      if (!counter) return;
      const w = readWords();
      const fmt = typeof w.count === "function" ? w.count : words.count;
      counter.textContent = text ? fmt([...text].length, text.split("\n").length) : "";
    };
    const syncLabels = () => {
      const w = readWords();
      if (peekButton) {
        peekButton.setAttribute("aria-label", showing() ? (w.hide || words.hide) : (w.show || words.show));
      }
      updateCounter(value());
    };
    const changed = () => {
      const text = value();
      updateCounter(text);
      onInput?.(text);
    };
    const setMulti = (on, text = "") => {
      isMulti = on;
      single.hidden = on;
      multi.hidden = !on;
      entry?.classList.toggle("multi", on);
      label?.setAttribute("for", active().id);
      multi.classList.toggle("masked", !showing());
      multi.value = on ? text : "";
      single.value = on ? "" : text;
      changed();
    };
    const setValue = (text = "") => {
      const normalized = trimNewlines(String(text));
      setMulti(normalized.includes("\n"), normalized);
    };
    const grow = (text) => {
      if (isMulti) return;
      setMulti(true, text);
      onGrow?.();
      multi.focus();
    };
    if (peekButton) {
      syncLabels();
      peekButton.addEventListener("click", (e) => {
        e.preventDefault();
        const show = !showing();
        single.type = show ? "text" : "password";
        multi.classList.toggle("masked", !show);
        peekButton.setAttribute("aria-pressed", String(show));
        syncLabels();
        active().focus();
      });
    }
    single.addEventListener("paste", (e) => {
      const text = trimNewlines(e.clipboardData?.getData("text") ?? "");
      if (!text.includes("\n")) return;
      e.preventDefault();
      grow(text);
    });
    single.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || !e.shiftKey) return;
      e.preventDefault();
      grow(`${single.value}\n`);
    });
    single.addEventListener("input", changed);
    multi.addEventListener("input", changed);
    const reset = () => {
      single.type = "password";
      multi.classList.add("masked");
      if (peekButton) {
        peekButton.setAttribute("aria-pressed", "false");
      }
      setMulti(false);
      syncLabels();
    };
    return {
      value,
      setValue,
      focus: () => active().focus(),
      select: () => active().select?.(),
      reset,
      syncLabels,
      get multi() { return isMulti; },
    };
  };

  return {
    $,
    zh,
    words,
    setTheme,
    setVaultMood,
    withoutTransitions,
    slidingIndicator,
    countdownRing,
    generateSecret,
    segmented,
    valueField,
    call,
    post,
    close,
    allowForeground,
    hide,
    unhide,
    isNative: Boolean(native),
    minimize: () => native?.postMessage("minimize"),
    maximize: () => native?.postMessage("maximize"),
    setFit: (w, h) => native?.postMessage(`fit:${w},${h}`),
    fit: fitWhenReady,
    showFast,
    finish,
    decline,
    setCloseTitle,
    keys,
    toggle,
    peek,
    get finished() {
      return finished;
    },
  };
})();
