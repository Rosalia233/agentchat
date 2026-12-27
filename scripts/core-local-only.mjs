// Test fixtures listen on ephemeral loopback ports. Never use installed engine endpoints.
const request = globalThis.fetch;
globalThis.fetch = function localTestFetch(input, options) {
  const url = new URL(input?.url || input);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || Number(url.port || 0) < 10240 || url.port === "18088") {
    return Promise.reject(new Error('外部地址或常驻服务端口已在本地回归中禁用'));
  }
  return request(input, { ...options, redirect: 'error' });
};