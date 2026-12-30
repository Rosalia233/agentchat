/**
 * Host-Controlled Comfy Studio Extension Registry (`src/comfy-studio/studio-extensions.js`).
 *
 * Security & Lifecycle Guarantees (Stage 1 Reviewed):
 * - Host owns ALL route registration, conflict detection, and security policies (`actionType`, `localOnly`,
 *   `allowWhenDisabled`). Extensions NEVER self-declare arbitrary URL prefixes or relax access controls.
 * - Fixed execution order: Core routes -> Host extension management routes -> Exact registered extension routes.
 * - Strict manifest validation (`manifestVersion: 1`, unique ID, allowlisted permissions & capabilities).
 * - Clean disable semantics: disabling an extension triggers `onDisable()`, immediately blocks new side-effecting
 *   requests (`403`), while still allowing `read_or_cancel` routes (e.g. viewing/cancelling in-flight downloads).
 * - Error isolation: extension errors are caught at the host boundary and never crash core Studio routes;
 *   separates `lifecycleState` (`ready` / `disabled` / `failed`) from transient request errors.
 */

const SAFE_EXT_ID_RE = /^[a-z0-9][a-z0-9._-]{1,48}$/;
const ALLOWED_CATEGORIES = new Set(['model-source', 'launcher', 'monitor', 'tool']);
const ALLOWED_PERMISSIONS = new Set(['read_status', 'import_lora', 'config']);
const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const RESERVED_CORE_PREFIXES = [
  '/api/collab/comfy/bootstrap',
  '/api/collab/comfy/config',
  '/api/collab/comfy/runtime',
  '/api/collab/comfy/workflows',
  '/api/collab/comfy/jobs',
  '/api/collab/comfy/loras',
  '/api/collab/comfy/downloads',
  '/api/collab/comfy/polisher',
  '/api/collab/comfy/devices',
  '/api/collab/comfy/extensions',
];
const FORWARDED_HEADERS = ['cf-connecting-ip', 'x-forwarded-for', 'x-real-ip', 'cf-ray', 'forwarded'];

function stripControl(s = '') {
  return String(s || '').replace(/[\0-\x1f\x7f]+/g, ' ').trim();
}

export function isDirectLocalRequest({ isLocal = false, req = null } = {}) {
  if (!isLocal) return false;
  const headers = req?.headers || {};
  return !FORWARDED_HEADERS.some((h) => Boolean(headers[h]));
}

function hasAmbiguousPathEncoding(rawPathname = '') {
  const s = String(rawPathname || '');
  return /%2f|%5c|\\|\/\.\.(?:\/|$)/i.test(s);
}

/**
 * Compile an exact route template like `/api/collab/comfy/profiles/:id/activate`
 * into a safe exact matcher (no arbitrary regexes or wildcards).
 */
function compileExactTemplate(template) {
  const clean = String(template || '').trim();
  if (!clean.startsWith('/api/collab/comfy/') || clean.includes('*') || clean.includes('..') || clean.includes('\\')) {
    throw new Error(`非法的扩展路由模板：${clean}`);
  }
  for (const reserved of RESERVED_CORE_PREFIXES) {
    if (clean === reserved || clean.startsWith(`${reserved}/`)) {
      throw new Error(`扩展路由与核心保留命名空间冲突：${clean}`);
    }
  }
  const segments = clean.split('/').filter(Boolean);
  const paramNames = [];
  for (const seg of segments) {
    if (seg.startsWith(':')) {
      const pname = seg.slice(1);
      if (!/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/.test(pname)) {
        throw new Error(`非法的路由参数名：${seg}`);
      }
      paramNames.push(pname);
    }
  }
  return {
    template: clean,
    segments,
    paramNames,
    match(pathname) {
      const parts = String(pathname || '').split('/').filter(Boolean);
      if (parts.length !== segments.length) return null;
      const params = {};
      for (let i = 0; i < segments.length; i += 1) {
        const expected = segments[i];
        const actual = parts[i];
        if (expected.startsWith(':')) {
          try {
            const decoded = decodeURIComponent(actual);
            if (!decoded || decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0')) {
              return null;
            }
            params[expected.slice(1)] = decoded;
          } catch {
            return null;
          }
        } else if (expected !== actual) {
          return null;
        }
      }
      return params;
    },
  };
}

