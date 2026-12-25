import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const previewPattern = /^([a-f0-9]{24})-c640\.webp$/;
const originalPattern = /^([a-f0-9]{24})\.(?:png|jpg|jpeg|webp)$/;
const sourceExtensions = ['.png', '.jpg', '.jpeg', '.webp'];
const maximumWorkers = 2;
const maximumFileSize = 30 * 1024 * 1024;
const minimumFileSize = 64 * 1024;
const workerTimeout = 3500;
const skipImage = 3;

const resize = String.raw`
import os
import sys

if sys.platform == 'linux':
    import resource
    resource.setrlimit(resource.RLIMIT_AS, (320 * 1024**2, 320 * 1024**2))
    resource.setrlimit(resource.RLIMIT_CPU, (3, 3))
    os.nice(8)

from PIL import Image, ImageOps

source, output = sys.argv[1:3]
Image.MAX_IMAGE_PIXELS = 24000000
try:
    with Image.open(source) as original:
        if original.format not in ('PNG', 'JPEG', 'WEBP'):
            sys.exit(3)
        if original.width * original.height > Image.MAX_IMAGE_PIXELS or getattr(original, 'is_animated', False):
            sys.exit(3)
        sized = ImageOps.exif_transpose(original)
        if sized.mode not in ('RGB', 'RGBA'):
            sized = sized.convert('RGBA' if 'A' in sized.getbands() or 'transparency' in sized.info else 'RGB')
        sized.thumbnail((640, 640), Image.Resampling.LANCZOS)
        profile = sized.info.get('icc_profile')
        options = {'icc_profile': profile} if profile and len(profile) <= 16384 else {}
        sized.save(output, format='WEBP', quality=80, method=2, **options)
except Image.DecompressionBombError:
    sys.exit(3)
size = os.path.getsize(output)
if size >= os.path.getsize(source) * .9 or size > 256 * 1024:
    sys.exit(3)
`;

async function fileStat(file) {
  try {
    const stat = await fs.stat(file);
    return stat.isFile() ? stat : null;
  } catch {
    return null;
  }
}

function runResize(source, destination) {
  const python = process.platform === 'win32' ? 'python' : 'python3';
  return new Promise(resolve => {
    execFile(python, ['-I', '-c', resize, source, destination], {
      timeout: workerTimeout, killSignal: 'SIGKILL', maxBuffer: 32 * 1024, windowsHide: true
    }, error => resolve(error ? error.code : 0));
  });
}

export function createChatPreviews(directory) {
  const pending = new Map();
  const skipped = new Map();
  let active = 0;

  function rememberSkipped(digest, original) {
    skipped.set(digest, original);
    if (skipped.size > 4096) skipped.delete(skipped.keys().next().value);
  }

  async function generate(digest, destination) {
    const candidates = await Promise.all(sourceExtensions.map(async extension => {
      const name = digest + extension;
      const file = path.join(directory, name);
      const stat = await fileStat(file);
      return stat && { name, file, stat };
    }));
    const source = candidates.find(Boolean);
    if (!source) return null;
    const { name: original, file, stat } = source;
    if (stat.size <= minimumFileSize || stat.size > maximumFileSize) {
      rememberSkipped(digest, original);
      return { original, permanent: true };
    }
    if (active >= maximumWorkers) return { original };
    const temporary = path.join(directory, '.chat-preview-' + crypto.randomUUID());
    active++;
    try {
      const result = await runResize(file, temporary);
      if (result === skipImage) {
        rememberSkipped(digest, original);
        return { original, permanent: true };
      }
      if (result !== 0) return { original };
      if (!await fileStat(file)) return null;
      await fs.rename(temporary, destination);
      return { stat: await fileStat(destination) };
    } catch {
      return { original };
    } finally {
      active--;
      await fs.rm(temporary, { force: true }).catch(() => {});
    }
  }

  function get(name) {
    const match = previewPattern.exec(name);
    if (!match) return null;
    const digest = match[1];
    const original = skipped.get(digest);
    if (original) return Promise.resolve({ original, permanent: true });
    if (pending.has(digest)) return pending.get(digest);
    const task = generate(digest, path.join(directory, name)).finally(() => pending.delete(digest));
    pending.set(digest, task);
    return task;
  }

  async function remove(name) {
    const match = originalPattern.exec(name);
    if (!match) return;
    const digest = match[1];
    await pending.get(digest);
    skipped.delete(digest);
    await fs.rm(path.join(directory, digest + '-c640.webp'), { force: true }).catch(() => {});
  }

  return { get, remove };
}
