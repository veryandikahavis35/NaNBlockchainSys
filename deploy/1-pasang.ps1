# Step 1: send the code and .env to the VPS and install. Does NOT start the trader there.
# The paper trader on this PC keeps running.
param(
  [Parameter(Mandatory = $true)][ValidatePattern('^\d{1,3}(\.\d{1,3}){3}$')][string]$Ip,
  [ValidatePattern('^[a-z_][a-z0-9_-]*$')][string]$User = 'ubuntu',
  [switch]$HanyaPaket
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$out = Join-Path ([IO.Path]::GetTempPath()) 'solbot-kirim'
New-Item -ItemType Directory -Force $out | Out-Null
$tgz = Join-Path $out 'solbot-kode.tgz'
$tar = Join-Path $env:SystemRoot 'System32\tar.exe'

if (-not (Test-Path (Join-Path $root '.env'))) { throw '.env tidak ada di folder proyek' }

# Code only: .env and targets/ are never part of this archive.
& $tar -czf $tgz -C $root --exclude node_modules --exclude dist --exclude '.env' package.json package-lock.json tsconfig.json tsconfig.base.json packages apps scripts
if ($LASTEXITCODE -ne 0) { throw 'gagal membuat paket' }
Write-Host "Paket: $tgz"
if ($HanyaPaket) { return }

$dst = "$User@$Ip"
Write-Host ''
Write-Host "Mengirim ke $dst. Ketik password VPS saat diminta (tidak terlihat saat diketik)."
scp $tgz (Join-Path $PSScriptRoot 'setup-vps.sh') "${dst}:"
if ($LASTEXITCODE -ne 0) { throw 'gagal mengirim paket' }
scp (Join-Path $root '.env') "${dst}:solbot.env"
if ($LASTEXITCODE -ne 0) { throw 'gagal mengirim .env' }
ssh -t $dst 'chmod 600 solbot.env; sudo bash setup-vps.sh pasang'
if ($LASTEXITCODE -ne 0) { throw 'pemasangan gagal, lihat pesan di atas' }
