/**
 * 邮件发送（SMTP）。
 *
 * 没有引入 nodemailer —— 平台一直是零依赖风格，这里用 node:net / node:tls
 * 手写一个最小 SMTP 客户端，够发验证码就行。
 *
 * 配置来源（按优先级）：
 *   1. 环境变量 SMTP_HOST / SMTP_PORT / SMTP_USER / SMTP_PASS / SMTP_FROM
 *   2. 数据目录下 smtp.json：{ host, port, user, pass, from, secure }
 *
 * 不支持 STARTTLS 的 587 端口也能用（会自动升级）。
 */
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import tls from 'node:tls';

function loadConfig(dataDir) {
  const env = process.env;
  if (env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS) {
    return {
      host: env.SMTP_HOST,
      port: Number(env.SMTP_PORT) || 465,
      user: env.SMTP_USER,
      pass: env.SMTP_PASS,
      from: env.SMTP_FROM || env.SMTP_USER,
      secure: String(env.SMTP_SECURE || '1') !== '0'
    };
  }
  try {
    const file = path.join(dataDir, 'smtp.json');
    if (fs.existsSync(file)) {
      const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (cfg.host && cfg.user && cfg.pass) {
        return {
          host: cfg.host,
          port: Number(cfg.port) || 465,
          user: cfg.user,
          pass: cfg.pass,
          // from 必须是纯邮箱地址（SMTP MAIL FROM 不接受 "名字 <邮箱>"）
          from: String(cfg.from || cfg.user).replace(/^.*<([^>]+)>.*$/, '$1').trim(),
          fromName: cfg.fromName || '',
          secure: cfg.secure !== false
        };
      }
    }
  } catch { /* 配置坏了当没配 */ }
  return null;
}

/** 配置是否可用（界面用来提示"还没配邮件服务"）。 */
export function mailReady(dataDir) {
  return Boolean(loadConfig(dataDir));
}

/** 简单 SMTP 会话。 */
function smtpSession(socket) {
  let buffer = '';
  const waiters = [];

  const onData = (chunk) => {
    buffer += chunk.toString('utf8');
    // SMTP 多行响应：行以 "250-" 开头表示还有，最后一行是 "250 "。
    let idx;
    while ((idx = buffer.indexOf('\r\n')) >= 0) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const code = Number(line.slice(0, 3));
      const more = line[3] === '-';
      if (!more && code >= 100) {
        const waiter = waiters.shift();
        if (waiter) waiter.resolve({ code, line });
        return;
      }
      // 多行响应：继续累积，等最后一行（这里简化处理：整块返回）
    }
  };

  socket.on('data', onData);

  const read = () => new Promise((resolve, reject) => {
    waiters.push({ resolve, reject });
    setTimeout(() => reject(new Error('SMTP 响应超时（15 秒）')), 15000).unref?.();
  });

  const write = (line) => new Promise((resolve) => socket.write(line + '\r\n', resolve));

  const cmd = async (line, expect) => {
    await write(line);
    const res = await read();
    if (expect && res.code !== expect) {
      throw new Error(`SMTP ${line.split(' ')[0]} 失败: ${res.line}`);
    }
    return res;
  };

  return { command: cmd, read };
}

/** 发一封纯文本邮件。 */
export async function sendMail(dataDir, { to, subject, text }) {
  const cfg = loadConfig(dataDir);
  if (!cfg) throw new Error('还没有配置邮件服务（smtp.json 或 SMTP_* 环境变量）');
  if (!to) throw new Error('缺少收件人');

  const connect = () => new Promise((resolve, reject) => {
    const socket = cfg.secure
      ? tls.connect({ host: cfg.host, port: cfg.port, servername: cfg.host }, () => resolve(socket))
      : net.connect({ host: cfg.host, port: cfg.port }, () => resolve(socket));
    socket.once('error', reject);
    socket.setTimeout(12000, () => { socket.destroy(); reject(new Error('SMTP 连接超时（12 秒）')); });
  });

  const socket = await connect();
  const smtp = smtpSession(socket);

  try {
    await smtp.read();                                   // 220 问候
    await smtp.command(`EHLO agent-chat`, 250);

    // 非加密连接：尝试 STARTTLS 升级
    if (!cfg.secure) {
      try {
        await smtp.command('STARTTLS', 220);
        const upgraded = tls.connect({ socket, servername: cfg.host });
        await new Promise((r, j) => { upgraded.once('secureConnect', r); upgraded.once('error', j); });
        // 换 socket 后要重新建会话
        const smtp2 = smtpSession(upgraded);
        await smtp2.command(`EHLO agent-chat`, 250);
        await smtp2.command('AUTH LOGIN', 334);
        await smtp2.command(Buffer.from(cfg.user).toString('base64'), 334);
        await smtp2.command(Buffer.from(cfg.pass).toString('base64'), 235);
        await smtp2.command(`MAIL FROM:<${cfg.from}>`, 250);
        await smtp2.command(`RCPT TO:<${to}>`, 250);
        await smtp2.command('DATA', 354);
        await sendBody(smtp2, cfg, { to, subject, text });
        upgraded.end();
        return true;
      } catch { /* 升级失败就走明文（有些内网 SMTP 不加密） */ }
    }

    await smtp.command('AUTH LOGIN', 334);
    await smtp.command(Buffer.from(cfg.user).toString('base64'), 334);
    await smtp.command(Buffer.from(cfg.pass).toString('base64'), 235);
    await smtp.command(`MAIL FROM:<${cfg.from}>`, 250);
    await smtp.command(`RCPT TO:<${to}>`, 250);
    await smtp.command('DATA', 354);
    await sendBody(smtp, cfg, { to, subject, text });
    return true;
  } finally {
    try { socket.end(); } catch { /* 忽略 */ }
  }
}

async function sendBody(smtp, cfg, { to, subject, text }) {
  const encodedSubject = '=?UTF-8?B?' + Buffer.from(String(subject || ''), 'utf8').toString('base64') + '?=';
  const body = String(text || '').replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
  const fromHeader = cfg.fromName
    ? `=?UTF-8?B?${Buffer.from(cfg.fromName, 'utf8').toString('base64')}?= <${cfg.from}>`
    : cfg.from;
  const headers = [
    `From: ${fromHeader}`,
    `To: ${to}`,
    `Subject: ${encodedSubject}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: 8bit',
    `Date: ${new Date().toUTCString()}`
  ].join('\r\n');
  await smtp.command(headers + '\r\n\r\n' + body + '\r\n.', 250);
}
