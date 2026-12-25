import fs from 'node:fs';
import { open } from 'node:fs/promises';
import { setTimeout as pause } from 'node:timers/promises';

const blockSize = 1024 * 1024;

export async function downloadUpdate(url, target, onProgress, { request = fetch, connections = 6, timeout = 30000 } = {}) {
  const responseWithIdle = (headers) => {
    const controller = new AbortController();
    let timer = null;
    const arm = () => {
      if (timer) clearTimeout(timer);
      if (timeout > 0) {
        timer = setTimeout(() => {
          const err = new Error('连接超时，请重试');
          err.name = 'TimeoutError';
          controller.abort(err);
        }, timeout);
        timer.unref?.();
      }
    };
    arm();
    return {
      promise: request(url, { headers, cache: 'no-store', signal: controller.signal }),
      touch: arm,
      clear: () => { if (timer) clearTimeout(timer); timer = null; },
    };
  };
  const probeReq = responseWithIdle({ range: 'bytes=0-0' });
  const probe = await probeReq.promise.finally(() => probeReq.clear());
  const match = /^bytes 0-0\/(\d+)$/.exec(probe.headers.get('content-range') || '');
  let total = match ? Number(match[1]) : Number(probe.headers.get('content-length')) || 0;
  if (probe.status !== 200 && (probe.status !== 206 || !match || !total)) {
    await probe.body?.cancel();
    throw new Error('下载服务器返回 HTTP ' + probe.status);
  }
  let completed = 0;
  const active = new Map();
  const started = Date.now();
  let lastReport = 0;
  function report(force = false) {
    const now = Date.now();
    if (!force && now - lastReport < 180) return;
    lastReport = now;
    const received = completed + [...active.values()].reduce((a, b) => a + b, 0);
    const speed = Math.round(received / Math.max((now - started) / 1000, 0.25));
    onProgress(total ? Math.min(99, Math.floor(100 * received / total)) : 0, { received, total, speed });
  }
  report(true);
  const fd = await open(target, 'w');
  async function writeAt(chunk, position) {
    let pos = 0;
    while (pos < chunk.length) {
      const { bytesWritten } = await fd.write(chunk, pos, chunk.length - pos, position + pos);
      if (!bytesWritten) throw new Error('磁盘写入未完成');
      pos += bytesWritten;
    }
  }
  async function consume(res, start, size, id, onChunk = null) {
    let received = 0;
    for await (const chunk of res.body) {
      onChunk?.();
      if (size && received + chunk.length > size) throw new Error('下载响应超出预期长度');
      await writeAt(chunk, start + received);
      received += chunk.length;
      active.set(id, received);
      report();
    }
    if (size && received !== size) throw new Error('下载响应不完整');
    completed += received;
    active.delete(id);
  }
  try {
    if (probe.status === 206) {
      await probe.body?.cancel();
      await fd.truncate(total);
      const chunkSize = total > 8 * 1024 * 1024 ? 4 * blockSize : blockSize;
      let next = 0;
      let failed = false;
      async function worker() {
        try {
          while (!failed && next < total) {
            const start = next;
            next += chunkSize;
            const end = Math.min(total, start + chunkSize) - 1;
            for (let attempt = 1; ; attempt++) {
              const reqCtrl = responseWithIdle({ range: 'bytes=' + start + '-' + end });
              try {
                const res = await reqCtrl.promise;
                reqCtrl.touch();
                if (res.status !== 206 || res.headers.get('content-range') !== 'bytes ' + start + '-' + end + '/' + total) {
                  await res.body?.cancel();
                  throw new Error('分段响应与请求不符');
                }
                await consume(res, start, end - start + 1, start, reqCtrl.touch);
                break;
              } catch (error) {
                active.delete(start);
                if (failed || attempt >= 5) throw error;
                await pause(attempt * 400);
              } finally {
                reqCtrl.clear();
              }
            }
          }
        } catch (error) {
          failed = true;
          throw error;
        }
      }
      const count = Math.min(Math.ceil(total / chunkSize), Math.max(1, Math.min(8, Math.trunc(Number(connections)) || 6)));
      const results = await Promise.allSettled(Array.from({ length: count }, worker));
      const error = results.find((result) => result.status === 'rejected');
      if (error) throw error.reason;
    } else {
      await consume(probe, 0, total, 0);
      total ||= completed;
    }
    if (!completed || completed !== total) throw new Error('下载文件不完整');
    onProgress(100, { received: completed, total, speed: Math.round(completed / Math.max((Date.now() - started) / 1000, 0.25)) });
    return probe.url || url;
  } catch (error) {
    throw new Error('下载中断：' + (error.name === 'TimeoutError' ? '连接超时，请重试' : error.message), { cause: error });
  } finally {
    await fd.close();
    if (!completed || completed !== total) fs.rmSync(target, { force: true });
  }
}

