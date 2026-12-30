// Safe, isolated EJS template evaluator for SillyTavern character cards & worldbooks.
// Runs inside a locked-down node:vm context (no process/fs/require/eval/wasm, strict 60ms timeout & 64KB output cap).
import vm from 'node:vm';

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_TEMPLATE_LEN = 256 * 1024;
const MAX_OUTPUT_LEN = 64 * 1024;
const EXEC_TIMEOUT_MS = 60;

function cloneSafe(val) {
  try {
    return JSON.parse(JSON.stringify(val ?? null));
  } catch {
    return null;
  }
}

function getByPath(obj, rawPath, defaultValue = undefined) {
  if (obj == null) return defaultValue;
  const p = String(rawPath ?? '').trim();
  if (!p) return obj;
  const parts = p.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
  let cur = obj;
  for (const k of parts) {
    if (UNSAFE_KEYS.has(k) || cur == null || typeof cur !== 'object') return defaultValue;
    cur = cur[k];
  }
  return cur === undefined ? defaultValue : cur;
}

function setByPath(obj, rawPath, value) {
  if (!obj || typeof obj !== 'object') return obj;
  const parts = String(rawPath ?? '').replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
  if (!parts.length || parts.some((k) => UNSAFE_KEYS.has(k))) return obj;
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i];
    if (!cur[k] || typeof cur[k] !== 'object') cur[k] = {};
    cur = cur[k];
  }
  cur[parts[parts.length - 1]] = value;
  return obj;
}

function hasByPath(obj, rawPath) {
  return getByPath(obj, rawPath, Symbol.for('__ac_missing')) !== Symbol.for('__ac_missing');
}

function deepMerge(target, source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return target;
  if (!target || typeof target !== 'object' || Array.isArray(target)) return cloneSafe(source) || {};
  for (const [k, v] of Object.entries(source)) {
    if (UNSAFE_KEYS.has(k)) continue;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      target[k] = deepMerge(target[k] && typeof target[k] === 'object' && !Array.isArray(target[k]) ? target[k] : {}, v);
    } else {
      target[k] = cloneSafe(v);
    }
  }
  return target;
}

export function rollDiceExpr(expr) {
  const m = /^\s*(\d{0,2})d(\d{1,4})(?:\s*([+-])\s*(\d{1,4}))?\s*$/i.exec(String(expr || ''));
  if (!m) return 1;
  const count = Math.max(1, Math.min(20, Number(m[1]) || 1));
  const sides = Math.max(2, Math.min(1000, Number(m[2]) || 6));
  const mod = m[3] ? (m[3] === '-' ? -Number(m[4]) : Number(m[4])) : 0;
  let sum = 0;
  for (let i = 0; i < count; i++) sum += 1 + Math.floor(Math.random() * sides);
  return sum + mod;
}

export function expandDiceMacros(text) {
  const s = String(text || '');
  if (!s.includes('{{roll:')) return s;
  return s.replace(/\{\{roll:\s*([^}]{1,32})\}\}/gi, (_, expr) => String(rollDiceExpr(expr)));
}

