const VECTOR_LIMIT = 8192;
const MAX_INDEX_BYTES = 32 * 1024 * 1024;
const RRF_K = 60;

export function localEndpoint(raw) {
  const u = new URL(raw);
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.hash || u.search ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) throw new Error('仅允许本机模型地址');
  if (u.hostname === 'localhost') u.hostname = '127.0.0.1';
  return u;
}

export function embeddingConfig(input) {
  if (!input || input.enabled === false) return null;
  const u = localEndpoint(String(input.endpoint || input.url || ''));
  const provider = input.provider || (u.pathname === '/embedding' ? 'llama' : 'ollama');
  if (!['ollama','llama','llama-server'].includes(provider)) throw new Error('向量模型类型无效');
  const route = provider === 'ollama' ? '/api/embeddings' : '/embedding';
  if (u.pathname !== '/' && u.pathname !== route) throw new Error('向量接口路径无效');
  u.pathname = route;
  const model = String(input.model || '').trim().slice(0, 128);
  if (provider === 'ollama' && !model) throw new Error('请填写 Ollama 向量模型名');
  return { provider, endpoint:u.href, model };
}

async function readJson(response) {
  if (!response.ok) throw new Error('offline');
  if (!response.body?.getReader) return response.json();
  const reader = response.body.getReader();
  const parts = [];
  let size = 0;
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 512 * 1024) throw new Error('oversize');
      parts.push(value);
    }
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  } finally { await reader.cancel().catch(()=>{}); }
}

async function embed(config, text, fetchImpl, signal) {
  const { endpoint, provider, model } = embeddingConfig(config);
  const timeout = AbortSignal.timeout(4500);
  const res = await fetchImpl(endpoint, {
    method: 'POST', headers: { 'Content-Type':'application/json' }, redirect: 'error',
    signal: signal ? AbortSignal.any([timeout,signal]) : timeout,
    body: JSON.stringify(provider === 'ollama' ? { model, prompt: text } : { content: text }),
  });
  const json = await readJson(res);
  let vec = json?.embedding ?? json?.[0]?.embedding ?? json?.data?.[0]?.embedding;
  if (Array.isArray(vec?.[0])) vec = vec[0];
  if (!Array.isArray(vec) || !vec.length || vec.length > VECTOR_LIMIT || !vec.every(Number.isFinite)) throw new Error('invalid');
  const norm = Math.hypot(...vec);
  if (!norm || !Number.isFinite(norm)) throw new Error('invalid');
  return Float32Array.from(vec, x => x/norm);
}

export async function buildVectors(docs, config, fetchImpl, progress, signal) {
  if (!config || !docs.length) return null;
  try {
    const deadline = AbortSignal.timeout(120000);
    const stop = signal ? AbortSignal.any([deadline,signal]) : deadline;
    let dim = 0;
    const rows = [];
    for (const doc of docs) {
      stop.throwIfAborted();
      const vec = await embed(config, (doc.heading + '\n' + doc.text).trim(),fetchImpl,stop);
      dim ||= vec.length;
      if (dim !== vec.length || docs.length * dim * 4 > MAX_INDEX_BYTES) return null;
      rows.push(Buffer.from(vec.buffer).toString('base64'));
      progress(rows.length, docs.length);
    }
    return { config, dim, rows };
  } catch { signal?.throwIfAborted(); return null; }
}

export async function rankVectors(index, config, query, fetchImpl, signal) {
  const vectors = index?.vectors;
  if (!config || !vectors || JSON.stringify(vectors.config) !== JSON.stringify(config)) return null;
  try {
    const q = await embed(config, query.slice(0,4096), fetchImpl, signal);
    if (q.length !== vectors.dim || vectors.rows.length !== index.docs.length) return null;
    const ranked = [];
    for (let i=0; i<vectors.rows.length; i++) {
      const buf = Buffer.from(vectors.rows[i], 'base64');
      if (buf.length !== q.length * 4) return null;
      let cosine = 0;
      for (let j=0;j<q.length;j++) cosine += q[j] * buf.readFloatLE(j*4);
      if (cosine >= 0.55) ranked.push({ doc:index.docs[i], score:cosine });
    }
    return ranked.sort((a,b)=>b.score-a.score);
  } catch { signal?.throwIfAborted(); return null; }
}

// Combine ordinal ranks instead of comparing cosine directly to BM25 scores.
export function fuseRanks(lexical, semantic, limit) {
  const hits = new Map();
  for (const list of [lexical, semantic]) {
    list.sort((a,b)=>b.score-a.score).slice(0,limit * 4).forEach(({kb,doc},i)=>{
      const item = hits.get(doc) || {kb, doc, score:0};
      item.score += 1 / (RRF_K + i + 1);
      hits.set(doc,item);
    });
  }
  return [...hits.values()].sort((a,b)=>b.score-a.score).slice(0,limit);
}
