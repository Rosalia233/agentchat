/**
 * DeepSeek Harness (DSH) 本机模型发现、headless --patch 凭据注入与缺凭证诊断工具。
 * 供 CLI Bot 桥接、适配器探测与远程 agentchat-cli 共用。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function extractDshLlmPatchBlock(home = os.homedir()) {
  for (const prof of ['headless', 'desktop']) {
    const ymlPath = path.join(home, '.dsh', 'profiles', prof, 'cordis.patch.yml');
    if (!fs.existsSync(ymlPath)) continue;
    try {
      const lines = fs.readFileSync(ymlPath, 'utf8').split(/\r?\n/);
      const start = lines.findIndex((l) => /^- id:\s*llm-pi-ai\b/.test(l));
      if (start < 0) continue;
      let end = lines.length;
      for (let i = start + 1; i < lines.length; i += 1) {
        if (/^- id:\s*/.test(lines[i])) {
          end = i;
          break;
        }
      }
      const block = lines.slice(start, end).join('\n').trimEnd();
      if (block && /providers:/.test(block)) return block;
    } catch { /* ignore */ }
  }
  return '';
}

export function readDshCredentialKeys(home = os.homedir()) {
  const keys = new Set();
  try {
    const credPath = path.join(home, '.dsh', '.credentials.yaml');
    if (!fs.existsSync(credPath)) return keys;
    const lines = fs.readFileSync(credPath, 'utf8').split(/\r?\n/);
    let inRefs = false;
    let refsIndent = -1;
    for (const line of lines) {
      if (!line.trim() || /^\s*#/.test(line)) continue;
      const indent = line.match(/^(\s*)/)[1].length;
      if (/^\s*refs:\s*$/.test(line)) {
        inRefs = true;
        refsIndent = indent;
        continue;
      }
      if (!inRefs) continue;
      if (indent <= refsIndent) {
        inRefs = false;
        continue;
      }
      const km = line.match(/^\s*([A-Za-z0-9_.-]+)\s*:/);
      if (km && km[1]) keys.add(km[1]);
    }
  } catch { /* ignore */ }
  return keys;
}

export function readDshLocalModels(home = os.homedir(), env = process.env) {
  const models = [];
  const seen = new Set();
  let defaultModel = null;
  const dshDir = path.join(home, '.dsh');
  const dshCredKeys = readDshCredentialKeys(home);

  if (fs.existsSync(dshDir)) {
    const builtInOfficial = [
      {
        id: 'deepseek-official/deepseek-flash',
        label: 'DeepSeek-V4.1-Flash (deepseek-flash) · DeepSeek 官方',
        provider: 'deepseek-official',
        model: 'deepseek-flash',
        contextWindow: 1000000,
        reasoningLevels: ['off', 'low', 'medium', 'high'],
      },
      {
        id: 'deepseek-official/deepseek-v4-pro',
        label: 'DeepSeek-V4-Pro (deepseek-v4-pro) · DeepSeek 官方',
        provider: 'deepseek-official',
        model: 'deepseek-v4-pro',
        contextWindow: 1000000,
        reasoningLevels: ['off', 'low', 'medium', 'high'],
      },
    ];
    for (const bm of builtInOfficial) {
      seen.add(bm.id);
      models.push(bm);
    }
  }

  for (const prof of ['desktop', 'headless']) {
    const ymlPath = path.join(home, '.dsh', 'profiles', prof, 'cordis.patch.yml');
    if (!fs.existsSync(ymlPath)) continue;
    try {
      const lines = fs.readFileSync(ymlPath, 'utf8').split(/\r?\n/);
      let blockId = '';
      let inProviders = false;
      let providersKeyIndent = -1;
      let providerIndent = -1;
      let curProvider = '';
      let curDisplay = '';
      let curApiKeyEnv = '';
      let inModels = false;
      let modelsKeyIndent = -1;
      let inEfforts = false;
      let effortsIndent = -1;
      let curModel = null;
      let defProv = '';
      let defMod = '';

      const flushModel = () => {
        if (curModel && curModel.id && curProvider) {
          const fullId = `${curProvider}/${curModel.id}`;
          if (!seen.has(fullId)) {
            seen.add(fullId);
            const labelBase = curModel.name && curModel.name !== curModel.id
              ? `${curModel.name} (${curModel.id})`
              : curModel.id;
            const hasCred = !curApiKeyEnv || dshCredKeys.has(curApiKeyEnv) || Boolean(env?.[curApiKeyEnv]);
            const credWarn = hasCred ? '' : ` [缺少凭证 ${curApiKeyEnv}]`;
            models.push({
              id: fullId,
              label: `${labelBase} · ${curDisplay || curProvider}${credWarn}`,
              provider: curProvider,
              model: curModel.id,
              contextWindow: Number(curModel.contextWindow) || 0,
              reasoningLevels: Array.isArray(curModel.reasoningLevels) ? curModel.reasoningLevels : [],
            });
          }
        }
        curModel = null;
        inEfforts = false;
        effortsIndent = -1;
      };

      for (const line of lines) {
        if (!line.trim() || /^\s*#/.test(line)) continue;
        const topMatch = line.match(/^- id:\s*(.+?)\s*$/);
        if (topMatch) {
          flushModel();
          blockId = topMatch[1].replace(/^["']|["']$/g, '');
          inProviders = false;
          inModels = false;
          curProvider = '';
          curApiKeyEnv = '';
          providerIndent = -1;
          continue;
        }
        const indent = line.match(/^(\s*)/)[1].length;

        if (blockId === 'agent-default-model') {
          const pm = line.match(/^\s*provider:\s*(.+?)\s*$/);
          const mm = line.match(/^\s*model:\s*(.+?)\s*$/);
          if (pm) defProv = pm[1].replace(/^["']|["']$/g, '');
          if (mm) defMod = mm[1].replace(/^["']|["']$/g, '');
          continue;
        }

        if (blockId !== 'llm-pi-ai') continue;

        if (/^\s*providers:\s*$/.test(line)) {
          flushModel();
          inProviders = true;
          providersKeyIndent = indent;
          providerIndent = -1;
          inModels = false;
          continue;
        }
        if (!inProviders) continue;
        if (indent <= providersKeyIndent) {
          flushModel();
          inProviders = false;
          inModels = false;
          continue;
        }

        const keyMatch = line.match(/^(\s+)([A-Za-z0-9._-]+):\s*(.*?)\s*$/);
        if (keyMatch && (providerIndent < 0 || indent === providerIndent) && keyMatch[3] === '') {
          flushModel();
          providerIndent = indent;
          curProvider = keyMatch[2];
          curDisplay = curProvider;
          curApiKeyEnv = '';
          inModels = false;
          continue;
        }
        if (!curProvider) continue;

        if (inModels && indent <= modelsKeyIndent) {
          flushModel();
          inModels = false;
        }
        if (indent > providerIndent && /^\s*displayName:\s*(.+?)\s*$/.test(line) && !inModels) {
          curDisplay = line.replace(/^\s*displayName:\s*/, '').trim().replace(/^["']|["']$/g, '');
          continue;
        }
        if (indent > providerIndent && /^\s*apiKeyEnv:\s*(.+?)\s*$/.test(line) && !inModels) {
          curApiKeyEnv = line.replace(/^\s*apiKeyEnv:\s*/, '').trim().replace(/^["']|["']$/g, '');
          continue;
        }
        if (indent > providerIndent && /^\s*models:\s*$/.test(line)) {
          flushModel();
          inModels = true;
          modelsKeyIndent = indent;
          continue;
        }
        if (inModels) {
          const idMatch = line.match(/^\s*-\s*id:\s*(.+?)\s*$/);
          if (idMatch) {
            flushModel();
            curModel = { id: idMatch[1].replace(/^["']|["']$/g, ''), name: '', contextWindow: 0, reasoningLevels: [] };
            continue;
          }
          if (curModel) {
            if (inEfforts) {
              if (indent <= effortsIndent) {
                inEfforts = false;
              } else {
                const effMatch = line.match(/^\s*([a-z0-9_-]+):\s*/i);
                if (effMatch) curModel.reasoningLevels.push(effMatch[1].toLowerCase());
                continue;
              }
            }
            const nameMatch = line.match(/^\s*name:\s*(.+?)\s*$/);
            if (nameMatch) curModel.name = nameMatch[1].replace(/^["']|["']$/g, '');
            const ctxMatch = line.match(/^\s*contextWindow:\s*(\d+)\s*$/);
            if (ctxMatch) curModel.contextWindow = Number(ctxMatch[1]) || 0;
            if (/^\s*reasoningEfforts:\s*$/.test(line)) {
              inEfforts = true;
              effortsIndent = indent;
            }
          }
        }
      }
      flushModel();
      if (!defaultModel && defProv && defMod) {
        defaultModel = { provider: defProv, model: defMod };
      }
    } catch { /* ignore YAML read error */ }
  }

  if (defaultModel && defaultModel.provider && defaultModel.model) {
    const defId = `${defaultModel.provider}/${defaultModel.model}`;
    if (!seen.has(defId)) {
      seen.add(defId);
      models.unshift({
        id: defId,
        label: `${defaultModel.model} · ${defaultModel.provider} (DSH 当前默认)`,
        provider: defaultModel.provider,
        model: defaultModel.model,
        contextWindow: 0,
        reasoningLevels: [],
      });
    }
  } else if (fs.existsSync(dshDir)) {
    defaultModel = { provider: 'deepseek-official', model: 'deepseek-flash' };
  }

  return { models, defaultModel };
}

export function buildDshHeadlessPatchYaml({
  useLlmBlock = '',
  dshProv = '',
  dshModelId = '',
  effort = '',
  dshSupportsEffort = false,
} = {}) {
  // headless profile 默认禁用 credentials 插件，显式重开以便复用 ~/.dsh/.credentials.yaml 中已保存的密钥。
  const chunks = ['- id: credentials\n  disabled: false'];
  if (useLlmBlock) chunks.push(String(useLlmBlock).trimEnd());
  if (dshProv && dshModelId) {
    const effortLine = dshSupportsEffort ? `\n    reasoningEffort: ${effort === 'off' ? 'null' : effort}` : '';
    chunks.push(
      `- id: agent-default-model\n  name: "@deepseek-ai/dsh-agent-default-model"\n  config:\n    provider: ${dshProv}\n    model: ${dshModelId}${effortLine}`,
    );
    if (dshProv === 'deepseek-account') {
      chunks.push('- id: deepseek-account\n  disabled: false\n- id: authorization\n  disabled: false');
    }
  }
  return chunks.join('\n') + '\n';
}

export function resolveDshModelSelection({
  model = '',
  home = os.homedir(),
  env = process.env,
} = {}) {
  const cleanModel = String(model || '').trim();
  const llmBlock = extractDshLlmPatchBlock(home);
  const dshInfo = readDshLocalModels(home, env);
  let dshProv = '';
  let dshModelId = '';
  let dshModelObj = null;

  if (cleanModel) {
    if (cleanModel.includes('/')) {
      const slashIdx = cleanModel.indexOf('/');
      dshProv = cleanModel.slice(0, slashIdx).trim();
      dshModelId = cleanModel.slice(slashIdx + 1).trim();
      dshModelObj = dshInfo.models.find((x) => x.id === cleanModel) || null;
    } else {
      const found = dshInfo.models.find((x) => x.model === cleanModel || x.id === cleanModel);
      if (found) {
        dshProv = found.provider;
        dshModelId = found.model;
        dshModelObj = found;
      } else {
        dshProv = dshInfo.defaultModel?.provider || 'deepseek-official';
        dshModelId = cleanModel;
      }
    }
  } else if (dshInfo.defaultModel?.provider && dshInfo.defaultModel?.model) {
    dshProv = dshInfo.defaultModel.provider;
    dshModelId = dshInfo.defaultModel.model;
    dshModelObj = dshInfo.models.find((x) => x.provider === dshProv && x.model === dshModelId) || null;
  }

  const useLlmBlock = dshProv === 'deepseek-official' ? '' : llmBlock;
  const patchYaml = buildDshHeadlessPatchYaml({ useLlmBlock, dshProv, dshModelId });
  return {
    dshProv,
    dshModelId,
    dshModelObj,
    llmBlock,
    dshInfo,
    patchYaml,
  };
}

export function isDshMissingCredentialError(errStr = '') {
  return /MISSING_CREDENTIAL|missing[_ ]credential|no API key for provider route|through the credentials service/i.test(String(errStr || ''));
}

export function buildDshMissingCredentialMessage(errStr = '', chosenModel = '') {
  const rawErr = String(errStr || '');
  const envM = rawErr.match(/resolves\s+([A-Z][A-Z0-9_]{2,})/i)
    || rawErr.match(/store\s+([A-Z][A-Z0-9_]{2,})/i)
    || rawErr.match(/export\s+([A-Z][A-Z0-9_]{2,})/i)
    || rawErr.match(/\b([A-Z][A-Z0-9_]{2,})\b.*not set/i);
  const envName = envM ? envM[1] : '';
  const envHint = envName ? `（缺少环境变量或凭证 ${envName}）` : '';
  const isOfficialRoute = /provider\s+route\s+["']?deepseek-official["']?/i.test(rawErr)
    || /^deepseek-official\//i.test(String(chosenModel || '').trim())
    || (!envName && /\bdeepseek\b/i.test(rawErr) && !/^deepseek-account\//i.test(String(chosenModel || '').trim()));
  if (isOfficialRoute) {
    const keyName = envName || 'DEEPSEEK_API_KEY';
    return `\n（💡 原因：DeepSeek Harness 当前未检测到 DeepSeek 官方 API Key${envHint}。请先在 DeepSeek Harness 客户端「Models / 凭证」页面填入 ${keyName}，或配置 ${keyName} 环境变量 / ~/.dsh/profiles/headless/cordis.patch.yml；如果你仅登录了 DeepSeek 账号而没有官方 API Key，请在 CLI Bot 设置里将模型切换为 deepseek-account/... 或你已配置凭证的自定义模型）`;
  }
  const customKeyHint = envName ? `填入 ${envName}（或配置 ${envName} 环境变量）` : '填入对应 API Key';
  return `\n（💡 原因：DeepSeek Harness 当前未保存该模型所属平台的 API 凭证${envHint}。请先在 DeepSeek Harness 客户端「Models / 凭证」页面${customKeyHint}，或在 ~/.dsh/profiles/headless/cordis.patch.yml 与 CLI Bot 模型设置中切换为已配置凭据的模型）`;
}
