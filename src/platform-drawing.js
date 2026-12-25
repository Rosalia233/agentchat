/**
 * 本机画图能力（Anima / ComfyUI 等本地服务）
 *
 * 用法：让 AI 调用 draw_image 工具 → 平台真的去调画图服务 → 图存成消息附件。
 *
 * 显存管理：画图在 AI 回复之后进行，避免和 9B 模型抢显存。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DRAW_TIMEOUT_MS = 300_000;   // 画图慢，给 5 分钟
const MAX_IMAGE_BYTES = 40 * 1024 * 1024;  // 40 MB

/** 本机画图服务是否可用。 */
export function drawingSupported(bot) {
  const drawing = bot?.drawingConfig || bot?.capabilities?.drawing;
  if (!drawing) return false;
  const base = String(drawing.baseUrl || '');
  if (!base) return false;
  try {
    const u = new URL(base);
    return ['http:', 'https:'].includes(u.protocol)
      && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  } catch { return false; }
}

/** 真的调画图服务，返回 { file, mime, revisedPrompt, usage }。 */
export async function drawImage(bot, prompt, { size = '' } = {}) {
  const drawing = bot?.drawingConfig || bot?.capabilities?.drawing;
  if (!drawing) throw new Error('这个 Bot 没有配置画图服务');

  const baseUrl = String(drawing.baseUrl || '').replace(/\/+$/, '');
  const model = String(drawing.model || 'anima-turbo-lilizi');
  const apiKey = String(drawing.apiKey || '');
  const actualSize = String(size || drawing.size || '1024x1536');

  const r = await fetch(baseUrl + '/images/generations', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(apiKey ? { authorization: 'Bearer ' + apiKey } : {}),
    },
    body: JSON.stringify({
      model,
      prompt: String(prompt).slice(0, 4000),
      n: 1,
      size: actualSize,
      response_format: 'b64_json',
    }),
    signal: AbortSignal.timeout(DRAW_TIMEOUT_MS),
    redirect: 'error',
  });

  const text = await r.text();
  if (!r.ok) {
    let msg = `画图服务返回 HTTP ${r.status}`;
    try { msg += '：' + String(JSON.parse(text)?.error?.message || '').slice(0, 200); } catch { /* ignore */ }
    throw new Error(msg);
  }

  const data = JSON.parse(text);
  const item = data?.data?.[0] || {};
  if (!item.b64_json && !item.url) throw new Error('画图服务没有返回图片');

  let bytes, ext, mime;
  if (item.b64_json) {
    bytes = Buffer.from(item.b64_json, 'base64');
  } else {
    const img = await fetch(item.url, { redirect: 'error' });
    bytes = Buffer.from(await img.arrayBuffer());
  }

  if (bytes.length > MAX_IMAGE_BYTES) throw new Error('图片太大了');

  // 判断格式
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    ext = 'png'; mime = 'image/png';
  } else if (bytes[0] === 255 && bytes[1] === 216) {
    ext = 'jpg'; mime = 'image/jpeg';
  } else if (bytes.subarray(0, 4).toString('ascii') === 'RIFF') {
    ext = 'webp'; mime = 'image/webp';
  } else {
    throw new Error('画图服务返回了不支持的格式');
  }

  const file = crypto.randomUUID() + '.' + ext;
  const dir = path.join(bot.dir || bot.localProfile || '', 'media');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, file), bytes);

  return { file, mime, revisedPrompt: item.revised_prompt || '', usage: data.usage || null };
}

/** 画图工具定义（OpenAI function calling 格式）。 */
export function drawImageTool(bot) {
  if (!drawingSupported(bot)) return null;
  return {
    type: 'function',
    function: {
      name: 'draw_image',
      description: '你的画笔。想画什么就调用它。用户说"画一张/画个头像/画个插画"时用它，把画面描述写进 prompt。画完图会真的发出去。',
      parameters: {
        type: 'object',
        properties: {
          prompt: {
            type: 'string',
            description: '画图描述（中文或英文都可以）。描述要具体，比如"一个穿白色连衣裙的女孩站在海边"',
          },
          size: {
            type: 'string',
            description: '图片尺寸，默认 1024x1536（竖图）。可选 1024x1024（方图）、1024x1536（竖图）、1536x1024（横图）',
            enum: ['1024x1024', '1024x1536', '1536x1024'],
          },
        },
        required: ['prompt'],
      },
    },
  };
}
