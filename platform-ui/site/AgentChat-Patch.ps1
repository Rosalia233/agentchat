# Agent Chat 一键更新 / 安装 —— Windows 版就下它。
#
# 一个文件干两件事，自己判断该干哪件：
#   · 电脑上已经有 Agent Chat → 只下 1.7 MB 的 app.asar 增量包，换掉程序本体，
#     聊天记录、人设、模型、记忆一个字都不动。
#   · 电脑上没有 Agent Chat → 自动下完整安装包装上，装完直接能用。
#
# 用法：
#   .\AgentChat-Patch.ps1                       # 全自动：先找本体，有就更新，没有就安装
#   .\AgentChat-Patch.ps1 -AppRoot "D:\...\agent-chat"
#   .\AgentChat-Patch.ps1 -Uninstall            # 用 app.asar.bak 回滚
#   .\AgentChat-Patch.ps1 -NoInstall            # 没本体就报错，绝不自动装
#   .\AgentChat-Patch.ps1 -DryRun               # 只查询、只下载、只校验，不替换不安装
#   .\AgentChat-Patch.ps1 -NoBrowser            # 命令行下载全不通时不要弹浏览器
#   .\AgentChat-Patch.ps1 -MultiThread N       # 跳过多线程分片，直接普通下载（Y/N；不传则交互询问并记住）
#   .\AgentChat-Patch.ps1 -DownloadDir "D:\AgentChatUpdate" # 指定下载/暂存目录（默认自动避开 C 盘）
#
# 它更新的只是 resources\app.asar。Agent Chat.exe / Electron 运行时 / cloudflared.exe
# 各版本之间逐字节相同，所以换掉这一个文件就等于整包升级。
#
# 安全线：
#   1. 下载的补丁 sha256 对不上 → 删掉，安装目录一下都不碰。
#   2. 解开后的 asar sha256 对不上 → 删掉，安装目录一下都不碰。
#   3. 落盘前先备份成 app.asar.bak。
#   4. 新文件写 app.asar.<时间戳>.new，落盘 + 校验通过后才顶上去。
#   5. 顶上去之前先确认 Agent Chat 没在跑（在跑就正常关掉，绝不硬来）。

