#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const PKG_DIR = import.meta.dirname;
const ROOT_DIR = path.resolve(PKG_DIR, '..', '..');
const LIB_DIR = path.join(PKG_DIR, 'lib');

fs.mkdirSync(LIB_DIR, { recursive: true });

const directCopies = [
  ['src/collab/cli-bot-adapters.js', 'cli-bot-adapters.js'],
  ['src/collab/cli-bot-bridge.js', 'cli-bot-bridge.js'],
  ['electron/platform-update-delta.mjs', 'platform-update-delta.mjs'],
  ['scripts/agentchat-updater.mjs', 'agentchat-updater.mjs'],
];

for (const [srcRel, dstName] of directCopies) {
  const srcPath = path.join(ROOT_DIR, srcRel);
  const dstPath = path.join(LIB_DIR, dstName);
  fs.copyFileSync(srcPath, dstPath);
}

// Re-point relative collab imports in agentchat-cli-bridge.mjs so lib/ is self-contained when published to npm
const bridgeSrc = fs.readFileSync(path.join(ROOT_DIR, 'scripts/agentchat-cli-bridge.mjs'), 'utf8')
  .replaceAll("'../src/collab/cli-bot-adapters.js'", "'./cli-bot-adapters.js'")
  .replaceAll("'../src/collab/cli-bot-bridge.js'", "'./cli-bot-bridge.js'");
fs.writeFileSync(path.join(LIB_DIR, 'agentchat-cli-bridge.mjs'), bridgeSrc, 'utf8');

console.log(`Synced agentchat-cli/lib from ${ROOT_DIR}`);
