#!/usr/bin/env bash
# =============================================================================
# AdhanBox — Raspberry Pi 3 B Automated Setup Script
# Installs mpv, ALSA tools, Avahi (mDNS), Python venv, systemd auto-start
# service (adhanbox.service), and sets the device hostname to azan.local.
#
# Usage:
#   chmod +x setup_pi.sh
#   sudo ./setup_pi.sh
# =============================================================================
set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "Please run this script with sudo: sudo ./setup_pi.sh"
  exit 1
fi

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_USER="${SUDO_USER:-pi}"
APP_GROUP="$(id -gn "${APP_USER}")"
HOSTNAME_TARGET="azan"
SERVICE_NAME="adhanbox.service"

echo "==> Installing system dependencies (mpv, mpg123, alsa-utils, avahi-daemon, python3-venv)..."
apt-get update -y
apt-get install -y \
  mpv \
  mpg123 \
  alsa-utils \
  avahi-daemon \
  python3 \
  python3-venv \
  python3-pip

echo "==> Configuring hostname to '${HOSTNAME_TARGET}' (${HOSTNAME_TARGET}.local)..."
if command -v hostnamectl >/dev/null 2>&1; then
  hostnamectl set-hostname "${HOSTNAME_TARGET}"
else
  echo "${HOSTNAME_TARGET}" > /etc/hostname
fi

if grep -qE '^127\.0\.1\.1\s' /etc/hosts; then
  sed -i -E "s/^127\.0\.1\.1\s+.*/127.0.1.1\t${HOSTNAME_TARGET}/" /etc/hosts
else
  printf "127.0.1.1\t%s\n" "${HOSTNAME_TARGET}" >> /etc/hosts
fi

systemctl enable avahi-daemon
systemctl restart avahi-daemon

echo "==> Ensuring '${APP_USER}' belongs to the 'audio' group..."
usermod -aG audio "${APP_USER}" || true

echo "==> Setting up Python virtual environment in ${APP_DIR}/.venv..."
sudo -u "${APP_USER}" mkdir -p "${APP_DIR}/audio"
sudo -u "${APP_USER}" python3 -m venv "${APP_DIR}/.venv"
sudo -u "${APP_USER}" "${APP_DIR}/.venv/bin/pip" install --upgrade pip
sudo -u "${APP_USER}" "${APP_DIR}/.venv/bin/pip" install -r "${APP_DIR}/requirements.txt"

echo "==> Writing systemd unit /etc/systemd/system/${SERVICE_NAME}..."
cat > "/etc/systemd/system/${SERVICE_NAME}" <<EOF
[Unit]
Description=AdhanBox Offline Prayer Scheduler & Audio Server
After=network-online.target sound.target
Wants=network-online.target

[Service]
Type=simple
User=${APP_USER}
Group=${APP_GROUP}
SupplementaryGroups=audio
WorkingDirectory=${APP_DIR}
Environment="PYTHONUNBUFFERED=1"
ExecStart=${APP_DIR}/.venv/bin/uvicorn main:app --host 0.0.0.0 --port 8000
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

echo "==> Enabling and starting ${SERVICE_NAME}..."
systemctl daemon-reload
systemctl enable "${SERVICE_NAME}"
systemctl restart "${SERVICE_NAME}"

echo ""
echo "=================================================================="
echo " AdhanBox setup complete!"
echo " Service status : sudo systemctl status ${SERVICE_NAME}"
echo " Live logs      : journalctl -u ${SERVICE_NAME} -f"
echo " Local Web UI   : http://${HOSTNAME_TARGET}.local:8000"
echo "=================================================================="
echo "Note: Reboot once if '${HOSTNAME_TARGET}.local' does not resolve immediately."
