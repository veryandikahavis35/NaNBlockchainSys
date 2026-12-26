#!/usr/bin/env bash
# Runs ON THE VPS (Ubuntu x86_64), called by 1-pasang.ps1, 2-pindah.ps1 and 4-perbarui.ps1.
#   sudo bash setup-vps.sh pasang   install Node + code + .env + service (does NOT start the trader)
#   sudo bash setup-vps.sh perbarui  new code for a running trader; goes back to the old code if it does not start
#   sudo bash setup-vps.sh pindah   put the targets/ data in place, then start the trader
#   sudo bash setup-vps.sh dompet   make the bot's own wallet for MAINNET (once); prints only its address
#   sudo bash setup-vps.sh web DOMAIN  open the dashboard on https://DOMAIN through nginx (other sites are not touched)
# No port is opened, except by "web". Paper trading, except MAINNET: after "dompet" and the user's /mainnetlanjut on Telegram the trader
# also trades D4CS with real money from that wallet (see scripts/paper-caller.ts). The key file never leaves the VPS.
set -euo pipefail

APP="${APP:-/opt/solbot}"
WAIT="${WAIT:-900}"; STEP="${STEP:-10}"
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
    (umask 077; tr -d '\r' < "$SRC/solbot.env" | grep -E '^(SOLANA_RPC_URL|SOLANA_WS_URL|RPC_MAX_RPS|HELIUS_[A-Z_]+|TELEGRAM_BOT_TOKEN|TELEGRAM_ALLOWED_CHAT_IDS|PAPER_[A-Z_]+|REAL_[A-Z_]+|TRADING_MODE|LIVE_PASSWORD|SOLANA_RPC_FALLBACK_URL|DASHBOARD_[A-Z_]+)=' > "$APP/.env.baru") || die ".env tidak berisi variabel yang dibutuhkan"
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
Description=Solana paper trader (+ mainnet D4CS bila dinyalakan lewat Telegram)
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
  # Dashboard (read-only, localhost only). Only installed when DASHBOARD_PASSWORD (min 12 chars) is in .env.
  if grep -qE '^DASHBOARD_PASSWORD=.{12,}' "$APP/.env"; then
    cat > "/etc/systemd/system/$SVC-dashboard.service" <<EOF2
[Unit]
Description=Dashboard pemantau bot (hanya baca, localhost)
After=network-online.target

[Service]
User=$SVC
Group=$SVC
WorkingDirectory=$APP
Environment=TZ=Asia/Jakarta
Environment=PATH=$NODE_DIR/bin:/usr/bin:/bin
ExecStart=$NODE_DIR/bin/node node_modules/tsx/dist/cli.mjs --env-file=.env apps/dashboard/src/server.ts
Restart=always
RestartSec=10
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
EOF2
    DASH=1
  else
    DASH=0
    echo "      Dashboard: DASHBOARD_PASSWORD kosong atau kurang dari 12 karakter, dashboard TIDAK dipasang."
  fi
  systemctl daemon-reload
  if [ "$DASH" = 1 ]; then
    systemctl enable --now "$SVC-dashboard" >/dev/null
    echo "      Dashboard menyala di 127.0.0.1:4100. Dari laptop: ssh -L 4100:127.0.0.1:4100 <user>@<vps>, lalu buka http://localhost:4100"
  fi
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

# The bot's own wallet for MAINNET: a new random key, readable only by root and the service, never printed.
dompet() {
  local d=/etc/solbot f=/etc/solbot/mainnet-wallet.json addr
  [ -x "$NODE_DIR/bin/node" ] || die "jalankan 1-pasang.ps1 dulu"
  id "$SVC" >/dev/null 2>&1 || die "user $SVC belum ada; jalankan 1-pasang.ps1 dulu"
  [ -e "$f" ] && die "dompet sudah ada ($f); tidak ditimpa supaya isinya tidak hilang"
  install -d -m 750 -o root -g "$SVC" "$d"
  addr="$(umask 077; F="$f" "$NODE_DIR/bin/node" -e '
    const { generateKeyPairSync } = require("node:crypto"), fs = require("node:fs");
    const j = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
    const d = Buffer.from(j.d, "base64url"), x = Buffer.from(j.x, "base64url");
    fs.writeFileSync(process.env.F, JSON.stringify([...d, ...x]), { flag: "wx", mode: 0o400 });
    d.fill(0);
    const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    let n = BigInt("0x" + x.toString("hex")), o = "";
    while (n) { o = A[Number(n % 58n)] + o; n /= 58n; }
    for (const b of x) { if (b) break; o = "1" + o; }
    process.stdout.write(o);')" || die "dompet gagal dibuat"
  chown "root:$SVC" "$f"; chmod 440 "$f"
  echo "DOMPET DIBUAT. Alamatnya (boleh dibagikan, untuk mengisi SOL):"
  echo
  echo "  $addr"
  echo
  echo "Kunci rahasianya ada di $f dan tidak ditampilkan."
  echo "Isi alamat itu dengan SOL, lalu: sudo systemctl restart $SVC (saat tidak ada posisi terbuka), lalu /mainnetlanjut di Telegram."
}

