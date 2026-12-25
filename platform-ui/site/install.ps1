# Agent Chat zero-block Windows installer (bypasses browser SmartScreen download warning)
# Usage: irm https://agent-chat.top/install.ps1 | iex
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

try {
  $names = [Enum]::GetNames([System.Net.SecurityProtocolType])
  if ($names -contains 'Tls13') {
    [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.SecurityProtocolType]'Tls12, Tls13'
  } else {
    [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.SecurityProtocolType]::Tls12
  }
} catch { }
try { [System.Net.ServicePointManager]::Expect100Continue = $false } catch { }

$BaseUrl = 'https://agent-chat.top'
$ChannelKey = if ($env:AGENTCHAT_CHANNEL -eq 'portable') { 'winPortable' } else { 'win' }
$DryRun = ($env:AGENTCHAT_DRY_RUN -eq '1')

function Download-WithProgress([string]$Url, [string]$Dest) {
  $downloaded = $false
  try {
    $wc = New-Object System.Net.WebClient
    $wc.Headers.Add('User-Agent', 'AgentChat-Installer/1.0')
    $wc.DownloadFile($Url, $Dest)
    $downloaded = (Test-Path -LiteralPath $Dest -PathType Leaf) -and ((Get-Item -LiteralPath $Dest).Length -gt 0)
  } catch {
    $errWc = $_.Exception.Message
    Write-Host "[AgentChat] WebClient failed ($errWc), retrying with Invoke-WebRequest..." -ForegroundColor Yellow
  }
  if (-not $downloaded) {
    Invoke-WebRequest -Uri $Url -OutFile $Dest -UseBasicParsing -TimeoutSec 600
  }
}

try {
  Write-Host '[AgentChat] Fetching release metadata from agent-chat.top...' -ForegroundColor Cyan
  $url = "$BaseUrl/downloads/Agent-Chat-latest.exe"
  $file = 'Agent-Chat-latest.exe'
  $expectedSha = ''
  $version = ''
  $sizeMb = ''

  try {
    $rel = Invoke-RestMethod -Uri "$BaseUrl/api/release" -UseBasicParsing -TimeoutSec 15
    if ($rel) {
      $ch = if ($ChannelKey -eq 'winPortable' -and $rel.channels.winPortable) { $rel.channels.winPortable } else { $rel.channels.win }
      if ($ch -and $ch.url) {
        $relUrl = [string]$ch.url
        $url = if ($relUrl -match '^https?://') { $relUrl } else { "$BaseUrl$relUrl" }
        if ($ch.file) { $file = [string]$ch.file }
        if ($ch.sha256) { $expectedSha = ([string]$ch.sha256).Trim().ToLowerInvariant() }
        if ($ch.version) { $version = [string]$ch.version } elseif ($rel.version) { $version = [string]$rel.version }
        if ($ch.size) { $sizeMb = [math]::Round(([double]$ch.size) / 1MB, 1) }
      }
    }
  } catch {
    Write-Host "[AgentChat] Warning: metadata lookup failed ($($_.Exception.Message)), using fallback URL." -ForegroundColor Yellow
  }

  $stageDir = Join-Path $env:TEMP 'Agent-Chat-Install'
  New-Item -ItemType Directory -Path $stageDir -Force | Out-Null
  $safeName = [System.IO.Path]::GetFileName($file)
  $dest = Join-Path $stageDir $safeName

  $info = if ($version) { "v$version ($safeName" } else { "($safeName" }
  if ($sizeMb) { $info = "$info, $sizeMb MB)" } else { "$info)" }
  Write-Host "[AgentChat] Resolved: $info"
  Write-Host "[AgentChat] URL: $url"

  if ($DryRun) {
    Write-Host "[AgentChat] DRY_RUN=1 active; skipping download and launch. sha256=$expectedSha dest=$dest" -ForegroundColor Green
    return
  }

  Write-Host "[AgentChat] Downloading to $dest ..." -ForegroundColor Cyan
  if (Test-Path -LiteralPath $dest) { Remove-Item -LiteralPath $dest -Force -ErrorAction SilentlyContinue }
  Download-WithProgress -Url $url -Dest $dest

  if (-not (Test-Path -LiteralPath $dest -PathType Leaf)) {
    throw "Downloaded file missing: $dest"
  }

  if ($expectedSha) {
    Write-Host '[AgentChat] Verifying SHA-256 checksum...'
    $actualSha = (Get-FileHash -LiteralPath $dest -Algorithm SHA256).Hash.Trim().ToLowerInvariant()
    if ($actualSha -ne $expectedSha) {
      Remove-Item -LiteralPath $dest -Force -ErrorAction SilentlyContinue
      throw "SHA-256 mismatch! expected=$expectedSha actual=$actualSha"
    }
    Write-Host "[AgentChat] SHA-256 verified ($actualSha)" -ForegroundColor Green
  }

  Unblock-File -LiteralPath $dest -ErrorAction SilentlyContinue
  Write-Host "[AgentChat] Launching installer: $dest" -ForegroundColor Green
  Start-Process -FilePath $dest
  Write-Host '[AgentChat] Done! Follow the installer prompt to complete setup.' -ForegroundColor Cyan
} catch {
  Write-Host "[AgentChat] Install failed: $($_.Exception.Message)" -ForegroundColor Red
  Write-Host '[AgentChat] Fallback download page: https://agent-chat.top/#download' -ForegroundColor Yellow
  throw
}
