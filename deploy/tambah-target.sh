#!/usr/bin/env bash
# Runs ON THE VPS as root, sent by 3-tambah-target.ps1:  tambah-target.sh <wallet> <label>
# Adds the wallet to targets/paper-targets.txt, restarts the trader.
set -euo pipefail
W="$1"; L="$2"
APP="${APP:-/opt/solbot}"; SVC=solbot; STEP="${STEP:-10}"
F="$APP/targets/paper-targets.txt"
die() { echo "GAGAL: $*" >&2; exit 1; }
[[ "$W" =~ ^[1-9A-HJ-NP-Za-km-z]{32,44}$ ]] || die "alamat wallet tidak valid"
[[ "$L" =~ ^[A-Za-z0-9_-]{1,20}$ ]] || die "nama hanya boleh huruf, angka, _ dan -"
[ -f "$F" ] || die "$F tidak ada"

if grep -qE "^[[:space:]]*$W([[:space:]]|$)" "$F"; then
  echo "$L sudah ada di daftar target."
else
  cp -p "$F" "$F.sebelum"
  [ -z "$(tail -c1 "$F")" ] || echo >> "$F"
  printf '# %s ditambahkan %s: permintaan user\n%s  %s\n' "$L" "$(date +%F)" "$W" "$L" >> "$F"
  echo "$L ditambahkan ke daftar target."
fi

# Open positions are on disk since version 2 and continue after the restart.
[ -f "$APP/targets/paper-positions.json" ] || die "trader di VPS masih versi lama; jalankan 4-perbarui.ps1 dulu"

SINCE="$(date '+%Y-%m-%d %H:%M:%S')"
systemctl restart "$SVC"
echo "Trader di-restart. Mempelajari riwayat wallet, sekitar 10 menit (target yang sudah siap langsung diikuti). Jendela ini boleh ditutup."
for _ in $(seq 1 120); do
  if journalctl -u "$SVC" --since "$SINCE" -o cat --no-pager | grep -F 'SEMUA TARGET SIAP'; then
    journalctl -u "$SVC" --since "$SINCE" -o cat --no-pager | grep -E '^(\[|TARGET)|hold' || true
    echo "TAMBAH TARGET SELESAI."
    exit 0
  fi
  sleep "$STEP"
done
die "trader belum siap setelah 20 menit, cek log"