# Tokens bought since the trader started whose sell is not in all three CSVs yet (only for version 1, which lost them in a restart).
open_mints() {
  local f t m g
  for f in "$APP"/targets/paper-*-live-exit240.csv; do
    awk -F, -v s="$START" '/,BUY,/ && $1 >= s { print $1, $2 }' "$f" | while read -r t m; do
      for g in "$f" "${f%.csv}-real.csv" "${f%.csv}-cicil.csv"; do
        awk -F, -v t="$t" -v m="$m" '$2 == m && $1 >= t && /,SELL,/ { ok = 1 } END { exit !ok }' "$g" || echo "$m"
      done
    done
  done | sort -u
}
KODE="package.json package-lock.json tsconfig.json tsconfig.base.json packages apps scripts"
perbarui() {
  [ -f "$SRC/solbot-kode.tgz" ] || die "solbot-kode.tgz tidak ada"
  [ -f "$APP/.env" ] || die "jalankan 1-pasang.ps1 dulu"
  export PATH="$NODE_DIR/bin:$PATH"
  local new left o since
  new="$(mktemp -d)"; tar -xzf "$SRC/solbot-kode.tgz" -C "$new" --no-same-owner
  cmp -s "$new/package-lock.json" "$APP/package-lock.json" || die "paket npm berubah; pakai 1-pasang.ps1 lalu restart"
  if systemctl is-active --quiet "$SVC" && [ ! -f "$APP/targets/paper-positions.json" ]; then
    # TZ=UTC: GNU date cannot parse the "WIB" that systemctl prints on this VPS.
    START="$(date -u -d "$(TZ=UTC systemctl show "$SVC" -p ActiveEnterTimestamp --value)" +%Y-%m-%dT%H:%M:%S)"
    left=$WAIT
    while o="$(open_mints)"; [ -n "$o" ]; do
      [ "$left" -gt 0 ] || die "masih ada posisi terbuka; belum diperbarui, trader lama tetap jalan. Ulangi nanti."
      echo "Menunggu posisi terbuka selesai: $(echo "$o" | wc -l) token"
      sleep "$STEP"; left=$((left - STEP))
    done
  fi
  # Real-money positions survive a restart too, but a sell must not wait for one: update only when there is none.
  if systemctl is-active --quiet "$SVC"; then
    left=$WAIT
    while grep -q '"mint"' "$APP/targets/mainnet.json" 2>/dev/null; do
      [ "$left" -gt 0 ] || die "masih ada posisi uang asli; belum diperbarui, trader lama tetap jalan. Ulangi nanti."
      echo "Menunggu posisi uang asli selesai"
      sleep "$STEP"; left=$((left - STEP))
    done
  fi
  # shellcheck disable=SC2086
  tar -czf "$APP/kode-sebelum.tgz" -C "$APP" $KODE
  cp -a "$APP/targets/paper-goal.json" "$APP/paper-goal.sebelum.json" 2>/dev/null || true
  since="$(date '+%Y-%m-%d %H:%M:%S')"
  systemctl stop "$SVC"
  cp -r "$new"/. "$APP/"; rm -rf "$new"
  systemctl start "$SVC"
  if [ -f "/etc/systemd/system/$SVC-dashboard.service" ]; then systemctl restart "$SVC-dashboard" || true; fi
  for _ in $(seq 1 12); do
    sleep "$STEP"
    if journalctl -u "$SVC" --since "$since" -o cat --no-pager | grep -F 'Memantau semua target' >/dev/null; then
      journalctl -u "$SVC" --since "$since" -o cat --no-pager | grep -E 'TARGET|POSISI DILANJUTKAN|peringatan' || true
      echo "PERBARUI SELESAI. Trader memakai kode baru."
      return
    fi
  done
  journalctl -u "$SVC" --since "$since" -n 30 -o cat --no-pager || true
  systemctl stop "$SVC"; tar -xzf "$APP/kode-sebelum.tgz" -C "$APP" --no-same-owner; systemctl start "$SVC"
  die "kode baru tidak mau jalan; kode lama sudah dikembalikan dan dinyalakan lagi"
}

