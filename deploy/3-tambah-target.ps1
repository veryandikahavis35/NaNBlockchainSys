# Adds one target wallet to the trader on the VPS. Asks for the VPS password once.
param(
  [Parameter(Mandatory = $true)][ValidatePattern('^\d{1,3}(\.\d{1,3}){3}$')][string]$Ip,
  [Parameter(Mandatory = $true)][ValidatePattern('^[1-9A-HJ-NP-Za-km-z]{32,44}$')][string]$Wallet,
  [Parameter(Mandatory = $true)][ValidatePattern('^[A-Za-z0-9_-]{1,20}$')][string]$Nama,
  [ValidatePattern('^[a-z_][a-z0-9_-]*$')][string]$User = 'ubuntu'
)
$ErrorActionPreference = 'Stop'
$sh = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'tambah-target.sh')).Replace("`r", '')
$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($sh))
ssh -t "$User@$Ip" "echo $b64 | base64 -d > ~/tambah-target.sh && sudo bash ~/tambah-target.sh $Wallet $Nama"
if ($LASTEXITCODE -ne 0) { throw 'belum berhasil, lihat pesan di atas' }
