#!/usr/bin/env bash
# Runs ON THE VPS (Ubuntu x86_64), called by 1-pasang.ps1 and 2-pindah.ps1.
#   sudo bash setup-vps.sh pasang   install Node + code + .env + service (does NOT start the trader)
#   sudo bash setup-vps.sh pindah   put the targets/ data in place, then start the trader
# Paper trading only: no private key, no signing, and no port is opened.
set -euo pipefail

APP=/opt/solbot
SVC=solbot
NODE_VER=v22.24.0
NODE_SHA=d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2
NODE_DIR=/opt/node-$NODE_VER
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

die() { echo "GAGAL: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || die "jalankan dengan sudo"

pasang() {
  [ "$(uname -m)" = x86_64 ] || die "VPS ini bukan x86_64"
  command -v apt-get >/dev/null || die "VPS ini bukan Ubuntu/Debian"
  [ -f "$SRC/solbot-kode.tgz" ] || die "solbot-kode.tgz tidak ada"

  echo "[1/5] Paket dasar"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq curl ca-certificates xz-utils tar >/dev/null

  echo "[2/5] Node.js $NODE_VER"
  if [ ! -x "$NODE_DIR/bin/node" ]; then
    tmp="$(mktemp -d)"
    curl -fsSL --retry 3 -o "$tmp/node.tar.xz" "https://nodejs.org/dist/$NODE_VER/node-$NODE_VER-linux-x64.tar.xz"
    echo "$NODE_SHA  $tmp/node.tar.xz" | sha256sum -c - >/dev/null || die "checksum Node tidak cocok"
    rm -rf "$NODE_DIR.baru"; mkdir -p "$NODE_DIR.baru"
    tar -xJf "$tmp/node.tar.xz" -C "$NODE_DIR.baru" --strip-components=1 --no-same-owner
    mv "$NODE_DIR.baru" "$NODE_DIR"
    rm -rf "$tmp"
  fi
  export PATH="$NODE_DIR/bin:$PATH"

  echo "[3/5] Kode trader"
  id "$SVC" >/dev/null 2>&1 || useradd --system --home-dir "$APP" --shell /usr/sbin/nologin "$SVC"
  mkdir -p "$APP"
  tar -xzf "$SRC/solbot-kode.tgz" -C "$APP" --no-same-owner
  (cd "$APP" && npm ci --no-audit --no-fund --loglevel=error)
  mkdir -p "$APP/targets"
  chown -R "$SVC:$SVC" "$APP/targets"

  echo "[4/5] .env (hanya variabel yang dipakai trader)"
  if [ -f "$SRC/solbot.env" ]; then
    (umask 077; tr -d '\r' < "$SRC/solbot.env" | grep -E '^(SOLANA_RPC_URL|SOLANA_WS_URL|RPC_MAX_RPS|TELEGRAM_BOT_TOKEN|TELEGRAM_ALLOWED_CHAT_IDS|PAPER_[A-Z_]+|REAL_[A-Z_]+)=' > "$APP/.env.baru") || die ".env tidak berisi variabel yang dibutuhkan"
    mv "$APP/.env.baru" "$APP/.env"
    shred -u "$SRC/solbot.env" 2>/dev/null || rm -f "$SRC/solbot.env"
  fi
  [ -f "$APP/.env" ] || die ".env belum ada"
  chown "root:$SVC" "$APP/.env"; chmod 640 "$APP/.env"
  for v in SOLANA_RPC_URL SOLANA_WS_URL TELEGRAM_BOT_TOKEN TELEGRAM_ALLOWED_CHAT_IDS; do
    if grep -qE "^$v=.+" "$APP/.env"; then echo "      $v: ada"; else echo "      $v: KOSONG"; fi
  done

  echo "[5/5] Service"
  timedatectl set-ntp true 2>/dev/null || true
  cat > "/etc/systemd/system/$SVC.service" <<EOF
[Unit]
Description=Solana paper trader (simulasi, tanpa signing)
Wants=network-online.target
After=network-online.target
StartLimitIntervalSec=0

[Service]
User=$SVC
Group=$SVC
WorkingDirectory=$APP
Environment=PAPER_DELAY_SEC=0 PAPER_EXIT_AT_SEC=240
Environment=TZ=Asia/Jakarta
Environment=PATH=$NODE_DIR/bin:/usr/bin:/bin
ExecStart=$NODE_DIR/bin/node node_modules/tsx/dist/cli.mjs --env-file=.env scripts/paper-caller.ts live 0
Restart=always
RestartSec=10
KillSignal=SIGINT
KillMode=mixed
TimeoutStopSec=30
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ReadWritePaths=$APP/targets

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  echo
  echo "PASANG SELESAI."
  if systemctl is-active --quiet "$SVC"; then
    echo "Trader di VPS masih memakai kode lama. Saat tidak ada posisi terbuka: sudo systemctl restart $SVC"
  else
    echo "Trader di VPS BELUM dijalankan. Lanjut ke 2-pindah.ps1."
  fi
}

pindah() {
  [ -f "/etc/systemd/system/$SVC.service" ] || die "jalankan 1-pasang.ps1 dulu"
  [ -f "$SRC/solbot-data.tgz" ] || die "solbot-data.tgz tidak ada"
  # Never overwrite results the VPS is already producing.
  if systemctl is-active --quiet "$SVC"; then die "trader di VPS sudah jalan; data VPS tidak ditimpa"; fi
  if [ -f "$APP/targets/paper-goal.json" ]; then
    b="$APP/targets-cadangan-$(date +%Y%m%d-%H%M%S)"
    cp -a "$APP/targets" "$b"; echo "Data lama di VPS disalin ke $b"
  fi
  tar -xzf "$SRC/solbot-data.tgz" -C "$APP" --no-same-owner
  [ -f "$APP/targets/paper-goal.json" ] || die "paper-goal.json tidak ikut terkirim"
  chown -R "$SVC:$SVC" "$APP/targets"
  systemctl enable --quiet "$SVC"
  systemctl start "$SVC"
  rm -f "$SRC/solbot-data.tgz"
  sleep 15
  systemctl is-active --quiet "$SVC" || { journalctl -u "$SVC" -n 30 --no-pager -o cat; die "trader tidak mau jalan"; }
  journalctl -u "$SVC" -n 15 --no-pager -o cat
  echo
  echo "PINDAH SELESAI. Trader jalan di VPS dan menyala sendiri setelah VPS restart."
}

case "${1:-}" in
  pasang) pasang ;;
  pindah) pindah ;;
  *) die "pakai: setup-vps.sh pasang|pindah" ;;
esac
