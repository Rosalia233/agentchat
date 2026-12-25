const marketState = { tab: "plugins", sort: "hot", q: "", items: [], detail: null }, memoryState = { bots: [], selected: "", detail: null, hits: [] };
function marketStatus(text, tone = "") {
  const line = $("market-status");
  line && (line.textContent = text, line.className = tone ? `hint ${tone}` : "hint");
}
function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  return n >= 1048576 ? `${(n / 1024 / 1024).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`;
}
function marketTag(text) {
  const tag = document.createElement("span");
  return tag.className = "market-tag", tag.textContent = text, tag;
}
const MARKET_SORTS = [{ key: "hot", label: "\u70ED\u95E8" }, { key: "downloads", label: "\u4E0B\u8F7D\u6700\u591A" }, { key: "rating", label: "\u8BC4\u5206\u6700\u9AD8" }, { key: "favorites", label: "\u6536\u85CF\u6700\u591A" }, { key: "new", label: "\u6700\u65B0" }];
async function renderMarket(tab = marketState.tab) {
  setTimeout(() => Promise.resolve(renderMarketReview()).catch((error) => console.warn("[market-review]", error.message)), 0), marketState.tab = ["plugins", "personas", "themes", "fishmods", "stickers"].includes(tab) ? tab : "plugins";
  const currentTab = marketState.tab, stickerTab = "stickers" === currentTab;
  window.configureQqcStickerMarket?.(null), $("market-upload")?.classList.toggle("hidden", stickerTab), $("market-mine")?.classList.toggle("hidden", stickerTab), document.querySelectorAll("#market-tabs button").forEach((button) => {
    button.classList.toggle("active", button.dataset.marketTab === marketState.tab);
  });
  const list = $("market-list");
  if (!list) return;
  list.replaceChildren();
  const loading = document.createElement("p");
  loading.className = "muted", loading.textContent = "\u6B63\u5728\u8BFB\u53D6\u2026", list.append(loading), renderMarketSorts(), marketStatus("");
  try {
    const query = new URLSearchParams({ sort: marketState.sort });
    marketState.q && query.set("q", marketState.q);
    const data = await api(`/api/market/${marketState.tab}?${query}`);
    if (marketState.tab !== currentTab) return;
    if (marketState.items = Array.isArray(data.items) ? data.items : [], stickerTab) {
      renderMarketStickerPacks(list), window.configureQqcStickerMarket?.(data), data.enabled || marketStatus("\u8868\u60C5\u5E02\u573A\u6682\u672A\u5F00\u653E\u3002");
      let page = 0;
      if (data.hasMore) {
        const more = document.createElement("button");
        more.textContent = "\u52A0\u8F7D\u66F4\u591A\u8868\u60C5\u5305", more.onclick = async () => {
          more.disabled = true;
          try {
            query.set("page", String(page + 1));
            const extra = await api(`/api/market/stickers?${query}`);
            if (!more.isConnected || "stickers" !== marketState.tab) return;
            page++, marketState.items.push(...extra.items), renderMarketStickerPacks(list), extra.hasMore && list.append(more);
          } catch (e) {
            marketStatus(e.message, "warn");
          } finally {
            more.disabled = false;
          }
        }, list.append(more);
      }
    } else renderMarketList();
  } catch (error) {
    if (marketState.tab !== currentTab) return;
    list.replaceChildren(), marketStatus(error.message || "\u5E02\u573A\u8BFB\u53D6\u5931\u8D25", "warn");
  }
}
function renderMarketStickerPacks(list) {
  if (list.replaceChildren(), !marketState.items.length) {
    const empty = document.createElement("p");
    return empty.className = "muted", empty.textContent = "\u6CA1\u6709\u641C\u5230\u5339\u914D\u7684\u8868\u60C5\u5305\u3002", void list.append(empty);
  }
  for (const item of marketState.items) {
    const card = document.createElement("article");
    card.className = "market-card", card.dataset.stickerPack = item.key;
    const head = document.createElement("div");
    head.className = "market-card-head";
    const title = document.createElement("b");
    title.textContent = item.title, head.append(title, marketTag(item.count + " \u5F20"));
    const author = document.createElement("small");
    author.textContent = item.author, head.append(author);
    const intro = document.createElement("p");
    intro.textContent = item.note;
    const previews = document.createElement("div");
    previews.className = "market-card-head";
    for (const sample of item.preview) {
      const image = document.createElement("img");
      image.src = sample.url, image.alt = sample.name, image.width = image.height = 48, image.loading = "lazy", previews.append(image);
    }
    const button = document.createElement("button");
    button.type = "button", button.className = "primary";
    const del = document.createElement("button");
    del.type = "button", del.className = "danger-lite", del.textContent = "\u5220\u9664", del.title = "\u4ECE\u8FD9\u4E2A\u8D26\u53F7\u79FB\u9664\u8FD9\u5957\u8868\u60C5\u5305\uFF08\u53EF\u5728\u5E02\u573A\u91CD\u65B0\u4E0B\u8F7D\uFF09", del.style.cssText = "margin-left:8px";
    const update = () => {
      button.disabled = item.installed, button.textContent = item.installed ? "\u5DF2\u4E0B\u8F7D" : "\u4E0B\u8F7D", del.style.display = item.installed ? "" : "none";
    };
    update(), button.onclick = async () => {
      button.disabled = true, button.textContent = "\u6B63\u5728\u4E0B\u8F7D\u2026";
      try {
        await api("/api/market/stickers/" + encodeURIComponent(item.key) + "/install", { method: "POST" }), item.installed = true, await window.refreshQqcPresetCompilation?.(), button.isConnected && marketStatus("\u5DF2\u4E0B\u8F7D\uFF0C\u53EF\u5728\u804A\u5929\u7684\u300C\u9884\u8BBE\u8868\u60C5\u300D\u4F7F\u7528\u3002");
      } catch (error) {
        button.isConnected && marketStatus(error.message || "\u4E0B\u8F7D\u5931\u8D25\uFF0C\u8BF7\u91CD\u8BD5\u3002", "warn");
      } finally {
        update();
      }
    }, del.onclick = async () => {
      if (confirm("\u4ECE\u4F60\u7684\u9884\u8BBE\u8868\u60C5\u91CC\u79FB\u9664\u300C" + item.title + "\u300D\uFF1F\n\n\u53EA\u5F71\u54CD\u4F60\u81EA\u5DF1\uFF0C\u4EE5\u540E\u60F3\u7528\u53EF\u4EE5\u518D\u4ECE\u5E02\u573A\u4E0B\u8F7D\u3002")) {
        del.disabled = true, del.textContent = "\u5220\u9664\u4E2D\u2026";
        try {
          await api("/api/stickers/installed-market-packs/manage", { method: "POST", body: JSON.stringify({ source: "market", key: item.key, op: "remove-pack" }) }), item.installed = false, await window.refreshQqcPresetCompilation?.(), del.isConnected && marketStatus("\u5DF2\u5220\u9664\uFF0C\u53EF\u5728\u5E02\u573A\u91CD\u65B0\u4E0B\u8F7D\u3002");
        } catch (error) {
          del.isConnected && marketStatus(error.message || "\u5220\u9664\u5931\u8D25\uFF0C\u8BF7\u91CD\u8BD5\u3002", "warn");
        } finally {
          del.disabled = false, del.textContent = "\u5220\u9664", update();
        }
      }
    };
    const btnRow = document.createElement("div");
    btnRow.style.cssText = "display:flex;align-items:center;gap:0", btnRow.append(button, del), card.append(head, intro, previews, btnRow), list.append(card);
  }
}
function renderMarketSorts() {
  const box = $("market-sorts");
  if (box && (box.replaceChildren(), "stickers" !== marketState.tab)) for (const sort of MARKET_SORTS) {
    const button = document.createElement("button");
    button.type = "button", button.className = marketState.sort === sort.key ? "active" : "", button.textContent = sort.label, button.onclick = () => {
      marketState.sort = sort.key, renderMarket();
    }, box.append(button);
  }
}
function qqaVersionTag(item) {
  const text = [item.title, item.key, item.note, item.description].filter(Boolean).join(" ").toLowerCase();
  return /qqa|qq\s*agent/.test(text) ? /qqa\s*0\.5|qqa0\.5|0\.5\.1\.0/.test(text) ? "QQA 0.5" : /qqa\s*0\.4|qqa0\.4|0\.4\.0/.test(text) || /连接qqa|agent-chat-连接qqa/.test(text) ? "QQA 0.4" : "" : "";
}
function renderMarketList() {
  const list = $("market-list");
  if (list) {
    if (list.replaceChildren(), !marketState.items.length) {
      const empty = document.createElement("p");
      return empty.className = "muted", empty.textContent = marketState.q ? "\u6CA1\u6709\u641C\u5230\u5339\u914D\u7684\u6761\u76EE\u3002" : ["plugins", "fishmods"].includes(marketState.tab) ? "\u6682\u65F6\u8FD8\u6CA1\u6709\u63D2\u4EF6\u3002" : "personas" === marketState.tab ? "\u6682\u65F6\u8FD8\u6CA1\u6709\u4EBA\u8BBE\u3002" : "\u6682\u65F6\u8FD8\u6CA1\u6709\u4E3B\u9898\u3002", void list.append(empty);
    }
    for (const item of marketState.items) {
      const card = document.createElement("article");
      card.className = "market-card", card.onclick = (event) => {
        event.target.closest("button") || openMarketDetail(item);
      };
      const head = document.createElement("div");
      head.className = "market-card-head";
      const title = document.createElement("b");
      if (title.textContent = item.title || item.key, head.append(title), item.builtin) {
        const badge = document.createElement("span");
        badge.className = "market-badge builtin", badge.textContent = "\u5185\u7F6E", head.append(badge);
      }
      if (item.delisted) {
        const badge = document.createElement("span");
        badge.className = "market-badge delisted", badge.textContent = "\u5DF2\u4E0B\u67B6", head.append(badge);
      } else if (item.reportCount >= 3 && item.reportRatio >= 5) {
        const badge = document.createElement("span");
        badge.className = "market-badge warn", badge.textContent = "\u88AB\u4E3E\u62A5", head.append(badge);
      }
      const author = document.createElement("small");
      if (author.textContent = item.builtin ? item.author || "Agent Chat" : `\u7531 ${item.ownerName || item.author || "\u533F\u540D"} \u4E0A\u4F20`, head.append(author), "plugins" === marketState.tab) {
        const meta = document.createElement("small");
        meta.className = "market-card-meta";
        const bits = [];
        item.version && bits.push("v" + item.version);
        const t = Number(item.updatedAt || item.createdAt) || 0;
        t && bits.push("\u66F4\u65B0\u4E8E " + new Date(t).toLocaleDateString("zh-CN")), bits.length && (meta.textContent = bits.join(" \xB7 "), head.append(meta));
        const tag = qqaVersionTag(item);
        if (tag) {
          const verBadge = document.createElement("span");
          verBadge.className = "market-badge qqa-ver", verBadge.textContent = "\u9002\u7528 " + tag, head.append(verBadge);
        }
      }
      if (card.append(head), item.note) {
        const note = document.createElement("p");
        note.className = "market-card-note", note.textContent = item.note, card.append(note);
      }
      if (item.preview && "personas" === marketState.tab && item.preview.persona) {
        const quote = document.createElement("p");
        quote.className = "market-card-preview", quote.textContent = item.preview.persona, card.append(quote);
      }
      if (item.preview && "themes" === marketState.tab) {
        const swatch = document.createElement("div");
        swatch.className = "market-theme-preview", swatch.style.background = item.preview.accent || "#5b6573";
        const label = document.createElement("span");
        label.textContent = "light" === item.preview.mode ? "\u6D45\u8272\u4E3B\u9898" : "\u6DF1\u8272\u4E3B\u9898", swatch.append(label), card.append(swatch);
      }
      const stats = document.createElement("div");
      stats.className = "market-stats", stats.textContent = `\u2605 ${item.rating || 0}\uFF08${item.ratingCount || 0}\uFF09\xB7 \u4E0B\u8F7D ${item.downloadCount || 0} \xB7 \u6536\u85CF ${item.favoriteCount || 0} \xB7 \u8BC4\u8BBA ${item.commentCount || 0}`, card.append(stats);
      const foot = document.createElement("div");
      foot.className = "market-card-foot";
      const tags = document.createElement("div");
      tags.className = "market-tags";
      for (const tag of Array.isArray(item.tags) ? item.tags.slice(0, 6) : []) tags.append(marketTag(tag));
      item.size && tags.append(marketTag(formatBytes(item.size))), foot.append(tags);
      const actions = document.createElement("div");
      if (actions.className = "market-actions", ["plugins", "fishmods"].includes(marketState.tab)) {
        const download = document.createElement("button");
        download.type = "button", download.className = "primary", download.textContent = "\u4E0B\u8F7D", download.onclick = () => downloadMarketItem(item), actions.append(download);
      } else if ("personas" === marketState.tab) {
        const apply = document.createElement("button");
        apply.type = "button", apply.className = "primary", apply.textContent = "\u5957\u7528\u5230\u6211\u7684 Bot", apply.onclick = () => openPersonaApply(item), actions.append(apply);
        const copy = document.createElement("button");
        copy.type = "button", copy.textContent = "\u590D\u5236", copy.title = "\u590D\u5236\u5B8C\u6574\u4EBA\u8BBE\u6B63\u6587", copy.onclick = async (event) => {
          event.stopPropagation(), copy.disabled = true;
          const old = copy.textContent;
          copy.textContent = "\u8BFB\u53D6\u4E2D\u2026";
          try {
            const full = await api(`/api/market/personas/${encodeURIComponent(item.key)}`), persona = full && full.content && full.content.persona || "";
            if (!persona) throw new Error("\u8FD9\u4E2A\u4EBA\u8BBE\u6CA1\u6709\u6B63\u6587");
            if (!await copyText(persona)) throw new Error("\u590D\u5236\u5931\u8D25");
            copy.textContent = "\u5DF2\u590D\u5236 \u2713", marketStatus("\u4EBA\u8BBE\u5DF2\u590D\u5236\u3002", "ok"), setTimeout(() => {
              copy.textContent = old;
            }, 2e3);
          } catch (error) {
            copy.textContent = old, marketStatus("\u590D\u5236\u5931\u8D25\uFF1A" + error.message, "warn");
          } finally {
            copy.disabled = false;
          }
        }, actions.append(copy);
      } else {
        const apply = document.createElement("button");
        apply.type = "button", apply.className = "primary", apply.textContent = "\u5957\u7528\u4E3B\u9898", apply.onclick = () => applyMarketTheme(item), actions.append(apply);
      }
      foot.append(actions), card.append(foot), list.append(card);
    }
  }
}
function showMarketDownloadToast(opts = {}) {
  const { title = "", detail = "", path: filePath = "", error = false, duration = 6000 } = opts;
  let box = document.getElementById("market-download-toast");
  if (!box) {
    box = document.createElement("div");
    box.id = "market-download-toast";
    try { box.setAttribute("popover", "manual"); } catch {}
    box.style.cssText = "position:fixed;right:18px;bottom:18px;inset:auto 18px 18px auto;margin:0;z-index:2147483000;max-width:min(380px,calc(100vw - 24px));background:var(--panel,#1f2633);color:var(--text,#f3f6fb);border:1px solid var(--line,#354156);border-radius:12px;padding:12px 14px;box-shadow:0 12px 32px rgba(0,0,0,.28);display:flex;flex-direction:column;gap:6px;font-size:13px;line-height:1.45";
    document.body.append(box);
  }
  const dismiss = () => {
    clearTimeout(box._timer);
    try { if (box.matches?.(":popover-open")) box.hidePopover(); } catch {}
    try { box.remove(); } catch {}
  };
  clearTimeout(box._timer);
  box.replaceChildren();
  const top = document.createElement("div");
  top.style.cssText = "display:flex;align-items:center;gap:8px;justify-content:space-between";
  const heading = document.createElement("b");
  heading.textContent = title || (error ? "下载失败" : "下载提示");
  heading.style.color = error ? "#ff7b72" : "";
  const close = document.createElement("button");
  close.type = "button";
  close.textContent = "×";
  close.style.cssText = "border:0;background:transparent;color:inherit;opacity:.65;cursor:pointer;font-size:16px;padding:0 4px;line-height:1";
  close.onclick = dismiss;
  top.append(heading, close);
  box.append(top);
  if (detail) {
    const p = document.createElement("div");
    p.style.cssText = "font-size:12px;opacity:.85;word-break:break-all";
    p.textContent = detail;
    box.append(p);
  }
  if (filePath && window.AgentChatDesktop?.showItemInFolder) {
    const row = document.createElement("div");
    row.style.cssText = "display:flex;gap:8px;margin-top:2px";
    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.className = "primary";
    openBtn.textContent = "打开所在文件夹";
    openBtn.style.cssText = "padding:5px 10px;font-size:12px;border-radius:7px";
    openBtn.onclick = () => window.AgentChatDesktop.showItemInFolder(filePath);
    row.append(openBtn);
    box.append(row);
  }
  try {
    if (typeof box.showPopover === "function") {
      if (box.matches?.(":popover-open")) box.hidePopover();
      box.showPopover();
    }
  } catch {}
  if (duration > 0) {
    box._timer = setTimeout(dismiss, duration);
  }
}
window.showMarketDownloadToast = showMarketDownloadToast;

