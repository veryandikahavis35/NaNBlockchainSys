# Windows setup

Checked on this PC (2026-12-06): Windows 11 Pro, 64 GB RAM, 24 logical CPUs, ~580 GB free on D: — above the recommended spec.
**Missing:** Node.js, Docker Desktop, WSL2. Git 2.54 is installed.

## Install (PowerShell as Administrator)
1. WSL2: `wsl --install` → reboot.
2. Node.js LTS: `winget install OpenJS.NodeJS.LTS`
3. Docker Desktop: `winget install Docker.DockerDesktop` → start it, enable "Use WSL 2 based engine".
4. Open a new terminal and check: `node -v`, `npm -v`, `docker compose version`.

## Power and network
- Settings → System → Power → Screen and sleep: "Never" sleep while monitoring.
- Do not port-forward 4000/4001/5432/6379. All services bind to 127.0.0.1.
- Back up Postgres: `docker exec swi-postgres pg_dump -U swi swi > backups/swi-YYYYMMDD.sql`