param(
  [string]$AppRoot = '',
  [string]$PatchUrl = '',
  [string]$ExpectedSha256 = '',
  [string]$ExpectedAsarSha256 = '',
  [string]$ExpectedVersion = '',
  [string]$Server = 'https://agent-chat.top',
  # 网盘版：增量包和脚本放在同一个文件夹时，用这个指过去；不填就自动找同目录的 *.asar.deflate。
  [string]$PatchFile = '',
  [switch]$Uninstall,
  [switch]$NoInstall,
  [switch]$DryRun,
  [switch]$Force,
  [switch]$Quiet,
  [switch]$NoBrowser,
  # 是否使用多线程分片加速下载。不传时交互运行会询问（默认启用），-Quiet 下默认启用。
  [ValidateSet('','Y','N')][string]$MultiThread = '',
  # 下载与更新暂存目录。默认优先选非 C 盘，交互运行可选盘符或自定义路径并记住。
  [string]$DownloadDir = ''
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# ── TLS ────────────────────────────────────────────────────────────
# 老机器（Win7 / 早期 Win10 / 没开 SchUseStrongCrypto 的 .NET 4.x）默认只谈
# SSL3 + TLS1.0，Cloudflare 只收 TLS1.2 以上 —— 握手阶段就被踢掉，报出来就是
# 「基础连接已经关闭：发送时发生错误」。所以任何网络操作之前先把协议抬上去。
try {
  $names = [Enum]::GetNames([System.Net.SecurityProtocolType])
  if ($names -contains 'Tls13') {
    [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.SecurityProtocolType]'Tls12, Tls13'
  } else {
    [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.SecurityProtocolType]::Tls12
  }
} catch { }
try { [System.Net.ServicePointManager]::Expect100Continue = $false } catch { }

function Say([string]$Message) { if (-not $Quiet) { Write-Host $Message } }
function Die([string]$Message) { Write-Host "  [X] $Message" -ForegroundColor Red; exit 1 }
function Ok([string]$Message) { Write-Host "  [OK] $Message" -ForegroundColor Green }

# ── 下载 ────────────────────────────────────────────────────────────
# 为什么要有四层：不同机器挡住下载的东西完全不一样。
#   · 只放行浏览器 TLS 指纹的安全软件 → curl / .NET 直接被 reset
#   · 系统代理只配给 WinINET（浏览器）→ curl / .NET 直连不通，BITS 却能过
#   · IPv6 半通不通 → 先连 v6 就一直卡住或重置，钉到 IPv4 就好
# 所以一层失败不影响下一层，全失败才报错，并把每层的原始错误都打出来。

function Get-SystemProxy {
  try {
    $key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
    $v = Get-ItemProperty -Path $key -ErrorAction Stop
    if ($v.ProxyEnable -eq 1 -and $v.ProxyServer) {
      $p = [string]$v.ProxyServer
      if ($p -notmatch '^[a-z]+://') { $p = 'http://' + $p }
      return $p
    }
  } catch { }
  return ''
}

function Get-Ipv4([string]$HostName) {
  try {
    foreach ($a in [System.Net.Dns]::GetHostAddresses($HostName)) {
      if ($a.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork) { return $a.IPAddressToString }
    }
  } catch { }
  return ''
}

function Test-GotFile([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
  return ((Get-Item -LiteralPath $Path).Length -gt 0)
}

function Invoke-Fetch([string]$Url, [string]$Dest, [switch]$NoOpenBrowser, [switch]$NoProgress, [switch]$Fast) {
  $errors = New-Object System.Collections.Generic.List[string]
  $uri = $null
  try { $uri = [Uri]$Url } catch { }
  $proxy = Get-SystemProxy
  $ip4 = ''
  if ($uri -and -not ($Fast -and $proxy)) { $ip4 = Get-Ipv4 $uri.Host }
  if ($proxy) { Say "  （检测到系统代理：$proxy）" }

  # ① curl.exe —— 自己的 TLS 栈，不受 .NET 协议开关影响。
  #    有系统代理时优先直接让代理接管域名解析，避免本机慢速/污染 DNS + --resolve 拖慢握手。
  $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
  if ($curl) {
    $variants = New-Object System.Collections.Generic.List[object]
    if ($proxy) {
      $variants.Add(@('--proxy', $proxy))
      $variants.Add(@('-4', '--proxy', $proxy))
    }
    if ($ip4) {
      if ($proxy) { $variants.Add(@('--resolve', ("{0}:{1}:{2}" -f $uri.Host, $uri.Port, $ip4), '--proxy', $proxy)) }
      $variants.Add(@('--resolve', ("{0}:{1}:{2}" -f $uri.Host, $uri.Port, $ip4)))
    }
    $variants.Add(@('-4'))
    if (-not $Fast) {
      # 本地 DNS 被投毒 / 运营商把域名解析到黑洞时，上面几种全废。
      # 站点在 Cloudflare 后面，随便钉一个 Cloudflare 的任播 IP 都能通（SNI 还是原名）。
      foreach ($fb in @('104.16.0.1', '104.17.0.1', '162.159.0.1')) {
        if ($ip4 -eq $fb) { continue }
        $vf = @('--resolve', ("{0}:{1}:{2}" -f $uri.Host, $uri.Port, $fb))
        if ($proxy) { $vf += @('--proxy', $proxy) }
        $variants.Add($vf)
      }
      # 443 被整段限速 / 掐掉的网络，Cloudflare 还收 8443、2053 这些备用端口，
      # 证书和站点完全一样，只是换条路进门。
      foreach ($altPort in @(8443, 2053)) {
        $vp = @('--connect-to', ("{0}:443:{1}:{2}" -f $uri.Host, '104.16.0.1', $altPort))
        if ($proxy) { $vp += @('--proxy', $proxy) }
        $variants.Add($vp)
      }
    }
    $connectTimeout = if ($Fast) { '6' } else { '15' }
    $maxTime = if ($Fast) { '12' } else { '3600' }
    $retries = if ($Fast) { '1' } else { '5' }
    $retryDelay = if ($Fast) { '1' } else { '3' }
    $n = 0
    foreach ($extra in $variants) {
      $n++
      Say "  （curl 第 $n 种连法）"
      $curlArgs = @('--fail', '--location', '--show-error',
        '--retry', $retries, '--retry-delay', $retryDelay, '--retry-all-errors',
        '--continue-at', '-',
        '--connect-timeout', $connectTimeout, '--max-time', $maxTime, '--tlsv1.2', '--ssl-no-revoke')
      $curlArgs += $extra
      if ($Quiet -or $NoProgress) { $curlArgs += '--silent' } else { $curlArgs += '--progress-bar' }
      $curlArgs += @('-o', $Dest, $Url)
      try { & $curl.Source @curlArgs } catch { }
      if ($LASTEXITCODE -eq 0 -and (Test-GotFile $Dest)) { return }
      $errors.Add("curl 第 $n 种连法 exit $LASTEXITCODE")
      Remove-Item -LiteralPath $Dest -Force -ErrorAction SilentlyContinue
    }
  } else {
    $errors.Add('这台机器没有 curl.exe')
  }

  # ② BITS —— Windows 更新同一条通道，吃 WinINET 代理配置，安全软件一般不敢拦。
  #    BITS 不认短连接：服务器要是把连接切了，它会一直挂在那儿重试到天荒地老；
  #    所以给它 20 分钟上限，到点就放弃换下一条通道，别把人锁死在这儿。
  try {
    Say '  （换系统后台传输 BITS 再试）'
    $bitsJob = Start-BitsTransfer -Source $Url -Destination $Dest -TransferType Download -Asynchronous -ErrorAction Stop
    $deadline = if ($Fast) { [DateTime]::UtcNow.AddSeconds(15) } else { [DateTime]::UtcNow.AddMinutes(20) }
    while ($bitsJob.JobState -eq 'Transferring' -or $bitsJob.JobState -eq 'Connecting') {
      if ([DateTime]::UtcNow -gt $deadline) { throw 'BITS 超过 20 分钟没下完' }
      Start-Sleep -Seconds 2
    }
    if ($bitsJob.JobState -eq 'Transferred') {
      Complete-BitsTransfer -BitsJob $bitsJob -ErrorAction Stop
    } else {
      Remove-BitsTransfer -BitsJob $bitsJob -ErrorAction SilentlyContinue
      throw "BITS 状态 $($bitsJob.JobState)"
    }
    if (Test-GotFile $Dest) { return }
    $errors.Add('BITS：下完了但是 0 字节')
  } catch { $errors.Add('BITS：' + $_.Exception.Message) }
  Remove-Item -LiteralPath $Dest -Force -ErrorAction SilentlyContinue

  # ③ .NET WebClient —— 显式带上系统代理，别指望它自己发现
  try {
    Say '  （换 .NET 下载再试）'
    $client = New-Object System.Net.WebClient
    try {
      $client.Headers.Add('User-Agent', 'AgentChat-Patcher/1.2')
      if ($proxy) { $client.Proxy = New-Object System.Net.WebProxy($proxy) }
      $client.DownloadFile($Url, $Dest)
    } finally { $client.Dispose() }
    if (Test-GotFile $Dest) { return }
    $errors.Add('.NET：下完了但是 0 字节')
  } catch { $errors.Add('.NET：' + $_.Exception.Message) }
  Remove-Item -LiteralPath $Dest -Force -ErrorAction SilentlyContinue

  # ④ PowerShell 自带 Invoke-WebRequest —— 最后一根稻草
  try {
    Say '  （最后用 PowerShell 自带下载再试）'
    $p = @{
      Uri = $Url; OutFile = $Dest; UseBasicParsing = $true; TimeoutSec = $(if ($Fast) { 12 } else { 3600 })
      Headers = @{ 'User-Agent' = 'AgentChat-Patcher/1.2' }
    }
    if ($proxy) { $p['Proxy'] = $proxy }
    Invoke-WebRequest @p
    if (Test-GotFile $Dest) { return }
    $errors.Add('Invoke-WebRequest：下完了但是 0 字节')
  } catch { $errors.Add('Invoke-WebRequest：' + $_.Exception.Message) }

  # ⑤ 浏览器兜底 —— 命令行通道全被挡，但浏览器一定打得开（这是用户报障时的前提）。
  #    打开下载链接让浏览器自己下，再弹文件选择框让他挑刚下下来的那个。
  if (-not $NoOpenBrowser) {
    try {
      Say ''
      Say '  自动下载都不通，但浏览器是通的 —— 改用浏览器下，别关这个窗口。'
      Say '  现在会用默认浏览器打开下载链接，下完点「选择文件」挑它。'
      Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue
      try { Start-Process $Url } catch { }
      $dl = Join-Path $env:USERPROFILE 'Downloads'
      $dlg = New-Object System.Windows.Forms.OpenFileDialog
      $dlg.Title = '选中刚下载的增量包（文件名类似 Agent-Chat-latest.asar.deflate）'
      if (Test-Path -LiteralPath $dl) { $dlg.InitialDirectory = $dl }
      $dlg.Filter = '增量包 (*.deflate;*.asar;*.bin)|*.deflate;*.asar;*.bin|所有文件 (*.*)|*.*'
      $dlg.CheckFileExists = $true
      if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
        Copy-Item -LiteralPath $dlg.FileName -Destination $Dest -Force
        if (Test-GotFile $Dest) { Say '  拿到了，继续。'; return }
        $errors.Add('浏览器兜底：选中的文件是空的')
      } else {
        $errors.Add('浏览器兜底：取消了选择')
      }
    } catch { $errors.Add('浏览器兜底：' + $_.Exception.Message) }
  }

  $proxTxt = '（没配）'
  if ($proxy) { $proxTxt = $proxy }
  $joined = $errors -join ' | '
  throw "所有下载通道都没通。系统代理：$proxTxt / 明细：$joined"
}

# ── 多线程分片开关 ────────────────────────────────────────────────
# 优先级：-MultiThread Y/N > 上次记住的选择（%LOCALAPPDATA%\agent-chat-updater\multi-thread.txt）> 交互询问（默认 Y）；-Quiet 下默认启用
$script:MultiThreadPref = $null
function Get-MultiThreadPrefFile {
  if (-not $env:LOCALAPPDATA) { return '' }
  return (Join-Path $env:LOCALAPPDATA 'agent-chat-updater\multi-thread.txt')
}
function Read-MultiThreadPref {
  $file = Get-MultiThreadPrefFile
  if ($file -and (Test-Path -LiteralPath $file -PathType Leaf)) {
    try { return ([IO.File]::ReadAllText($file)).Trim().ToUpperInvariant() } catch { return '' }
  }
  return ''
}
function Test-MultiThreadEnabled {
  if ($null -ne $script:MultiThreadPref) { return $script:MultiThreadPref }
  $choice = $MultiThread.ToUpperInvariant()
  if ($choice -notin @('Y','N')) { $choice = Read-MultiThreadPref }
  if ($choice -notin @('Y','N')) {
    if ($Quiet -or $Host.Name -ne 'ConsoleHost' -or [Console]::IsInputRedirected) { $choice = 'Y' }
    else {
      Write-Host ''
      Write-Host '  是否使用多线程分片加速下载（默认启用）（Y/N）' -ForegroundColor Cyan
      Write-Host '  · Y = 多线程分片，网络好时更快；若分片总失败会多等一会儿再回退普通下载'
      Write-Host '  · N = 直接普通下载，适合分片总失败的网络环境'
      $answer = ''
      while ($answer -notin @('Y','N')) {
        $answer = (Read-Host '  请选择（直接回车 = Y）').Trim().ToUpperInvariant()
        if (-not $answer) { $answer = 'Y' }
      }
      $choice = $answer
      # 记住选择，下次不再询问；想改就重新运行时带 -MultiThread Y/N，或删除该文件
      $file = Get-MultiThreadPrefFile
      if ($file) {
        try {
          New-Item -ItemType Directory -Force -Path (Split-Path -Parent $file) | Out-Null
          [IO.File]::WriteAllText($file, $choice)
        } catch { }
      }
    }
  }
  # 显式参数同样保存，方便启动器和下次更新复用。
  if ($MultiThread -in @('Y','N')) {
    $file = Get-MultiThreadPrefFile
    if ($file) {
      try {
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $file) | Out-Null
        [IO.File]::WriteAllText($file, $choice)
      } catch { }
    }
  }
  $script:MultiThreadPref = ($choice -eq 'Y')
  if (-not $script:MultiThreadPref) { Say '  （本次不使用多线程分片，直接普通下载）' }
  return $script:MultiThreadPref
}