if (!window.__acDownloadDoneBound && window.AgentChatDesktop?.onDownloadDone) {
  window.__acDownloadDoneBound = true;
  window.AgentChatDesktop.onDownloadDone((data) => {
    if (!data) return;
    if (data.state === "completed") {
      showMarketDownloadToast({
        title: `已下载：${data.filename || "文件"}`,
        detail: data.savePath ? `保存位置：${data.savePath}` : "",
        path: data.savePath || data.dir || "",
        duration: 10000,
      });
    } else if (data.state !== "cancelled") {
      showMarketDownloadToast({
        title: `下载未完成（${data.state || "failed"}）`,
        detail: data.filename || "",
        error: true,
        duration: 7000,
      });
    }
  });
}

const DOWNLOAD_ASK_KEY = "ac.downloadAskLocation";
function isAskBeforeDownloadEnabled() {
  try {
    return localStorage.getItem(DOWNLOAD_ASK_KEY) !== "0";
  } catch {
    return true;
  }
}
window.isAskBeforeDownloadEnabled = isAskBeforeDownloadEnabled;

function sanitizeClientFilename(name, mime = "") {
  const cleaned = String(name || "").split(/[\\/]/).pop().replace(/[<>:"/\\|?*\x00-\x1F]/g, "_").trim();
  const base = cleaned || "download";
  if (/\.[a-z0-9]{1,10}$/i.test(base)) return base;
  const mimeLower = String(mime || "").split(";")[0].trim().toLowerCase();
  const mimeExt = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "image/svg+xml": ".svg",
    "application/pdf": ".pdf",
    "application/zip": ".zip",
    "application/x-zip-compressed": ".zip",
    "application/json": ".json",
    "text/markdown": ".md",
    "text/plain": ".txt",
    "text/html": ".html",
    "video/mp4": ".mp4",
  }[mimeLower];
  return mimeExt ? `${base}${mimeExt}` : base;
}

function buildSavePickerTypes(filename) {
  const m = /\.([a-z0-9]{1,10})$/i.exec(String(filename || ""));
  if (!m) return undefined;
  const ext = `.${m[1].toLowerCase()}`;
  const map = {
    ".png": { description: "PNG 图片", accept: { "image/png": [".png"] } },
    ".jpg": { description: "JPEG 图片", accept: { "image/jpeg": [".jpg", ".jpeg"] } },
    ".jpeg": { description: "JPEG 图片", accept: { "image/jpeg": [".jpeg", ".jpg"] } },
    ".gif": { description: "GIF 动图", accept: { "image/gif": [".gif"] } },
    ".webp": { description: "WebP 图片", accept: { "image/webp": [".webp"] } },
    ".svg": { description: "SVG 矢量图", accept: { "image/svg+xml": [".svg"] } },
    ".pdf": { description: "PDF 文档", accept: { "application/pdf": [".pdf"] } },
    ".zip": { description: "ZIP 压缩包", accept: { "application/zip": [".zip"] } },
    ".json": { description: "JSON 文件", accept: { "application/json": [".json"] } },
    ".md": { description: "Markdown 文档", accept: { "text/markdown": [".md"] } },
    ".txt": { description: "文本文件", accept: { "text/plain": [".txt"] } },
    ".html": { description: "网页文件", accept: { "text/html": [".html", ".htm"] } },
    ".mp4": { description: "MP4 视频", accept: { "video/mp4": [".mp4"] } },
  };
  return map[ext] ? [map[ext]] : undefined;
}

async function agentChatSaveFile(opts = {}) {
  const { url = "", blob = null, getBlob = null, filename = "", fetchFn = null } = opts || {};
  let urlName = "";
  if (url && !/^(blob:|data:)/i.test(url)) {
    try {
      const parsed = new URL(url, window.location.href);
      urlName = decodeURIComponent((parsed.pathname.split("/").pop() || "").trim());
    } catch {}
  }
  const rawName = String(filename || "").trim();
  const urlExt = (/\.[a-z0-9]{1,10}$/i.exec(urlName) || [""])[0];
  const effectiveName = (!rawName || /^__sticker__$/i.test(rawName))
    ? (urlName || "image.png")
    : (!/\.[a-z0-9]{1,10}$/i.test(rawName) && urlExt ? `${rawName}${urlExt}` : rawName);
  const safeName = sanitizeClientFilename(effectiveName || urlName || "download", blob?.type || "");

  const resolveBlob = async () => {
    if (blob instanceof Blob) return blob;
    if (typeof getBlob === "function") {
      const got = await getBlob();
      if (got instanceof Blob) return got;
      throw new Error("未获取到可保存的文件数据");
    }
    if (!url) throw new Error("缺少下载地址");
    const resp = typeof fetchFn === "function"
      ? await fetchFn(url)
      : await fetch(url, { credentials: "same-origin" });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return await resp.blob();
  };

  const triggerAnchor = (href, name, ownsObjectUrl = false) => {
    const a = document.createElement("a");
    a.href = href;
    a.download = name;
    a.style.display = "none";
    document.body.append(a);
    a.click();
    a.remove();
    if (ownsObjectUrl) setTimeout(() => URL.revokeObjectURL(href), 5 * 60 * 1000);
  };

  const triggerResolvedAnchor = async () => {
    if (blob instanceof Blob) {
      const finalName = sanitizeClientFilename(effectiveName || urlName || "download", blob.type);
      triggerAnchor(URL.createObjectURL(blob), finalName, true);
      return finalName;
    }
    if (url && typeof getBlob !== "function" && typeof fetchFn !== "function") {
      triggerAnchor(url, safeName, false);
      return safeName;
    }
    const fetched = await resolveBlob();
    const finalName = sanitizeClientFilename(effectiveName || urlName || "download", fetched.type);
    triggerAnchor(URL.createObjectURL(fetched), finalName, true);
    return finalName;
  };

  const desktop = window.AgentChatDesktop;
  const hasNativeSaveDialog = typeof desktop?.setAskBeforeDownload === "function";
  const ua = typeof navigator !== "undefined" ? String(navigator.userAgent || "") : "";
  const isMobileOrWebView = /\b(?:Android|Mobile|iPhone|iPad|iPod)\b|;\s*wv\)/i.test(ua);

  // 1) 新版桌面壳原生支持 will-download Save-As 弹框、移动端/WebView 走原生下载（或用户关闭询问），避免 showSaveFilePicker 抛 AbortError 中断下载
  if (hasNativeSaveDialog || isMobileOrWebView || !isAskBeforeDownloadEnabled()) {
    const finalName = await triggerResolvedAnchor();
    return {
      ok: true,
      mode: hasNativeSaveDialog ? "native-will-download" : (isMobileOrWebView ? "mobile-direct" : "direct"),
      filename: finalName,
    };
  }

  // 2) 询问保存位置且非原生 3.0 壳：优先尝试 Web 另存为弹窗，再降级到旧壳选目录
  const isSpecialOrSameOrigin = (() => {
    if (blob instanceof Blob || typeof getBlob === "function" || typeof fetchFn === "function") return true;
    if (!url) return false;
    if (/^(blob:|data:)/i.test(url)) return true;
    try {
      return new URL(url, window.location.href).origin === window.location.origin;
    } catch {
      return false;
    }
  })();

  if (typeof window.showSaveFilePicker === "function" && isSpecialOrSameOrigin) {
    let handle = null;
    try {
      const pickerOpts = { suggestedName: safeName };
      const types = buildSavePickerTypes(safeName);
      if (types) pickerOpts.types = types;
      handle = await window.showSaveFilePicker(pickerOpts);
    } catch (err) {
      if (err?.name === "AbortError") return { ok: false, canceled: true };
    }
    if (handle) {
      const fileBlob = await resolveBlob();
      const writable = await handle.createWritable();
      try {
        await writable.write(fileBlob);
        await writable.close();
      } catch (writeErr) {
        try { await writable.abort(); } catch {}
        throw writeErr;
      }
      const pickedName = handle.name || safeName;
      showMarketDownloadToast({
        title: `已保存：${pickedName}`,
        detail: "已保存到你选择的位置。",
        duration: 6000,
      });
      return { ok: true, savedViaPicker: true, filename: pickedName };
    }
  }

  if (desktop?.isDesktop && typeof desktop.chooseDownloadDir === "function") {
    const pick = await desktop.chooseDownloadDir();
    if (!pick || pick.canceled) return { ok: false, canceled: true };
    if (pick.ok === false) throw new Error(pick.error || "选择保存目录失败");
    try {
      window.dispatchEvent(new CustomEvent("agentchat:download-dir-changed", { detail: pick }));
    } catch {}
    const finalName = await triggerResolvedAnchor();
    return { ok: true, mode: "desktop-choose-dir", dir: pick.dir, filename: finalName };
  }

  const finalName = await triggerResolvedAnchor();
  return { ok: true, mode: "anchor", filename: finalName };
}
window.agentChatSaveFile = agentChatSaveFile;

