# Sends new code to the VPS and restarts the trader. Goal, targets, results and .env on the VPS are not touched.
# If the new code does not start, the VPS goes back to the old code by itself.
param(
  [Parameter(Mandatory = $true)][ValidatePattern('^\d{1,3}(\.\d{1,3}){3}$')][string]$Ip,
  [ValidatePattern('^[a-z_][a-z0-9_-]*$')][string]$User = 'ubuntu'
)
$ErrorActionPreference = 'Stop'
& (Join-Path $PSScriptRoot '1-pasang.ps1') -Ip $Ip -HanyaPaket
$tgz = Join-Path ([IO.Path]::GetTempPath()) 'solbot-kirim\solbot-kode.tgz'
$dst = "$User@$Ip"
Write-Host "Mengirim ke $dst. Password VPS diminta 2 kali."
scp $tgz (Join-Path $PSScriptRoot 'setup-vps.sh') "${dst}:"
if ($LASTEXITCODE -ne 0) { throw 'gagal mengirim paket' }
ssh -t $dst 'sudo bash setup-vps.sh perbarui'
if ($LASTEXITCODE -ne 0) { throw 'belum diperbarui, lihat pesan di atas' }
