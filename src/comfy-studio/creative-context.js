import { listLoras, readLoraMetaMap } from './lora-manager.js';
import { computeWorkflowActionHash, getWorkflowRevision, snapshotWorkflowForUndo } from './creative-collab.js';

// One schema per inventory. Never infer missing triggers from another row.
const columns = ['文件', '推荐权重', '家族', '触发词', '别名', '外观', '固定正向', '固定负向'];
export function formatLoraCatalog(items) {
  if (!items.length) return '【本机可用 LoRA 清单】暂无。';
  const rows = items.map(l => [
    l.name, l.recommendedStrength ?? 0.75, l.family, l.triggerWords, l.aliases,
    l.appearance, l.fixedPrompt, l.fixedNegative,
  ]);
  const shared = {};
  const indices = [0];
  for (let i = 1; i < columns.length; i++) {
    const first = rows[0][i];
    if (rows.every(row => row[i] === first)) {
      if (first || first === 0) shared[columns[i]] = first;
    } else indices.push(i);
  }
  const lines = ['【本机可用 LoRA 清单】禁止编造文件名。'];
  if (Object.keys(shared).length) lines.push('所有行共有：' + JSON.stringify(shared));
  lines.push('每行：' + indices.map(i => columns[i]).join('、') + '，缺尾留空。');
  for (const row of rows) {
    const values = indices.map(i => row[i] ?? '');
    while (values.length > 1 && values.at(-1) === '') values.pop();
    lines.push(JSON.stringify(values));
  }
  return lines.join('\n');
}

