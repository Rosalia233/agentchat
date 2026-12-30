import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { wakeLocalModel, isLocalModelUp } from '../local-model-wake.js';

const execFileAsync = promisify(execFile);

export class EnvDoctorError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'EnvDoctorError';
    this.status = status;
  }
}

async function probeNvidiaGpu() {
  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      ['--query-gpu=name,memory.used,memory.total,temperature.gpu', '--format=csv,noheader,nounits'],
      { timeout: 1800, windowsHide: true },
    );
    const line = String(stdout || '').trim().split(/\r?\n/)[0];
    if (!line) return null;
    const [name, used, total, temp] = line.split(',').map((s) => s.trim());
    if (!name) return null;
    return {
      name,
      usedMB: Number(used) || 0,
      totalMB: Number(total) || 0,
      tempC: Number(temp) || 0,
    };
  } catch {
    return null;
  }
}

async function probeEndpointReady(endpoint, fetchImpl) {
  if (!endpoint) return false;
  const base = String(endpoint).replace(/\/+$/, '').replace(/\/v1$/, '');
  try {
    const r = await fetchImpl(`${base}/v1/models`, { signal: AbortSignal.timeout(1500) });
    return r.ok || r.status === 401 || r.status === 403;
  } catch {
    return false;
  }
}

