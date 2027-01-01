import fs from 'node:fs';
import path from 'node:path';

export function isLocalModelEndpoint(raw) {
  try {
    const u = new URL(raw);
    return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password &&
      ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  } catch { return false; }
}

export function createLocalModelDiscovery({ dataDir, fetch = globalThis.fetch }) {
  let localModelsCache = { at: 0, items: [] };
  let pending;
  async function listLocalComputeModels(force = false) {
    if (pending) return pending;
    pending = scan(force);
    try { return await pending; }
    finally { pending = null; }
  }

  async function scan(force) {
    const now = Date.now();
    if (!force && localModelsCache.items.length && now - localModelsCache.at < 30_000) {
      return localModelsCache.items;
    }
    const items = [];
    const seen = new Set();
    const pushItem = (entry) => {
      if (!entry || !entry.id || !entry.baseUrl || seen.has(entry.id)) return;
      seen.add(entry.id);
      items.push(entry);
    };
    let hubCfg = {};
    try {
      const cfgPath = path.join(dataDir, 'comfy-studio', 'compute-hub.json');
      hubCfg = JSON.parse(await fs.promises.readFile(cfgPath, 'utf8')) || {};
    } catch {}

    const normLocalV1 = (rawUrl, fallback) => {
      const base = String(rawUrl || fallback || '').trim().replace(/\/+$/, '');
      if (!isLocalModelEndpoint(base)) return '';
      return /\/v1$/i.test(base) ? base : `${base}/v1`;
    };
    const probeJson = async (urlStr, timeoutMs = 450) => {
      try {
        const resp = await fetch(urlStr, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
        if (!resp.ok) {
          await resp.body?.cancel();
          return null;
        }
        return await resp.json().catch(() => null);
      } catch {
        return null;
      }
    };

    const llamaPort = Number(hubCfg?.llamaConfig?.port) || 8080;
    const llamaBase = normLocalV1(hubCfg?.llamaUrl, `http://127.0.0.1:${llamaPort}`);
    const ollamaBase = normLocalV1(hubCfg?.ollamaUrl, 'http://127.0.0.1:11434');
    const ollamaRoot = ollamaBase ? ollamaBase.replace(/\/v1$/i, '') : '';
    const strataPort = Number(hubCfg?.strataConfig?.port) || 8081;
    const strataBase = hubCfg?.strataConfig?.binPath ? normLocalV1(`http://127.0.0.1:${strataPort}`, '') : '';

    const [llamaLive, ollamaLive, strataLive] = await Promise.all([
      llamaBase ? probeJson(`${llamaBase}/models`) : null,
      ollamaRoot ? probeJson(`${ollamaRoot}/api/tags`) : null,
      strataBase ? probeJson(`${strataBase}/models`) : null,
    ]);

    // Model Fleet instances from Compute Hub (e.g. :8082 / :8083 / :8084 / :18088)
    const fleetList = Array.isArray(hubCfg?.modelFleet) ? hubCfg.modelFleet : [];
    const fleetSquads = Array.isArray(hubCfg?.fleetSquads) ? hubCfg.fleetSquads : [];
    if (fleetList.length) {
      const fleetProbes = await Promise.all(fleetList.map(async (slot) => {
        const port = Number(slot?.port) || 0;
        const base = normLocalV1(slot?.url, port ? `http://127.0.0.1:${port}` : '');
        if (!base) return { slot, base: '', live: null };
        const live = await probeJson(`${base}/models`, 350);
        return { slot, base, live };
      }));
      for (const { slot, base, live } of fleetProbes) {
        if (!base) continue;
        const sel = String(slot.selectedModel || '').trim();
        const liveId = Array.isArray(live?.data) && live.data[0]?.id ? String(live.data[0].id).trim() : '';
        const modelName = liveId || path.basename(sel) || String(slot.name || '').trim();
        if (!modelName) continue;
        const squad = fleetSquads.find((sq) => Array.isArray(sq?.slotIds) && sq.slotIds.includes(slot.id));
        const label = slot.name
          ? `${slot.name}${squad ? ` [${squad.name}]` : ''}`
          : path.basename(modelName).replace(/\.gguf$/i, '');
        pushItem({
          id: `fleet:${slot.id}`,
          engine: slot.engine || 'llama',
          label,
          baseUrl: base,
          model: modelName,
          running: Boolean(liveId),
          selected: true,
          slotId: slot.id,
        });
      }
    }

    const liveLlamaIds = new Set();
    if (Array.isArray(llamaLive?.data)) {
      for (const m of llamaLive.data) {
        const mid = String(m?.id || '').trim();
        if (!mid) continue;
        liveLlamaIds.add(mid.toLowerCase());
        const shortName = path.basename(mid).replace(/\.gguf$/i, '');
        pushItem({
          id: `llama-live:${mid}`,
          engine: 'llama',
          label: shortName,
          baseUrl: llamaBase,
          model: mid,
          running: true,
          selected: true,
        });
      }
    }

    if (Array.isArray(ollamaLive?.models)) {
      for (const m of ollamaLive.models) {
        const mid = String(m?.name || m?.model || '').trim();
        if (!mid) continue;
        const sizeGB = m?.size ? Math.round((Number(m.size) / (1024 ** 3)) * 10) / 10 : 0;
        pushItem({
          id: `ollama:${mid}`,
          engine: 'ollama',
          label: mid,
          baseUrl: ollamaBase,
          model: mid,
          running: true,
          sizeGB,
        });
      }
    }

    if (Array.isArray(strataLive?.data)) {
      for (const m of strataLive.data) {
        const mid = String(m?.id || '').trim();
        if (!mid) continue;
        pushItem({
          id: `strata:${mid}`,
          engine: 'strata',
          label: path.basename(mid),
          baseUrl: strataBase,
          model: mid,
          running: true,
        });
      }
    }

    // Configured selected llama.cpp GGUF & downloaded GGUFs in modelsDir (skip mmproj)
    const selectedRel = String(hubCfg?.llamaConfig?.selectedModel || '').trim();
    if (llamaBase && selectedRel) {
      const baseName = path.basename(selectedRel);
      const shortName = baseName.replace(/\.gguf$/i, '');
      if (!liveLlamaIds.has(baseName.toLowerCase()) && !liveLlamaIds.has(selectedRel.toLowerCase())) {
        pushItem({
          id: `llama-sel:${baseName}`,
          engine: 'llama',
          label: shortName,
          baseUrl: llamaBase,
          model: baseName,
          running: false,
          selected: true,
        });
      }
    }
    const modelsDir = String(hubCfg?.llamaConfig?.modelsDir || '').trim();
    if (llamaBase && modelsDir) {
      try {
        const found = [];
        const walk = async (dir, depth) => {
          if (depth > 2 || found.length >= 24) return;
          const entries = await fs.promises.readdir(dir, { withFileTypes: true });
          for (const e of entries) {
            if (found.length >= 24) break;
            const full = path.join(dir, e.name);
            if (e.isDirectory()) await walk(full, depth + 1);
            else if (e.isFile() && /\.gguf$/i.test(e.name) && !/mmproj/i.test(e.name)) {
              try {
                const st = await fs.promises.stat(full);
                if (st.size >= 50 * 1024 * 1024) found.push({ name: e.name, size: st.size });
              } catch {}
            }
          }
        };
        await walk(modelsDir, 0);
        for (const f of found) {
          if (liveLlamaIds.has(f.name.toLowerCase())) continue;
          const shortName = f.name.replace(/\.gguf$/i, '');
          const sizeGB = Math.round((f.size / (1024 ** 3)) * 10) / 10;
          pushItem({
            id: `llama-gguf:${f.name}`,
            engine: 'llama',
            label: shortName,
            baseUrl: llamaBase,
            model: f.name,
            running: false,
            sizeGB,
          });
        }
      } catch {}
    }

    localModelsCache = { at: now, items };
    return items;
  }
  return listLocalComputeModels;
}
