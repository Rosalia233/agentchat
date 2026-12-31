import { parentPort, workerData } from 'node:worker_threads';
import { scanLocalComfyDir } from './comfy-client.js';

import { scanPartCaches } from './model-downloader.js';

if (parentPort) {
  const { comfyDir, extraModelsDir, partsOnly } = workerData;
  parentPort.postMessage({
    models: partsOnly ? null : scanLocalComfyDir(comfyDir, { extraModelsDir }),
    parts: scanPartCaches(comfyDir, extraModelsDir),
  });
}
