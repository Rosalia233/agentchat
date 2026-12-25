# Codex 房间接入

仅在可信本机协作服务上由房主用原登录会话 POST `/api/collab/rooms/{roomId}/external-grant`，JSON 传 `{}` 默认只读。需要派工时另签 `{"dispatch":true,"ttlMs":600000}`。默认一小时，最长一天。只向客户端安全传递返回的一次性显示的房间凭据，禁止共享管理员凭据。

外部请求使用 Bearer 认证。以下路径相对 `/api/collab/external/{roomId}/`。

- GET `status` 查看本授权运行摘要。只读权限为 `external:room:read`。
- POST `dispatch` 另需 `external:task:dispatch`，JSON 传 `{"instruction":"检查构建","targetAgentId":"w1","requestId":"job-1"}`，替换为实际成员 ID。202 返回 runId，重试沿用原 requestId，重复返回 200。不要传权限或配置。轮询 status 的 runs。
- 房主向原签发地址 POST `{"revoke":"授权ID"}`。撤销阻止后续访问，已启动任务需另行停止。
- 400 检查字段，401 检查凭据、过期或撤销，403 检查房间与权限，429 等一分钟再试（每授权每分钟 60 次）。授权、幂等记录和审计均在进程内，重启须重新授权，重试前核实任务。审计不记录明文凭据。

运行 `node scripts/verify-codex-room-api.mjs` 在临时目录与随机回环端口验证，测试房间使用本地 CLI 样例，不需要真实账号。

## 外部 Codex 客户端

在项目根目录运行。由密钥管理器向当前进程注入 `CODEX_ROOM_TOKEN`，只使用房主签发的房间凭据。不要把凭据写入参数、脚本、任务内容或日志。远程连接须用可信 HTTPS 服务根地址，明文 HTTP 仅允许回环地址，客户端拒绝重定向。

```powershell
$node = 'D:\AgentChat-LocalBots\runtime\node.exe'
$env:CODEX_ROOM_URL = 'http://127.0.0.1:3323'
$env:CODEX_ROOM_ID = 'room_example' # 换成获授权房间
& $node scripts/codex-room-client.mjs --help
& $node scripts/codex-room-client.mjs status

# 以下命令需切换到带派工权限的房间凭据，并替换成员 ID
$job = & $node scripts/codex-room-client.mjs dispatch --target w1 --request job-1 --instruction '检查构建' | ConvertFrom-Json
if ($job.runId) {
  & $node scripts/codex-room-client.mjs status --run $job.runId
}
```

`status` 返回房间运行标记、任务 ID 和状态。`--run` 从当前授权的 `runs` 中筛选指定记录，仅返回运行 ID 和状态，不提供任务正文或 CLI 日志。使用派工时的同一授权再查，直到状态变为 `done`、`failed` 或 `stopped`。新任务必须换请求 ID。客户端失败时退出码为 1，超时后用原请求 ID 重试。模块内 `handleExternalRequest` 的路径仅供适配器使用，线上接入按本文的协作路由调用。
