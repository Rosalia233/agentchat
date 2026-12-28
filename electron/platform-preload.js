// 桌面壳与网页之间的桥。只暴露更新和自启这几个动作，
// 网页本身还是跑在本地 http 服务上，拿不到 Node 权限。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('AgentChatDesktop', {
  isDesktop: true,
  version: () => ipcRenderer.invoke('agentchat:version'),
  setWindowCompact: (compact) => ipcRenderer.invoke('agentchat:set-window-compact', Boolean(compact)),
  collabBridge: () => ipcRenderer.invoke('agentchat:collab-bridge'),
  chooseCollabWorkspace: () => ipcRenderer.invoke('agentchat:choose-collab-workspace'),
  pickPath: (options) => ipcRenderer.invoke('agentchat:pick-path', options || {}),
  checkUpdate: (options) => ipcRenderer.invoke('agentchat:check-update', options),
  installUpdate: (info) => ipcRenderer.invoke('agentchat:install-update', info),
  openDownload: (url) => ipcRenderer.invoke('agentchat:open-download', url),
  getAutostart: () => ipcRenderer.invoke('agentchat:get-autostart'),
  setAutostart: (on) => ipcRenderer.invoke('agentchat:set-autostart', on),
  getServer: () => ipcRenderer.invoke('agentchat:get-server'),
  setServer: (value) => ipcRenderer.invoke('agentchat:set-server', value),
  getDownloadDir: () => ipcRenderer.invoke('agentchat:get-download-dir'),
  setDownloadDir: (value) => ipcRenderer.invoke('agentchat:set-download-dir', value),
  chooseDownloadDir: () => ipcRenderer.invoke('agentchat:choose-download-dir'),
  setAskBeforeDownload: (enabled) => ipcRenderer.invoke('agentchat:set-ask-before-download', Boolean(enabled)),
  openDownloadDir: () => ipcRenderer.invoke('agentchat:open-download-dir'),
  showItemInFolder: (filePath) => ipcRenderer.invoke('agentchat:show-item-in-folder', filePath),
  onDownloadDone: (handler) => ipcRenderer.on('agentchat:download-done', (_event, data) => handler(data)),
  pluginRuntime: (action, payload) => ipcRenderer.invoke('agentchat:plugin-runtime', action, payload),
  onProgress: (handler) => ipcRenderer.on('agentchat:update-progress', (_event, data) => handler(data)),
  onUpdateAvailable: (handler) => ipcRenderer.on('agentchat:update-available', (_event, data) => handler(data)),
  retryLoad: () => ipcRenderer.send('agentchat:retry-load'),
  restart: () => ipcRenderer.invoke('agentchat:restart'),
  // 本机 QQ Agent：检测 + 读取人设/记忆
  qqaDetect: (options) => ipcRenderer.invoke('agentchat:qqa-detect', { extended: options?.extended === true }),
  qqaSelectDir: () => ipcRenderer.invoke('agentchat:qqa-select-dir'),
  nativeGroupsSession: token => ipcRenderer.invoke('agentchat:native-groups-session',{token}),
  qqaConnect: (input) => ipcRenderer.invoke('agentchat:qqa-connect', {dir:input?.dir,token:input?.token}),
  qqaImport: (dir) => ipcRenderer.invoke('agentchat:qqa-import', dir),
  localBotsStatus: (input) => ipcRenderer.invoke('agentchat:local-bots-status', input),
  localBotRequest: (input) => ipcRenderer.invoke('agentchat:local-bot-request', input),
  localBotStreamStart: (id) => ipcRenderer.send('agentchat:local-bot-stream-start', String(id || '')),
  localBotCancel: (id) => ipcRenderer.send('agentchat:local-bot-cancel', String(id || '')),
  onLocalBotStream: (handler) => {
    const listener = (_event, data) => handler(data);
    ipcRenderer.on('agentchat:local-bot-stream', listener);
    return () => ipcRenderer.removeListener('agentchat:local-bot-stream', listener);
  },
  attention: (on) => ipcRenderer.invoke('agentchat:attention', on),
  setBadge: (count) => ipcRenderer.invoke('agentchat:set-badge', count),
  setUiTheme: (profile) => ipcRenderer.send('agentchat:set-ui-theme', profile)
});