export function createCreativeSnapshotBuilder({
  inspectEnvironment, findOwnerWorkflow, resolveMirrorContext, dataDir, config,
  getJobs, sanitizeJobForViewer, sanitizeWorkflowForViewer,
}) {
  async function buildCreativeContextSnapshot(ownerId, workflowId = '', { isLocal = true, compact = false, roomId = '', workspaceDir = '', boundWorkflowIds = [], userMessage = '' } = {}) {
    const env = await inspectEnvironment();
    const wf = workflowId
      ? findOwnerWorkflow(ownerId, workflowId)
      : null;
    const mirrorCtx = resolveMirrorContext(ownerId, { workflowId: wf?.id || workflowId, roomId, workspaceDir });
    // Sort before presentation, independently of selected workflow, query, import time and compact mode.
    const sortedLoras = listLoras({ inventory: env.inventory, dataDir, limit: Infinity }).items
      .sort((a,b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    const catalog = [];
    catalog.push('最近出图记录仅供参考，可能由用户自行生成。只有带 clientRequestId 且来自协作室卡片的任务才算助手按要求出图。');
    for (const key of ['checkpoints','diffusionModels','unets','clips','vaes']) {
      const names = [...new Set(env.inventory?.[key] || [])].sort();
      if (names.length) catalog.push(key + ': ' + names.join('、'));
    }
    catalog.push(formatLoraCatalog(sortedLoras));

    const ownerJobs = getJobs()
      .filter((j) => j && String(j.ownerId) === String(ownerId) && (!wf || j.workflowId === wf.id))
      .slice(-5)
      .reverse()
      .map((j) => sanitizeJobForViewer(j, { isLocal, comfyDir: config.comfyDir }));

    const safeWf = wf ? sanitizeWorkflowForViewer(wf, { isLocal, comfyDir: config.comfyDir }) : null;
    const baseHash = wf ? computeWorkflowActionHash(wf) : '';
    const rev = wf ? getWorkflowRevision(wf) : 0;

    const lines = [];
    const gpuTemp = env.hardware?.temperatureC ?? env.hardware?.gpuTempC;
    lines.push(`- 显卡与显存：${env.hardware?.gpuName || '未检测到 GPU'}（总显存 ${env.hardware?.vramTotalGB || 0} GB，当前可用 ${env.hardware?.vramFreeGB || 0} GB${Number.isFinite(gpuTemp) ? `，温度 ${gpuTemp}℃` : ''}，档位 ${env.hardware?.vramTierLabel || env.hardware?.vramTier || '-'}）`);
    lines.push(`- ComfyUI 状态：${env.health?.online ? `在线 (${isLocal ? config.comfyUrl : '[HOST_COMFY_URL]'})` : '当前离线（可先改工作流与 LoRA，待启动 ComfyUI 后出图）'}`);
    if (mirrorCtx.wsDir) {
      lines.push(`- 工作区只读镜像位置：\`${mirrorCtx.relWorkflowDir}/active-workflow.json\`（成品目录 \`${mirrorCtx.relOutputDir}/\`，只读参考，勿把镜像文件当修改后回写源）`);
    }

    if (safeWf) {
      const p = safeWf.params || {};
      lines.push(`- 当前绑定工作流：「${safeWf.name}」（ID: \`${safeWf.id}\` r${rev} hash=${baseHash} 家族=${safeWf.loaderFamily || 'custom'} 类型=${safeWf.kind || 'image'}）`);
      lines.push(`- 底模配置：${Object.entries(safeWf.baseModels || {}).map(([k, v]) => `${k}=${v}`).join('，') || '默认/按节点图'}`);
      if (!compact) {
        lines.push(`- 正向提示词：${String(p.positive || '（空）').slice(0, 600)}`);
        lines.push(`- 负向提示词：${String(p.negative || '（空）').slice(0, 400)}`);
      } else {
        lines.push(`- 提示词摘要：正="${String(p.positive || '').slice(0, 140)}"｜负="${String(p.negative || '').slice(0, 100)}"`);
      }
      lines.push(`- 采样参数：${p.width || '-'}×${p.height || '-'}，步数 ${p.steps ?? '-'}，CFG ${p.cfg ?? '-'}，Sampler=${p.sampler || '-'}，Scheduler=${p.scheduler || '-'}，Seed=${p.seed ?? -1}`);
      lines.push(`- 显存/放大：TiledVAE=${p.tiledVae ? '开' : '关'}，CLIP=${p.clipDevice || 'default'}，HiRes=${p.hiresEnabled ? `开 (×${p.hiresScale || 1.3}, ${p.hiresSteps || 4}步, denoise=${p.hiresDenoise || 0.45})` : '关'}`);
      const lorasList = Array.isArray(safeWf.loras) ? safeWf.loras : [];
      // 2026-12-23 精简去重：不再把 33 个 LoRA 重复灌 3 遍；被用户点名的角色给完整触发词+外观，其余角色压缩为单行索引，画风卡合并列出
      try {
        const metaMap = readLoraMetaMap(dataDir);
        const msgLow = String(userMessage || '').toLowerCase();
        const focusedChars = [];
        const otherChars = [];
        const styles = [];
        for (const l of lorasList) {
          if (!l || l.enabled === false) continue;
          const meta = metaMap[l.name] || {};
          const cat = String(l.category || meta.category || 'style');
          const trig = String(l.triggerWords || meta.triggerWords || '').trim();
          const look = String(l.appearance || meta.appearance || '').trim();
          const fixed = String(l.fixedPrompt || meta.fixedPrompt || '').trim();
          const fixedNeg = String(l.fixedNegative || meta.fixedNegative || '').trim();
          const aliases = String(l.aliases || meta.aliases || '').trim();
          const shortName = String(l.name).replace(/\.safetensors$/i, '');
          if (cat === 'character') {
            const tokens = [shortName, ...aliases.split(/[,，、;；]+/), ...trig.split(/[,，]+/)].map((s) => s.trim().toLowerCase()).filter((s) => s.length >= 2);
            const mentioned = msgLow && tokens.some((t) => msgLow.includes(t));
            if (mentioned) {
              focusedChars.push(`\`${l.name}\`（别名=${aliases || shortName}｜触发词=${trig || '-'}｜外观=${look.slice(0, 120) || '-'}${fixed ? `｜用户微调固定词=${fixed.slice(0, 120)}` : ''}${fixedNeg ? `｜用户微调负向=${fixedNeg.slice(0, 100)}` : ''}）`);
            }
            otherChars.push(`${aliases.split(/[,，、]/)[0] || shortName}(${trig || shortName})`);
          } else {
            styles.push(`${shortName}${trig ? `(${trig})` : ''}`);
          }
        }
        if (focusedChars.length) lines.push(`- 【点名角色卡（触发词开头，贴合外观）】：${focusedChars.join('；')}`);
        if (otherChars.length) catalog.push(`- 工作流已挂载角色卡（仅使用本轮点名角色）：${otherChars.sort().join('、')}`);
        if (styles.length) catalog.push(`- 常驻画风/质感 LoRA（不要当角色）：${styles.sort().join('、')}`);
        if (!focusedChars.length && !otherChars.length && !styles.length) lines.push('- 当前已挂载 LoRA：暂无');
      } catch {}
      const val = safeWf.lastValidation;
      if (val) {
        const estGb = val.vramEstimate?.estimatedTotalGB != null ? `，预估显存 ~${val.vramEstimate.estimatedTotalGB} GB` : '';
        lines.push(`- 校验状态：${val.executable ? '可执行' : `未通过 (${(val.errors || [])[0] || (val.requiresUserTrust ? '含未信任节点' : '待适配')})`}${estGb}`);
      }
    } else {
      lines.push('- 当前协作室尚未绑定具体工作流，可建议用户在右侧「创作面板」或「创作台」选择/新建并绑定工作流。');
    }

    const peerBoundIds = Array.isArray(boundWorkflowIds)
      ? Array.from(new Set(boundWorkflowIds.map((x) => String(x || '').trim()).filter(Boolean)))
      : [];
    if (peerBoundIds.length > 1) {
      const peerEntries = peerBoundIds
        .map((id) => findOwnerWorkflow(ownerId, id))
        .filter(Boolean)
        .map((w) => `「${w.name}」(ID: \`${w.id}\`, ${w.kind === 'video' ? '视频' : '生图'}${safeWf && w.id === safeWf.id ? ', 当前焦点' : ''})`);
      if (peerEntries.length > 1) {
        lines.push(`- 【同创作室统一绑定的全部工作流（${peerEntries.length} 个，可指定 workflowId 跨图文/视频调用）】：${peerEntries.join('；')}`);
        const hasImgWf = peerBoundIds.some((id) => findOwnerWorkflow(ownerId, id)?.kind === 'image');
        const hasVidWf = peerBoundIds.some((id) => findOwnerWorkflow(ownerId, id)?.kind === 'video');
        if (hasImgWf && hasVidWf) {
          lines.push('- 【AI 长视频分镜导演能力】：当用户要求拍 15~60 秒长视频/连续剧情短片时：');
          lines.push('  * 在「助手」对话频道：直接在回复末尾输出标准 ```` ```comfy-action ```` JSON 块，并在其中填写 `"directorLongVideo": { "mode": "full_auto"|"keyframes_only", "length": 49, "keyframes": [{ "prompt": "英文关键帧1" }, ...], "transitions": [{ "prompt": "镜1→镜2英文过渡动作词", "hardCut": false }, ...] }`；用户点确认卡后宿主会自动按顺序调用生图工作流画关键帧，再交由视频工作流首尾帧桥接拼成完整 MP4。');
          lines.push('  * 若当前会话挂载了专用函数工具 `comfy_director_make_long_video`，也可直接调用该函数。');
        }
      }
    }

    if (ownerJobs.length) {
      lines.push('- 最近出图记录：');
      for (const j of ownerJobs.slice(0, compact ? 2 : 5)) {
        const outs = (j.outputs || []).map((o) => o.filename).join(', ');
        const o0 = (j.outputs || [])[0] || {};
        const matchedDetails = Array.isArray(j.matchedCharacterDetails) && j.matchedCharacterDetails.length
          ? j.matchedCharacterDetails.map((d) => `${d.name}(权重${d.strength}${d.reason ? `·${d.reason}` : ''})`)
          : (Array.isArray(j.matchedCharacters) ? j.matchedCharacters.map((m) => (typeof m === 'string' ? m : m?.name)).filter(Boolean) : []);
        const review = j.review && j.review.status === 'done' ? `，看图结论=${j.review.verdict === 'pass' ? '通过' : '有问题'}${j.review.summary ? `（${String(j.review.summary).slice(0, 80)}）` : ''}` : '';
        const promptHead = o0.positive ? `，正向=${String(o0.positive).slice(0, 160)}…` : '';
        const size = o0.width && o0.height ? `，尺寸=${o0.width}×${o0.height}` : '';
        lines.push(`  * ${j.id}：${j.status}${outs ? `（输出：${outs}）` : (j.error ? `（原因：${j.error}）` : '')}${size}${matchedDetails.length ? `，激活卡=${matchedDetails.join(' / ')}` : ''}${promptHead}${review}`);
      }
    }

    return {
      ok: true,
      workflow: safeWf,
      revision: rev,
      baseHash,
      turnStartSnapshot: wf ? snapshotWorkflowForUndo(wf) : null,
      hardware: env.hardware,
      health: { online: Boolean(env.health?.online) },
      availableLoras: sortedLoras,
      inventoryLorasCount: (env.inventory?.loras || []).length,
      recentJobs: ownerJobs,
      mirrorRelDir: mirrorCtx.wsDir ? mirrorCtx.relWorkflowDir : '',
      catalogText: catalog.join('\n'),
      dynamicText: lines.join('\n'),
      promptText: [...catalog, ...lines].join('\n'),
    };
  }
  return buildCreativeContextSnapshot;
}
