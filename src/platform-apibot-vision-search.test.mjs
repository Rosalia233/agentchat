import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

import { ApiBotStore } from './platform-apibot.js';
import { createApiGroupDelivery } from './platform-group-delivery.js';
import { getConfig, setRuntimeConfig } from './config.js';
import { publicSearchQueryFromTool, publicWebQuery, looksLikeNoInternetRefusal } from './agentchat-public-search.js';

const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const TINY_PNG_DATAURL = `data:image/png;base64,${TINY_PNG_B64}`;

async function readJsonBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

test('API Bot vision + web search (OpenAI & Anthropic, streaming & non-streaming, fallback & group delivery)', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apibot-vis-search-'));
  const prevCfg = getConfig();
  let handler = null;

  const mockServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/search') {
      const q = url.searchParams.get('q') || '';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<html><body><ul>
        <li class="b_algo"><h2><a href="https://nodejs.org/en/releases">Node.js Releases (${q})</a></h2><p>Current LTS release is v22.14.0 Krypton and Current is v23.x.</p></li>
        <li class="b_algo"><h2><a href="https://example.com/news">Official Release Notes</a></h2><p>Published security fixes and performance updates for ${q}.</p></li>
      </ul></body></html>`);
      return;
    }
    if (!handler) {
      res.writeHead(500);
      res.end('no handler');
      return;
    }
    const body = await readJsonBody(req);
    await handler(req, url, body, res);
  });

  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const port = mockServer.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  setRuntimeConfig({ ...prevCfg, webSearch: { ...(prevCfg.webSearch || {}), searchUrl: `${baseUrl}/search`, maxResults: 5 } });

  const store = new ApiBotStore(tmpDir);
  t.after(() => {
    setRuntimeConfig(prevCfg);
    mockServer.closeAllConnections?.();
    mockServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // Helper unit checks for relaxed query validation & no-internet detection
  assert.equal(publicSearchQueryFromTool('20261205 AgentChat 更新'), '20261205 AgentChat 更新');
  assert.equal(publicSearchQueryFromTool('CVE-2025-1234567 details'), 'CVE-2025-1234567 details');
  assert.equal(publicSearchQueryFromTool('我的 sk-abc12345 密钥'), '');
  assert.equal(publicWebQuery('联网查一下 Node.js 最新版本'), 'Node.js 最新版本');
  assert.equal(looksLikeNoInternetRefusal('抱歉，我无法联网，也没有访问互联网的能力。'), true);

  // 1. OpenAI-compatible private chat with image attachment via imageDataByUrl
  const openaiBot = store.create('u1', {
    name: 'OpenAIBot',
    apiType: 'openai',
    baseUrl: `${baseUrl}/openai/v1`,
    apiKey: 'sk-test-openai',
    model: 'gpt-4o-mini',
  });
  let seenPayloads = [];
  handler = async (_req, _url, body, res) => {
    seenPayloads.push(body);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content: '这是一张 1x1 像素红点图片。' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 8 },
    }));
  };
  const imgMap = new Map([['/media/pixel.png', TINY_PNG_DATAURL]]);
  const res1 = await store.chat('u1', openaiBot.id, '', '看看图里是什么', {
    attachments: [{ kind: 'image', url: '/media/pixel.png' }],
    imageDataByUrl: imgMap,
  });
  assert.match(res1.text, /图片/);
  const lastUser1 = seenPayloads.at(-1).messages.at(-1);
  assert.ok(Array.isArray(lastUser1.content));
  assert.ok(!seenPayloads.at(-1).messages.slice(0,-1).some(m=>String(m.content).includes('（北京时间）')));
  assert.ok(lastUser1.content.some(p=>p.type==='text' && p.text.includes('（北京时间）')));
  assert.ok(lastUser1.content.some((p) => p.type === 'image_url' && p.image_url?.url === TINY_PNG_DATAURL));

  // 2. Anthropic-compatible image conversion (base64 block)
  const claudeBot = store.create('u1', {
    name: 'ClaudeBot',
    apiType: 'anthropic',
    baseUrl: `${baseUrl}/anthropic`,
    apiKey: 'sk-ant-test',
    model: 'claude-3-7-sonnet',
  });
  seenPayloads = [];
  handler = async (_req, _url, body, res) => {
    seenPayloads.push(body);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      content: [{ type: 'text', text: 'Anthropic 模型看到了这张 PNG 图片。' }],
      usage: { input_tokens: 12, output_tokens: 9 },
    }));
  };
  const res2 = await store.chat('u1', claudeBot.id, '', 'Anthropic 看图', {
    attachments: [{ kind: 'image', url: '/media/pixel.png' }],
    imageDataByUrl: imgMap,
  });
  assert.match(res2.text, /Anthropic/);
  const antUser2 = seenPayloads.at(-1).messages.at(-1);
  assert.ok(Array.isArray(antUser2.content));
  const antImgBlock = antUser2.content.find((b) => b.type === 'image');
  assert.deepEqual(antImgBlock, {
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: TINY_PNG_B64 },
  });

  // 3. Text-only model rejecting images -> friendly Chinese QQA_IMAGE_UNSUPPORTED error
  handler = async (_req, _url, _body, res) => {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'This model does not support image_url input' } }));
  };
  await assert.rejects(
    () => store.chat('u1', openaiBot.id, '', '看下这张图', {
      attachments: [{ kind: 'image', url: '/media/pixel.png' }],
      imageDataByUrl: imgMap,
    }),
    (err) => err.code === 'QQA_IMAGE_UNSUPPORTED' && /不支持直接看图/.test(err.message),
  );

  // 4. Group delivery forwards image attachments + imageDataByUrl to apiBots.chat
  seenPayloads = [];
  handler = async (_req, _url, body, res) => {
    seenPayloads.push(body);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '群里看到图片了' }, finish_reason: 'stop' }] }));
  };
  const publishedEvents = [];
  const fakeAccounts = {
    groups: { g1: { id: 'g1', name: '测试群', agentIds: [openaiBot.id], members: ['u1'], muteAll: false, ownerId: 'u1', admins: [], categories: [] } },
    agentOwnerOf: () => 'u1',
    canAgentPost: () => true,
    agentCanSpeakIn: () => true,
    isMuted: () => false,
    agentName: () => 'OpenAIBot',
    agentAvatar: () => '',
    groupChannel: () => null,
  };
  const delivery = createApiGroupDelivery({
    apiBots: store,
    accounts: fakeAccounts,
    paceAllows: () => true,
    buildImageDataByUrl: (atts) => new Map(atts.map((a) => [a.url, TINY_PNG_DATAURL])),
    publish: (ev) => publishedEvents.push(ev),
    appendHistory: () => {},
  });
  delivery.deliver(
    { id: 'm1', groupId: 'g1', userId: 'u1', senderName: '主人', text: '@OpenAIBot 看这张群图', mentions: [openaiBot.id], attachments: [{ kind: 'image', url: '/media/group.png' }], at: Date.now() },
    fakeAccounts.groups.g1,
    {},
  );
  await delivery.drain();
  assert.equal(publishedEvents.length, 1);
  const grpMsgPayload = seenPayloads.at(-1).messages.at(-1);
  assert.ok(Array.isArray(grpMsgPayload.content) && grpMsgPayload.content.some((p) => p.image_url?.url === TINY_PNG_DATAURL));

  // 5. OpenAI streaming tool call for search_public_web -> executes search and cites sources
  seenPayloads = [];
  let openaiSearchStep = 0;
  handler = async (_req, _url, body, res) => {
    seenPayloads.push(body);
    openaiSearchStep += 1;
    if (openaiSearchStep === 1) {
      assert.ok(body.tools?.some((t) => t.function?.name === 'search_public_web'));
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_ws_1', function: { name: 'search_public_web', arguments: '{"query":"Node.js' } }] } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ' LTS"}' } }] }, finish_reason: 'tool_calls' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content: '根据搜索结果，当前 Node.js LTS 是 v22.14.0 [1]。' }, finish_reason: 'stop' }],
    }));
  };
  let deltaOut = '';
  const res5 = await store.chat('u1', openaiBot.id, '', '帮我查一下 Node.js LTS 最新版本', {
    onDelta: (d) => { deltaOut += d; },
  });
  assert.match(res5.text, /v22\.14\.0/);
  assert.match(res5.text, /来源（搜索摘要）：.*nodejs\.org/);
  assert.equal(deltaOut, res5.text);

  // 6a. Anthropic non-streaming tool_use -> search_public_web
  let antStep = 0;
  handler = async (_req, _url, body, res) => {
    antStep += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    if (antStep === 1) {
      assert.ok(body.tools?.some((t) => t.name === 'search_public_web' && t.input_schema));
      res.end(JSON.stringify({
        content: [{ type: 'tool_use', id: 'toolu_1', name: 'search_public_web', input: { query: 'Node.js LTS' } }],
        usage: { input_tokens: 20, output_tokens: 10 },
      }));
      return;
    }
    res.end(JSON.stringify({
      content: [{ type: 'text', text: 'Anthropic 联网确认：当前 LTS 为 v22.14.0 [1]。' }],
      usage: { input_tokens: 30, output_tokens: 15 },
    }));
  };
  const res6a = await store.chat('u1', claudeBot.id, '', '联网搜一下 Node.js LTS');
  assert.match(res6a.text, /Anthropic 联网确认.*v22\.14\.0/);
  assert.match(res6a.text, /nodejs\.org/);

  // 6b. Anthropic SSE streaming tool_use -> search_public_web
  let antStreamStep = 0;
  handler = async (_req, _url, body, res) => {
    antStreamStep += 1;
    if (antStreamStep === 1) {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_s1', name: 'search_public_web', input: {} } })}\n\n`);
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"query":"Node.js LTS"}' } })}\n\n`);
      res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      content: [{ type: 'text', text: '流式 Anthropic 搜索结果：v22.14.0 [1]。' }],
    }));
  };
  let antStreamDelta = '';
  const res6b = await store.chat('u1', claudeBot.id, '', '再帮我查一次 Node.js LTS', {
    onDelta: (d) => { antStreamDelta += d; },
  });
  assert.match(res6b.text, /流式 Anthropic 搜索结果.*v22\.14\.0/);
  assert.equal(antStreamDelta, res6b.text);

  // 7. Non-tool gateway (400 tools rejected) OR "我无法联网" refusal -> deterministic fallback
  let fbStep = 0;
  handler = async (_req, _url, body, res) => {
    fbStep += 1;
    if (fbStep === 1 && body.tools) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'tools parameter is not supported by this model' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (fbStep === 2) {
      res.end(JSON.stringify({ choices: [{ message: { content: '我无法联网，所以查不到。' } }] }));
      return;
    }
    res.end(JSON.stringify({ choices: [{ message: { content: '兜底检索到 Node.js 最新 LTS 是 v22.14.0 [1]。' } }] }));
  };
  const res7 = await store.chat('u1', openaiBot.id, '', '联网查一下 Node.js 最新版本');
  assert.match(res7.text, /兜底检索到.*v22\.14\.0/);
  assert.match(res7.text, /nodejs\.org/);

  // Model rejects nothing, simply ignores tools and replies "无法联网"
  let refusalStep = 0;
  handler = async (_req, _url, body, res) => {
    refusalStep += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    if (refusalStep === 1) {
      res.end(JSON.stringify({ choices: [{ message: { content: '抱歉，我目前没有联网能力。' } }] }));
      return;
    }
    res.end(JSON.stringify({ choices: [{ message: { content: '已自动降级检索：Node.js v22.14.0 [1]。' } }] }));
  };
  const res7b = await store.chat('u1', openaiBot.id, '', '联网查一下 Node.js 版本');
  assert.match(res7b.text, /已自动降级检索/);

  // 8. webSearch: false disables search_public_web & fallback
  const noSearchBot = store.create('u1', {
    name: 'OfflineBot',
    apiType: 'openai',
    baseUrl: `${baseUrl}/openai/v1`,
    apiKey: 'sk-test-offline',
    model: 'gpt-4o-mini',
    webSearch: false,
  });
  seenPayloads = [];
  handler = async (_req, _url, body, res) => {
    seenPayloads.push(body);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '当前已手动关闭联网，无法搜索。' } }] }));
  };
  const res8 = await store.chat('u1', noSearchBot.id, '', '联网查一下 Node.js 最新版本');
  assert.equal(seenPayloads.length, 1);
  assert.equal(Boolean(seenPayloads[0].tools?.some((t) => t.function?.name === 'search_public_web')), false);
  assert.match(res8.text, /关闭联网/);
});