export function validateExtensionManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') {
    throw new Error('扩展 manifest 必须是对象');
  }
  if (manifest.manifestVersion !== 1) {
    throw new Error(`不支持的扩展 manifestVersion：${manifest.manifestVersion}`);
  }
  const id = String(manifest.id || '').trim();
  if (!SAFE_EXT_ID_RE.test(id)) {
    throw new Error(`非法的扩展 ID：${id}`);
  }
  const name = stripControl(manifest.name || '').slice(0, 60);
  if (!name) throw new Error(`扩展 ${id} 缺少名称`);
  const version = stripControl(manifest.version || '1.0.0').slice(0, 24);
  const description = stripControl(manifest.description || '').slice(0, 240);
  const category = ALLOWED_CATEGORIES.has(manifest.category) ? manifest.category : 'tool';
  const rawPerms = Array.isArray(manifest.permissions) ? manifest.permissions : [];
  const permissions = [];
  for (const p of rawPerms) {
    const cleanP = String(p || '').trim();
    if (!ALLOWED_PERMISSIONS.has(cleanP)) {
      throw new Error(`扩展 ${id} 声明了未授权或未知权限：${cleanP}`);
    }
    if (!permissions.includes(cleanP)) permissions.push(cleanP);
  }
  const capabilities = Array.isArray(manifest.capabilities)
    ? [...new Set(manifest.capabilities.map((c) => stripControl(c).slice(0, 48)).filter(Boolean))]
    : [];

  return {
    manifestVersion: 1,
    id,
    name,
    version,
    description,
    category,
    permissions,
    capabilities,
    routePrefix: `/api/collab/comfy/ext/${id}`,
  };
}