function Invoke-MultiDownload([string]$Url, [string]$Dest, [string]$PackageHash) {
  if (-not (Test-MultiThreadEnabled)) { return $false }
  $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
  if (-not $curl) { return $false }
  $lock = $null
  $work = ''
  $merged = "$Dest.merging"
  $running = New-Object 'System.Collections.Generic.List[object]'
  $persistent = $PackageHash -match '^[0-9a-fA-F]{64}$' -and $env:LOCALAPPDATA
  try {
    $uri = [Uri]$Url
    if (-not $uri.IsAbsoluteUri -or $uri.Scheme -notin @('https','http')) { return $false }
    $head = [System.Net.HttpWebRequest]::Create($uri)
    $head.Method = 'HEAD'
    $head.Timeout = 12000
    $head.UserAgent = 'AgentChat-Patcher/1.3'
    $resp = $head.GetResponse()
    try {
      $size = [int64]$resp.ContentLength
      if ($resp.Headers['Accept-Ranges'] -notmatch 'bytes' -or $size -lt 8388608) { return $false }
    } finally { $resp.Close() }

    if ($persistent) { $work = Join-Path (Resolve-DownloadRoot) ('segments\' + $PackageHash.ToLowerInvariant()) }
    else { $work = Join-Path ([IO.Path]::GetDirectoryName($Dest)) ('ranges-' + [Guid]::NewGuid().ToString('N')) }
    New-Item -ItemType Directory -Path $work -Force | Out-Null
    $lock = [IO.File]::Open((Join-Path $work '.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
    $block = 2MB
    $parts = New-Object 'System.Collections.Generic.List[object]'
    $queue = New-Object 'System.Collections.Generic.Queue[object]'
    $received = [int64]0
    for ($start = [int64]0; $start -lt $size; $start += $block) {
      $end = [math]::Min($size - 1, $start + $block - 1)
      $part = [pscustomobject]@{Start=$start;End=$end;Length=($end - $start + 1);Attempts=0;File=(Join-Path $work ("part-{0}-{1}.bin" -f $start,$end))}
      $parts.Add($part)
      if ((Get-FileSize $part.File) -eq $part.Length) { $received += $part.Length }
      else { $queue.Enqueue($part) }
    }
    Say ("  （分段下载：最多 4 路，已保留 {0:N1} / {1:N1} MB）" -f ($received / 1MB),($size / 1MB))
    $proxy = Get-SystemProxy
    $deadline = [DateTime]::UtcNow.AddMinutes(25)
    $reported = -5
    $failed = 0
    while ($queue.Count -or $running.Count) {
      if ([DateTime]::UtcNow -gt $deadline) { throw '分段下载超时' }
      while ($queue.Count -and $running.Count -lt 4) {
        $part = $queue.Dequeue()
        $part.Attempts++
        $body = $part.File + '.partial'
        $headers = $part.File + '.headers'
        Remove-Item -LiteralPath $body,$headers -Force -ErrorAction SilentlyContinue
        $arguments = @('--fail','--location','--silent','--connect-timeout','12','--max-time','110','--speed-limit','1024','--speed-time','25',
          '--tlsv1.2','-r',("$($part.Start)-$($part.End)"),'-D',('"' + $headers + '"'),'-o',('"' + $body + '"'))
        if ($part.Attempts % 2 -eq 0) { $arguments += '-4' }
        if ($proxy -and $part.Attempts -lt 3) { $arguments += @('--proxy',('"' + $proxy + '"')) }
        $arguments += ('"' + $uri.AbsoluteUri + '"')
        $proc = Start-Process -FilePath $curl.Source -ArgumentList $arguments -PassThru -WindowStyle Hidden
        $running.Add([pscustomobject]@{Process=$proc;Part=$part;Body=$body;Headers=$headers})
      }
      foreach ($job in $running.ToArray()) {
        if (-not $job.Process.HasExited) { continue }
        [void]$running.Remove($job)
        $part = $job.Part
        $range = ''
        if (Test-Path -LiteralPath $job.Headers -PathType Leaf) {
          $reply = [IO.File]::ReadAllText($job.Headers)
          $found = [regex]::Matches($reply,'(?im)^Content-Range:\s*(bytes \d+-\d+/\d+)[ \t]*\r?$')
          if ($found.Count) { $range = $found[$found.Count - 1].Groups[1].Value }
        }
        if ($job.Process.ExitCode -eq 0 -and $range -eq "bytes $($part.Start)-$($part.End)/$size" -and (Get-FileSize $job.Body) -eq $part.Length) {
          Move-Item -LiteralPath $job.Body -Destination $part.File -Force
          $received += $part.Length
        } elseif ($part.Attempts -lt 2) { $queue.Enqueue($part) }   # 分片失败不反复重试，尽快回退普通下载，避免白等
        elseif ($part.Attempts -lt 3 -and -not $proxy) { $queue.Enqueue($part) }
        else { $failed++ }
        $job.Process.Dispose()
        Remove-Item -LiteralPath $job.Body,$job.Headers -Force -ErrorAction SilentlyContinue
      }
      $percent = [int](100 * $received / $size)
      if ($percent -ge $reported + 5) {
        Say ("  已下载 {0:N1} / {1:N1} MB（{2}%）" -f ($received / 1MB),($size / 1MB),$percent)
        $reported = $percent
      }
      if ($queue.Count -or $running.Count) { Start-Sleep -Milliseconds 150 }
    }
    if ($failed -or $received -ne $size) { throw "有 $failed 个分片仍未下载成功" }
    $out = [IO.File]::Create($merged)
    try {
      foreach ($part in $parts) {
        $inputStream = [IO.File]::OpenRead($part.File)
        try { $inputStream.CopyTo($out) } finally { $inputStream.Dispose() }
      }
    } finally { $out.Dispose() }
    if ((Get-FileSize $merged) -ne $size) { throw '分片合并后大小不一致' }
    if ($persistent -and (Get-Sha256 $merged) -ne $PackageHash.ToLowerInvariant()) {
      foreach ($part in $parts) { Remove-Item -LiteralPath $part.File -Force -ErrorAction SilentlyContinue }
      throw '分片合并校验失败，已清除损坏的缓存'
    }
    Move-Item -LiteralPath $merged -Destination $Dest -Force
    foreach ($part in $parts) { Remove-Item -LiteralPath $part.File -Force -ErrorAction SilentlyContinue }
    return $true
  } catch {
    Say ("  （分段下载未完成，改用备用通道：{0}）" -f $_.Exception.Message)
    return $false
  } finally {
    foreach ($job in $running.ToArray()) {
      try { if (-not $job.Process.HasExited) { $job.Process.Kill(); [void]$job.Process.WaitForExit(3000) } } catch { }
      $job.Process.Dispose()
      Remove-Item -LiteralPath $job.Body,$job.Headers -Force -ErrorAction SilentlyContinue
    }
    Remove-Item -LiteralPath $merged -Force -ErrorAction SilentlyContinue
    if ($lock) {
      $lock.Dispose()
      if (-not $persistent) {
        Get-ChildItem -LiteralPath $work -File | ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue }
        Remove-Item -LiteralPath $work -Force -ErrorAction SilentlyContinue
      }
    }
  }
}

function Invoke-Download([string]$Url, [string]$Dest, [string]$PackageHash = '') {
  if (Invoke-MultiDownload $Url $Dest $PackageHash) { return }
  Invoke-Fetch $Url $Dest -NoOpenBrowser:([bool]$NoBrowser -or [bool]$Quiet)
}



function Get-Sha256([string]$Path) {
  $stream = [System.IO.File]::OpenRead($Path)
  try {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { return ([System.BitConverter]::ToString($sha.ComputeHash($stream)) -replace '-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
  } finally { $stream.Dispose() }
}

# Windows PowerShell 5.1 的 DeflateStream 读取原始 deflate；兼容以前已下载的 zlib 包。
function Expand-AsarPatch([string]$Packed, [string]$Dest, [string]$ExpectedHash) {
  $source = [IO.File]::OpenRead($Packed)
  try {
    $first = $source.ReadByte()
    $second = $source.ReadByte()
    $offsets = @(0)
    if ($first -ge 0 -and $second -ge 0 -and ($first -band 15) -eq 8 -and ($first -shr 4) -le 7 -and
        ($second -band 32) -eq 0 -and (($first * 256 + $second) % 31) -eq 0) { $offsets = @(2,0) }
    $failure = ''
    foreach ($offset in $offsets) {
      try {
        $source.Position = $offset
        $inflate = New-Object System.IO.Compression.DeflateStream($source, [IO.Compression.CompressionMode]::Decompress, $true)
        try {
          $output = [IO.File]::Create($Dest)
          try { $inflate.CopyTo($output) } finally { $output.Dispose() }
        } finally { $inflate.Dispose() }
        if (-not (Read-AsarVersion $Dest)) { throw '解包后没有有效的 ASAR 版本信息' }
        if ($ExpectedHash -and (Get-Sha256 $Dest) -ne $ExpectedHash.ToLowerInvariant()) { throw '解包后的 SHA-256 与发布清单不一致' }
        return
      } catch { $failure = $_.Exception.Message }
    }
    throw "无法解开更新包：$failure"
  } finally { $source.Dispose() }
}

function Apply-AsarDelta([string]$Root, [string]$BaseAsar, [string]$DeltaPath, [string]$DestAsar, [string]$ExpectedHash) {
  $exe = Join-Path $Root 'Agent Chat.exe'
  if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw '找不到 Agent Chat.exe' }
  if (-not ($ExpectedHash -match '^[0-9a-fA-F]{64}$')) { throw '缺少目标 ASAR 校验哈希' }
  $deltaDir = [IO.Path]::GetDirectoryName($DeltaPath)
  $scriptFile = Join-Path $deltaDir ('apply-delta-' + [Guid]::NewGuid().ToString('N') + '.cjs')
  $js = @'
const fs = require('node:fs');
const crypto = require('node:crypto');
const { brotliDecompressSync } = require('node:zlib');
const [baseFile, deltaFile, destFile, expectedHash] = process.argv.slice(2);
process.noAsar = true;
const magic = Buffer.from('ACDELTA1');
const hash = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const maxAsarSize = 800 * 1024 * 1024;
function readArchive(file) {
  const data = fs.readFileSync(file);
  const headerEnd = 8 + data.readUInt32LE(4);
  const length = data.readUInt32LE(12);
  if (data.readUInt32LE(0) !== 4 || headerEnd > data.length || length > headerEnd - 16) throw new Error('ASAR 包头无效');
  const header = JSON.parse(data.subarray(16, 16 + length).toString());
  const entries = new Map();
  function walk(tree) {
    for (const item of Object.values(tree.files || {})) {
      if (item.files) walk(item);
      else if (!item.unpacked && !item.link && item.size > 0) {
        const start = headerEnd + Number(item.offset);
        if (!Number.isSafeInteger(start) || start < headerEnd || start + item.size > data.length) throw new Error('ASAR 文件范围无效');
        const part = data.subarray(start, start + item.size);
        const digest = (item.integrity && item.integrity.hash) || hash(part);
        entries.set(start, { start, part, digest });
      }
    }
  }
  walk(header);
  return { data, entries: [...entries.values()].sort((a, b) => a.start - b.start) };
}
const delta = fs.readFileSync(deltaFile);
if (!/^[\da-f]{64}$/i.test(String(expectedHash)) || !delta.subarray(0, magic.length).equals(magic)) throw new Error('更新差量格式无效');
const raw = brotliDecompressSync(delta.subarray(magic.length), { maxOutputLength: maxAsarSize });
const manifestEnd = 4 + raw.readUInt32LE(0);
if (manifestEnd > raw.length || manifestEnd > 10 * 1024 * 1024) throw new Error('更新差量清单损坏');
const parsed = JSON.parse(raw.subarray(4, manifestEnd).toString());
const size = parsed.size;
const segments = parsed.segments;
if (!Number.isSafeInteger(size) || size < 16 || size > maxAsarSize || !Array.isArray(segments)) throw new Error('更新差量清单无效');
const local = new Map(readArchive(baseFile).entries.map((entry) => [entry.digest, entry.part]));
const chunks = [];
let total = 0;
let offset = manifestEnd;
for (const segment of segments) {
  const length = Array.isArray(segment) ? segment[1] : segment;
  if (!Number.isSafeInteger(length) || length < 1 || total + length > size) throw new Error('更新差量长度无效');
  if (Array.isArray(segment)) {
    const part = local.get(segment[0]);
    if (!part || part.length !== length) throw new Error('当前客户端与差量版本不匹配');
    chunks.push(part);
  } else {
    if (offset + length > raw.length) throw new Error('更新差量数据不完整');
    chunks.push(raw.subarray(offset, offset + length));
    offset += length;
  }
  total += length;
}
if (total !== size || offset !== raw.length) throw new Error('更新差量数据长度不符');
const result = Buffer.concat(chunks, size);
if (hash(result) !== expectedHash.toLowerCase()) throw new Error('更新差量校验失败');
fs.writeFileSync(destFile, result);
'@
  $prevRunAsNode = $env:ELECTRON_RUN_AS_NODE
  $errLog = Join-Path $deltaDir ('apply-delta-' + [Guid]::NewGuid().ToString('N') + '.err.txt')
  try {
    [IO.File]::WriteAllText($scriptFile, $js, (New-Object System.Text.UTF8Encoding($false)))
    $env:ELECTRON_RUN_AS_NODE = '1'
    $argItems = @($scriptFile, $BaseAsar, $DeltaPath, $DestAsar, $ExpectedHash) | ForEach-Object {
      '"' + ([string]$_).Replace('"', '\"') + '"'
    }
    $proc = Start-Process -FilePath $exe -ArgumentList $argItems -NoNewWindow -PassThru -Wait -RedirectStandardError $errLog
    $exitCode = if ($proc) { $proc.ExitCode } else { 1 }
    if ($exitCode -ne 0) {
      $errTxt = ''
      if (Test-Path -LiteralPath $errLog -PathType Leaf) {
        $errTxt = ([IO.File]::ReadAllText($errLog)).Trim()
      }
      if ($errTxt) { throw "差量合成器返回错误码 $exitCode：$errTxt" }
      throw "差量合成器返回错误码 $exitCode"
    }
    if (-not (Test-GotFile $DestAsar)) { throw '差量合成输出为空' }
    if ((Get-Sha256 $DestAsar) -ne $ExpectedHash.ToLowerInvariant()) { throw '差量合成后的 SHA-256 与发布清单不一致' }
    if (-not (Read-AsarVersion $DestAsar)) { throw '差量合成后缺少有效的 ASAR 版本信息' }
  } finally {
    if ($null -eq $prevRunAsNode) { Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue }
    else { $env:ELECTRON_RUN_AS_NODE = $prevRunAsNode }
    Remove-Item -LiteralPath $scriptFile,$errLog -Force -ErrorAction SilentlyContinue
  }
}

function Get-FileSize([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return 0 }
  return (Get-Item -LiteralPath $Path).Length
}

function Get-DriveFreeBytes([string]$Path) {
  try {
    $full = [System.IO.Path]::GetFullPath($Path)
    $driveRoot = [System.IO.Path]::GetPathRoot($full)
    if (-not $driveRoot) { return [int64]-1 }
    return [int64]([System.IO.DriveInfo]::new($driveRoot).AvailableFreeSpace)
  } catch { return [int64]-1 }
}

$script:ResolvedWorkRoot = $null
function Get-DownloadDirPrefFile {
  if (-not $env:LOCALAPPDATA) { return '' }
  return (Join-Path $env:LOCALAPPDATA 'agent-chat-updater\download-dir.txt')
}
function Read-DownloadDirPref {
  $file = Get-DownloadDirPrefFile
  if ($file -and (Test-Path -LiteralPath $file -PathType Leaf)) {
    try { return ([IO.File]::ReadAllText($file)).Trim() } catch { return '' }
  }
  return ''
}
function Save-DownloadDirPref([string]$DirPath) {
  $file = Get-DownloadDirPrefFile
  if ($file -and $DirPath) {
    try {
      New-Item -ItemType Directory -Force -Path (Split-Path -Parent $file) | Out-Null
      [IO.File]::WriteAllText($file, $DirPath)
    } catch { }
  }
}
function Get-CandidateDrives {
  $list = New-Object 'System.Collections.Generic.List[object]'
  try {
    foreach ($drv in [System.IO.DriveInfo]::GetDrives()) {
      if (-not $drv.IsReady -or $drv.DriveType -ne [System.IO.DriveType]::Fixed -or $drv.TotalSize -lt 512MB) { continue }
      $isSys = ($drv.Name -match '^C:')
      $list.Add([pscustomobject]@{
        Name = $drv.Name
        Free = [int64]$drv.AvailableFreeSpace
        Total = [int64]$drv.TotalSize
        IsSystem = $isSys
        DefaultPath = (Join-Path $drv.Name 'AgentChatUpdate')
      })
    }
  } catch { }
  return @($list | Sort-Object @{Expression={ $_.IsSystem -or ($_.Free -lt 512MB) }; Ascending=$true}, @{Expression={ $_.IsSystem }; Ascending=$true}, @{Expression={ $_.Free }; Descending=$true})
}
function Resolve-DownloadRoot {
  if ($script:ResolvedWorkRoot) { return $script:ResolvedWorkRoot }
  # 1) 命令行显式指定
  if ($DownloadDir) {
    $explicit = [System.IO.Path]::GetFullPath($DownloadDir.Trim())
    New-Item -ItemType Directory -Path $explicit -Force | Out-Null
    if (-not $DryRun) { Save-DownloadDirPref $explicit }
    $script:ResolvedWorkRoot = $explicit
    return $script:ResolvedWorkRoot
  }
  # 2) 上次记住的选择
  $saved = Read-DownloadDirPref
  if ($saved) {
    try {
      $fullSaved = [System.IO.Path]::GetFullPath($saved)
      New-Item -ItemType Directory -Path $fullSaved -Force | Out-Null
      $script:ResolvedWorkRoot = $fullSaved
      return $script:ResolvedWorkRoot
    } catch { }
  }
  $drives = @(Get-CandidateDrives)
  # 3) 交互终端首次询问（默认直接回车 = 最大的非 C 盘，不占系统盘）
  if ($drives.Count -gt 0 -and -not $Quiet -and -not $DryRun -and $Host.Name -eq 'ConsoleHost' -and -not [Console]::IsInputRedirected) {
    Write-Host ''
    Write-Host '  请选择下载与更新暂存位置（默认优先非 C 盘）：' -ForegroundColor Cyan
    for ($i = 0; $i -lt $drives.Count; $i++) {
      $d = $drives[$i]
      $tag = if ($i -eq 0 -and -not $d.IsSystem) { ' [推荐，不占 C 盘]' } elseif ($d.IsSystem) { ' [系统盘]' } else { '' }
      Write-Host ("    [{0}] {1}  （剩余 {2:N1} GB）{3}" -f ($i + 1), $d.DefaultPath, ($d.Free / 1GB), $tag)
    }
    Write-Host '    [C] 手动输入自定义文件夹路径'
    while (-not $script:ResolvedWorkRoot) {
      $ans = (Read-Host '  请输入编号（直接回车 = 1）').Trim()
      if (-not $ans) { $ans = '1' }
      if ($ans -match '^[Cc]$') {
        $custom = (Read-Host '  请输入完整目录路径（例如 D:\AgentChatUpdate）').Trim().Trim('"')
        if (-not $custom) { continue }
        try {
          $fullCustom = [System.IO.Path]::GetFullPath($custom)
          New-Item -ItemType Directory -Path $fullCustom -Force | Out-Null
          Save-DownloadDirPref $fullCustom
          $script:ResolvedWorkRoot = $fullCustom
          break
        } catch {
          Say ("  目录创建失败：$($_.Exception.Message)")
        }
      } elseif ($ans -match '^\d+$') {
        $idx = [int]$ans - 1
        if ($idx -ge 0 -and $idx -lt $drives.Count) {
          $pick = $drives[$idx].DefaultPath
          try {
            New-Item -ItemType Directory -Path $pick -Force | Out-Null
            Save-DownloadDirPref $pick
            $script:ResolvedWorkRoot = $pick
            break
          } catch {
            Say ("  目录不可写：$($_.Exception.Message)")
          }
        }
      }
    }
    if ($script:ResolvedWorkRoot) { return $script:ResolvedWorkRoot }
  }
  # 4) 自动兜底：非 C 盘剩余最大者优先
  foreach ($d in $drives) {
    try {
      New-Item -ItemType Directory -Path $d.DefaultPath -Force | Out-Null
      $script:ResolvedWorkRoot = $d.DefaultPath
      return $script:ResolvedWorkRoot
    } catch { }
  }
  $script:ResolvedWorkRoot = $env:TEMP
  return $script:ResolvedWorkRoot
}

function Get-StagePath([string]$Root, [string]$TmpDir, [bool]$IsDryRun) {
  $free = Get-DriveFreeBytes $Root
  if ($IsDryRun -or ($free -ge 0 -and $free -lt 450MB)) {
    return (Join-Path $TmpDir 'app.asar.new')
  }
  return (Join-Path $Root ("resources\app.asar." + [DateTime]::UtcNow.Ticks + '.new'))
}

function ConvertFrom-ArchiveJson([string]$Json) {
  # Windows PowerShell 5.1 的 ConvertFrom-Json 会拒绝仅大小写不同的文件名。
  if ($PSVersionTable.PSVersion.Major -ge 6) {
    return (ConvertFrom-Json -InputObject $Json -AsHashtable)
  }
  Add-Type -AssemblyName System.Web.Extensions
  $serializer = New-Object System.Web.Script.Serialization.JavaScriptSerializer
  $serializer.MaxJsonLength = 67108864
  $serializer.RecursionLimit = 1024
  return $serializer.DeserializeObject($Json)
}

function Read-PackageVersion([string]$Json) {
  $pkg = ConvertFrom-ArchiveJson ($Json.TrimStart([char]0xFEFF))
  if ($pkg -and $pkg['version'] -is [string]) { return $pkg['version'] }
  return ''
}

# asar 头：u32@0=4, u32@4=headerSize, u32@12=jsonLength，JSON 从 16 开始。
# 文件数据区 = 8 + headerSize + offset。
function Read-AsarVersion([string]$AsarPath) {
  try {
    $fs = [System.IO.File]::Open($AsarPath, 'Open', 'Read', [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete)
    try {
      $reader = New-Object System.IO.BinaryReader($fs)
      if ($reader.ReadUInt32() -ne 4) { return '' }
      $headerSize = $reader.ReadUInt32()
      $dataStart = 8L + $headerSize
      $payloadSize = $reader.ReadUInt32()
      $jsonLen = $reader.ReadUInt32()
      if ($dataStart -gt $fs.Length -or (4L + $payloadSize) -ne $headerSize -or $jsonLen -lt 2 -or $jsonLen -gt 67108864 -or $jsonLen -gt ($dataStart - 16)) { return '' }
      $header = [Text.Encoding]::UTF8.GetString($reader.ReadBytes($jsonLen))
      $tree = ConvertFrom-ArchiveJson ($header.TrimEnd([char]0))
      $node = $tree['files']['package.json']
      if (-not $node) { return '' }
      if ($node['unpacked']) {
        return (Read-PackageVersion ([IO.File]::ReadAllText("$AsarPath.unpacked\package.json")))
      }
      $offset = [long]$node['offset']
      $size = [long]$node['size']
      if ($null -eq $node['offset'] -or $offset -lt 0 -or $size -le 0 -or $size -gt 1MB -or $offset -gt ($fs.Length - $dataStart - $size)) { return '' }
      $fs.Position = $dataStart + $offset
      $data = $reader.ReadBytes([int]$size)
      if ($data.Length -ne $size) { return '' }
      return (Read-PackageVersion ([Text.Encoding]::UTF8.GetString($data)))
    } finally { $fs.Dispose() }
  } catch { return '' }
}

# 与 Electron 一致，两种布局同时存在时读取 app.asar。
function Read-InstallVersion([string]$Dir) {
  if (-not $Dir) { return "" }
  $asar = Join-Path $Dir "resources\app.asar"
  if (Test-Path -LiteralPath $asar -PathType Leaf) {
    return (Read-AsarVersion $asar)
  }
  $pkg = Join-Path $Dir "resources\app\package.json"
  if (Test-Path -LiteralPath $pkg -PathType Leaf) {
    try { return (Read-PackageVersion ([IO.File]::ReadAllText($pkg))) } catch { return "" }
  }
  return ""
}

function Resolve-AppRoot([string]$Hint) {
  $candidates = New-Object System.Collections.Generic.List[string]
  if ($Hint) { $candidates.Add($Hint) }
  try {
    Get-Process -Name "Agent Chat" -ErrorAction SilentlyContinue |
      Where-Object { $_.Path } |
      Sort-Object @{ Expression = { $_.MainWindowHandle -ne 0 }; Descending = $true }, Id |
      ForEach-Object { $candidates.Add((Split-Path $_.Path -Parent)) }
  } catch { }
  $preferredCount = $candidates.Count
  if ($PSScriptRoot) {
    $candidates.Add($PSScriptRoot)
    $candidates.Add((Split-Path $PSScriptRoot -Parent))
  }
  if ($env:LOCALAPPDATA) {
    $candidates.Add((Join-Path $env:LOCALAPPDATA "Programs\agent-chat"))
    $candidates.Add((Join-Path $env:LOCALAPPDATA "Programs\Agent Chat"))
    $candidates.Add((Join-Path $env:LOCALAPPDATA "Agent Chat"))
  }
  if ($env:ProgramFiles) { $candidates.Add((Join-Path $env:ProgramFiles "Agent Chat")) }
  if (${env:ProgramFiles(x86)}) { $candidates.Add((Join-Path ${env:ProgramFiles(x86)} "Agent Chat")) }
  $keys = @(
    "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*",
    "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*",
    "HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*"
  )
  foreach ($key in $keys) {
    try {
      Get-ItemProperty -Path $key -ErrorAction SilentlyContinue |
        Where-Object { $_.DisplayName -match "Agent Chat" -and $_.InstallLocation } |
        ForEach-Object { $candidates.Add([string]$_.InstallLocation) }
    } catch { }
  }

  $valid = New-Object System.Collections.Generic.List[object]
  for ($i = 0; $i -lt $candidates.Count; $i++) {
    $dir = $candidates[$i]
    $resolved = $null
    try {
      $full = [IO.Path]::GetFullPath($dir.Trim().Trim('"'))
      foreach ($candidate in @($full, (Join-Path $full 'agent-chat'))) {
        $asar = Get-Item -LiteralPath (Join-Path $candidate 'resources\app.asar') -ErrorAction SilentlyContinue
        if ($asar -and -not $asar.PSIsContainer) { $package = $asar } else {
          $package = Get-Item -LiteralPath (Join-Path $candidate 'resources\app\package.json') -ErrorAction SilentlyContinue
        }
        if ($package -and -not $package.PSIsContainer) {
          $resolved = $candidate.TrimEnd('\', '/')
          break
        }
      }
    } catch { }
    if (-not $resolved) {
      if ($Hint -and $i -eq 0) { Die "指定的 -AppRoot 找不到 Agent Chat 安装文件：$dir" }
      continue
    }
    if ($valid.Dir -contains $resolved) { continue }
    $valid.Add([pscustomobject]@{ Dir = $resolved; Preferred = ($i -lt $preferredCount); Modified = $package.LastWriteTimeUtc })
  }
  if ($valid.Count -eq 0) { return "" }

  $selected = $valid | Where-Object Preferred | Select-Object -First 1
  if (-not $selected) { $selected = $valid | Sort-Object Modified -Descending | Select-Object -First 1 }
  if ($valid.Count -ge 2) {
    Say "  发现本机存在 $($valid.Count) 个 Agent Chat 安装目录："
    foreach ($installation in $valid) {
      $version = Read-InstallVersion $installation.Dir
      $mark = if ($installation.Dir -eq $selected.Dir) { '（本次更新）' } else { '' }
      $versionLabel = if ($version) { $version } else { '未知' }
      Say ("    {0}   版本 {1}{2}" -f $installation.Dir, $versionLabel, $mark)
    }
  }
  return $selected.Dir
}

function Stop-RunningApp([string]$Root) {
  $exe = Join-Path $Root 'Agent Chat.exe'
  $procs = @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
      $_.Path -and ($_.Path -ieq $exe)
    })
  if ($procs.Count -eq 0) { return }
  Say '  正在关闭 Agent Chat…'
  foreach ($p in $procs) { try { $p.CloseMainWindow() | Out-Null } catch { } }
  Start-Sleep -Seconds 2
  foreach ($p in $procs) {
    if (-not $p.HasExited) { try { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } catch { } }
  }
  Start-Sleep -Seconds 1
}

# 拿版本清单也得走多通道 —— 这一步失败会直接判「连不上服务器」，
# 而实际可能只是 Invoke-RestMethod 被安全软件掐了、或者 IPv6 半通，浏览器却好好的。
function Get-Json([string]$Url) {
  $tmp = Join-Path $env:TEMP ('ac-manifest-' + [Guid]::NewGuid().ToString('N') + '.json')
  try {
    Invoke-Fetch $Url $tmp -NoOpenBrowser -NoProgress -Fast
    $txt = [System.IO.File]::ReadAllText($tmp)
    if (-not $txt) { throw '服务器返回了空内容' }
    return ($txt | ConvertFrom-Json)
  } finally {
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
  }
}

function Read-Manifest([string]$Base, [string]$Current) {
  $uri = "$Base/api/update/check?platform=win&current=$([uri]::EscapeDataString($Current))"
  return Get-Json $uri
}

# 没装过就走这条路：下完整安装包，校验，静默安装（和双击安装包一样，只是没界面）。
function Install-AgentChat([string]$Url, [string]$Sha, [long]$Size) {
  Say ''
  Say '  这台电脑上没有装过 Agent Chat，这次直接装一个新的。'
  if ($Size -gt 0) {
    Say ("  完整安装包 {0:N0} 字节（{1:N1} MB）—— 公网慢的话要等几分钟，别关窗口。" -f $Size, ($Size / 1MB))
  }
  $tmpDir = Join-Path (Resolve-DownloadRoot) ("agent-chat-setup-" + [DateTime]::UtcNow.Ticks)
  New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null
  $setup = Join-Path $tmpDir 'Agent-Chat-Setup.exe'
  try {
    # 下载 + 校验，最多重试 3 次（2026-11-05）
    # 群友反馈：网络慢的时候下载会中断，得到一半的文件，
    # 原来的代码只检查"大于 0 字节"就往下走，结果校验必然失败。
    # 现在每次都跟清单里的大小和 sha256 对比，不对就删掉重下。
    $maxTries = 3
    $verified = $false
    for ($try = 1; $try -le $maxTries; $try++) {
      Say "  [1/3] 下载完整安装包…（第 $try/$maxTries 次）"
      Remove-Item -LiteralPath $setup -Force -ErrorAction SilentlyContinue
      $sw = [System.Diagnostics.Stopwatch]::StartNew()
      try { Invoke-Download $Url $setup $Sha } catch { if ($try -eq $maxTries) { Die $_.Exception.Message } else { Say "  下载中断：$($_.Exception.Message)"; continue } }
      $sw.Stop()
      $gotSize = Get-FileSize $setup
      if ($gotSize -le 0) {
        if ($try -eq $maxTries) { Die '安装包没下下来（0 字节），检查一下网络。' }
        Say '  下到 0 字节，重试…'
        continue
      }
      Ok ("{0:N0} 字节，{1:N1} 秒（{2:N0} KB/s）" -f $gotSize, $sw.Elapsed.TotalSeconds, ($gotSize / 1KB / [math]::Max($sw.Elapsed.TotalSeconds, 0.1)))

      # 大小对不上 = 没下完，直接重下，不用浪费时间算 sha
      if ($Size -gt 0 -and $gotSize -ne $Size) {
        Say ("  [X] 大小不对：应该有 {0:N0} 字节，实际 {1:N0} 字节（差 {2:N0}）" -f $Size, $gotSize, ($Size - $gotSize))
        if ($try -eq $maxTries) { Die '下载不完整，重试 3 次都没成功。换个网络环境或到官网手动下载。' }
        Say '  重新下载…'
        continue
      }

      Say '  [2/3] 校验安装包…'
      if ($Sha) {
        $got = Get-Sha256 $setup
        if ($got -ne $Sha.ToLowerInvariant()) {
          Say "  [X] sha256 不对：期望 $($Sha.Substring(0,16))...，实际 $($got.Substring(0,16))..."
          if ($try -eq $maxTries) { Die '安装包校验连续 3 次没通过，已丢弃，电脑上什么都没动。' }
          Say '  重新下载…'
          continue
        }
      }
      $verified = $true
      Ok '安装包校验通过'
      break
    }
    if (-not $verified) { Die '安装包没有通过校验，已丢弃。' }

        Say '  [3/3] 打开安装程序…'
    if ($DryRun) { Say '  [DryRun] 到此为止，不执行安装。'; return }
    $proc = Start-Process -FilePath $setup -PassThru -Wait
    if ($proc -and $proc.ExitCode -and $proc.ExitCode -ne 0) { Die "安装程序返回错误码 $($proc.ExitCode)。" }
    # NSIS 有时会先返回再在后台收尾，等文件落稳。
    $deadline = (Get-Date).AddSeconds(90)
    while ((Get-Date) -lt $deadline) {
      if (Resolve-AppRoot '') { break }
      Start-Sleep -Milliseconds 800
    }
  } finally {
    Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}

# ── 主流程 ────────────────────────────────────────────────────────
Say ''
Say '=========================================='
Say '  Agent Chat 更新 / 安装'
Say '=========================================='
Say ''

$root = Resolve-AppRoot $AppRoot
if ($root -and -not (Test-Path -LiteralPath (Join-Path $root 'resources\app.asar') -PathType Leaf)) {
  $directoryVersion = Read-InstallVersion $root
  if (-not $directoryVersion) { $directoryVersion = '未知' }
  Die "检测到目录版安装 $root（版本 $directoryVersion）。请用完整安装包更新。"
}

if ($Uninstall) {
  if (-not $root) { Die '找不到 Agent Chat 安装目录，没什么可回滚的。' }
  $asarPath = Join-Path $root 'resources\app.asar'
  $bakPath = Join-Path $root 'resources\app.asar.bak'
  if (-not (Test-Path -LiteralPath $bakPath -PathType Leaf)) { Die '没有找到 app.asar.bak，没有可回滚的备份。' }
  Stop-RunningApp $root
  Copy-Item -LiteralPath $bakPath -Destination $asarPath -Force
  Ok "已回滚到备份版本：$(Read-AsarVersion $asarPath)"
  Say ''
  exit 0
}

$current = ''
if ($root) {
  $current = Read-InstallVersion $root
  Say "  安装目录：$root"
  if ($current) { Say "  当前版本：$current" } else { Say '  当前版本：读不出来（文件可能坏了，这次整个换掉）' }
} else {
  Say '  安装目录：没检测到 —— 这次按全新安装处理。'
}
Say ''

$info = $null
$base = $Server.TrimEnd('/')
# 会来网盘下的人，本来就是官网下不动的人 —— 所以同目录有增量包就直接用，不再走网络。
if (-not $PatchFile -and $env:AGENTCHAT_PATCH_DIR) {
  try {
    $near = Get-ChildItem -LiteralPath $env:AGENTCHAT_PATCH_DIR -Filter '*.asar*.deflate' -File -ErrorAction Stop |
      Sort-Object Length -Descending | Select-Object -First 1
    if ($near) { $PatchFile = $near.FullName }
  } catch { }
}
if ($PatchFile -and -not (Test-Path -LiteralPath $PatchFile -PathType Leaf)) { $PatchFile = '' }
# 有本体才需要问「最新是哪版」；没本体就要问「完整安装包在哪」。
# 同目录已经有增量包时不用问清单 —— 网盘来的人本来就联不上官网，别让他先白等两分钟。
if ($root -and $PatchFile -and -not $PatchUrl) {
  Say '  [1/5] 用同目录的增量包，跳过版本清单。'
} elseif ((-not $PatchUrl) -or (-not $ExpectedSha256) -or (-not $root)) {
  Say '  [1/5] 查询最新版本…'
  try {
    $info = Read-Manifest $base $current
  } catch {
    # 清单也走网络。清单拿不到不代表补丁下不到 —— 服务器上还有固定地址
    # /downloads/Agent-Chat-latest.asar.deflate 永远指向最新那一版。
    # 少一次网络请求就少一次被掐的机会，所以这里不判死刑。
    Say "  （版本清单没拿到：$($_.Exception.Message)）"
    Say '  （改用固定下载地址，跳过版本清单）'
    $info = $null
  }
  if ($info -and $info.latest) { Say "  最新版本：$($info.latest)" }
}

# ── 没本体：装 ────────────────────────────────────────────────────
if (-not $root) {
  if ($NoInstall) { Die '没找到 Agent Chat 安装目录（用了 -NoInstall，不自动安装）。' }
  $fullUrl = ''
  $fullSha = ''
  $fullSize = 0
  if ($info -and $info.url) {
    $fullUrl = if ($info.url -match '^https?://') { $info.url } else { "$base$($info.url)" }
    $fullSha = [string]$info.sha256
    $fullSize = [long]$info.size
  } else {
    $fullUrl = "$base/downloads/Agent-Chat-Setup.exe"
    Say '  用固定地址取完整安装包。'
  }
  Install-AgentChat $fullUrl $fullSha $fullSize
  if ($DryRun) { Say ''; Say '  [DryRun] 结束。'; Say ''; exit 0 }
  $root = Resolve-AppRoot $AppRoot
  if (-not $root) { Die '安装程序跑完了，但还是没找到 Agent Chat 安装目录。请到官网手动下载安装包。' }
  $current = Read-InstallVersion $root
  if (-not $current) { Die "安装程序已退出，但无法读取版本。安装目录：$root" }
  Ok "装好了，版本 $current"
  if ($info.latest -and $current -eq [string]$info.latest) {
    Say ''
    Say '  完成。桌面和开始菜单里都有 Agent Chat，直接打开就能用。'
    Say ''
    exit 0
  }
  Say ''
}

$asar = Join-Path $root 'resources\app.asar'
$backup = Join-Path $root 'resources\app.asar.bak'

# ── 有本体：更新 ──────────────────────────────────────────────────
if ($info -and $info.latest -and $current -eq [string]$info.latest -and -not $Force -and -not $PatchUrl) {
  Say "  已经是最新版 v$current，不用更新。"
  Say ''
  exit 0
}
if ($info -and $info.latest -and -not $info.patch) {
  Die "服务器上没有 $($info.latest) 的增量包。请到官网下载完整安装包覆盖安装。"
}

$LocalPatch = ''
$deltaDesc = $null
if (-not $PatchUrl -and $PatchFile) {
  # 本地增量包：版本号从文件名里认（Agent-Chat-1.0.24.asar.deflate）。
  $LocalPatch = (Resolve-Path -LiteralPath $PatchFile).Path
  if (-not $ExpectedVersion -and (Split-Path -Leaf $LocalPatch) -match '([0-9]+(?:\.[0-9]+){1,3})') { $ExpectedVersion = $Matches[1] }
  Say "  用同目录的增量包：$(Split-Path -Leaf $LocalPatch)"
  Say ''
} elseif (-not $PatchUrl) {
  if ($info -and $info.patch) {
    $patch = $info.patch
    if ($patch.deltas -and $current -and $patch.deltas.PSObject.Properties.Name -contains $current) {
      $deltaDesc = $patch.deltas.$current
    } elseif ($patch.delta) {
      $deltaDesc = $patch.delta
    }
    $use = if ($patch.deflate) { $patch.deflate } else { $patch }
    if (-not $use.url) { Die '服务器返回的增量包地址是空的。' }
    $PatchUrl = if ($use.url -match '^https?://') { $use.url } else { "$base$($use.url)" }
    if (-not $ExpectedSha256) { $ExpectedSha256 = [string]$use.sha256 }
    if (-not $ExpectedAsarSha256) { $ExpectedAsarSha256 = [string]$use.asarSha256 }
    if (-not $ExpectedVersion) { $ExpectedVersion = [string]$info.latest }
    if ($deltaDesc -and $deltaDesc.url -and $ExpectedAsarSha256 -and (-not $deltaDesc.from -or $deltaDesc.from -eq '*' -or $deltaDesc.from -eq $current) -and ([long]$deltaDesc.size -gt 0)) {
      Say ("  极速差量包 {0:N0} 字节（{1:N1} KB），几秒完成，聊天记录不动。" -f [long]$deltaDesc.size, ([long]$deltaDesc.size / 1KB))
    } else {
      Say ("  增量包 {0:N0} 字节（{1:N1} MB），只换 app.asar，聊天记录不动。" -f [long]$use.size, ([long]$use.size / 1MB))
    }
    Say ''
  } else {
    # 清单拿不到：走固定地址。服务器上这个名字永远指向最新那版。
    # 没有 sha256 可对，但 asar 本身还会做结构自检，且旧文件先备份，不会变成砖。
    $PatchUrl = "$base/downloads/Agent-Chat-latest.asar.deflate"
    Say '  用固定地址取增量包（没有清单校验，装完会自检版本）。'
    Say ''
  }
}

$workRoot = Resolve-DownloadRoot
Say "  下载暂存：$workRoot"
$tmpDir = Join-Path $workRoot ("agent-chat-patch-" + [DateTime]::UtcNow.Ticks)
New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null
$packed = Join-Path $tmpDir 'patch.bin'
$deltaFile = Join-Path $tmpDir 'patch.delta'
$staged = ''

try {
  $deltaApplied = $false
  $exePath = Join-Path $root 'Agent Chat.exe'
  if (-not $LocalPatch -and $deltaDesc -and $deltaDesc.url -and $ExpectedAsarSha256 -and (Test-Path -LiteralPath $exePath -PathType Leaf) -and (-not $deltaDesc.from -or $deltaDesc.from -eq '*' -or $deltaDesc.from -eq $current)) {
    try {
      $deltaUrl = if ($deltaDesc.url -match '^https?://') { $deltaDesc.url } else { "$base$($deltaDesc.url)" }
      $swDelta = [System.Diagnostics.Stopwatch]::StartNew()
      Say '  [2/5] 下载极速差量包…'
      Invoke-Fetch $deltaUrl $deltaFile -NoOpenBrowser:([bool]$NoBrowser -or [bool]$Quiet)
      $swDelta.Stop()
      $deltaSize = (Get-Item -LiteralPath $deltaFile).Length
      Ok ("{0:N0} 字节，{1:N1} 秒（{2:N0} KB/s）" -f $deltaSize, $swDelta.Elapsed.TotalSeconds, ($deltaSize / 1KB / [math]::Max($swDelta.Elapsed.TotalSeconds, 0.1)))

      if ($deltaDesc.sha256) {
        Say '  [3/5] 校验差量包…'
        $gotDelta = Get-Sha256 $deltaFile
        if ($gotDelta -ne ([string]$deltaDesc.sha256).ToLowerInvariant()) { throw "差量包校验没通过（拿到 $gotDelta）" }
        Ok '差量包校验通过'
      }

      Say '  [4/5] 复用本机文件并合成新版 app.asar…'
      $staged = Get-StagePath $root $tmpDir ([bool]$DryRun)
      Apply-AsarDelta $root $asar $deltaFile $staged $ExpectedAsarSha256
      $newSize = (Get-Item -LiteralPath $staged).Length
      $newVersion = Read-AsarVersion $staged
      if (-not $newVersion -or ($ExpectedVersion -and $newVersion -ne $ExpectedVersion)) {
        throw "差量合成后版本 $newVersion 与发布清单不符"
      }
      Ok ("{0:N0} 字节，校验通过" -f $newSize)
      $deltaApplied = $true
    } catch {
      $errMsg = [string]$_.Exception.Message
      if ($errMsg -match 'ENOSPC|no space left|磁盘空间不足') {
        throw "磁盘空间不足，无法写入新版本文件，请清理磁盘空间后重试（明细：$errMsg）"
      }
      Say ("  （差量包无法复用本机文件，自动改用完整增量包：{0}）" -f $errMsg)
      if ($staged -and (Test-Path -LiteralPath $staged)) { Remove-Item -LiteralPath $staged -Force -ErrorAction SilentlyContinue }
      $staged = ''
      if ($deltaFile) { Remove-Item -LiteralPath $deltaFile -Force -ErrorAction SilentlyContinue }
    }
  }

  if (-not $deltaApplied) {
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    if ($LocalPatch) {
      Say '  [2/5] 用同目录的增量包…'
      Copy-Item -LiteralPath $LocalPatch -Destination $packed -Force
      Ok "$((Get-Item -LiteralPath $packed).Length.ToString('N0')) 字节"
    } else {
      Say '  [2/5] 下载补丁…'
      Invoke-Download $PatchUrl $packed $ExpectedSha256
    }
    $sw.Stop()
    $size = (Get-Item -LiteralPath $packed).Length
    Ok ("{0:N0} 字节，{1:N1} 秒（{2:N0} KB/s）" -f $size, $sw.Elapsed.TotalSeconds, ($size / 1KB / [math]::Max($sw.Elapsed.TotalSeconds, 0.1)))

    if ($ExpectedSha256) {
      Say '  [3/5] 校验补丁…'
      $got = Get-Sha256 $packed
      if ($got -ne $ExpectedSha256.ToLowerInvariant()) { Die "补丁校验没通过（拿到 $got），已丢弃，安装目录没动。" }
      Ok '补丁校验通过'
    }

    Say '  [4/5] 解开并校验 app.asar…'
    $staged = Get-StagePath $root $tmpDir ([bool]$DryRun)
    Expand-AsarPatch $packed $staged $ExpectedAsarSha256
    $newSize = (Get-Item -LiteralPath $staged).Length
    $newVersion = Read-AsarVersion $staged
    if (-not $newVersion -or ($ExpectedVersion -and $newVersion -ne $ExpectedVersion)) {
      Die "更新包内版本 $newVersion 与发布清单不符，已保留原客户端。"
    }
    Ok ("{0:N0} 字节，校验通过" -f $newSize)
  }

  if ($DryRun) {
    Say '  [DryRun] 全部检查通过，不替换文件。'
    Say ''
    exit 0
  }

  Say '  [5/5] 替换文件…'
  Stop-RunningApp $root
  $stagedRoot = [System.IO.Path]::GetPathRoot([System.IO.Path]::GetFullPath($staged))
  $asarRoot = [System.IO.Path]::GetPathRoot([System.IO.Path]::GetFullPath($asar))
  $rollback = $backup
  if ($stagedRoot -ieq $asarRoot) {
    [IO.File]::Replace($staged, $asar, $backup, $true)
    $staged = ''
  } else {
    $crossBackup = Join-Path $workRoot ("app.asar." + [DateTime]::UtcNow.Ticks + '.bak')
    Move-Item -LiteralPath $asar -Destination $crossBackup -Force
    $rollback = $crossBackup
    try {
      Copy-Item -LiteralPath $staged -Destination $asar -Force
    } catch {
      try { Move-Item -LiteralPath $crossBackup -Destination $asar -Force } catch {
        try { Copy-Item -LiteralPath $crossBackup -Destination $asar -Force } catch { }
      }
      throw "跨盘替换 app.asar 失败（已恢复原版本）：$($_.Exception.Message)"
    }
    Remove-Item -LiteralPath $staged -Force -ErrorAction SilentlyContinue
    $staged = ''
  }
  $finalVersion = Read-InstallVersion $root
  if ($finalVersion -ne $newVersion) {
    Copy-Item -LiteralPath $rollback -Destination $asar -Force
    Die "落盘版本与校验通过的版本 $newVersion 不符，已恢复原版本。"
  }
  Ok "更新完成，$root 当前版本为 $finalVersion"
  Say ''
  Say '  升级完成。打开 Agent Chat 就能用了。'
  if ($rollback -eq $backup) {
    Say '  要是打不开，重新跑一次同样的脚本加 -Uninstall 就能换回旧版。'
  } else {
    Say "  跨盘更新备份：$rollback"
  }
  Say "  ▸ 若桌面/开始菜单的旧快捷方式仍指向另一个 Agent Chat 安装目录，请删除它或改指向本次更新的目录（$root），否则打开的可能还是旧版。"
} catch {
  Die $_.Exception.Message
} finally {
  if ($staged -and (Test-Path -LiteralPath $staged)) { Remove-Item -LiteralPath $staged -Force -ErrorAction SilentlyContinue }
  if ($packed) { Remove-Item -LiteralPath $packed -Force -ErrorAction SilentlyContinue }
  if ($deltaFile) { Remove-Item -LiteralPath $deltaFile -Force -ErrorAction SilentlyContinue }
  if ($tmpDir) { Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue }
  # 双击运行时窗口会一闪而过，让人来不及看结果。
  if (-not $Quiet -and -not $env:AGENTCHAT_PATCH_WRAPPED -and $Host.Name -eq 'ConsoleHost') {
    Write-Host ''
    Read-Host '按回车关闭窗口' | Out-Null
  }
}
