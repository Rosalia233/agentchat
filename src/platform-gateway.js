/**
 * 本机网关心跳（2026-11-05）
 *
 * 目的：电脑开着的时候，自动把自己的公网地址登记到平台服务器，
 * 手机登录同账号就能连过来。不依赖浏览器是否开着、是否登录。
 *
 * 做法：
 *   本机服务启动时读「平台账号令牌」→ 每 2 分钟 POST /api/account/gateway
 *   令牌从哪来：<dataDir>/platform-session.json（用户在本机网页版登录一次就写入）
 *   没令牌就不登记，静默跳过。
 */
import fs from 'node:fs';
import path from 'node:path';

const CLOUD_BASE = 'https://agent-chat.top';
const HEARTBEAT_MS = 2 * 60 * 1000;   // 2 分钟
const START_DELAY_MS = 5000;

/**
 * 启动网关心跳。
 * @param {object} opts
 * @param {string} opts.dataDir  - 本机数据目录（platform）
 * @param {string} opts.publicUrl - 这台电脑的公网地址（隧道域名）
 * @param {string} opts.botToken  - 本机 Bot 服务的令牌
 * @param {function} opts.log     - 日志函数
 */
export function startGatewayHeartbeat({ dataDir, publicUrl, botToken, relay = false, log = console.log }) {
  if (!publicUrl) {
    log('[gateway] 没有公网地址，跳过心跳');
    return { stop() {} };
  }
  if (!botToken || !/^[a-f0-9]{64}$/.test(String(botToken))) {
    log('[gateway] 没有有效的 Bot 令牌，跳过心跳');
    return { stop() {} };
  }

  const sessionFile = path.join(dataDir, 'platform-session.json');
  let timer = null, retryTimer, failures = 0, active;
  function retryLater() {
    if (stopped || retryTimer || failures >= 3) return;
    retryTimer = setTimeout(beat, [5000, 15000, 30000][failures++]);
    retryTimer.unref?.();
  }
  let stopped = false;

  /** 读本机保存的平台登录令牌。 */
  function readPlatformToken() {
    try {
      const raw = fs.readFileSync(sessionFile, 'utf8');
      const data = JSON.parse(raw.replace(/^\uFEFF/,''));
      return String(data.token || '');
    } catch { return ''; }
  }

  /** 把本机所有 Bot 注册成服务器上的影子账号。 */
  async function syncBotShadows(token) {
    let bots = [];
    try {
      const raw = fs.readFileSync(path.join(dataDir, 'apibots', '..', 'accounts.json'), 'utf8');
      const acc = JSON.parse(raw.replace(/^\uFEFF/,''));
      const me = (acc.accounts || []).find((a) => String(a.id) === String(acc.ownerId || ''));
      // 从本机 accounts 里拿不到 bot 列表，改从 apibots 目录读
    } catch { /* ignore */ }

    // 直接扫 apibots 目录
    try {
      const root = path.join(dataDir, 'apibots');
      for (const name of fs.readdirSync(root)) {
        if (name.startsWith('.')) continue;
        try {
          const cfg = JSON.parse(fs.readFileSync(path.join(root, name, 'config.json'), 'utf8').replace(/^\uFEFF/,''));
          if (cfg?.id) bots.push({ id: cfg.id, name: cfg.name || 'API Bot' });
        } catch { /* skip */ }
      }
    } catch { return; }

    for (const bot of bots) {
      try {
        const r = await fetch(CLOUD_BASE + '/api/apibots/' + encodeURIComponent(bot.id) + '/native', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
          body: JSON.stringify({ botId: bot.id, name: bot.name }),
          signal: AbortSignal.timeout(15000),
        });
        if (!r.ok) {
          const t = await r.text().catch(() => '');
          log('[gateway] 影子同步失败 ' + bot.name + ' HTTP ' + r.status + ' ' + t.slice(0, 80));
        } else {
          log('[gateway] 影子已同步: ' + bot.name);
        }
      } catch (e) {
        log('[gateway] 影子同步异常 ' + bot.name + ': ' + e.message);
      }
    }
  }

  async function beat() {
    if (stopped) return;
    clearTimeout(retryTimer);
    retryTimer = null;
    const token = readPlatformToken();
    if (!token || active?.token === token) return;
    active?.controller.abort();
    const current = active = { token, controller: new AbortController() };

    try {
      const r = await fetch(CLOUD_BASE + '/api/account/gateway', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + token,
        },
        body: JSON.stringify({
          url: publicUrl,
          token: botToken,
          ...(relay ? { source: 'local-web-bridge' } : {}),
          label: '电脑',
        }),
        signal: AbortSignal.any([current.controller.signal, AbortSignal.timeout(15000)]),
      });
      await r.body?.cancel().catch(() => {});
      if (stopped || current !== active) return;
      if (!r.ok) {
        if (r.status === 408 || r.status >= 500) retryLater();
        log('[gateway] 心跳失败 HTTP ' + r.status);
        return;
      }
      failures = 0;
    } catch {
      if (current === active && !stopped) {
        retryLater();
        log('[gateway] 心跳暂时失败，等待重新连接');
      }
      return;
    } finally {
      if (current === active) active = null;
    }
    if (!stopped) await syncBotShadows(token);
  }

  timer = setInterval(() => { failures = 0; void beat(); }, HEARTBEAT_MS);
  if (!readPlatformToken()) retryTimer = setTimeout(beat, START_DELAY_MS);
  else void beat();

  log('[gateway] 心跳已启动 → ' + publicUrl);

  return {
    stop() {
      stopped = true;
      clearTimeout(retryTimer);
      active?.controller.abort();
      if (timer) clearInterval(timer);
      timer = null;
    },
    /** 手动触发一次（登录后立刻登记用）。 */
    beat,
  };
}