export function createStudioExtensionHost({
  authorizeComfyAccess,
  getDisabledIds = () => [],
  setDisabledIds = async () => {},
  updateDisabledIds = null,
  redactError = (msg) => String(msg || '扩展执行失败'),
} = {}) {
  const extensions = new Map(); // id -> record
  const routes = []; // { extensionId, method, compiled, actionType, localOnly, allowWhenDisabled, handler }
  const routeKeys = new Set();

  function isExtensionDisabled(id) {
    const list = getDisabledIds?.();
    return Array.isArray(list) && list.includes(id);
  }

  function registerBuiltInExtension({ manifest, routes: routeSpecs = [], onDisable = null } = {}) {
    const valid = validateExtensionManifest(manifest);
    if (extensions.has(valid.id)) {
      throw new Error(`重复注册扩展 ID：${valid.id}`);
    }

    const compiledSpecs = [];
    for (const spec of Array.isArray(routeSpecs) ? routeSpecs : []) {
      const method = String(spec?.method || '').toUpperCase();
      if (!ALLOWED_METHODS.has(method)) {
        throw new Error(`扩展 ${valid.id} 注册了非法 HTTP 方法：${method}`);
      }
      const actionType = String(spec?.actionType || 'read_status');
      if (!ALLOWED_PERMISSIONS.has(actionType) || !valid.permissions.includes(actionType)) {
        throw new Error(`扩展 ${valid.id} 路由 ${spec?.path} 使用了未声明的权限：${actionType}`);
      }
      if (typeof spec?.handler !== 'function') {
        throw new Error(`扩展 ${valid.id} 路由 ${spec?.path} 缺少 handler`);
      }
      const compiled = compileExactTemplate(spec.path);
      const rKey = `${method} ${compiled.template}`;
      if (routeKeys.has(rKey)) {
        throw new Error(`扩展路由冲突：${rKey}`);
      }
      compiledSpecs.push({
        rKey,
        extensionId: valid.id,
        method,
        compiled,
        actionType,
        localOnly: spec.localOnly === true,
        allowWhenDisabled: spec.allowWhenDisabled === true,
        handler: spec.handler,
      });
    }

    for (const cs of compiledSpecs) {
      routeKeys.add(cs.rKey);
      routes.push(cs);
    }

    extensions.set(valid.id, {
      manifest: valid,
      onDisable: typeof onDisable === 'function' ? onDisable : null,
      lifecycleState: isExtensionDisabled(valid.id) ? 'disabled' : 'ready',
      recentErrorCount: 0,
      lastError: '',
    });
    return valid;
  }

  function listExtensions() {
    const disabledSet = new Set(Array.isArray(getDisabledIds?.()) ? getDisabledIds() : []);
    return [...extensions.values()].map((rec) => {
      const enabled = !disabledSet.has(rec.manifest.id);
      return {
        id: rec.manifest.id,
        name: rec.manifest.name,
        version: rec.manifest.version,
        description: rec.manifest.description,
        category: rec.manifest.category,
        permissions: [...rec.manifest.permissions],
        capabilities: [...rec.manifest.capabilities],
        enabled,
        lifecycleState: enabled ? (rec.lifecycleState === 'failed' ? 'failed' : 'ready') : 'disabled',
        recentErrorCount: rec.recentErrorCount,
        lastError: rec.lastError,
      };
    });
  }

  async function setExtensionEnabled(id, enabled) {
    const cleanId = String(id || '').trim();
    const rec = extensions.get(cleanId);
    if (!rec) {
      throw Object.assign(new Error('创作台扩展不存在'), { status: 404 });
    }
    const nextEnabled = Boolean(enabled);
    // 1. Atomically persist disabled state FIRST (inside host lock when updateDisabledIds is provided)
    //    so concurrent toggles never lose updates AND new requests are blocked immediately before onDisable runs!
    const applyMutation = (existingList) => {
      const cur = new Set(Array.isArray(existingList) ? existingList.filter((x) => extensions.has(x)) : []);
      if (nextEnabled) cur.delete(cleanId);
      else cur.add(cleanId);
      return [...cur];
    };
    if (typeof updateDisabledIds === 'function') {
      await updateDisabledIds(applyMutation);
    } else {
      await setDisabledIds(applyMutation(getDisabledIds?.()));
    }

    if (nextEnabled) {
      rec.lifecycleState = 'ready';
    } else {
      rec.lifecycleState = 'disabled';
      if (rec.onDisable) {
        try {
          await rec.onDisable({ reason: 'user_disabled' });
        } catch (err) {
          rec.recentErrorCount += 1;
          rec.lastError = stripControl(err?.message || '停用钩子执行失败').slice(0, 160);
        }
      }
    }
    return listExtensions();
  }

  async function handleRoute({ req, res, url, route, ownerId, isLocal, json, body } = {}) {
    if (hasAmbiguousPathEncoding(url?.pathname || route)) {
      return false;
    }

    // 1. Host extension management routes
    if (route === '/api/collab/comfy/extensions' && req.method === 'GET') {
      const auth = authorizeComfyAccess({ isLocal, actionType: 'read_status', source: 'http' });
      if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
      json(res, 200, { ok: true, extensions: listExtensions() });
      return true;
    }

    const extToggleMatch = route.match(/^\/api\/collab\/comfy\/extensions\/([^/]+)$/);
    if (extToggleMatch && req.method === 'PUT') {
      const auth = authorizeComfyAccess({ isLocal, actionType: 'config', source: 'http' });
      if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
      if (!isDirectLocalRequest({ isLocal, req })) {
        json(res, 403, { ok: false, error: '扩展启停仅限本机操作' });
        return true;
      }
      const extId = decodeURIComponent(extToggleMatch[1]);
      const input = await body(req, 16 * 1024);
      if (typeof input?.enabled !== 'boolean') {
        json(res, 400, { ok: false, error: '缺少有效的 enabled 布尔参数' });
        return true;
      }
      const list = await setExtensionEnabled(extId, input.enabled);
      json(res, 200, { ok: true, extensions: list });
      return true;
    }

    // 2. Dispatch exact host-registered extension routes
    const method = String(req?.method || '').toUpperCase();
    for (const r of routes) {
      if (r.method !== method) continue;
      const params = r.compiled.match(route);
      if (!params) continue;

      const rec = extensions.get(r.extensionId);
      const auth = authorizeComfyAccess({ isLocal, actionType: r.actionType, source: 'http' });
      if (!auth.ok) {
        json(res, auth.status, { ok: false, error: auth.error });
        return true;
      }
      if (r.localOnly && !isDirectLocalRequest({ isLocal, req })) {
        json(res, 403, { ok: false, error: `${rec?.manifest?.name || r.extensionId} 的此操作仅限本机执行` });
        return true;
      }
      const disabled = isExtensionDisabled(r.extensionId);
      if (disabled && !r.allowWhenDisabled) {
        json(res, 403, { ok: false, error: `扩展「${rec?.manifest?.name || r.extensionId}」已禁用，请在设置 → 创作台扩展模块中重新启用` });
        return true;
      }

      try {
        await r.handler({
          req,
          res,
          params,
          url,
          ownerId,
          isLocal,
          json: (code, payload) => json(res, code, payload),
          readBody: (limitBytes = 64 * 1024) => body(req, limitBytes),
        });
      } catch (err) {
        if (rec) {
          rec.recentErrorCount += 1;
          rec.lastError = stripControl(redactError(err?.message || String(err), isLocal)).slice(0, 160);
        }
        const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
        const msg = redactError(err?.message || '扩展处理失败', isLocal);
        if (!res.headersSent) json(res, status, { ok: false, error: msg });
        else if (!res.writableEnded) res.end();
      }
      return true;
    }

    return false;
  }

  return {
    registerBuiltInExtension,
    listExtensions,
    setExtensionEnabled,
    handleRoute,
  };
}

/**
 * Lightweight headless mock host helper for millisecond unit testing of Studio extensions.
 */
export function createMockExtensionContext({ isLocal = true, ownerId = 'test_owner', disabledIds = [] } = {}) {
  let disabled = [...disabledIds];
  const host = createStudioExtensionHost({
    authorizeComfyAccess: ({ isLocal: loc, actionType }) => {
      if (!loc && actionType !== 'read_status') return { ok: false, status: 403, error: '仅限本机' };
      return { ok: true };
    },
    getDisabledIds: () => disabled,
    setDisabledIds: async (next) => { disabled = [...next]; },
    redactError: (msg) => String(msg || ''),
  });

  async function invoke(method, rawPath, { bodyData = {}, headers = {}, local = isLocal } = {}) {
    let status = 404;
    let payload = null;
    const u = new URL(rawPath, 'http://127.0.0.1');
    const handled = await host.handleRoute({
      req: { method, headers },
      res: {},
      url: u,
      route: u.pathname,
      ownerId,
      isLocal: local,
      json: (_res, code, data) => { status = code; payload = data; },
      body: async () => bodyData,
    });
    return { handled, status, payload };
  }

  return { host, invoke, getDisabled: () => [...disabled] };
}
