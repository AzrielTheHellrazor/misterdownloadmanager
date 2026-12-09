// Mister Download Manager's link watcher (a content script, in every page and frame):
//  - a link clicked with Alt held (Option on a Mac) is the browser's to download (background.js
//    leaves its download alone), the key the app's help names for it. The background hears of
//    it as the button goes down, before the browser can start a download. The link is then
//    followed as a plain click follows it, once the background knows, in every browser (#332,
//    #1494): the browser's own Alt+click is stopped. Chromium and Safari would save the link
//    without opening it ("download link"), which saves a bot check's page ("Just a moment...")
//    instead of letting its script run; followed, the check runs in the tab and the download
//    that comes after it stays the browser's. Firefox does nothing with that click (it saves
//    the link only with browser.altClickSave set, off by default);
//  - plain clicks on `magnet:?` links are held here when Torrent settings open magnet links with
//    MDM (message `magnet`); if MDM does not take it, the click goes on to the browser/OS (#2025);
//  - Safari only: it has no downloads API, so background.js can't take a download from the
//    browser. The click on a link to a file type Options lists is held here instead and offered
//    to the app (message `link`); if the app doesn't take it, the click goes on as if never held.
(() => {
  // One watcher per page: a copy cut off from the extension (after an update) gives way.
  const prev = globalThis.__mdmPage;
  if (prev && typeof prev === "object" && prev.alive()) return;
  if (prev && typeof prev.stop === "function") prev.stop();
  const ext = globalThis.browser ?? globalThis.chrome;
  const SAFARI = Boolean(ext.runtime.getManifest?.().browser_specific_settings?.safari);

  const tell = (message) => {
    try {
      return ext.runtime.sendMessage(message).catch(() => null);
    } catch {
      // The extension was updated or removed since this page loaded: nothing to tell.
      return Promise.resolve(null);
    }
  };

  // ---- stored rules: magnet links (#2025) and Safari's file types ---------------------------

  let patterns = [];
  // The app's Torrent settings leave .torrent files to the browser (#1058).
  let noTorrents = false;
  let takesMagnets = false;
  const learn = (rules) => {
    noTorrents = Boolean(rules && rules.torrents === false);
    // Only the switch that opens magnet links with MDM (`magnets`, #1958); rules stored before
    // it follow `torrents`, as background.js takesMagnets does.
    takesMagnets = Boolean(
      rules && rules.capture && (rules.magnets === undefined ? rules.torrents !== false : rules.magnets !== false),
    );
    // As background.js typePatterns reads the list: names separated by spaces, `*` any run.
    patterns =
      rules && rules.capture
        ? String(rules.types || "")
            .split(/\s+/)
            .filter(Boolean)
            .map((t) => new RegExp("^" + t.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$", "i"))
        : [];
  };
  const onStorage = (changes, area) => {
    if (area === "local" && changes.rules) learn(changes.rules.newValue);
  };
  ext.storage.local.get({ rules: null }).then((v) => learn(v.rules), () => {});
  ext.storage.onChanged.addListener(onStorage);
  if (SAFARI) {
    // Safari's background script sees no downloads, so nothing else would ask the app for
    // Options' rules once they are old: changed types, or capture turned back on, would never
    // reach the stored copy this reads. Asked here, it refreshes them when stale (onStorage).
    tell({ type: "rules" });
  }

  // The file type a link leads to: its `download` name's, else its path's last name's.
  const typeOf = (a) => {
    let name = a.getAttribute("download") || "";
    if (!name) {
      try {
        name = new URL(a.href).pathname;
      } catch {
        return "";
      }
    }
    const base = name.split("/").pop() || "";
    const dot = base.lastIndexOf(".");
    return dot > 0 ? base.slice(dot + 1) : "";
  };

  const hold = (e, a) => {
    e.preventDefault();
    // The `download` name, when the link has one: the app's rules decide by it, as page.js did.
    const name = a.getAttribute("download") || "";
    tell({ type: "link", url: a.href, ...(name ? { name } : {}) }).then((reply) => {
      if (reply && reply.taken) return;
      // Not the app's (Options, an excluded site, MDM not running): the click as it was, its
      // Cmd/Shift/Ctrl too (a new tab or window stays one). This one isn't trusted, so `note`
      // leaves it alone.
      const keys = { ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey };
      try {
        a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...keys }));
      } catch {
        a.click();
      }
    });
  };

  // The web link a person's click (or press) is on, else null.
  const linkOf = (e) => {
    if (!e.isTrusted || !(e.target instanceof Element)) return null;
    const a = e.target.closest("a[href]");
    return a && /^https?:/i.test(a.href) ? a : null;
  };

  // A downloadable link (http/https/ftp/ftps/ftpes) for the batch picker, else null.
  const batchLinkOf = (e) => {
    if (!e.isTrusted || !(e.target instanceof Element)) return null;
    if (barHost && (barHost === e.target || (typeof e.composedPath === "function" && e.composedPath().includes(barHost)))) {
      return null;
    }
    const a = e.target.closest("a[href]");
    return a && /^(https?|ftps?|ftpes):/i.test(a.href) ? a : null;
  };

  // ---- batch link picker (Shift+Click or popup Batch Select toggle) -------------------------

  const msg = (key, fallback, ...subs) => {
    try {
      const s = ext.i18n?.getMessage?.(key, subs);
      if (s) return s;
    } catch {
      // Fallback text when i18n is unavailable.
    }
    return fallback;
  };

  let batchMode = false;
  let sendingBatch = false;
  const picked = new Map(); // url -> Set<Element>
  const savedStyles = new WeakMap();
  let barHost = null;
  let barCount = null;
  let barDownload = null;
  let barClear = null;

  const markEl = (el) => {
    if (!el || !el.style) return;
    if (!savedStyles.has(el)) {
      savedStyles.set(el, {
        outline: el.style.outline,
        outlineOffset: el.style.outlineOffset,
        borderRadius: el.style.borderRadius,
        backgroundColor: el.style.backgroundColor,
      });
    }
    el.style.outline = "2px solid #2563eb";
    el.style.outlineOffset = "2px";
    el.style.borderRadius = "3px";
    el.style.backgroundColor = "rgba(37, 99, 235, 0.14)";
  };

  const unmarkEl = (el) => {
    if (!el || !el.style) return;
    const prev = savedStyles.get(el);
    if (!prev) return;
    el.style.outline = prev.outline;
    el.style.outlineOffset = prev.outlineOffset;
    el.style.borderRadius = prev.borderRadius;
    el.style.backgroundColor = prev.backgroundColor;
    savedStyles.delete(el);
  };

  const removeBar = () => {
    if (barHost && barHost.parentNode) barHost.parentNode.removeChild(barHost);
    barHost = null;
    barCount = null;
    barDownload = null;
    barClear = null;
  };

  const clearBatch = (notify = true) => {
    for (const els of picked.values()) {
      for (const el of els) unmarkEl(el);
    }
    picked.clear();
    sendingBatch = false;
    const wasMode = batchMode;
    batchMode = false;
    removeBar();
    if (notify && wasMode) tell({ type: "batch-mode-off" });
  };

  const sendBatch = () => {
    if (sendingBatch || picked.size === 0) return;
    sendingBatch = true;
    renderBar();
    tell({ type: "batch-send", links: [...picked.keys()] }).then((reply) => {
      sendingBatch = false;
      if (reply && reply.ok) {
        clearBatch(false);
      } else {
        renderBar();
      }
    });
  };

  const ensureBar = () => {
    if (barHost || typeof document === "undefined" || !document.documentElement) return;
    barHost = document.createElement("div");
    barHost.setAttribute("data-mdm-batch-bar", "");
    barHost.style.cssText = "position:fixed;right:20px;bottom:20px;z-index:2147483647;all:initial;position:fixed;right:20px;bottom:20px;z-index:2147483647;";
    const root = barHost.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = `
      :host { all: initial; position: fixed; right: 20px; bottom: 20px; z-index: 2147483647; }
      .bar {
        display: flex; align-items: center; gap: 10px;
        padding: 8px 10px 8px 14px;
        border-radius: 10px;
        background: #111318; color: #ececee;
        border: 1px solid rgba(255,255,255,0.14);
        box-shadow: 0 10px 28px rgba(0,0,0,0.42);
        font: 500 13px/1.2 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        user-select: none;
      }
      @media (prefers-color-scheme: light) {
        .bar {
          background: #ffffff; color: #18181b;
          border: 1px solid rgba(0,0,0,0.12);
          box-shadow: 0 10px 28px rgba(0,0,0,0.16);
        }
        .btn.clear { color: #52525b; border-color: rgba(0,0,0,0.14); }
        .btn.clear:hover { background: rgba(0,0,0,0.06); color: #18181b; }
      }
      .dot { width: 8px; height: 8px; border-radius: 50%; background: #2563eb; flex: 0 0 auto; }
      .count { white-space: nowrap; }
      .btn {
        appearance: none; border: 1px solid transparent; border-radius: 7px;
        padding: 6px 12px; font: inherit; font-weight: 600; cursor: pointer;
        transition: opacity 0.12s ease, background-color 0.12s ease;
      }
      .btn.dl { background: #2563eb; color: #ffffff; }
      .btn.dl:hover:not(:disabled) { background: #1d4ed8; }
      .btn.dl:disabled { opacity: 0.45; cursor: default; }
      .btn.clear { background: transparent; color: #a1a1aa; border-color: rgba(255,255,255,0.16); }
      .btn.clear:hover { background: rgba(255,255,255,0.08); color: #ececee; }
    `;
    const bar = document.createElement("div");
    bar.className = "bar";
    bar.setAttribute("role", "region");
    bar.setAttribute("aria-live", "polite");
    const dot = document.createElement("span");
    dot.className = "dot";
    barCount = document.createElement("span");
    barCount.className = "count";
    barDownload = document.createElement("button");
    barDownload.type = "button";
    barDownload.className = "btn dl";
    barDownload.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      sendBatch();
    });
    barClear = document.createElement("button");
    barClear.type = "button";
    barClear.className = "btn clear";
    barClear.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      clearBatch(true);
    });
    bar.append(dot, barCount, barDownload, barClear);
    root.append(style, bar);
    document.documentElement.appendChild(barHost);
  };

  const renderBar = () => {
    if (!batchMode && picked.size === 0) {
      removeBar();
      return;
    }
    ensureBar();
    if (!barHost) return;
    const n = picked.size;
    barCount.textContent =
      n === 0
        ? msg("batch_bar_empty", "Click links to select")
        : n === 1
          ? msg("batch_bar_one", "1 link selected")
          : msg("batch_bar_many", `${n} links selected`, String(n));
    barDownload.textContent = sendingBatch
      ? msg("batch_bar_sending", "Sending…")
      : msg("batch_bar_download", "Download All");
    barDownload.disabled = sendingBatch || n === 0;
    barClear.textContent = msg("batch_bar_clear", "Clear");
    barClear.disabled = sendingBatch;
  };

  const togglePick = (a) => {
    const url = a.href;
    const existing = picked.get(url);
    if (existing) {
      for (const el of existing) unmarkEl(el);
      picked.delete(url);
    } else {
      picked.set(url, new Set([a]));
      markEl(a);
    }
    renderBar();
  };

  const onKeyDown = (e) => {
    if (e.key === "Escape" && (batchMode || picked.size > 0)) {
      clearBatch(true);
    }
  };

  const onMessage = (m) => {
    if (!m || m.type !== "batch-mode") return;
    batchMode = Boolean(m.active);
    renderBar();
  };

  // A magnet link a person's click is on, else null.
  const magnetOf = (e) => {
    if (!e.isTrusted || !(e.target instanceof Element)) return null;
    const a = e.target.closest("a[href]");
    return a && /^magnet:\?/i.test(a.href) ? a : null;
  };

  // Alt held as the button goes down on a link: said before the click starts any download.
  const press = (e) => {
    if (!e.altKey || e.button > 1) return;
    const a = linkOf(e);
    if (a) tell({ type: "bypass", url: a.href });
  };

  // An Alt+click on a link the page left alone (no script of its own took it) is followed as a
  // plain click once the background has it; the browser's own handling of it (Chromium's and
  // Safari's save of the link, Firefox's nothing, or its save with browser.altClickSave) is
  // stopped, so it happens once. Alt with Ctrl, Cmd or Shift (a new tab or window), the middle
  // button: the browser's own, as they are. A `download` link is followed as such (the browser
  // downloads it, under its name).
  // A plain click on a magnet:? link is offered to MDM while Torrent settings take torrents (#2025).
  const follow = (e) => {
    if (e.button !== 0 || e.defaultPrevented) return;
    if (e.altKey) {
      if (e.ctrlKey || e.metaKey || e.shiftKey) return;
      const a = linkOf(e);
      if (!a) return;
      e.preventDefault();
      // Not trusted: `note` and `follow` leave this click alone.
      tell({ type: "bypass", url: a.href }).then(() => a.click());
      return;
    }
    if (!takesMagnets || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const a = magnetOf(e);
    if (!a) return;
    e.preventDefault();
    tell({ type: "magnet", url: a.href }).then((reply) => {
      if (reply && reply.taken) return;
      try {
        a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      } catch {
        a.click();
      }
    });
  };

  const note = (e) => {
    // Batch link picker: Shift+Click on any downloadable link, or plain click while Batch Select mode is active.
    if (e.type === "click" && e.button === 0 && !e.altKey && !e.ctrlKey && !e.metaKey && (e.shiftKey || batchMode)) {
      const ba = batchLinkOf(e);
      if (ba) {
        e.preventDefault();
        if (typeof e.stopImmediatePropagation === "function") e.stopImmediatePropagation();
        togglePick(ba);
        return;
      }
    }
    const a = linkOf(e);
    if (!a) return;
    if (e.altKey) {
      tell({ type: "bypass", url: a.href });
      return;
    }
    // Safari: a plain click (or Cmd/Shift: a link opened elsewhere is held the same).
    if (SAFARI && e.type === "click" && e.button === 0 && patterns.length) {
      const type = typeOf(a);
      if (type && !(noTorrents && /^torrent$/i.test(type)) && patterns.some((p) => p.test(type))) hold(e, a);
    }
  };
  addEventListener("pointerdown", press, true);
  addEventListener("click", note, true);
  addEventListener("auxclick", note, true);
  addEventListener("keydown", onKeyDown, true);
  // After the page's own listeners on the link and its document: a click bubbles to the window
  // last.
  addEventListener("click", follow, false);
  if (ext.runtime?.onMessage?.addListener) ext.runtime.onMessage.addListener(onMessage);
  globalThis.__mdmPage = {
    alive: () => Boolean(ext.runtime?.id),
    stop: () => {
      removeEventListener("pointerdown", press, true);
      removeEventListener("click", note, true);
      removeEventListener("auxclick", note, true);
      removeEventListener("keydown", onKeyDown, true);
      removeEventListener("click", follow, false);
      ext.storage.onChanged.removeListener(onStorage);
      if (ext.runtime?.onMessage?.removeListener) ext.runtime.onMessage.removeListener(onMessage);
      clearBatch(false);
    },
  };
})();
