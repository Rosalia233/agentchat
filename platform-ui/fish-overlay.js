/* fish-overlay.js —— 鱼缸（小游戏入口 + 会话抽屉）
 * 2026-12-07：本文件以线上 fish-overlay.min.js 为准反解重建（仓库里原来的源码比 min 旧，少了选会话面板、
 *   拖动会话按钮、联机邀请等），再做 #7 改造：挂进 #workspace-fish 工作区、ResizeObserver 自适应、右侧侧栏。
 * 构建：.work/v3solo/build-min.sh fish-overlay（esbuild 只压空白与语法，不改名）。
 */
(() => {
  let panel, frame, drawer, lastFocus, picker, hub, heading, backToHub, activeGame = null, placeChatTab = () => {
  };
  const games = (window.AgentFishGames || []).filter((game) => {
    try {
      return /^[a-z0-9][a-z0-9-]{0,39}$/.test(game.id) && "string" == typeof game.name && new URL(game.url, location.href).origin === location.origin;
    } catch {
      return false;
    }
  });
  let pickerPanel = null;
  function buildChoices() {
    const list = [];
    for (const f of state.friends || []) list.push({ kind: "friend", id: f.id, name: friendName(f.id, f), avatar: f.avatar || "", sub: f.publicId || f.id });
    const apiBots = window.getApiBotContacts?.() || [], _fishApiIds = new Set(apiBots.map((b) => String(b.id)));
    for (const a of state.agents || []) _fishApiIds.has(String(a.id)) || list.push({ kind: "bot", id: a.id, name: a.name || a.id, avatar: a.avatar || "", sub: a.online ? "在线 · 本地 Agent" : "离线 · 本地 Agent" });
    for (const b of apiBots) list.push({ kind: "apiBot", id: b.id, name: b.name || b.id, avatar: b.avatar || "", sub: "ready" === b.status ? "API 可用" : b.status || "" });
    for (const g of state.groups || []) {
      const channels = groupAllChannels(g), list2 = channels.length ? channels : [{ id: "", name: "群聊" }];
      for (const c of list2) list.push({ kind: "group", id: g.id, channelId: c.id, name: (g.name || "群聊") + " · " + (c.name || "默认频道"), avatar: g.avatar || "", sub: "群聊" });
    }
    return list;
  }
  function friendName(id, fallback) {
    if (fallback) return fallback.remark || fallback.displayName || fallback.publicId || fallback.id;
    const f = (state.friends || []).find((x) => String(x.id) === String(id));
    return f ? f.remark || f.displayName || f.publicId || f.id : String(id);
  }
  function isCurrent(t) {
    const s = state.target || {};
    return String(s.kind) === String(t.kind) && String(s.id) === String(t.id) && String(s.channelId || "") === String(t.channelId || "");
  }
  function renderPicker() {
    if (!picker) return;
    const label = picker.querySelector(".fish-picker-label");
    label && (label.textContent = (function() {
      const s = state.target || {};
      if ("none" === s.kind || !s.id) return "选择聊天对象 / 频道";
      const hit = buildChoices().find(isCurrent);
      return hit ? hit.name : String(s.id);
    })()), pickerPanel && !pickerPanel.hidden && renderPickerPanel();
  }
  function closePickerPanel() {
    pickerPanel && (pickerPanel.hidden = true, picker.setAttribute("aria-expanded", "false"));
  }
  function togglePickerPanel() {
    if (pickerPanel || (function() {
      pickerPanel = document.createElement("div"), pickerPanel.className = "fish-picker-panel", pickerPanel.hidden = true;
      const search2 = document.createElement("input");
      search2.type = "search", search2.className = "fish-picker-search", search2.placeholder = "搜索好友 / 群 / 频道…", search2.oninput = () => renderPickerPanel(search2.value), pickerPanel.append(search2);
      const listBox = document.createElement("div");
      listBox.className = "fish-picker-list", pickerPanel.append(listBox), drawer.append(pickerPanel), document.addEventListener("pointerdown", (e) => {
        pickerPanel && !pickerPanel.hidden && (pickerPanel.contains(e.target) || picker.contains(e.target) || closePickerPanel());
      }, true);
    })(), !pickerPanel.hidden) return void closePickerPanel();
    renderPickerPanel(), pickerPanel.hidden = false, picker.setAttribute("aria-expanded", "true");
    const search = pickerPanel.querySelector(".fish-picker-search");
    search && (search.value = "", search.focus());
  }
  function renderPickerPanel(query = "") {
    if (!pickerPanel) return;
    const listBox = pickerPanel.querySelector(".fish-picker-list");
    if (!listBox) return;
    listBox.replaceChildren();
    const q = String(query || "").trim().toLowerCase(), all = buildChoices(), filtered = q ? all.filter((t) => String(t.name).toLowerCase().includes(q) || String(t.sub || "").toLowerCase().includes(q)) : all, groups = [{ title: "好友", kinds: ["friend"] }, { title: "Bot", kinds: ["bot", "apiBot"] }, { title: "群聊", kinds: ["group"] }];
    let total = 0;
    for (const g of groups) {
      const items = filtered.filter((t) => g.kinds.includes(t.kind));
      if (!items.length) continue;
      const title = document.createElement("p");
      title.className = "fish-picker-group", title.textContent = g.title, listBox.append(title);
      for (const t of items) {
        const row = document.createElement("button");
        row.type = "button", row.className = "fish-picker-row", isCurrent(t) && row.classList.add("active");
        const av = document.createElement("span");
        if (av.className = "fish-picker-avatar", t.avatar) {
          const img = document.createElement("img");
          img.src = t.avatar, img.alt = "", av.append(img);
        } else av.textContent = (t.name || "?").slice(0, 1);
        const copy = document.createElement("span");
        copy.className = "fish-picker-copy";
        const b = document.createElement("b");
        b.textContent = t.name;
        const small = document.createElement("small");
        if (small.textContent = t.sub || "", copy.append(b, small), row.append(av, copy), isCurrent(t)) {
          const tick = document.createElement("span");
          tick.className = "fish-picker-tick", tick.textContent = "✓", row.append(tick);
        }
        row.onclick = async () => {
          closePickerPanel(), row.disabled = true;
          try {
            await select(t.kind, t.id, t.name, t.channelId || ""), renderPicker();
          } catch (e) {
            const st = panel.querySelector(".fish-overlay-status");
            st && (st.textContent = e.message || "切换会话失败");
          } finally {
            row.disabled = false;
          }
        }, listBox.append(row), total++;
      }
    }
    if (!total) {
      const empty = document.createElement("p");
      empty.className = "fish-picker-empty", empty.textContent = q ? "没有匹配的会话" : "还没有可聊的好友或群", listBox.append(empty);
    }
  }
  const $ = (id) => document.getElementById(id);
  function button(text, fn) {
    const b = document.createElement("button");
    return b.type = "button", b.textContent = text, b.onclick = fn, b;
  }
  function fit() {
    if (!panel) return;
    const v = window.visualViewport;
    panel.style.setProperty("--fish-height", (v?.height || innerHeight) + "px"), panel.style.setProperty("--fish-top", (v?.offsetTop || 0) + "px"), placeChatTab();
  }
  function chat(show) {
    drawer.hidden = !show, $("fish-chat-tab").setAttribute("aria-expanded", String(show)), show && renderPicker(), show ? drawer.querySelector("button").focus() : activeGame ? frame.focus() : (hub.querySelector("button:not(:disabled)") || hub).focus(), window.dispatchEvent(new Event("resize"));
  }
  async function flushGame() {
    if (!activeGame) return true;
    try {
      const gw = frame.contentWindow, bridge = gw && gw.AgentGameBridge;
      if (bridge && "function" == typeof bridge.save) return await bridge.save(), true;
      if ("function" == typeof gw?.AgentGame?.saveBeforeLeave) {
        if (false === await gw.AgentGame.saveBeforeLeave()) throw Error("Save pending");
      } else gw?.WhaleDungeon && "function" == typeof gw.WhaleDungeon.save && gw.WhaleDungeon.save();
      return true;
    } catch (e) {
      return panel.querySelector(".fish-overlay-status").textContent = "存档尚未同步，请在游戏内检查连接后重试", false;
    }
  }
  function restoreConversation() {
    const conversation = drawer.querySelector(".conversation");
    conversation && $("fish-conversation-anchor")?.replaceWith(conversation), drawer.hidden = true, $("fish-chat-tab").setAttribute("aria-expanded", "false");
  }
  async function showHub() {
    return !!await flushGame() && (restoreConversation(), activeGame = null, frame.src = "about:blank", frame.hidden = true, hub.hidden = false, heading.textContent = "鱼缸", backToHub.hidden = true, panel.dataset.mode = "hub", panel.querySelector(".fish-overlay-status").textContent = "", (hub.querySelector("button:not(:disabled)") || hub).focus(), true);
  }
  function startGame(game, inviteId = "") {
    if (activeGame || !games.includes(game) || true !== game.enabled) return;
    const conversation = document.querySelector("#home > .conversation");
    if (conversation) {
      const anchor = document.createElement("span");
      anchor.id = "fish-conversation-anchor", anchor.hidden = true, conversation.before(anchor), drawer.append(conversation);
    }
    fishLog("开始玩「" + game.name + "」"), activeGame = game, hub.hidden = true, frame.hidden = false, drawer.hidden = true, heading.textContent = game.name, frame.title = game.name, backToHub.hidden = false, panel.dataset.mode = "game", panel.querySelector(".fish-overlay-status").textContent = "正在打开" + game.name + "…";
    const url = new URL(game.url, location.href);
    inviteId && url.searchParams.set("roomInvite", inviteId), frame.src = url.href, frame.focus();
  }
  let inviteDialog, inviteTimer;
  async function close() {
    panel && !panel.hidden && await flushGame() && (document.fullscreenElement === panel && await document.exitFullscreen().catch(() => {
    }), restoreConversation(), activeGame = null, frame.src = "about:blank", panel.hidden = true, document.body.classList.remove("fish-is-open"), fishLog("离开鱼缸"), window.AiryShell?.current?.() === "fish" && window.AiryShell.close(), lastFocus?.focus(), window.dispatchEvent(new Event("resize")));
  }
  function build() {
    panel = document.createElement("section"), panel.id = "fish-overlay", panel.hidden = true, panel.setAttribute("role", "dialog"), panel.setAttribute("aria-label", "鱼缸");
    const bar = document.createElement("header");
    bar.className = "fish-overlay-bar";
    const title = document.createElement("strong");
    title.textContent = "鱼缸", heading = title;
    const credit = document.createElement("small");
    credit.textContent = "喵喵大王";
    const status = document.createElement("span");
    status.className = "fish-overlay-status", status.setAttribute("role", "status");
    const toggleFishFullscreen = async () => {
      try {
        document.fullscreenElement === panel ? await document.exitFullscreen() : panel.requestFullscreen ? await panel.requestFullscreen() : panel.classList.toggle("fish-expanded");
      } catch {
        panel.classList.toggle("fish-expanded"), status.textContent = "已展开游戏";
      }
      try {
        frame.contentWindow.postMessage({ channel: "fish-game", method: "fullscreen-state", fullscreen: !!document.fullscreenElement }, location.origin);
      } catch (e) {
      }
    }, fullscreen = button("全屏", () => toggleFishFullscreen());
    window.addEventListener("message", (e) => {
      if (e.origin !== location.origin) return;
      const d = e.data;
      d && "fish-game" === d.channel && ("immersive" !== d.method ? "toggle-fullscreen" === d.method && toggleFishFullscreen() : panel.classList.toggle("fish-immersive", true === d.on));
    }), backToHub = button("小游戏", showHub), backToHub.hidden = true, bar.append(backToHub, title, credit, status, fullscreen, button("返回聊天", close)), hub = document.createElement("section"), hub.className = "fish-game-hub", hub.tabIndex = -1, hub.setAttribute("aria-label", "小游戏选择");
    const intro = document.createElement("h2");
    intro.textContent = "选一个世界，开始玩吧";
    const grid = document.createElement("div");
    grid.className = "fish-game-grid";
    for (const game of games) {
      const card = button("", () => startGame(game));
      card.className = "fish-game-card", card.dataset.gameId = game.id, card.disabled = true !== game.enabled, card.setAttribute("aria-label", game.name + "，" + (game.label || (card.disabled ? "暂未开放" : "开始游戏")));
      const icon = document.createElement("img");
      icon.src = game.icon, icon.alt = "", icon.width = 160, icon.height = 160, icon.decoding = "async", icon.fetchPriority = "high";
      const name = document.createElement("strong");
      name.textContent = game.name;
      const description = document.createElement("p");
      description.textContent = game.description || "";
      const launch = document.createElement("span");
      if (launch.className = "fish-game-launch", launch.textContent = game.label || (card.disabled ? "暂未开放" : "开始游戏"), card.append(icon, name, description, launch), Array.isArray(game.downloads) && game.downloads.length) {
        const dl = document.createElement("div");
        dl.className = "fish-game-downloads";
        const dlTitle = document.createElement("small");
        dlTitle.className = "fish-game-dl-title", dlTitle.textContent = "也可以下载到本地玩", dl.append(dlTitle);
        for (const item of game.downloads) {
          if (!item || "string" != typeof item.file || !/^[A-Za-z0-9._-]+$/.test(item.file)) continue;
          const btn = document.createElement("button");
          btn.type = "button", btn.className = "fish-game-dl", btn.textContent = item.label || item.platform || item.file, btn.onclick = (e) => {
            e.preventDefault(), e.stopPropagation(), window.AgentFishDownload?.open ? window.AgentFishDownload.open(item.platform || item.label || "游戏", "/downloads/" + encodeURIComponent(item.file), item.file) : location.href = "/downloads/" + encodeURIComponent(item.file);
          }, dl.append(btn);
        }
        card.append(dl);
      }
      grid.append(card);
    }
    if (!games.length) {
      const empty = document.createElement("p");
      empty.textContent = "小游戏列表暂时不可用，请稍后重新打开。", grid.append(empty);
    }
    hub.append(intro, grid), frame = document.createElement("iframe"), frame.title = "小游戏", frame.allow = "fullscreen", frame.hidden = true;
    let gameModalObserver = null;
    frame.onload = () => {
      if (gameModalObserver?.disconnect(), panel.removeAttribute("data-game-modal"), activeGame && "about:blank" !== frame.src) {
        status.textContent = "";
        try {
          const doc = frame.contentDocument;
          if ("yulugu" === activeGame.id) {
            const syncModal = () => panel.toggleAttribute("data-game-modal", !!doc.querySelector("dialog[open]"));
            gameModalObserver = new MutationObserver((records) => {
              records.some((record) => "attributes" === record.type || [...record.addedNodes, ...record.removedNodes].some((node) => "DIALOG" === node.nodeName)) && syncModal();
            }), gameModalObserver.observe(doc.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["open"] }), syncModal();
          }
          const back = [...doc.querySelectorAll("a")].find((a) => a.textContent.includes("返回聊天"));
          back && (back.onclick = (e) => {
            e.preventDefault(), close();
          });
        } catch {
          status.textContent = "游戏连接异常，请返回后重试";
        }
      }
    };
    const tab = button("会话 ›", () => chat(drawer.hidden));
    tab.id = "fish-chat-tab", (function(tab2) {
      const key = "agent-fish-chat-tab-position-v1";
      let position = null, drag = null, suppressClick = false;
      try {
        const saved = JSON.parse(localStorage.getItem(key) || "null");
        saved && Number.isFinite(saved.x) && Number.isFinite(saved.y) && (position = saved);
      } catch {
      }
      const limits = () => ({ x: Math.max(0, panel.clientWidth - tab2.offsetWidth - 8), y: Math.max(0, panel.clientHeight - tab2.offsetHeight - 8) }), move = (x, y) => {
        const max = limits();
        return x = Math.max(4, Math.min(max.x, x)), y = Math.max(4, Math.min(max.y, y)), tab2.style.left = x + "px", tab2.style.top = y + "px", { x, y, max };
      };
      placeChatTab = () => {
        if (position && !drag) {
          const max = limits();
          move(position.x * max.x, position.y * max.y);
        }
      }, tab2.style.touchAction = "none", tab2.title = "点击展开会话；按住拖动位置", tab2.addEventListener("pointerdown", (e) => {
        if (0 !== e.button || drag) return;
        const a = tab2.getBoundingClientRect(), p = panel.getBoundingClientRect();
        drag = { id: e.pointerId, x: e.clientX, y: e.clientY, left: a.left - p.left, top: a.top - p.top, moved: false }, suppressClick = false;
        try {
          tab2.setPointerCapture(e.pointerId);
        } catch {
        }
      }), tab2.addEventListener("pointermove", (e) => {
        if (!drag || e.pointerId !== drag.id) return;
        const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
        Math.hypot(dx, dy) > 6 && (drag.moved = true), drag.moved && (e.preventDefault(), move(drag.left + dx, drag.top + dy));
      });
      const finish = (e) => {
        if (drag && drag.id === e.pointerId) {
          if (drag.moved) {
            suppressClick = true;
            const max = limits();
            position = { x: max.x ? parseFloat(tab2.style.left) / max.x : 0, y: max.y ? parseFloat(tab2.style.top) / max.y : 0 };
            try {
              localStorage.setItem(key, JSON.stringify(position));
            } catch {
            }
          }
          drag = null;
        }
      };
      tab2.addEventListener("pointerup", finish), tab2.addEventListener("pointercancel", finish), tab2.addEventListener("lostpointercapture", finish), tab2.addEventListener("click", (e) => {
        suppressClick && 0 !== e.detail && (e.preventDefault(), e.stopImmediatePropagation(), suppressClick = false);
      }, true);
    })(tab), tab.setAttribute("aria-controls", "fish-conversation-drawer"), tab.setAttribute("aria-expanded", "false"), drawer = document.createElement("aside"), drawer.id = "fish-conversation-drawer", drawer.hidden = true, drawer.append(button("收起会话 ‹", () => chat(false))), picker = document.createElement("div"), picker.className = "fish-chat-picker", picker.setAttribute("role", "combobox"), picker.setAttribute("aria-label", "聊天对象和频道"), picker.setAttribute("aria-expanded", "false"), picker.tabIndex = 0;
    const pickerLabel = document.createElement("span");
    pickerLabel.className = "fish-picker-label", pickerLabel.textContent = "选择聊天对象 / 频道";
    const pickerArrow = document.createElement("span");
    pickerArrow.className = "fish-picker-arrow", pickerArrow.textContent = "▾", picker.append(pickerLabel, pickerArrow), picker.onclick = () => togglePickerPanel(), picker.onkeydown = (e) => {
      "Enter" === e.key || " " === e.key ? (e.preventDefault(), togglePickerPanel()) : "Escape" === e.key && pickerPanel && (e.preventDefault(), e.stopPropagation(), closePickerPanel());
    }, drawer.append(picker), panel.append(bar, hub, frame, tab, drawer), mountPanel(), window.visualViewport?.addEventListener("resize", fit), window.visualViewport?.addEventListener("scroll", fit), window.addEventListener("resize", fit), panel.addEventListener("keydown", (e) => {
      "Escape" !== e.key || document.fullscreenElement || (e.preventDefault(), drawer.hidden ? activeGame ? showHub() : close() : chat(false));
    });
  }
  // ===== #7（2026-12-07）鱼缸融入主界面：#workspace-fish 独立工作区 =====
  // 鱼缸不再是盖住整个窗口的宽屏浮层：panel 挂进 ui-airy 壳层的 #workspace-fish（与 main.conversation 并列，
  // 所以小游戏把会话移进抽屉时不会出现「祖先塞进后代」）；左侧 Rail 常驻，颜色跟随 --airy-* 主题变量。
  // 主画布用 ResizeObserver 跟随容器宽高（不再写死宽屏溢出），并把尺寸通知给小游戏 iframe。
  // 右侧侧栏：投喂、鱼 Bot 状态与人设、在线人数 / 鱼币、今日游动互动日志（只存本机 localStorage）。
  let fishSection = null, fishSide = null, resizeObs = null, sideTimer = 0;
  const LOG_KEY = () => "agent-fish-log-" + new Date().toISOString().slice(0, 10);
  function fishLog(text) {
    try {
      const list = JSON.parse(localStorage.getItem(LOG_KEY()) || "[]");
      list.push({ at: Date.now(), text: String(text).slice(0, 80) });
      localStorage.setItem(LOG_KEY(), JSON.stringify(list.slice(-60)));
    } catch {}
    renderLog();
  }
  function readLog() {
    try { return JSON.parse(localStorage.getItem(LOG_KEY()) || "[]"); } catch { return []; }
  }
  function sideEl(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = String(text);
    return n;
  }
  function authHeaders() {
    const t = localStorage.getItem("agent-chat-token") || localStorage.getItem("qqa-platform-token") || "";
    return t ? { authorization: "Bearer " + t } : {};
  }
  async function sideJson(path) {
    const r = await fetch(path, { headers: authHeaders(), cache: "no-store" });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw Error(d.error || "HTTP " + r.status);
    return d;
  }
  function buildSide() {
    fishSide = sideEl("aside", "fish-side");
    fishSide.setAttribute("aria-label", "鱼缸侧栏");
    const feed = sideEl("section", "fish-side-card fish-feed");
    feed.append(sideEl("h3", "fish-side-h", "投喂"));
    const feedRow = sideEl("div", "fish-feed-row");
    for (const [food, label] of [["shrimp", "小虾"], ["flake", "鱼食片"], ["star", "星星糖"]]) {
      const b = sideEl("button", "fish-feed-btn", label);
      b.type = "button";
      b.onclick = () => {
        const n = Number(localStorage.getItem(LOG_KEY() + "-fed") || 0) + 1;
        try { localStorage.setItem(LOG_KEY() + "-fed", String(n)); } catch {}
        fishLog("投喂了" + label);
        fishSide.querySelector(".fish-feed-count").textContent = "今天投喂 " + n + " 次";
        const fx = sideEl("span", "fish-feed-fx", "·");
        panel.append(fx);
        setTimeout(() => fx.remove(), 1200);
      };
      feedRow.append(b);
    }
    feed.append(feedRow, sideEl("p", "fish-feed-count", "今天投喂 " + Number(localStorage.getItem(LOG_KEY() + "-fed") || 0) + " 次"));
    const stats = sideEl("section", "fish-side-card fish-stats");
    stats.append(sideEl("h3", "fish-side-h", "鱼缸状态"));
    const dl = sideEl("dl", "fish-stat-grid");
    for (const [k, id] of [["在线玩家", "fish-stat-people"], ["陪伴中的 Bot", "fish-stat-bots"], ["鱼币", "fish-stat-coins"], ["游戏日", "fish-stat-day"]]) {
      const d = sideEl("div");
      const dd = sideEl("dd", "", "…");
      dd.id = id;
      d.append(sideEl("dt", "", k), dd);
      dl.append(d);
    }
    stats.append(dl);
    const bots = sideEl("section", "fish-side-card fish-bots");
    bots.append(sideEl("h3", "fish-side-h", "鱼 Bot 与人设"));
    const botList = sideEl("ul", "fish-bot-list");
    botList.id = "fish-bot-list";
    bots.append(botList);
    const log = sideEl("section", "fish-side-card fish-log");
    log.append(sideEl("h3", "fish-side-h", "今日游动 · 互动日志"));
    const logList = sideEl("ol", "fish-log-list");
    logList.id = "fish-log-list";
    log.append(logList);
    fishSide.append(feed, stats, bots, log);
    return fishSide;
  }
  function renderLog() {
    const list = fishSide?.querySelector("#fish-log-list");
    if (!list) return;
    list.textContent = "";
    const items = readLog().slice(-20).reverse();
    if (!items.length) { list.append(sideEl("li", "fish-log-empty", "今天还没有互动，去投喂一下或开一局小游戏吧")); return; }
    for (const it of items) {
      const li = sideEl("li");
      const t = new Date(it.at);
      li.append(sideEl("time", "", String(t.getHours()).padStart(2, "0") + ":" + String(t.getMinutes()).padStart(2, "0")), sideEl("span", "", it.text));
      list.append(li);
    }
  }
  async function refreshSide() {
    if (!fishSide || !fishSection || fishSection.hidden) return;
    try {
      const d = await sideJson("/api/fish-online");
      fishSide.querySelector("#fish-stat-people").textContent = d.people ?? "—";
      fishSide.querySelector("#fish-stat-bots").textContent = d.bots ?? "—";
    } catch { fishSide.querySelector("#fish-stat-people").textContent = "—"; fishSide.querySelector("#fish-stat-bots").textContent = "—"; }
    try {
      const w = await sideJson("/api/fish-economy");
      const g = w.garden || {};
      fishSide.querySelector("#fish-stat-coins").textContent = g.coins ?? "—";
      fishSide.querySelector("#fish-stat-day").textContent = g.clock?.day ?? g.day ?? "—";
    } catch { fishSide.querySelector("#fish-stat-coins").textContent = "—"; fishSide.querySelector("#fish-stat-day").textContent = "—"; }
    const list = fishSide.querySelector("#fish-bot-list");
    try {
      const d = await sideJson("/api/apibots");
      list.textContent = "";
      const arr = (d.bots || []).slice(0, 8);
      // 列表接口不带人设，前 4 个补读一次详情（只读）
      await Promise.all(arr.slice(0, 4).map(async (b) => { if (b.systemPrompt) return; try { const one = await sideJson("/api/apibots/" + encodeURIComponent(b.id)); b.systemPrompt = one.bot?.systemPrompt || ""; } catch {} }));
      if (!arr.length) list.append(sideEl("li", "fish-log-empty", "还没有 AI Bot，可以在「AI」里新建后带进鱼缸陪伴"));
      for (const b of arr) {
        const li = sideEl("li", "fish-bot");
        const av = sideEl("span", "fish-bot-av");
        if (b.avatar && /^(?:\/(?!\/)|https:\/\/|data:image\/)/.test(b.avatar)) { const img = sideEl("img"); img.src = b.avatar; img.alt = ""; av.append(img); } else av.textContent = String(b.name || "?").slice(0, 1);
        const copy = sideEl("span", "fish-bot-copy");
        const st = { ready: "可用", busy: "回复中", error: "连接失败", unverified: "待验证" }[b.status] || "待验证";
        copy.append(sideEl("b", "", b.name || b.id), sideEl("small", "fish-bot-status", st + " · " + (b.model || "")));
        const persona = String(b.systemPrompt || "").replace(/\s+/g, " ").trim();
        copy.append(sideEl("small", "fish-bot-persona", persona ? persona.slice(0, 60) + (persona.length > 60 ? "…" : "") : "未设置人设"));
        li.append(av, copy);
        list.append(li);
      }
    } catch (e) { list.textContent = ""; list.append(sideEl("li", "fish-log-empty", "读取 Bot 失败：" + e.message)); }
    renderLog();
    clearTimeout(sideTimer);
    sideTimer = setTimeout(refreshSide, 30000);
  }
  function mountPanel() {
    const shell = window.AiryShell;
    if (!shell) { document.body.append(panel); return false; }
    if (!shell.section("fish")?.dataset.registered) {
      shell.register("fish", {
        label: "鱼缸",
        escCloses: false,
        mount(sec) {
          fishSection = sec;
          sec.classList.add("fish-ws");
          const main = sideEl("div", "fish-main");
          main.append(panel);
          sec.append(main, buildSide());
          resizeObs = new ResizeObserver((entries) => {
            const box = entries[0]?.contentRect;
            if (!box) return;
            panel.style.setProperty("--fish-w", Math.round(box.width) + "px");
            panel.style.setProperty("--fish-h", Math.round(box.height) + "px");
            placeChatTab();
            try { frame?.contentWindow?.postMessage({ channel: "fish-game", method: "viewport", width: Math.round(box.width), height: Math.round(box.height) }, location.origin); } catch {}
          });
          resizeObs.observe(main);
          setTimeout(refreshSide, 0);
        },
        show() { refreshSide(); },
        hide() { clearTimeout(sideTimer); if (panel && !panel.hidden) close(); },
      });
      shell.section("fish").dataset.registered = "1";
    }
    return true;
  }
  window.AgentFishOverlay = { back: () => !(!panel || panel.hidden) && (drawer.hidden ? activeGame ? showHub() : close() : chat(false), true), open() {
    panel || build(), window.AiryShell?.open("fish"), panel.hidden && (lastFocus = document.activeElement, drawer.hidden = true, frame.hidden = true, hub.hidden = false, activeGame = null, heading.textContent = "鱼缸", backToHub.hidden = true, panel.dataset.mode = "hub", panel.hidden = false, fishSection || document.body.classList.add("fish-is-open"), fishLog("进入鱼缸"), fit(), (hub.querySelector("button:not(:disabled)") || hub).focus());
  }, close, showHub, showInvite: function(message) {
    const game = games.find((entry) => "yulugu" === entry.id && true === entry.enabled);
    if (!game || !/^[a-f0-9-]{36}$/i.test(message.id) || message.until <= Date.now()) return;
    inviteDialog || (inviteDialog = document.createElement("dialog"), inviteDialog.className = "fish-friend-invite", inviteDialog.setAttribute("aria-label", "鱼露谷联机邀请"), document.body.append(inviteDialog));
    const title = document.createElement("p");
    title.textContent = message.name + " 邀请你一起玩鱼露谷。";
    const note = document.createElement("p");
    note.setAttribute("role", "status");
    const accept = button("进入好友房间", async () => {
      if (accept.disabled = true, activeGame && !await showHub()) return note.textContent = "当前游戏存档还在同步，请稍后重试。", void (accept.disabled = false);
      message.until <= Date.now() ? inviteDialog.close() : (inviteDialog.close(), window.AgentFishOverlay.open(), startGame(game, message.id));
    }), decline = button("暂时不", () => {
      1 === state.ws?.readyState && state.ws.send(JSON.stringify({ type: "fish-park", action: "room-answer", id: message.id, accept: false })), inviteDialog.close();
    });
    inviteDialog.replaceChildren(title, note, accept, decline), inviteDialog.open || inviteDialog.showModal(), clearTimeout(inviteTimer), inviteTimer = setTimeout(() => inviteDialog.close(), Math.min(18e4, message.until - Date.now()));
  }, games: games.map(({ id, name }) => ({ id, name })) };
})();