async function downloadMarketItem(item, tabOverride = "") {
  try {
    if (!state.token) {
      marketStatus("请先登录后再下载。", "warn");
      showMarketDownloadToast({ title: "请先登录", detail: "登录后才能从市场下载文件。", error: true });
      return;
    }
    const tab = tabOverride || marketState.tab;
    const filename = item.file || `${item.key}${["plugins", "fishmods"].includes(tab) ? ".zip" : item.file && item.file.endsWith(".txt") ? ".txt" : ".md"}`;
    const url = `/api/market/${tab}/${encodeURIComponent(item.key)}/download?token=${encodeURIComponent(state.token)}`;
    const res = await agentChatSaveFile({ url, filename });
    if (res?.canceled) return;
    item.downloadCount = (item.downloadCount || 0) + 1;
    marketStatus(res?.savedViaPicker ? "已保存。" : "开始下载。", "ok");
    if (!res?.savedViaPicker && res?.mode !== "native-will-download" && res?.mode !== "desktop-choose-dir") {
      showMarketDownloadToast({
        title: `正在下载：${item.title || filename}`,
        detail: window.AgentChatDesktop?.isDesktop ? "下载完成后会提示保存目录。" : "请在浏览器下载列表查看。",
        duration: 4500,
      });
    }
  } catch (error) {
    marketStatus(error.message, "warn");
    showMarketDownloadToast({ title: "下载失败", detail: error.message, error: true });
  }
}
window.downloadMarketItem = downloadMarketItem;
async function openMarketDetail(item) {
  marketState.detail = item, $("market-detail-title").textContent = item.title || item.key, $("market-detail-author").textContent = item.builtin ? `\u5185\u7F6E \xB7 ${item.author || "Agent Chat"}` : `\u7531 ${item.ownerName || item.author || "\u533F\u540D"} \u4E0A\u4F20`, $("market-detail-note").textContent = item.note || "";
  const preview = $("market-detail-preview");
  if (preview.replaceChildren(), item.preview && "personas" === marketState.tab && item.preview.persona) {
    const wrap = document.createElement("div");
    wrap.className = "market-persona-preview-wrap";
    const text = document.createElement("p");
    text.className = "market-card-preview", text.textContent = item.preview.persona, wrap.append(text);
    const copyBtn = document.createElement("button");
    copyBtn.type = "button", copyBtn.className = "market-persona-copy", copyBtn.textContent = "\u590D\u5236\u4EBA\u8BBE", copyBtn.onclick = async () => {
      let persona = marketState.detail?.content?.persona || "";
      if (!persona) try {
        const full = await api(`/api/market/personas/${encodeURIComponent(item.key)}`);
        persona = full && full.content && full.content.persona || "", marketState.detail = { ...marketState.detail, ...full };
      } catch (error) {
        return void marketStatus("\u8BFB\u53D6\u4EBA\u8BBE\u5931\u8D25\uFF1A" + error.message, "warn");
      }
      if (!persona) return void marketStatus("\u8FD9\u4E2A\u4EBA\u8BBE\u6CA1\u6709\u6B63\u6587", "warn");
      await copyText(persona) ? (copyBtn.textContent = "\u5DF2\u590D\u5236 \u2713", setTimeout(() => {
        copyBtn.textContent = "\u590D\u5236\u4EBA\u8BBE";
      }, 2e3), marketStatus("\u4EBA\u8BBE\u5DF2\u590D\u5236\uFF0C\u53EF\u4EE5\u76F4\u63A5\u7C98\u8D34\u5230 QQ Agent \u7684\u4EBA\u8BBE\u91CC\u3002", "ok")) : marketStatus("\u590D\u5236\u5931\u8D25\uFF0C\u8BF7\u624B\u52A8\u9009\u4E2D\u6587\u6848\u590D\u5236\u3002", "warn");
    }, wrap.append(copyBtn), preview.append(wrap);
  }
  if (item.preview && "themes" === marketState.tab) {
    const swatch = document.createElement("div");
    swatch.className = "market-theme-preview", swatch.style.background = item.preview.accent || "#5b6573", swatch.textContent = "light" === item.preview.mode ? "\u6D45\u8272\u4E3B\u9898" : "\u6DF1\u8272\u4E3B\u9898", preview.append(swatch);
  }
  renderStars(Number(item.myRating) || 0), renderComments([]), $("market-detail-status").textContent = "", $("market-comment-text").value = "", $("market-favorite").textContent = item.favorite ? "\u5DF2\u6536\u85CF" : "\u6536\u85CF";
  const reportBox = $("market-report-warning");
  reportBox && (item.reportCount >= 3 && item.reportRatio >= 5 ? (reportBox.textContent = `\u8FD9\u4E2A\u6761\u76EE\u88AB\u4E3E\u62A5\u4E86 ${item.reportCount} \u6B21\uFF08\u5360\u4E92\u52A8 ${item.reportRatio}%\uFF09\uFF0C\u8BF7\u8C28\u614E\u4F7F\u7528\u3002`, reportBox.classList.remove("hidden")) : reportBox.classList.add("hidden")), openDialog("market-detail-dialog");
  try {
    const detail = await api(`/api/market/${marketState.tab}/${encodeURIComponent(item.key)}`);
    marketState.detail = { ...item, ...detail }, renderStars(Number(detail.myRating) || 0), renderComments(detail.comments || []), $("market-favorite").textContent = detail.favorite ? "\u5DF2\u6536\u85CF" : "\u6536\u85CF", $("market-detail-stats").textContent = `\u2605 ${detail.rating || 0}\uFF08${detail.ratingCount || 0} \u4EBA\u8BC4\u5206\uFF09\xB7 \u4E0B\u8F7D ${detail.downloadCount || 0} \xB7 \u6536\u85CF ${detail.favoriteCount || 0}`;
  } catch (error) {
    $("market-detail-status").textContent = error.message;
  }
}
function renderStars(value) {
  const box = $("market-stars");
  if (box) {
    box.replaceChildren();
    for (let i = 1; i <= 5; i += 1) {
      const button = document.createElement("button");
      button.type = "button", button.className = i <= value ? "star active" : "star", button.textContent = "\u2605", button.title = `${i} \u661F`, button.onclick = async () => {
        try {
          const result = await api(`/api/market/${marketState.tab}/${encodeURIComponent(marketState.detail.key)}/rate`, { method: "POST", body: JSON.stringify({ value: i }) });
          renderStars(i), $("market-detail-stats").textContent = `\u2605 ${result.rating || 0}\uFF08${result.ratingCount || 0} \u4EBA\u8BC4\u5206\uFF09\xB7 \u4E0B\u8F7D ${result.downloadCount || 0} \xB7 \u6536\u85CF ${result.favoriteCount || 0}`;
        } catch (error) {
          $("market-detail-status").textContent = error.message;
        }
      }, box.append(button);
    }
  }
}
function renderComments(comments) {
  const box = $("market-comments");
  if (box) {
    if (box.replaceChildren(), !comments.length) {
      const empty = document.createElement("p");
      return empty.className = "muted", empty.textContent = "\u8FD8\u6CA1\u6709\u8BC4\u8BBA\uFF0C\u8BF4\u8BF4\u4F60\u7684\u4F7F\u7528\u611F\u53D7\u3002", void box.append(empty);
    }
    for (const comment of comments) {
      const card = document.createElement("div");
      card.className = "market-comment";
      const head = document.createElement("div");
      head.className = "market-comment-head";
      const name = document.createElement("b");
      name.textContent = comment.name || "\u533F\u540D";
      const when = document.createElement("small");
      if (when.textContent = comment.at ? new Date(comment.at).toLocaleString() : "", head.append(name, when), comment.rating) {
        const score = document.createElement("span");
        score.className = "market-comment-score", score.textContent = "\u2605".repeat(comment.rating), head.append(score);
      }
      const text = document.createElement("p");
      if (text.textContent = comment.text || "", card.append(head, text), comment.userId === state.myId) {
        const remove = document.createElement("button");
        remove.type = "button", remove.className = "market-comment-delete", remove.textContent = "\u5220\u9664", remove.onclick = async () => {
          try {
            await api(`/api/market/${marketState.tab}/${encodeURIComponent(marketState.detail.key)}/comment`, { method: "DELETE", body: JSON.stringify({ id: comment.id }) }), renderComments((marketState.detail.comments || []).filter((item) => item.id !== comment.id));
          } catch (error) {
            $("market-detail-status").textContent = error.message;
          }
        }, card.append(remove);
      }
      box.append(card);
    }
  }
}
async function sendMarketComment() {
  const text = $("market-comment-text").value.trim();
  if (!text) return;
  const button = $("market-comment-send");
  if (!button?.disabled) {
    button && (button.disabled = true, button.textContent = "\u53D1\u8868\u4E2D\u2026"), $("market-detail-status").textContent = "\u6B63\u5728\u53D1\u8868\u2026";
    try {
      const result = await api(`/api/market/${marketState.tab}/${encodeURIComponent(marketState.detail.key)}/comment`, { method: "POST", body: JSON.stringify({ text }) }), comments = [...marketState.detail.comments || []];
      result.comment && comments.push(result.comment), marketState.detail.comments = comments, renderComments(comments), $("market-comment-text").value = "", $("market-detail-status").textContent = "\u8BC4\u8BBA\u5DF2\u53D1\u8868\u3002";
    } catch (error) {
      $("market-detail-status").textContent = error.message;
    } finally {
      button && (button.disabled = false, button.textContent = "\u53D1\u8868\u8BC4\u8BBA");
    }
  }
}
async function toggleMarketFavorite() {
  try {
    const result = await api(`/api/market/${marketState.tab}/${encodeURIComponent(marketState.detail.key)}/favorite`, { method: "POST" });
    $("market-favorite").textContent = result.favorite ? "\u5DF2\u6536\u85CF" : "\u6536\u85CF";
  } catch (error) {
    $("market-detail-status").textContent = error.message;
  }
}
async function reportMarketItem() {
  const detail = marketState.detail;
  if (!detail) return;
  const reason = prompt("\u4E3E\u62A5\u8FD9\u4E2A\u6761\u76EE\u7684\u539F\u56E0\uFF08\u6BD4\u5982\uFF1A\u5185\u5BB9\u4E0D\u9002\u3001\u8BC8\u9A97\u3001\u76D7\u7528\uFF09\uFF1A", "");
  if (null !== reason) try {
    const result = await api(`/api/market/${marketState.tab}/${encodeURIComponent(detail.key)}/report`, { method: "POST", body: JSON.stringify({ reason }) });
    $("market-detail-status").textContent = result.already ? "\u4F60\u5DF2\u7ECF\u4E3E\u62A5\u8FC7\u8FD9\u4E2A\u6761\u76EE\u4E86\u3002" : result.delisted ? "\u4E3E\u62A5\u5DF2\u63D0\u4EA4\uFF0C\u8FD9\u4E2A\u6761\u76EE\u5DF2\u88AB\u81EA\u52A8\u4E0B\u67B6\u3002" : "\u4E3E\u62A5\u5DF2\u63D0\u4EA4\uFF0C\u8C22\u8C22\u3002";
  } catch (error) {
    $("market-detail-status").textContent = error.message;
  }
}
async function openAdminMarket() {
  openDialog("market-admin-dialog"), await renderAdminMarket();
}
async function renderAdminMarket() {
  const box = $("admin-market-list");
  if (!box) return;
  box.replaceChildren();
  const loading = document.createElement("p");
  loading.className = "muted", loading.textContent = "\u6B63\u5728\u8BFB\u53D6\u2026", box.append(loading);
  try {
    const data = await api("/api/admin/market");
    box.replaceChildren();
    const list = Array.isArray(data.items) ? data.items : [];
    if (!list.length) {
      const empty = document.createElement("p");
      return empty.className = "muted", empty.textContent = "\u5E02\u573A\u91CC\u8FD8\u6CA1\u6709\u5185\u5BB9\u3002", void box.append(empty);
    }
    for (const item of list) {
      const row = document.createElement("article");
      row.className = "admin-market-row";
      const info = document.createElement("div");
      info.innerHTML = `<b>${esc(item.title || item.key)}</b><small>${esc(item.type)} \xB7 ${esc(item.ownerName || item.author || "\u5185\u7F6E")} \xB7 \u4E0B\u8F7D ${item.downloadCount || 0} \xB7 \u4E3E\u62A5 ${item.reportCount || 0}\uFF08${item.reportRatio || 0}%\uFF09${item.delisted ? " \xB7 \u5DF2\u4E0B\u67B6" : ""}</small>`, row.append(info);
      const acts = document.createElement("div");
      acts.className = "admin-market-actions";
      const toggle = document.createElement("button");
      toggle.textContent = item.delisted ? "\u6062\u590D" : "\u4E0B\u67B6", toggle.onclick = () => moderateMarket(item, item.delisted ? "restore" : "delist");
      const del = document.createElement("button");
      del.className = "danger-text", del.textContent = "\u5220\u9664", del.onclick = () => moderateMarket(item, "delete"), acts.append(toggle, del), row.append(acts), box.append(row);
    }
  } catch (error) {
    box.replaceChildren();
    const err = document.createElement("p");
    err.className = "hint warn", err.textContent = error.message, box.append(err);
  }
}
async function moderateMarket(item, action) {
  if ("delete" === action) {
    if (!await confirmAction({ title: "\u5220\u9664\u8FD9\u4E2A\u6761\u76EE\uFF1F", message: `\u300C${item.title || item.key}\u300D\u4F1A\u4ECE\u5E02\u573A\u4E0A\u5F7B\u5E95\u5220\u6389\u3002`, okText: "\u5220\u9664" })) return;
  }
  try {
    await api("/api/admin/market/moderate", { method: "POST", body: JSON.stringify({ type: item.type, key: item.key, action }) }), await renderAdminMarket(), $("admin-market-status") && ($("admin-market-status").textContent = "delete" === action ? "\u5DF2\u5220\u9664\u3002" : "delist" === action ? "\u5DF2\u4E0B\u67B6\u3002" : "\u5DF2\u6062\u590D\u3002");
  } catch (error) {
    $("admin-market-status") && ($("admin-market-status").textContent = error.message);
  }
}
function openMarketUpload() {
  $("market-upload-title").textContent = ["plugins", "fishmods"].includes(marketState.tab) ? "fishmods" === marketState.tab ? "\u4E0A\u4F20\u9C7C\u7F38 Mod" : "\u4E0A\u4F20\u63D2\u4EF6" : "personas" === marketState.tab ? "\u4E0A\u4F20\u4EBA\u8BBE" : "\u4E0A\u4F20\u4E3B\u9898", $("market-upload-hint").textContent = ["plugins", "fishmods"].includes(marketState.tab) ? "fishmods" === marketState.tab ? "\u9C7C\u7F38 Mod \u7528 ZIP\uFF0C\u6839\u76EE\u5F55\u542B fish-mod.json\u3002\u63D0\u4EA4\u540E\u7531\u670D\u4E3B\u68C0\u67E5\u5E76\u9001\u5165\u5BA1\u67E5\u6C99\u7BB1\uFF0C\u901A\u8FC7\u540E\u4E0A\u67B6\uFF1B\u4E0D\u4F1A\u81EA\u52A8\u8FD0\u884C\u3002" : "\u63D2\u4EF6\u5FC5\u987B\u662F Agent Chat \u63D2\u4EF6\u538B\u7F29\u5305\uFF08.zip\uFF09\uFF0C\u91CC\u9762\u8981\u6709 plugin.json \u548C index.js\u3002" : "personas" === marketState.tab ? "\u4EBA\u8BBE\u7528 Markdown\uFF08.md\uFF09\u6216\u7EAF\u6587\u672C\uFF08.txt\uFF09\u3002.md \u5F00\u5934\u53EF\u4EE5\u5199 --- name / tags / note ---\uFF0C\u6B63\u6587\u5C31\u662F\u4EBA\u8BBE\u3002" : "\u4E3B\u9898\u7528 JSON\uFF08.json\uFF09\uFF0C\u652F\u6301 name\u3001mode\u3001accent\u3001vars\uFF08CSS \u53D8\u91CF\uFF09\u3001css\uFF08\u81EA\u5B9A\u4E49\u6837\u5F0F\uFF09\u3002", $("market-upload-file").accept = ["plugins", "fishmods"].includes(marketState.tab) ? ".zip" : "personas" === marketState.tab ? ".md,.txt,text/markdown,text/plain" : ".json,application/json";
  let modGuide = $("market-fish-mod-template");
  modGuide || (modGuide = document.createElement("a"), modGuide.id = "market-fish-mod-template", modGuide.href = "/fish/fish-mod-template.zip", modGuide.download = "fish-mod-template.zip", modGuide.textContent = "\u4E0B\u8F7D\u9C7C\u7F38 Mod \u6295\u7A3F\u6A21\u677F", $("market-upload-hint").after(modGuide)), modGuide.hidden = "fishmods" !== marketState.tab, $("market-upload-file").value = "", $("market-upload-name").value = "", $("market-upload-note").value = "", $("market-upload-tags").value = "", $("market-upload-status").textContent = "", openDialog("market-upload-dialog");
}
async function submitMarketUpload() {
  const file = $("market-upload-file").files[0];
  if (!file) return void ($("market-upload-status").textContent = "\u5148\u9009\u4E00\u4E2A\u6587\u4EF6\u3002");
  const button = $("market-upload-submit");
  button.disabled = true, $("market-upload-status").textContent = "\u4E0A\u4F20\u4E2D\u2026";
  try {
    const query = new URLSearchParams({ title: $("market-upload-name").value.trim(), note: $("market-upload-note").value.trim(), tags: $("market-upload-tags").value.trim() }), response = await fetch(`/api/market/${marketState.tab}?${query}`, { method: "POST", headers: { "content-type": "application/octet-stream", "x-file-name": encodeURIComponent(file.name), ...auth() }, body: file }), data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "\u4E0A\u4F20\u5931\u8D25");
    $("market-upload-status").textContent = "\u4E0A\u4F20\u6210\u529F\u3002", $("market-upload-dialog").close(), marketStatus("\u5DF2\u63D0\u4EA4\uFF0C\u7B49\u5F85\u7BA1\u7406\u5458\u5BA1\u6838\u540E\u4E0A\u67B6\u3002", "ok"), await renderMarket();
  } catch (error) {
    $("market-upload-status").textContent = error.message;
  } finally {
    button.disabled = false;
  }
}
async function openPersonaApply(item) {
  try {
    const data = await api("/api/agents"), agents = Array.isArray(data.agents) ? data.agents : [];
    if (!agents.length) return void marketStatus("\u4F60\u8FD8\u6CA1\u6709\u7ED1\u5B9A Bot\uFF0C\u5148\u5728\u7535\u8111\u7AEF\u628A Bot \u8FDE\u4E0A\u6765\u3002", "warn");
    const picker = $("market-persona-agent");
    picker.replaceChildren();
    for (const agent of agents) {
      const option = document.createElement("option");
      option.value = agent.id, option.textContent = agent.name || agent.id, picker.append(option);
    }
    $("market-persona-title").textContent = `\u5957\u7528\u300C${item.title || item.key}\u300D`, $("market-persona-note").textContent = item.note || "", $("market-persona-status").textContent = "", picker.dataset.key = item.key, openDialog("market-persona-dialog");
  } catch (error) {
    marketStatus(error.message, "warn");
  }
}
async function applyPersona() {
  const picker = $("market-persona-agent"), agentId = picker.value, key = picker.dataset.key;
  if (!agentId || !key) return;
  const button = $("market-persona-apply");
  button.disabled = true, $("market-persona-status").textContent = "\u6B63\u5728\u5957\u7528\u2026";
  try {
    const content = (await api(`/api/market/personas/${encodeURIComponent(key)}/apply`)).content || {};
    await api(`/api/memory/${encodeURIComponent(agentId)}`, { method: "POST", body: JSON.stringify({ persona: String(content.persona || ""), applyToBot: true }) }), $("market-persona-status").textContent = "\u5DF2\u5957\u7528\u3002Bot \u4E0B\u4E00\u6761\u56DE\u590D\u5C31\u4F1A\u7528\u8FD9\u4E2A\u8BED\u6C14\u3002", marketStatus("\u4EBA\u8BBE\u5DF2\u5957\u7528\u3002", "ok"), "function" == typeof renderMarket && renderMarket(), setTimeout(() => {
      $("market-persona-dialog").open && $("market-persona-dialog").close();
    }, 900);
  } catch (error) {
    $("market-persona-status").textContent = error.message;
  } finally {
    button.disabled = false;
  }
}
async function applyMarketTheme(item) {
  const buttons = [...document.querySelectorAll("button")].filter((button) => "\u5957\u7528\u4E3B\u9898" === button.textContent);
  if (!buttons.some((button) => button.disabled)) {
    for (const button of buttons) button.disabled = true, button.textContent = "\u5957\u7528\u4E2D\u2026";
    marketStatus(`\u6B63\u5728\u5957\u7528\u300C${item.title || item.key}\u300D\u2026`);
    try {
      const content = (await api(`/api/market/themes/${encodeURIComponent(item.key)}/apply`)).content || {};
      saveTheme({ mode: content.mode || "system", accent: content.accent || "", customVars: content.vars || {}, customCss: content.css || "", marketTheme: item.key }), renderThemeControls(), marketStatus(`\u300C${item.title || item.key}\u300D\u5DF2\u5957\u7528\u3002`, "ok");
    } catch (error) {
      marketStatus(error.message, "warn");
    } finally {
      for (const button of buttons) button.disabled = false, button.textContent = "\u5957\u7528\u4E3B\u9898";
    }
  }
}
function memoryStatus(text, tone = "") {
  const line = $("memory-status");
  line && (line.textContent = text, line.className = tone ? `hint ${tone}` : "hint");
}
async function renderMemory() {
  const list = $("memory-bot-list");
  if (!list) return;
  list.replaceChildren();
  const loading = document.createElement("p");
  loading.className = "muted", loading.textContent = "\u6B63\u5728\u8BFB\u53D6\u2026", list.append(loading);
  try {
    const [data, agentData] = await Promise.all([api("/api/memory"), api("/api/agents").catch(() => ({ agents: [] }))]), saved = Array.isArray(data.bots) ? data.bots : [], byId = new Map(saved.map((bot) => [bot.agentId, bot]));
    for (const agent of Array.isArray(agentData.agents) ? agentData.agents : []) byId.has(agent.id) || byId.set(agent.id, { agentId: agent.id, name: agent.name || agent.id, persona: "", count: 0, pinned: 0, updatedAt: 0 });
    memoryState.bots = [...byId.values()].sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), "zh-CN")), renderMemoryBots(), !memoryState.selected && memoryState.bots.length ? selectMemoryBot(memoryState.bots[0].agentId) : memoryState.selected ? selectMemoryBot(memoryState.selected) : showMemoryEmpty();
  } catch (error) {
    list.replaceChildren(), memoryStatus(error.message || "\u8BB0\u5FC6\u5E93\u8BFB\u53D6\u5931\u8D25", "warn");
  }
}
function renderMemoryBots() {
  const list = $("memory-bot-list");
  if (list) {
    if (list.replaceChildren(), !memoryState.bots.length) {
      const empty = document.createElement("p");
      return empty.className = "muted", empty.textContent = "\u8FD8\u6CA1\u6709\u7ED1\u5B9A Bot\u3002", void list.append(empty);
    }
    for (const bot of memoryState.bots) {
      const button = document.createElement("button");
      button.type = "button", button.className = "memory-bot" + (bot.agentId === memoryState.selected ? " active" : "");
      const name = document.createElement("b");
      name.textContent = bot.name || bot.agentId;
      const count = document.createElement("small");
      count.textContent = `${bot.count || 0} \u6761\u8BB0\u5FC6`, button.append(name, count), button.onclick = () => selectMemoryBot(bot.agentId), list.append(button);
    }
  }
}
function showMemoryEmpty() {
  $("memory-detail")?.classList.add("hidden"), $("memory-empty")?.classList.remove("hidden");
}
async function selectMemoryBot(agentId) {
  memoryState.selected = agentId, renderMemoryBots();
  try {
    const data = await api(`/api/memory/${encodeURIComponent(agentId)}`);
    memoryState.detail = data, $("memory-empty")?.classList.add("hidden"), $("memory-detail")?.classList.remove("hidden"), $("memory-title").textContent = data.name || agentId, $("memory-persona").value = data.persona || "", renderMemoryEntries(Array.isArray(data.entries) ? data.entries : []), memoryStatus("");
  } catch (error) {
    memoryStatus(error.message, "warn");
  }
}
function renderMemoryEntries(entries) {
  const box = $("memory-entries");
  if (box) {
    if (box.replaceChildren(), !entries.length) {
      const empty = document.createElement("p");
      return empty.className = "muted", empty.textContent = "\u8FD8\u6CA1\u6709\u8BB0\u5FC6\u3002\u53EF\u4EE5\u624B\u52A8\u8BB0\u4E00\u6761\uFF0C\u6216\u8005\u7B49 Bot \u63D2\u4EF6\u628A\u5B83\u7684\u8BB0\u5FC6\u540C\u6B65\u4E0A\u6765\u3002", void box.append(empty);
    }
    for (const entry of entries) {
      const card = document.createElement("article");
      card.className = "memory-entry" + (entry.pinned ? " pinned" : "");
      const text = document.createElement("p");
      text.textContent = entry.text || "", card.append(text);
      const meta = document.createElement("div");
      meta.className = "memory-entry-meta";
      const when = document.createElement("small");
      when.textContent = entry.at ? new Date(entry.at).toLocaleString() : "", meta.append(when);
      for (const tag of Array.isArray(entry.tags) ? entry.tags : []) meta.append(marketTag(tag));
      const actions = document.createElement("div");
      actions.className = "memory-entry-actions";
      const pin = document.createElement("button");
      pin.type = "button", pin.textContent = entry.pinned ? "\u53D6\u6D88\u7F6E\u9876" : "\u7F6E\u9876", pin.onclick = () => updateMemoryEntry(entry, { pinned: !entry.pinned });
      const edit = document.createElement("button");
      edit.type = "button", edit.textContent = "\u7F16\u8F91", edit.onclick = () => editMemoryEntry(entry);
      const remove = document.createElement("button");
      remove.type = "button", remove.className = "danger-lite", remove.textContent = "\u5220\u9664", remove.onclick = () => deleteMemoryEntry(entry), actions.append(pin, edit, remove), meta.append(actions), card.append(meta), box.append(card);
    }
  }
}
async function saveMemoryPersona() {
  if (!memoryState.selected) return;
  const button = $("memory-save-persona");
  button.disabled = true;
  try {
    await api(`/api/memory/${encodeURIComponent(memoryState.selected)}`, { method: "POST", body: JSON.stringify({ persona: $("memory-persona").value, applyToBot: true }) }), memoryStatus("\u4EBA\u8BBE\u5DF2\u4FDD\u5B58\uFF0C\u5E76\u4E14\u4F1A\u540C\u6B65\u7ED9 Bot\u3002", "ok");
  } catch (error) {
    memoryStatus(error.message, "warn");
  } finally {
    button.disabled = false;
  }
}
async function addMemoryEntry() {
  if (!memoryState.selected) return;
  const text = $("memory-new-text").value.trim();
  if (!text) return void memoryStatus("\u5148\u5199\u70B9\u5185\u5BB9\u518D\u8BB0\u3002", "warn");
  const button = $("memory-add");
  button.disabled = true;
  try {
    await api(`/api/memory/${encodeURIComponent(memoryState.selected)}`, { method: "POST", body: JSON.stringify({ text, tags: $("memory-new-tags").value.split(/[,，\s]+/).filter(Boolean).slice(0, 8), pinned: $("memory-new-pin").checked }) }), $("memory-new-text").value = "", $("memory-new-tags").value = "", $("memory-new-pin").checked = false, memoryStatus("\u8BB0\u4E0B\u4E86\uFF0CBot \u8FDE\u4E0A\u540E\u4F1A\u6536\u5230\u3002", "ok"), await selectMemoryBot(memoryState.selected), await refreshMemoryBotCounts();
  } catch (error) {
    memoryStatus(error.message, "warn");
  } finally {
    button.disabled = false;
  }
}
async function updateMemoryEntry(entry, patch) {
  if (memoryState.selected) try {
    await api(`/api/memory/${encodeURIComponent(memoryState.selected)}/${encodeURIComponent(entry.id)}`, { method: "PATCH", body: JSON.stringify(patch) }), await selectMemoryBot(memoryState.selected);
  } catch (error) {
    memoryStatus(error.message, "warn");
  }
}
async function editMemoryEntry(entry) {
  const next = prompt("\u4FEE\u6539\u8FD9\u6761\u8BB0\u5FC6\uFF1A", entry.text || "");
  if (null === next) return;
  const text = next.trim();
  text && text !== entry.text && await updateMemoryEntry(entry, { text });
}
async function deleteMemoryEntry(entry) {
  if (!memoryState.selected) return;
  if (await confirmAction({ title: "\u5220\u9664\u8FD9\u6761\u8BB0\u5FC6\uFF1F", message: "\u5E73\u53F0\u4E0A\u7684\u8FD9\u6761\u4F1A\u5220\u6389\uFF0CBot \u4E0B\u6B21\u8FDE\u4E0A\u4E5F\u4F1A\u7167\u505A\u3002", okText: "\u5220\u9664" })) try {
    await api(`/api/memory/${encodeURIComponent(memoryState.selected)}/${encodeURIComponent(entry.id)}`, { method: "DELETE" }), await selectMemoryBot(memoryState.selected), await refreshMemoryBotCounts();
  } catch (error) {
    memoryStatus(error.message, "warn");
  }
}
async function refreshMemoryBotCounts() {
  try {
    const data = await api("/api/memory"), counts = new Map((data.bots || []).map((bot) => [bot.agentId, bot.count || 0]));
    for (const bot of memoryState.bots) bot.count = counts.get(bot.agentId) || 0;
    renderMemoryBots();
  } catch {
  }
}
async function searchMemory() {
  const q = $("memory-search").value.trim(), box = $("memory-global-results");
  if (box) {
    if (!q) return box.classList.add("hidden"), void box.replaceChildren();
    try {
      const data = await api(`/api/memory-search?q=${encodeURIComponent(q)}`);
      if (memoryState.hits = Array.isArray(data.hits) ? data.hits : [], box.replaceChildren(), memoryState.hits.length) for (const hit of memoryState.hits) {
        const button = document.createElement("button");
        button.type = "button", button.className = "memory-hit";
        const name = document.createElement("b");
        name.textContent = hit.agentName || hit.agentId;
        const text = document.createElement("span");
        text.textContent = hit.text || "", button.append(name, text), button.onclick = () => {
          box.classList.add("hidden"), $("memory-search").value = "", selectMemoryBot(hit.agentId);
        }, box.append(button);
      }
      else {
        const empty = document.createElement("p");
        empty.className = "muted", empty.textContent = "\u6CA1\u6709\u641C\u5230\u3002", box.append(empty);
      }
      box.classList.remove("hidden");
    } catch (error) {
      memoryStatus(error.message, "warn");
    }
  }
}
function bindMarketAndMemory() {
  document.querySelectorAll("#market-tabs button").forEach((button) => {
    button.onclick = () => {
      marketState.q = "";
      const search = $("market-search");
      search && (search.value = ""), renderMarket(button.dataset.marketTab);
    };
  }), $("market-refresh")?.addEventListener("click", () => renderMarket()), $("market-upload")?.addEventListener("click", openMarketUpload), $("market-upload-submit")?.addEventListener("click", submitMarketUpload), $("market-search-btn")?.addEventListener("click", () => {
    marketState.q = $("market-search").value.trim(), renderMarket();
  }), $("market-search")?.addEventListener("keydown", (event) => {
    "Enter" === event.key && (event.preventDefault(), marketState.q = $("market-search").value.trim(), renderMarket());
  }), $("market-persona-apply")?.addEventListener("click", applyPersona), $("market-comment-send")?.addEventListener("click", sendMarketComment), $("market-favorite")?.addEventListener("click", toggleMarketFavorite), $("market-report")?.addEventListener("click", reportMarketItem), $("admin-refresh")?.addEventListener("click", renderAdminMarket), $("market-admin-open")?.addEventListener("click", openAdminMarket), $("market-mine")?.addEventListener("click", openMyWorks), $("memory-save-persona")?.addEventListener("click", saveMemoryPersona), $("memory-add")?.addEventListener("click", addMemoryEntry), $("memory-search-btn")?.addEventListener("click", searchMemory), $("memory-search")?.addEventListener("keydown", (event) => {
    "Enter" === event.key && (event.preventDefault(), searchMemory());
  }), $("memory-refresh")?.addEventListener("click", () => renderMemory());
}
async function refreshAdminVisibility() {
  try {
    const data = await api("/api/me");
    (data?.user?.admin || data?.admin) && $("market-admin-open")?.classList.remove("hidden");
  } catch {
  }
}
"loading" === document.readyState ? document.addEventListener("DOMContentLoaded", bindMarketAndMemory) : bindMarketAndMemory(), refreshAdminVisibility();
const myWorksState = { tab: "plugins", items: [], current: null };
function openMyWorks() {
  myWorksState.tab = marketState.tab, $("market-mine-status").textContent = "", $("market-mine-dialog").showModal(), document.querySelectorAll("#market-mine-tabs button").forEach((b) => {
    b.classList.toggle("active", b.dataset.mineTab === myWorksState.tab);
  }), renderMyWorks();
}
async function renderMyWorks() {
  const box = $("market-mine-list");
  if (box) {
    box.innerHTML = '<p class="muted">\u6B63\u5728\u8BFB\u53D6\u2026</p>';
    try {
      const data = await api("/api/market/" + myWorksState.tab + "?mine=1&sort=new");
      if (myWorksState.items = Array.isArray(data.items) ? data.items : [], box.replaceChildren(), !myWorksState.items.length) return void (box.innerHTML = '<p class="muted">\u4F60\u8FD8\u6CA1\u6709\u4E0A\u4F20\u8FC7\u8FD9\u4E2A\u7C7B\u578B\u7684\u4F5C\u54C1\u3002</p>');
      for (const item of myWorksState.items) {
        const row = document.createElement("div");
        row.className = "market-mine-row";
        const status = item.delisted ? '<span class="market-mine-badge delisted">\u5DF2\u4E0B\u67B6</span>' : '<span class="market-mine-badge ok">\u4E0A\u67B6\u4E2D</span>';
        row.innerHTML = '<div class="market-mine-head"><div><b>' + esc(item.title || item.key) + status + "</b><small>" + (item.downloadCount || 0) + " \u6B21\u4E0B\u8F7D \xB7 \u2605" + (item.rating || 0) + " \xB7 " + (item.favoriteCount || 0) + " \u6536\u85CF \xB7 " + (item.commentCount || 0) + " \u8BC4\u8BBA" + (item.updatedAt ? " \xB7 \u66F4\u65B0\u4E8E " + new Date(item.updatedAt).toLocaleDateString() : "") + '</small></div></div><div class="market-mine-actions"><button type="button" class="primary" data-act="replace">\u66F4\u65B0\u7248\u672C</button>' + (item.delisted ? '<button type="button" data-act="restore">\u91CD\u65B0\u4E0A\u67B6</button><button type="button" class="danger-text" data-act="delete">\u6C38\u4E45\u5220\u9664</button>' : '<button type="button" class="danger-text" data-act="delist">\u4E0B\u67B6</button>') + '<button type="button" data-act="detail">\u67E5\u770B\u8BE6\u60C5</button></div>';
        const actions = row.querySelector(".market-mine-actions");
        actions.querySelector('[data-act="replace"]').onclick = () => openReplaceWork(item);
        const toggle = actions.querySelector('[data-act="delist"], [data-act="restore"]');
        toggle && (toggle.onclick = async () => {
          const delist = "delist" === toggle.dataset.act;
          if (await confirmAction({ title: delist ? "\u4E0B\u67B6\u4F5C\u54C1" : "\u91CD\u65B0\u4E0A\u67B6", message: delist ? "\u4E0B\u67B6\u540E\u522B\u4EBA\u5C31\u770B\u4E0D\u5230\u4E86\uFF0C\u4F46\u6587\u4EF6\u3001\u8BC4\u5206\u3001\u8BC4\u8BBA\u90FD\u4FDD\u7559\uFF0C\u4F60\u968F\u65F6\u53EF\u4EE5\u91CD\u65B0\u4E0A\u67B6\u3002" : "\u91CD\u65B0\u4E0A\u67B6\u540E\uFF0C\u522B\u4EBA\u53C8\u80FD\u770B\u5230\u5E76\u4E0B\u8F7D\u8FD9\u4E2A\u4F5C\u54C1\u3002", okText: delist ? "\u4E0B\u67B6" : "\u4E0A\u67B6" })) try {
            await api("/api/market/" + myWorksState.tab + "/" + encodeURIComponent(item.key) + "/owner-delist", { method: "POST", body: JSON.stringify({ delisted: delist }) }), $("market-mine-status").textContent = delist ? "\u5DF2\u4E0B\u67B6\u3002" : "\u5DF2\u91CD\u65B0\u4E0A\u67B6\u3002", await renderMyWorks(), await renderMarket();
          } catch (error) {
            $("market-mine-status").textContent = error.message;
          }
        });
        const delBtn = actions.querySelector('[data-act="delete"]');
        delBtn && (delBtn.onclick = async () => {
          if (await confirmAction({
            title: "\u6C38\u4E45\u5220\u9664\u4F5C\u54C1",
            message: `\u786E\u5B9A\u6C38\u4E45\u5220\u9664\u300C${item.title || item.key}\u300D\u5417\uFF1F\u6B64\u64CD\u4F5C\u4E0D\u53EF\u6062\u590D\uFF0C\u6587\u4EF6\u3001\u8BC4\u5206\u3001\u8BC4\u8BBA\u548C\u6536\u85CF\u4F1A\u4E00\u5E76\u6E05\u9664\uFF0C\u4EE5\u540E\u53EA\u80FD\u91CD\u65B0\u4E0A\u4F20\u3002`,
            okText: "\u6C38\u4E45\u5220\u9664",
            danger: true
          })) try {
            await api("/api/market/" + myWorksState.tab + "/" + encodeURIComponent(item.key), { method: "DELETE" }), $("market-mine-status").textContent = "\u5DF2\u6C38\u4E45\u5220\u9664\u3002", await Promise.allSettled([renderMyWorks(), renderMarket(), "function" == typeof renderPluginMarket ? renderPluginMarket() : Promise.resolve()]);
          } catch (error) {
            $("market-mine-status").textContent = error.message;
          }
        }), actions.querySelector('[data-act="detail"]').onclick = () => {
          $("market-mine-dialog").close(), api("/api/market/" + myWorksState.tab + "/" + encodeURIComponent(item.key)).then((detail) => openMarketDetail({ ...detail, type: myWorksState.tab })).catch((error) => marketStatus(error.message, "warn"));
        }, box.append(row);
      }
    } catch (error) {
      box.textContent = error.message;
    }
  }
}
function openReplaceWork(item) {
  myWorksState.current = item, $("market-replace-title").textContent = "\u66F4\u65B0\u300C" + (item.title || item.key) + "\u300D", $("market-replace-hint").textContent = ["plugins", "fishmods"].includes(myWorksState.tab) ? "fishmods" === myWorksState.tab ? "\u4E0A\u4F20\u65B0 ZIP\uFF0C\u66F4\u65B0\u540E\u987B\u91CD\u65B0\u9001\u5BA1\u3002" : "\u4E0A\u4F20\u65B0\u7684 .zip \u63D2\u4EF6\u5305\uFF0C\u8986\u76D6\u5F53\u524D\u7248\u672C\u3002" : "personas" === myWorksState.tab ? "\u4E0A\u4F20\u65B0\u7684 .md / .txt \u4EBA\u8BBE\u6587\u6863\uFF0C\u8986\u76D6\u5F53\u524D\u7248\u672C\u3002" : "\u4E0A\u4F20\u65B0\u7684 .json \u4E3B\u9898\uFF0C\u8986\u76D6\u5F53\u524D\u7248\u672C\u3002";
  const input = $("market-replace-file");
  input.accept = ["plugins", "fishmods"].includes(myWorksState.tab) ? ".zip" : "personas" === myWorksState.tab ? ".md,.txt,text/markdown,text/plain" : ".json,application/json", input.value = "", $("market-replace-name").value = item.title || item.key, $("market-replace-note").value = item.note || "", $("market-replace-tags").value = (item.tags || []).join(", "), $("market-replace-status").textContent = "", $("market-mine-dialog").close(), $("market-replace-dialog").showModal();
}
async function submitReplaceWork() {
  const item = myWorksState.current, file = $("market-replace-file").files[0];
  if (!item) return;
  if (!file) return void ($("market-replace-status").textContent = "\u5148\u9009\u4E00\u4E2A\u65B0\u6587\u4EF6\u3002");
  const button = $("market-replace-submit");
  button.disabled = true, $("market-replace-status").textContent = "\u4E0A\u4F20\u4E2D\u2026";
  try {
    const query = new URLSearchParams({ title: $("market-replace-name").value.trim(), note: $("market-replace-note").value.trim(), tags: $("market-replace-tags").value.trim() }), response = await fetch("/api/market/" + myWorksState.tab + "/" + encodeURIComponent(item.key) + "/replace?" + query, { method: "POST", headers: { "content-type": "application/octet-stream", "x-file-name": encodeURIComponent(file.name), ...auth() }, body: file }), data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "\u66F4\u65B0\u5931\u8D25");
    $("market-replace-dialog").close(), marketStatus("\u65B0\u7248\u672C\u5DF2\u4E0A\u4F20\u3002", "ok"), await Promise.allSettled([renderMarket(), renderPluginMarket()]);
  } catch (error) {
    $("market-replace-status").textContent = error.message;
  } finally {
    button.disabled = false;
  }
}
function bindMineTabs() {
  document.querySelectorAll("#market-mine-tabs button").forEach((button) => {
    "1" !== button.dataset.bound && (button.dataset.bound = "1", button.addEventListener("click", () => {
      myWorksState.tab = button.dataset.mineTab, document.querySelectorAll("#market-mine-tabs button").forEach((b) => b.classList.toggle("active", b === button)), renderMyWorks();
    }));
  });
}
function bindReplaceSubmit() {
  const btn = $("market-replace-submit");
  btn && "1" !== btn.dataset.bound && (btn.dataset.bound = "1", btn.addEventListener("click", submitReplaceWork));
}
async function renderMarketReview() {
  if ("21240935" !== String(state.myId) && !state.admin && !state.user?.admin) return;
  const box = $("market-review");
  if (box) {
    box.hidden = false, box.replaceChildren();
    try {
      const types = ["plugins", "personas", "themes", "fishmods"];
      let items = (await Promise.all(types.map((type) => api("/api/market/review?type=" + type)))).flatMap((v) => v.items || []);
      try {
        const sticker = await api("/api/market/stickers/review");
        items = items.concat((sticker.items || []).map((it) => ({ ...it, type: "stickers" })));
      } catch {
      }
      const title = document.createElement("h3");
      if (title.textContent = items.length ? `\u5F85\u5BA1\u6838\uFF08\u7BA1\u7406\u5458\uFF09\xB7 ${items.length}` : "\u5F85\u5BA1\u6838\uFF08\u7BA1\u7406\u5458\uFF09", box.append(title), !items.length) {
        const empty = document.createElement("p");
        return empty.className = "muted", empty.textContent = "\u6682\u65E0\u5F85\u5BA1\u6838\u7684\u6295\u7A3F\u3002\u6709\u4EBA\u6295\u7A3F\u540E\u4F1A\u51FA\u73B0\u5728\u8FD9\u91CC\u3002", void box.append(empty);
      }
      for (const item of items) {
        const card = document.createElement("div");
        card.className = "review-card";
        const head = document.createElement("div");
        head.className = "review-head";
        const kindTag = "stickers" === item.type ? "\u8868\u60C5\u5305" : "";
        head.innerHTML = `<b>${esc(item.title)}</b><small>by ${esc(item.author)}${kindTag ? " \xB7 " + kindTag : ""}</small>`, card.append(head);
        const note = document.createElement("p");
        note.textContent = item.note || "", card.append(note);
        const actions = document.createElement("div");
        actions.className = "review-actions";
        const decide = async (status) => {
          if ("stickers" === item.type) {
            let reason = "";
            if ("rejected" === status && (reason = prompt("\u9A73\u56DE\u7406\u7531\uFF08\u5FC5\u586B\uFF09\uFF1A") || "", !reason.trim())) return void marketStatus("\u9A73\u56DE\u9700\u8981\u5199\u7406\u7531", "warn");
            await api("/api/market/stickers/" + encodeURIComponent(item.key) + "/review", { method: "POST", body: JSON.stringify({ status, reason }) });
          } else {
            let reason = "";
            if ("rejected" === status && (reason = prompt("\u9A73\u56DE\u7406\u7531\uFF08\u5FC5\u586B\uFF09\uFF1A") || "", !reason.trim())) return void marketStatus("\u9A73\u56DE\u9700\u8981\u5199\u7406\u7531", "warn");
            await api("/api/market/review", { method: "POST", body: JSON.stringify({ type: item.type, key: item.key, status, reason }) });
          }
          marketStatus("approved" === status ? "\u5DF2\u901A\u8FC7\uFF1A" + (item.title || item.key) : "\u5DF2\u9A73\u56DE\uFF1A" + (item.title || item.key), "ok"), await renderMarketReview();
        }, approve = document.createElement("button");
        approve.className = "primary", approve.textContent = "\u901A\u8FC7", approve.onclick = async () => {
          approve.disabled = true;
          const old = approve.textContent;
          approve.textContent = "\u5904\u7406\u4E2D\u2026";
          try {
            await decide("approved");
          } catch (e) {
            marketStatus("\u901A\u8FC7\u5931\u8D25\uFF1A" + (e.message || "\u672A\u77E5\u9519\u8BEF"), "warn");
          } finally {
            approve.disabled = false, approve.textContent = old;
          }
        };
        const reject = document.createElement("button");
        reject.textContent = "\u9A73\u56DE", reject.onclick = async () => {
          reject.disabled = true;
          const old = reject.textContent;
          reject.textContent = "\u5904\u7406\u4E2D\u2026";
          try {
            await decide("rejected");
          } catch (e) {
            marketStatus("\u9A73\u56DE\u5931\u8D25\uFF1A" + (e.message || "\u672A\u77E5\u9519\u8BEF"), "warn");
          } finally {
            reject.disabled = false, reject.textContent = old;
          }
        }, actions.append(approve, reject), card.append(actions), box.append(card);
      }
    } catch (e) {
      box.hidden = false, box.replaceChildren();
      const err = document.createElement("p");
      err.className = "muted", err.textContent = "\u8BFB\u53D6\u5F85\u5BA1\u6838\u5931\u8D25\uFF1A" + (e.message || "\u672A\u77E5\u9519\u8BEF"), box.append(err);
    }
  }
}
"loading" === document.readyState ? document.addEventListener("DOMContentLoaded", bindMineTabs) : bindMineTabs(), "loading" === document.readyState ? document.addEventListener("DOMContentLoaded", bindReplaceSubmit) : bindReplaceSubmit(), (function() {
  let lastCount = -1, polling = false, timer = null;
  const isAdmin = () => "21240935" === String(state.myId) || true === state.admin || true === state.user?.admin;
  function paint(count) {
    const badge = (function() {
      const tab = document.querySelector('.list-tab[data-view="market"]');
      if (!tab) return null;
      let badge2 = tab.querySelector(".tab-badge");
      return badge2 || (badge2 = document.createElement("span"), badge2.className = "tab-badge hidden", badge2.textContent = "0", tab.append(badge2)), badge2;
    })();
    badge && (count > 0 ? (badge.textContent = count > 99 ? "99+" : String(count), badge.classList.remove("hidden")) : badge.classList.add("hidden"));
  }
  async function check(options = {}) {
    if (!isAdmin()) return 0;
    if (polling) return lastCount;
    polling = true;
    try {
      const total = (await Promise.all(["plugins", "personas", "themes", "fishmods"].map((type) => api("/api/market/review?type=" + type).catch(() => ({ items: [] }))))).reduce((sum, v) => sum + (Array.isArray(v?.items) ? v.items.length : 0), 0);
      if (paint(total), lastCount >= 0 && total > lastCount && false !== options.notify) {
        toast(`\u5E02\u573A\u6709 ${total - lastCount} \u4E2A\u65B0\u6295\u7A3F\u5F85\u5BA1\u6838`, { action: "\u53BB\u770B\u770B", onAction: () => {
          state.view = "market", syncWorkspace(), setTimeout(() => {
            const box = document.getElementById("market-review");
            box && box.scrollIntoView({ behavior: "smooth", block: "start" });
          }, 300);
        }, timeout: 0 });
      }
      return lastCount = total, total;
    } catch {
      return lastCount < 0 ? 0 : lastCount;
    } finally {
      polling = false;
    }
  }
  function start() {
    stop(), isAdmin() && (check(), timer = setInterval(() => {
      document.hidden || check();
    }, 12e4));
  }
  function stop() {
    timer && (clearInterval(timer), timer = null);
  }
  window.addEventListener("agentchat-login", () => {
    lastCount = -1, start();
  }), document.addEventListener("visibilitychange", () => {
    document.hidden || check({ notify: false });
  }), window.addEventListener("agentchat-market-refresh", () => check({ notify: false })), "loading" === document.readyState ? document.addEventListener("DOMContentLoaded", () => setTimeout(start, 3e3)) : setTimeout(start, 3e3), window.AgentMarketReviewWatch = { check, start, stop, getCount: () => lastCount };
})();
