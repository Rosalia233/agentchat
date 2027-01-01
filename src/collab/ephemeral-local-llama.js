import path from 'node:path';

// Lease counters belong to one collaboration service, never to the whole process.
export function createEphemeralExecutor({ comfyStudio, activeRuns, resolveRuntimeMember, executeMemberCore, fetch = globalThis.fetch }) {
  let ephemeralLocalLlamaUsers = 0;
  const ephemeralFleetSlotUsers = new Map(); // slotId -> refCount
  const fleetTransitions = new Map();
  async function withFleetTransition(id, task) {
    const operation = (fleetTransitions.get(id) || Promise.resolve()).catch(() => {}).then(task);
    fleetTransitions.set(id, operation);
    try { return await operation; }
    finally { if (fleetTransitions.get(id) === operation) fleetTransitions.delete(id); }
  }
  async function acquireEphemeralLocalLlama(member, { signal, onChunk, hasImages = false } = {}) {
    const hub = comfyStudio?.computeHub;
    if (!hub || member?.kind !== 'http-openai') return null;
    const rawBase = String(member.baseUrl || '').trim();
    const mUrl = /^(https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+))/i.exec(rawBase);
    if (!mUrl) return null;
    const rootUrl = mUrl[1];
    const reqPort = Number(mUrl[2]);
    const st = hub.getState?.() || {};

    const probePortReady = async (baseRoot, timeoutMs = 500) => {
      try {
        const r = await fetch(`${baseRoot}/health`, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
        await r.body?.cancel().catch(() => {});
        if (r.ok) return true;
        if (r.status === 404) {
          const r2 = await fetch(`${baseRoot}/v1/models`, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
          await r2.body?.cancel().catch(() => {});
          return r2.ok;
        }
        return false;
      } catch {
        return false;
      }
    };

    // 1. Check if this port belongs to a Compute Hub Model Fleet slot (and its squad!)
    const fleetSlots = Array.isArray(st?.modelFleet) ? st.modelFleet : [];
    const matchedSlot = fleetSlots.find((s) => Number(s?.port) === reqPort && s?.engine !== 'external');
    if (matchedSlot && typeof hub.startFleetSlot === 'function' && typeof hub.stopFleetSlot === 'function') {
      const squads = Array.isArray(st?.fleetSquads) ? st.fleetSquads : [];
      const squad = squads.find((sq) => Array.isArray(sq?.slotIds) && sq.slotIds.includes(matchedSlot.id));
      const ids = new Set(squad?.slotIds || [matchedSlot.id]);
      const targetSlots = [...ids].map(id => fleetSlots.find(s => s.id === id && s.engine !== 'external'))
        .filter(sl => sl && (sl.id === matchedSlot.id || hasImages || st.visionHelperOnDemand === false ||
          !(String(sl.mmprojPath || '').trim() || /视觉|识图|vision|vl/i.test([sl.name, sl.role].join(' ')))));
      const trackedSlotIds = [];
      const slotRoots = new Map();
      const releaseFleet = async () => {
        for (const id of trackedSlotIds.splice(0)) {
          await withFleetTransition(id, async () => {
            const users = ephemeralFleetSlotUsers.get(id);
            if (users > 1) ephemeralFleetSlotUsers.set(id, users - 1);
            else if (users === 1) {
              ephemeralFleetSlotUsers.delete(id);
              await hub.stopFleetSlot(id, { manual: true }).catch(() => {});
            }
          });
        }
      };
      let freed = false, waitForManual = false;
      try {
        for (const sl of targetSlots) {
          const root = 'http://127.0.0.1:' + Number(sl.port);
          slotRoots.set(sl.id, root);
          await withFleetTransition(sl.id, async () => {
            if (signal?.aborted) throw new Error('已取消拉起本地模型');
            const users = ephemeralFleetSlotUsers.get(sl.id) || 0;
            if (!users) {
              if (await probePortReady(root, 400)) return;
              onChunk?.('正在启动本地模型「' + (sl.name || sl.id) + '」，本轮完成后自动释放显存…');
              if (!freed && comfyStudio.getActiveJobCount?.() === 0) {
                freed = true;
                try { await hub.releaseVram?.({ target: 'comfy' }); } catch {}
              }
              try { await hub.startFleetSlot(sl.id); }
              catch (err) {
                if (!/正在启动|已在运行/.test(String(err?.message || ''))) throw err;
                // A manual process can still be loading (503). It is not ours to stop.
                waitForManual = true;
                return;
              }
            }
            ephemeralFleetSlotUsers.set(sl.id, users + 1);
            trackedSlotIds.push(sl.id);
          });
        }
      } catch (err) { await releaseFleet(); throw err; }
      if (!trackedSlotIds.length && !waitForManual) return null;

      const deadline = Date.now() + 120_000;
      while (Date.now() < deadline) {
        if (signal?.aborted) {
          await releaseFleet();
          throw new Error('已取消拉起本地模型');
        }
        const statuses = await Promise.all(targetSlots.map((sl) => probePortReady(slotRoots.get(sl.id), 600)));
        if (statuses.every(Boolean)) return releaseFleet;
        await new Promise((r) => setTimeout(r, 500));
      }
      await releaseFleet();
      throw new Error(`本地模型组启动超时（120s 未就绪），请检查算力中心显存占用与参数`);
    }

    // 2. Fallback: main compute-hub llama-server port (e.g. :18088)
    const cfgPort = Number(st?.llamaConfig?.port) || Number(/:(\d+)/.exec(String(st?.llamaUrl || ''))?.[1]) || 8080;
    if (reqPort !== cfgPort) return null;

    if (await probePortReady(rootUrl, 400)) {
      if (ephemeralLocalLlamaUsers > 0) {
        ephemeralLocalLlamaUsers += 1;
        return async () => {
          ephemeralLocalLlamaUsers = Math.max(0, ephemeralLocalLlamaUsers - 1);
          if (ephemeralLocalLlamaUsers === 0) {
            await hub.stopLlamaServer().catch(() => {});
          }
        };
      }
      return null; // User started llama-server manually; leave it running.
    }

    // Auto-start llama-server ephemerally, release idle ComfyUI VRAM first if idle, then stop right after turn ends.
    onChunk?.('🚀 正在自动拉起本地模型，输出完自动秒退释放显存…');
    try {
      if (typeof comfyStudio.getActiveJobCount === 'function' && comfyStudio.getActiveJobCount() === 0) {
        await hub.releaseVram?.({ target: 'comfy' }).catch(() => {});
      }
    } catch {}

    const override = {};
    const wantModel = String(member.model || '').trim();
    const curSel = String(st?.llamaConfig?.selectedModel || '').trim();
    if (wantModel && /\.gguf$/i.test(wantModel) && path.basename(curSel).toLowerCase() !== path.basename(wantModel).toLowerCase()) {
      override.selectedModel = wantModel;
      // Never pass another model's mmproj (e.g. gemma-4 mmproj) to a different GGUF!
      override.mmprojPath = '';
      if (/30b.*a3b|qwen3[-_ ]?30b/i.test(wantModel)) {
        override.nCpuMoe = Math.max(Number(st?.llamaConfig?.nCpuMoe) || 0, 34);
        override.ctxSize = Math.min(Number(st?.llamaConfig?.ctxSize) || 32768, 32768);
        override.parallel = 1;
      }
    }
    try {
      await hub.startLlamaServer(override);
    } catch (startErr) {
      if (!/正在启动|已在运行/.test(String(startErr?.message || ''))) throw startErr;
    }

    ephemeralLocalLlamaUsers += 1;
    const release = async () => {
      ephemeralLocalLlamaUsers = Math.max(0, ephemeralLocalLlamaUsers - 1);
      if (ephemeralLocalLlamaUsers === 0) {
        await hub.stopLlamaServer().catch(() => {});
      }
    };

    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        await release();
        throw new Error('已取消拉起本地模型');
      }
      if (await probePortReady(rootUrl, 600)) return release;
      await new Promise((r) => setTimeout(r, 500));
    }
    await release();
    throw new Error(`本地模型 ${rootUrl} 启动超时（120s 未就绪），请检查算力中心模型配置或显存占用`);
  }

  async function executeMember(room, rawMember, systemPrompt, userPromptOrSpec, opts = {}) {
    const runtimeMember = resolveRuntimeMember(rawMember);
    const attachments = Array.isArray(opts?.attachmentsOverride) ? opts.attachmentsOverride
      : opts?.isolatedFilesOnly ? [] : activeRuns.get(room.id)?.attachments || [];
    const ephemeralRelease = await acquireEphemeralLocalLlama(runtimeMember, {
      hasImages: attachments.some(item => /^image\//i.test(item?.mime || '')),
      signal: opts?.signal,
      onChunk: opts?.onChunk,
    });
    try {
      return await executeMemberCore(room, rawMember, systemPrompt, userPromptOrSpec, opts);
    } finally {
      if (ephemeralRelease) {
        await ephemeralRelease().catch(() => {});
      }
    }
  }
  return executeMember;
}