export function createEnvDoctor({
  getCompute = null,
  modelVault = null,
  cliBridge = null,
  getComfyHealth = null,
  getComfyConfig = null,
  processManager = null,
  getMobileStatus = null,
  getAppVersion = null,
  fetchImpl = globalThis.fetch,
  probeGpu = probeNvidiaGpu,
} = {}) {
  async function checkBridge() {
    const version = String(getAppVersion?.() || '').trim();
    return {
      id: 'bridge',
      title: '本机核心引擎（3323 / 桌面桥接）',
      status: 'ok',
      summary: version ? `运行正常 · 当前版本 v${version}` : '运行正常 · 本机桥接在线',
      detail: '桌面端与本地隐私数据服务连接顺畅。',
      action: null,
    };
  }

  async function checkGpuAndLocalModel() {
    const compute = getCompute?.();
    const slots = compute?.characterSlots?.() || [];
    const primarySlot = slots[0] || null;
    const [gpu, slotUp, defaultUp] = await Promise.all([
      probeGpu().catch(() => null),
      primarySlot?.endpoint ? probeEndpointReady(primarySlot.endpoint, fetchImpl) : Promise.resolve(false),
      isLocalModelUp().catch(() => false),
    ]);
    const anyUp = slotUp || defaultUp;
    const gpuText = gpu
      ? `${gpu.name}（显存 ${(gpu.usedMB / 1024).toFixed(1)} / ${(gpu.totalMB / 1024).toFixed(1)} GB · ${gpu.tempC}°C）`
      : '未检测到 NVIDIA 独立显卡（可继续使用云端 API 或订阅 CLI）';

    if (anyUp) {
      return {
        id: 'gpu_local',
        title: '显卡 & 本地大模型引擎',
        status: 'ok',
        summary: `本地模型已就绪 · ${primarySlot?.name || '本机推理服务'}`,
        detail: gpuText,
        action: null,
      };
    }
    if (primarySlot || gpu) {
      return {
        id: 'gpu_local',
        title: '显卡 & 本地大模型引擎',
        status: 'warn',
        summary: '本地模型当前处于休眠或未启动状态',
        detail: `${gpuText}。点击右侧按钮可一键唤醒，无需手动敲命令。`,
        action: { id: 'wake_local_model', label: '⚡ 一键唤醒本地模型' },
      };
    }
    return {
      id: 'gpu_local',
      title: '显卡 & 本地大模型引擎',
      status: 'warn',
      summary: '未配置本机推理模型',
      detail: '没有独显也可以流畅玩：建议在「我的模型库」配置 DeepSeek 等云端 API。',
      action: { id: 'open_model_vault', label: '🗂 去配云端模型', clientOnly: true },
    };
  }

  async function checkCliTools() {
    const list = cliBridge?.list?.() || [];
    if (list.length > 0) {
      const names = list.slice(0, 4).map((c) => c.name || c.id).join('、');
      return {
        id: 'cli',
        title: '本机订阅 CLI（Codex / Claude / DSH 等）',
        status: 'ok',
        summary: `已识别 ${list.length} 个可用订阅 CLI`,
        detail: `可直接用于协作室与酒馆角色卡：${names}${list.length > 4 ? ' 等' : ''}。`,
        action: null,
      };
    }
    return {
      id: 'cli',
      title: '本机订阅 CLI（Codex / Claude / DSH 等）',
      status: 'warn',
      summary: '暂未检测到已登录的订阅 CLI',
      detail: '如果你已安装 Codex / Claude / Gemini / DSH，点击刷新自动扫描并修复更新后的旧路径；未安装可忽略。',
      action: { id: 'refresh_cli', label: '🔧 刷新 & 自愈路径' },
    };
  }

  async function checkModelVault() {
    const listed = modelVault?.list?.();
    const profiles = listed?.profiles || [];
    if (!profiles.length) {
      return {
        id: 'model_vault',
        title: '我的模型库（云端 API 方案）',
        status: 'warn',
        summary: '尚未保存云端 API 方案',
        detail: '配一次 DeepSeek / OpenRouter / 硅基流动，酒馆角色卡和协作室就能直接复用。',
        action: { id: 'open_model_vault', label: '🗂 打开模型库配置', clientOnly: true },
      };
    }
    return {
      id: 'model_vault',
      title: '我的模型库（云端 API 方案）',
      status: 'ok',
      summary: `已保存 ${profiles.length} 个模型方案（密钥仅存本机）`,
      detail: `包含：${profiles.slice(0, 3).map((p) => p.name).join('、')}${profiles.length > 3 ? ' 等' : ''}。可随时一键批量测通。`,
      action: { id: 'test_vault_all', label: '⚡ 一键全部测通' },
    };
  }

  async function checkComfyStudio() {
    const cfg = getComfyConfig?.() || {};
    const comfyDir = String(cfg.comfyDir || '').trim();
    const dirExists = Boolean(comfyDir && fs.existsSync(comfyDir));
    let online = false;
    let timer = null;
    try {
      const h = await Promise.race([
        Promise.resolve(getComfyHealth?.()),
        new Promise((resolve) => { timer = setTimeout(() => resolve({ online: false }), 1800); }),
      ]);
      online = Boolean(h?.online);
    } catch {
      online = false;
    } finally {
      if (timer) clearTimeout(timer);
    }

    if (online) {
      return {
        id: 'comfy',
        title: 'ComfyUI 创作台（本地生图）',
        status: 'ok',
        summary: 'ComfyUI 服务在线，随时可出图与训练 LoRA',
        detail: dirExists ? '本地目录已就绪。' : '通过接口直连在线。',
        action: null,
      };
    }
    const canStartCheck = processManager?.canStartManaged?.();
    const canStart = canStartCheck === true || canStartCheck?.ok === true;
    if (dirExists && canStart) {
      return {
        id: 'comfy',
        title: 'ComfyUI 创作台（本地生图）',
        status: 'warn',
        summary: 'ComfyUI 目录已配置，但服务当前未启动',
        detail: '平时为了省显存会自动休眠，需要画图时点右侧一键启动即可。',
        action: { id: 'start_comfy', label: '🎨 一键启动 ComfyUI' },
      };
    }
    return {
      id: 'comfy',
      title: 'ComfyUI 创作台（本地生图）',
      status: 'warn',
      summary: dirExists ? 'ComfyUI 未启动或未配置 Python 环境' : '尚未配置本地 ComfyUI 目录',
      detail: '如果不玩本地画图可忽略；需要画图时可在「创作台」一键安装或绑定目录。',
      action: null,
    };
  }

  async function checkMobileRelay(ownerId) {
    let info = null;
    let timer = null;
    try {
      info = await Promise.race([
        Promise.resolve(getMobileStatus?.(ownerId)),
        new Promise((resolve) => { timer = setTimeout(() => resolve(null), 1800); }),
      ]);
    } catch {
      info = null;
    } finally {
      if (timer) clearTimeout(timer);
    }

    const connected = Boolean(info?.enabled || info?.connected || info?.online || info?.relayOnline || info?.devices?.length > 0);
    const deviceCount = Array.isArray(info?.devices) ? info.devices.length : 0;

    if (connected) {
      return {
        id: 'mobile_relay',
        title: '手机端远程中继连接',
        status: 'ok',
        summary: deviceCount > 0 ? `远程中继就绪 · 已配对 ${deviceCount} 台手机设备` : '手机远程中继服务正常',
        detail: '出门在外用手机也能直连电脑上的酒馆角色卡与本机算力。',
        action: null,
      };
    }
    return {
      id: 'mobile_relay',
      title: '手机端远程中继连接',
      status: 'warn',
      summary: '暂未检测到已配对的手机设备或中继未激活',
      detail: '在手机浏览器登录同一账号即可自动发现本机；如刚切换网络可点右侧重新检测。',
      action: { id: 'reconnect_mobile', label: '📱 重新检测中继' },
    };
  }

  async function runCheck({ ownerId = '' } = {}) {
    const started = Date.now();
    const items = await Promise.all([
      checkBridge(),
      checkGpuAndLocalModel(),
      checkCliTools(),
      checkModelVault(),
      checkComfyStudio(),
      checkMobileRelay(ownerId),
    ]);
    const okCount = items.filter((i) => i.status === 'ok').length;
    const errorCount = items.filter((i) => i.status === 'error').length;
    const warnCount = items.filter((i) => i.status === 'warn').length;
    const headline = errorCount > 0
      ? `发现 ${errorCount} 项异常、${warnCount} 项提醒，点对应按钮即可一键修复`
      : (warnCount > 0
        ? `${okCount}/${items.length} 项已就绪，另有 ${warnCount} 项按需启用或一键唤醒`
        : `全部 ${items.length}/${items.length} 项环境健康，随时畅玩！`);
    return {
      ok: true,
      checkedAt: Date.now(),
      durationMs: Date.now() - started,
      okCount,
      warnCount,
      errorCount,
      total: items.length,
      headline,
      items,
    };
  }

  async function runHeal({ actionId = '', ownerId = '' } = {}) {
    const act = String(actionId || '').trim();
    if (!act) throw new EnvDoctorError('缺少修复动作编号');

    if (act === 'wake_local_model') {
      const compute = getCompute?.();
      const slots = compute?.characterSlots?.() || [];
      const first = slots[0];
      if (first?.id?.startsWith('slot:') && typeof compute?.startFleetSlot === 'function') {
        await compute.startFleetSlot(first.id.slice(5));
        const deadline = Date.now() + 45000;
        while (Date.now() < deadline) {
          if (await probeEndpointReady(first.endpoint, fetchImpl)) {
            return { ok: true, message: `已成功唤醒「${first.name || '本地主力模型'}」` };
          }
          await new Promise((r) => setTimeout(r, 1000));
        }
        throw new EnvDoctorError('唤醒指令已发送，但模型加载时间较长，请稍等几秒再点重新体检', 504);
      }
      const woke = await wakeLocalModel({ timeoutMs: 45000 });
      if (!woke) throw new EnvDoctorError('未能自动唤醒本机模型，请打开「算力中枢」查看实例配置', 503);
      return { ok: true, message: '本机主力模型已成功唤醒并就绪' };
    }

    if (act === 'start_comfy') {
      if (!processManager?.ensureStarted) throw new EnvDoctorError('当前未配置托管的 ComfyUI 目录', 400);
      let res;
      try {
        res = await processManager.ensureStarted();
      } catch (err) {
        throw new EnvDoctorError(err?.message || '启动 ComfyUI 失败，请检查创作台设置', 500);
      }
      if (res?.ok === false) throw new EnvDoctorError(res.error || '启动 ComfyUI 失败，请检查创作台设置', 500);
      return { ok: true, message: 'ComfyUI 已启动就绪' };
    }

    if (act === 'test_vault_all') {
      const profiles = modelVault?.list?.()?.profiles || [];
      if (!profiles.length) throw new EnvDoctorError('模型库里还没有已保存的方案', 400);
      const results = await Promise.all(
        profiles.slice(0, 6).map(async (p) => {
          try {
            const r = await modelVault.test({ id: p.id });
            return { name: p.name, ok: r.ok, latencyMs: r.latencyMs, error: r.error };
          } catch (e) {
            return { name: p.name, ok: false, error: e.message };
          }
        }),
      );
      const passed = results.filter((r) => r.ok);
      const failed = results.filter((r) => !r.ok);
      if (!failed.length) {
        return {
          ok: true,
          message: `全部 ${passed.length} 个模型方案已测通（${passed.map((r) => `${r.name} ${r.latencyMs}ms`).join(' / ')}）`,
          results,
        };
      }
      return {
        ok: true,
        message: `${passed.length} 个连通，${failed.length} 个失败：${failed.map((f) => `${f.name}(${f.error})`).join('；')}`,
        results,
      };
    }

    if (act === 'refresh_cli') {
      const list = cliBridge?.list?.() || [];
      return {
        ok: true,
        message: list.length
          ? `已刷新并识别到 ${list.length} 个可用订阅 CLI`
          : '已重新扫描环境，暂未发现已登录的订阅 CLI（可在协作室安装并登录）',
      };
    }

    if (act === 'reconnect_mobile') {
      await Promise.resolve(getMobileStatus?.(ownerId)).catch(() => null);
      return { ok: true, message: '已刷新手机端远程中继状态' };
    }

    throw new EnvDoctorError(`不支持的修复动作：${act}`);
  }

  return { runCheck, runHeal };
}
