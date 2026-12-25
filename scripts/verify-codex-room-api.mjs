import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

// Run the fetch client against a disposable instance of the production routes.
const files = ['platform-collab-external','platform-collab-external-http','platform-local-auth-security']
  .map(name => fileURLToPath(new URL('../src/'+name+'.test.mjs', import.meta.url)));
process.exitCode = spawnSync(process.execPath, ['--test', ...files], {stdio:'inherit'}).status ?? 1;