function compileEjsBody(template) {
  const src = String(template || '');
  const tagRe = /<%([_=#-]?)([\s\S]*?)([_-]?)%>/g;
  const parts = ['let __out = "";\nconst __append = (v) => { if (v == null) return; const s = String(v); if (__out.length + s.length > ' + MAX_OUTPUT_LEN + ') { __out += s.slice(0, Math.max(0, ' + MAX_OUTPUT_LEN + ' - __out.length)); throw new Error("__AC_EJS_CAP__"); } __out += s; };\n'];
  let last = 0;
  let slurpNextLead = false;
  for (const m of src.matchAll(tagRe)) {
    let literal = src.slice(last, m.index);
    if (slurpNextLead) {
      literal = literal.replace(/^[ \t]*\r?\n/, '');
      slurpNextLead = false;
    }
    const openFlag = m[1];
    const code = m[2];
    const closeFlag = m[3];
    if (openFlag === '_') literal = literal.replace(/[ \t]+$/, '');
    if (literal) parts.push(`__append(${JSON.stringify(literal)});\n`);
    if (openFlag === '#') {
      // comment tag
    } else if (openFlag === '=' || openFlag === '-') {
      parts.push(`__append(${code.trim() || '""'});\n`);
    } else {
      parts.push(`${code}\n`);
    }
    slurpNextLead = closeFlag === '_' || closeFlag === '-';
    last = m.index + m[0].length;
  }
  let tail = src.slice(last);
  if (slurpNextLead) tail = tail.replace(/^[ \t]*\r?\n/, '');
  if (tail) parts.push(`__append(${JSON.stringify(tail)});\n`);
  parts.push('return __out;');
  return `(function(){\n${parts.join('')}\n})()`;
}

export function renderCardEjs(template, ctx = {}) {
  const raw = String(template ?? '');
  if (!raw) return '';
  if (!raw.includes('<%')) return expandDiceMacros(raw);
  if (raw.length > MAX_TEMPLATE_LEN) {
    return expandDiceMacros(raw.replace(/<%[\s\S]*?%>/g, '').replace(/\n{3,}/g, '\n\n').trim());
  }
  const varsSnap = cloneSafe(ctx.variables && typeof ctx.variables === 'object' ? ctx.variables : {}) || {};
  const statSnap = varsSnap.stat_data && typeof varsSnap.stat_data === 'object' ? varsSnap.stat_data : varsSnap;
  const readVar = (path, opts) => {
    const p = String(path ?? '').trim();
    const def = opts && typeof opts === 'object' && 'defaults' in opts ? opts.defaults : undefined;
    if (!p || p === 'stat_data') return cloneSafe(statSnap) ?? def ?? {};
    const trimmed = p.startsWith('stat_data.') ? p.slice('stat_data.'.length) : p;
    const hit = getByPath(statSnap, trimmed, Symbol.for('__ac_missing'));
    if (hit !== Symbol.for('__ac_missing')) return cloneSafe(hit);
    const rootHit = getByPath(varsSnap, p, Symbol.for('__ac_missing'));
    if (rootHit !== Symbol.for('__ac_missing')) return cloneSafe(rootHit);
    return def !== undefined ? cloneSafe(def) : undefined;
  };
  const lodashLite = Object.freeze({
    cloneDeep: cloneSafe,
    get: getByPath,
    set: setByPath,
    has: hasByPath,
    merge: deepMerge,
    isEmpty: (v) => v == null || (Array.isArray(v) || typeof v === 'string' ? v.length === 0 : (typeof v === 'object' ? Object.keys(v).length === 0 : false)),
    isObject: (v) => v != null && typeof v === 'object',
    isArray: Array.isArray,
    isString: (v) => typeof v === 'string',
    isNumber: (v) => typeof v === 'number' && Number.isFinite(v),
    clamp: (n, lo, hi) => Math.min(hi, Math.max(lo, Number(n) || 0)),
    uniq: (arr) => Array.isArray(arr) ? [...new Set(arr)] : [],
    flatten: (arr) => Array.isArray(arr) ? arr.flat() : [],
    pick: (obj, keys) => {
      const out = {};
      if (!obj || typeof obj !== 'object') return out;
      for (const k of (Array.isArray(keys) ? keys : [])) {
        if (!UNSAFE_KEYS.has(k) && k in obj) out[k] = obj[k];
      }
      return out;
    },
    omit: (obj, keys) => {
      const out = {};
      if (!obj || typeof obj !== 'object') return out;
      const skip = new Set(Array.isArray(keys) ? keys : []);
      for (const [k, v] of Object.entries(obj)) {
        if (!UNSAFE_KEYS.has(k) && !skip.has(k)) out[k] = v;
      }
      return out;
    },
  });
  const sandbox = {
    _: lodashLite,
    getMessageVar: readVar,
    getvar: readVar,
    getVar: readVar,
    hasvar: (p) => readVar(p, { defaults: Symbol.for('__ac_missing') }) !== Symbol.for('__ac_missing'),
    getVariables: () => ({ stat_data: cloneSafe(statSnap) }),
    user: String(ctx.userName || '你'),
    char: String(ctx.charName || '角色'),
    stat_data: cloneSafe(statSnap),
    variables: cloneSafe(varsSnap),
    lastUserMessage: String(ctx.lastUserMessage || ''),
    lastCharMessage: String(ctx.lastCharMessage || ''),
    messageCount: Number(ctx.messageCount || 0),
    roll: rollDiceExpr,
    Math,
    JSON,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Date,
    RegExp,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
  };
  try {
    const code = compileEjsBody(raw);
    const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
    const out = vm.runInContext(code, context, { timeout: EXEC_TIMEOUT_MS, filename: 'card-ejs.vm' });
    return expandDiceMacros(String(out ?? '')).replace(/\n{3,}/g, '\n\n').trim();
  } catch {
    return expandDiceMacros(raw.replace(/<%[\s\S]*?%>/g, '').replace(/\n{3,}/g, '\n\n').trim());
  }
}