# The dashboard on the internet: its own nginx file and its own certificate. Other sites on this VPS stay as they are.
web() {
  local d="${1:-}" conf="${NGX:-/etc/nginx}/conf.d/$SVC-dashboard.conf" live="${LE:-/etc/letsencrypt}/live" port
  [[ "$d" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?\.[a-z]+$ ]] || die "pakai: setup-vps.sh web nama.domain.com"
  systemctl is-active --quiet "$SVC-dashboard" || die "dashboard belum jalan; isi DASHBOARD_PASSWORD (minimal 12 karakter) lalu jalankan pasang"
  export DEBIAN_FRONTEND=noninteractive
  command -v nginx >/dev/null && command -v certbot >/dev/null || { apt-get update -qq; apt-get install -y -qq nginx certbot python3-certbot-nginx >/dev/null; }
  nginx -t -q || die "konfigurasi nginx yang sudah ada bermasalah; tidak diubah"
  if nginx -T 2>/dev/null | awk -v own="$conf:" '/^# configuration file/ { skip = ($4 == own) } !skip' | grep -E '^[[:space:]]*server_name' | tr -s ' ;\t' '\n' | grep -Fx "$d" >/dev/null; then
    die "$d sudah dipakai situs lain di VPS ini"
  fi
  getent hosts "$d" >/dev/null || die "$d belum mengarah ke mana pun (DNS)"
  port="$(sed -n 's/^DASHBOARD_PORT=\([0-9][0-9]*\)$/\1/p' "$APP/.env" | tail -1)"; port="${port:-4100}"

  if [ ! -f "$live/$SVC-dashboard/fullchain.pem" ] || ! grep -qF "server_name $d;" "$conf" 2>/dev/null; then
    [ -f "$conf" ] && cp "$conf" "$conf.lama"
    printf 'server {\n  listen 80;\n  server_name %s;\n  return 404;\n}\n' "$d" > "$conf"
    if ! { nginx -t -q && systemctl reload nginx && certbot certonly --nginx --non-interactive --cert-name "$SVC-dashboard" -d "$d"; }; then
      rm -f "$conf"; [ -f "$conf.lama" ] && mv "$conf.lama" "$conf"
      systemctl reload nginx || true
      die "sertifikat HTTPS gagal dibuat; nginx dikembalikan seperti semula"
    fi
    rm -f "$conf.lama"
  fi
  # The cookie only over HTTPS, and the login limit per visitor instead of one for everybody.
  for v in DASHBOARD_SECURE_COOKIE DASHBOARD_TRUST_PROXY; do
    sed -i "/^$v=/d" "$APP/.env"; [ -z "$(tail -c1 "$APP/.env")" ] || echo >> "$APP/.env"; echo "$v=1" >> "$APP/.env"
  done
  systemctl restart "$SVC-dashboard"
  cat > "$conf" <<EOF3
server {
  listen 80;
  server_name $d;
  return 301 https://\$host\$request_uri;
}
server {
  listen 443 ssl;
  server_name $d;
  ssl_certificate $live/$SVC-dashboard/fullchain.pem;
  ssl_certificate_key $live/$SVC-dashboard/privkey.pem;
  location / {
    proxy_pass http://127.0.0.1:$port;
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
  }
}
EOF3
  if ! nginx -t -q; then rm -f "$conf"; systemctl reload nginx || true; die "konfigurasi baru ditolak nginx; dihapus lagi, situs lain tidak berubah"; fi
  systemctl reload nginx
  echo "DASHBOARD TERBUKA: https://$d (login dengan DASHBOARD_PASSWORD)"
}

case "${1:-}" in
  pasang) pasang ;;
  pindah) pindah ;;
  perbarui) perbarui ;;
  dompet) dompet ;;
  web) web "${2:-}" ;;
  *) die "pakai: setup-vps.sh pasang|pindah|perbarui|dompet|web" ;;
esac
