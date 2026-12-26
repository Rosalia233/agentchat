import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function resolvePlatformPaths(appRoot, env = process.env, exists = fs.existsSync) {
  const app = path.resolve(appRoot);
  const parent = path.dirname(app);
  const packed = /(?:^|[\\/])app\.asar(?:[\\/]|$)/i.test(app);
  const profile = path.join(env.APPDATA || path.join(env.USERPROFILE || os.homedir(), 'AppData', 'Roaming'), 'Agent Chat', 'platform');
  const development = path.join(parent, 'platform');
  const data = path.resolve(env.QQA_PLATFORM_DATA_DIR || (!packed && exists(development) ? development : profile));
  const runtime = path.join(parent, 'runtime', 'node.exe');
  const node = exists(runtime) ? runtime : process.execPath;
  const helper = path.join(parent, 'scripts', 'collab-restart-helper.mjs');
  const scratch = env.AGENTCHAT_SCRATCH_DIR || (!packed && exists('D:/deepseek/_scratch') ? 'D:/deepseek/_scratch' : path.join(data, 'scratch'));
  const training = env.AGENTCHAT_TRAIN_DIR || (!packed && exists('D:/deepseek/train-sets/anima') ? 'D:/deepseek/train-sets/anima' : path.join(data, 'train-sets', 'anima'));
  const python = env.AGENTCHAT_PYTHON || [path.join(training, '.venv', 'Scripts', 'python.exe'),
    path.join(parent, 'runtime', 'python', 'python.exe'),
    ...(!packed ? ['D:/Program Files/Python311/python.exe'] : [])].find(p => exists(p)) || '';
  return { app, packed, profile, data, node, helper, scratch, training, python };
}

export const localPaths = resolvePlatformPaths(fileURLToPath(new URL('../', import.meta.url)));
