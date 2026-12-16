# Step 2: move targets/ (goal, target list, CSV history) to the VPS and start the trader there.
# Refuses while the trader on this PC is still running: only one may run at a time.
param(
  [Parameter(Mandatory = $true)][ValidatePattern('^\d{1,3}(\.\d{1,3}){3}$')][string]$Ip,
  [ValidatePattern('^[a-z_][a-z0-9_-]*$')][string]$User = 'ubuntu',
  [switch]$HanyaPaket
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$out = Join-Path ([IO.Path]::GetTempPath()) 'solbot-kirim'
New-Item -ItemType Directory -Force $out | Out-Null
$tgz = Join-Path $out 'solbot-data.tgz'
$tar = Join-Path $env:SystemRoot 'System32\tar.exe'

if (-not $HanyaPaket) {
  $jalan = @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'paper-caller\.ts"?\s+live|paper-live-loop' -and $_.ProcessId -ne $PID })
  if ($jalan.Count) { throw 'Trader di PC ini masih jalan. Minta Claude menghentikannya dulu, lalu ulangi.' }
}

& $tar -czf $tgz -C $root targets
if ($LASTEXITCODE -ne 0) { throw 'gagal membuat paket data' }
Write-Host "Paket: $tgz"
if ($HanyaPaket) { return }

$dst = "$User@$Ip"
scp $tgz "${dst}:"
if ($LASTEXITCODE -ne 0) { throw 'gagal mengirim data' }
ssh -t $dst 'sudo bash setup-vps.sh pindah'
if ($LASTEXITCODE -ne 0) { throw 'pemindahan gagal, lihat pesan di atas' }
