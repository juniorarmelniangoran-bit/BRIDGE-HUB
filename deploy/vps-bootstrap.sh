#!/usr/bin/env bash
#
# Sibidi by Coris Labs: turn a fresh Ubuntu 24.04 VPS into a hardened Sibidi server.
# Safe to run again at any time, for example to update Sibidi.
#
#   scp deploy/vps-bootstrap.sh root@VPS_IP:/root/
#   ssh root@VPS_IP "SIBIDI_DOMAIN=... REPO_URL=... BRIDGE_USERS=name:token bash /root/vps-bootstrap.sh"
#
# Settings, read from the environment first, then from NAME=value lines in /etc/sibidi/settings:
#   BRIDGE_USERS               name:token pairs separated by commas  \ at least one of
#   BRIDGE_INVITE_CODE         one shared access code                / these two
#   SIBIDI_DOMAIN              public domain whose DNS A record points to this server
#   REPO_URL                   git repository to install (first run only)
#   SIBIDI_TRUST_PRIVATE_KEY   optional Ed25519 key; generated in data/ when missing
#   SIBIDI_RATE_LIMIT_MCP...   optional limits, see LIMIT_SETTINGS below and README.md
#
# This script never writes your secrets to a file. To avoid passing them on every run, create
# /etc/sibidi/settings yourself; the script makes it readable by root only.
#
# After this script, root can no longer log in over SSH. Use: ssh sibidi@VPS_IP (sudo needs no password).

set -Eeuo pipefail
umask 022

readonly APP_USER=sibidi
readonly APP_DIR=/opt/sibidi
readonly SETTINGS_FILE=/etc/sibidi/settings
readonly AUTHORIZED_KEYS=/home/sibidi/.ssh/authorized_keys
readonly SSHD_DROPIN=/etc/ssh/sshd_config.d/00-sibidi-hardening.conf
readonly HEALTH_URL=http://127.0.0.1:8787/health
readonly CONTAINER_UID=1000 # the "node" user of the official Node image
readonly MIN_SECRET_LENGTH=16
readonly LIMIT_SETTINGS=(
  SIBIDI_RATE_LIMIT_MCP
  SIBIDI_RATE_LIMIT_TRUST
  SIBIDI_RATE_LIMIT_VERIFY
  SIBIDI_RATE_LIMIT_WS
  SIBIDI_RATE_LIMIT_WINDOW_SECONDS
  SIBIDI_TRUSTED_PROXIES
  SIBIDI_MAX_WORKSPACE_MB
  SIBIDI_WORKSPACE_GRACE_MINUTES
)

log() { printf '\n[sibidi] %s\n' "$*"; }
warn() { printf '[sibidi] WARNING: %s\n' "$*" >&2; }
die() {
  printf '[sibidi] ERROR: %s\n' "$*" >&2
  exit 1
}

# --- Checks made before anything on the server is changed ---

load_setting() {
  local name=$1 value
  if [[ -n ${!name:-} || ! -f $SETTINGS_FILE ]]; then return 0; fi
  value=$(sed -n "s/^${name}=//p" "$SETTINGS_FILE" | tail -n 1 | tr -d '\r')
  value=${value#\"}
  value=${value%\"}
  if [[ -n $value ]]; then export "$name=$value"; fi
}

load_settings() {
  local name
  if [[ -f $SETTINGS_FILE ]]; then chmod 600 "$SETTINGS_FILE"; fi
  for name in BRIDGE_USERS BRIDGE_INVITE_CODE SIBIDI_DOMAIN REPO_URL SIBIDI_TRUST_PRIVATE_KEY "${LIMIT_SETTINGS[@]}"; do
    load_setting "$name"
  done
}

# Sibidi refuses to start with an invalid limit. Found out later, a typo would take a running server down.
check_limits() {
  local name
  for name in "${LIMIT_SETTINGS[@]}"; do
    [[ ${!name:-0} =~ ^[0-9]+(\.[0-9]+)?$ ]] || die "$name must be a plain number, for example 100."
  done
  [[ ! ${SIBIDI_RATE_LIMIT_WINDOW_SECONDS:-60} =~ ^0 ]] || die "SIBIDI_RATE_LIMIT_WINDOW_SECONDS must be at least 1."
}

# Anyone who can reach a server in open mode can read and write the connected folders.
check_authentication() {
  local users=${BRIDGE_USERS:-} code=${BRIDGE_INVITE_CODE:-} entry token
  local hint="Generate one with: openssl rand -hex 24"
  if [[ -z $users && -z $code ]]; then
    die "Refusing to expose Sibidi in open mode. Set BRIDGE_USERS (name:token) or BRIDGE_INVITE_CODE. $hint"
  fi
  if [[ -n $users ]]; then
    local -a entries
    local seen=" "
    IFS=',' read -r -a entries <<<"$users"
    for entry in "${entries[@]}"; do
      # The value is not printed: it may contain a token.
      [[ $entry =~ ^[^:[:space:]]+:[^[:space:]]+$ ]] ||
        die "BRIDGE_USERS is malformed. Expected name:token,name:token without spaces."
      token=${entry#*:}
      ((${#token} >= MIN_SECRET_LENGTH)) ||
        die "The token of \"${entry%%:*}\" is shorter than $MIN_SECRET_LENGTH characters. $hint"
      [[ $seen != *" $token "* ]] || die "\"${entry%%:*}\" has the same token as another user. $hint"
      seen+="$token "
    done
  elif ((${#code} < MIN_SECRET_LENGTH)); then
    die "BRIDGE_INVITE_CODE is shorter than $MIN_SECRET_LENGTH characters. $hint"
  fi
}

check_source() {
  if [[ -d $APP_DIR/.git || -f $APP_DIR/docker-compose.yml || -n ${REPO_URL:-} ]]; then return 0; fi
  die "REPO_URL is not set and $APP_DIR contains no copy of Sibidi."
}

preflight() {
  [[ $EUID -eq 0 ]] || die "Run this script as root, or with sudo."
  # shellcheck source=/dev/null
  . /etc/os-release
  [[ ${ID:-} == ubuntu ]] || die "This script supports Ubuntu only (found: ${ID:-unknown})."
  [[ ${VERSION_ID:-} == 24.04 ]] || warn "Written for Ubuntu 24.04, found ${VERSION_ID:-unknown}."
  load_settings
  check_authentication
  check_limits
  check_source
  if [[ -z ${SIBIDI_DOMAIN:-} ]]; then
    warn "SIBIDI_DOMAIN is not set: Caddy will only answer on https://localhost."
  fi
}

# --- 1. Packages and user ---

apt_get() {
  DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a apt-get -y \
    -o DPkg::Lock::Timeout=600 \
    -o Dpkg::Options::=--force-confdef \
    -o Dpkg::Options::=--force-confold \
    "$@"
}

update_system() {
  log "Updating packages"
  if command -v cloud-init >/dev/null; then cloud-init status --wait >/dev/null 2>&1 || true; fi
  apt_get update
  apt_get upgrade
  apt_get install ca-certificates curl git openssh-server sudo ufw fail2ban python3-systemd
}

create_user() {
  log "Preparing the $APP_USER user"
  if ! id -u "$APP_USER" >/dev/null 2>&1; then
    adduser --disabled-password --gecos "" "$APP_USER"
  fi
  usermod -aG sudo "$APP_USER"

  # The user has no password. Without this rule nobody could administer the server once root login is off.
  local rule=/etc/sudoers.d/90-sibidi
  printf '%s ALL=(ALL) NOPASSWD:ALL\n' "$APP_USER" >"$rule.tmp"
  chmod 440 "$rule.tmp"
  visudo -cf "$rule.tmp" >/dev/null || die "The generated sudo rule is invalid."
  mv "$rule.tmp" "$rule"

  install -d -m 700 -o "$APP_USER" -g "$APP_USER" "${AUTHORIZED_KEYS%/*}"
  touch "$AUTHORIZED_KEYS"
  if [[ -f /root/.ssh/authorized_keys ]]; then
    local key
    while IFS= read -r key || [[ -n $key ]]; do
      if is_login_key "$key" && ! grep -qxF -- "$key" "$AUTHORIZED_KEYS"; then
        # An existing file may lack a final newline, which would glue two keys together.
        if [[ -s $AUTHORIZED_KEYS && -n $(tail -c 1 "$AUTHORIZED_KEYS") ]]; then echo >>"$AUTHORIZED_KEYS"; fi
        printf '%s\n' "$key" >>"$AUTHORIZED_KEYS"
      fi
    done </root/.ssh/authorized_keys
  fi
  chown "$APP_USER:$APP_USER" "$AUTHORIZED_KEYS"
  chmod 600 "$AUTHORIZED_KEYS"
}

# --- 2. SSH ---

# True for a line that gives a real shell. Several providers fill root's file with keys restricted by
# command="echo 'Please login as the user ubuntu'": ssh-keygen accepts them, but nobody can log in with them.
is_login_key() {
  local line=$1
  [[ $line =~ ^[[:space:]]*(#|$) || $line == *command=* ]] && return 1
  ssh-keygen -l -f - <<<"$line" >/dev/null 2>&1
}

count_login_keys() {
  local line count=0
  while IFS= read -r line || [[ -n $line ]]; do
    if is_login_key "$line"; then count=$((count + 1)); fi
  done <"$AUTHORIZED_KEYS"
  echo "$count"
}

harden_ssh() {
  log "Securing SSH"
  local keys effective
  keys=$(count_login_keys)
  ((keys > 0)) ||
    die "No usable SSH key in $AUTHORIZED_KEYS. SSH settings were left unchanged to avoid locking you out. Add your public key to that file and run this script again."

  mkdir -p /run/sshd
  effective=$(sshd -T)
  if grep -qiE '^allow(users|groups) ' <<<"$effective" &&
    ! grep -qiE "^allow(users|groups) (.* )?$APP_USER( |\$)" <<<"$effective"; then
    die "sshd only allows specific users or groups and $APP_USER is not one of them. SSH settings were left unchanged."
  fi

  # sshd keeps the first value it reads, so this file must sort before 50-cloud-init.conf.
  cat >"$SSHD_DROPIN" <<'CONF'
# Managed by Sibidi deploy/vps-bootstrap.sh
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
CONF
  if ! sshd -t; then
    rm -f "$SSHD_DROPIN"
    die "sshd rejected the new settings. They were removed."
  fi
  effective=$(sshd -T)
  if ! grep -qx 'permitrootlogin no' <<<"$effective" || ! grep -qx 'passwordauthentication no' <<<"$effective"; then
    rm -f "$SSHD_DROPIN"
    die "Another sshd setting overrides the hardening. Nothing was applied; check /etc/ssh/sshd_config."
  fi
  systemctl reload-or-restart ssh
  echo "Root and password logins are off. $keys key(s) can log in as $APP_USER."
}

# --- 3. Firewall and Fail2Ban ---

configure_firewall() {
  log "Configuring the firewall and Fail2Ban"
  local port
  ufw default deny incoming
  ufw default allow outgoing
  ufw allow 22/tcp
  ufw allow 80/tcp
  ufw allow 443/tcp
  # Keep a custom SSH port reachable, or enabling the firewall would cut access to the server.
  while read -r port; do
    if [[ $port != 22 ]]; then ufw allow "$port/tcp"; fi
  done < <(sshd -T | awk '$1 == "port" { print $2 }')
  ufw --force enable

  cat >/etc/fail2ban/jail.d/sibidi-sshd.local <<'CONF'
# Managed by Sibidi deploy/vps-bootstrap.sh
[sshd]
enabled = true
backend = systemd
maxretry = 5
findtime = 10m
bantime = 1h
CONF
  systemctl enable fail2ban
  systemctl restart fail2ban
}

# --- 4. Docker ---

install_docker() {
  if docker compose version >/dev/null 2>&1; then
    log "Docker is already installed"
  else
    log "Installing Docker"
    install -d -m 755 /etc/apt/keyrings
    curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
    chmod a+r /etc/apt/keyrings/docker.asc
    cat >/etc/apt/sources.list.d/docker.sources <<CONF
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: ${UBUNTU_CODENAME:-$VERSION_CODENAME}
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.asc
CONF
    apt_get update
    apt_get install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  fi
  systemctl enable --now docker
}

# --- 5. Sibidi ---

as_app_user() {
  sudo -H -u "$APP_USER" env GIT_TERMINAL_PROMPT=0 \
    GIT_SSH_COMMAND="ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new" "$@"
}

fetch_code() {
  if [[ -d $APP_DIR/.git ]]; then
    log "Updating the code in $APP_DIR"
    as_app_user git -C "$APP_DIR" pull --ff-only
  elif [[ -f $APP_DIR/docker-compose.yml ]]; then
    log "Using the files already in $APP_DIR (not a git repository)"
  else
    log "Cloning the repository into $APP_DIR"
    install -d -o "$APP_USER" -g "$APP_USER" "$APP_DIR"
    as_app_user git clone "$REPO_URL" "$APP_DIR" ||
      die "Cloning failed. If the repository is private, give $APP_USER a read-only deploy key and use its SSH address."
  fi
}

start_sibidi() {
  log "Starting Sibidi"
  cd "$APP_DIR"
  mkdir -p data
  chown -R "$CONTAINER_UID:$CONTAINER_UID" data
  chmod 700 data
  export BRIDGE_USERS BRIDGE_INVITE_CODE SIBIDI_DOMAIN SIBIDI_TRUST_PRIVATE_KEY
  if ! docker compose up -d --build --remove-orphans; then
    docker compose logs --tail 40 sibidi >&2 || true
    die "Sibidi did not start. The logs above give the reason."
  fi
}

verify_sibidi() {
  log "Checking $HEALTH_URL"
  local attempt health=""
  for attempt in {1..30}; do
    health=$(curl -fsS --max-time 5 "$HEALTH_URL" 2>/dev/null) && break
    health=""
    sleep 2
  done
  if [[ $health != *'"status":"ok"'* ]]; then
    docker compose logs --tail 40 sibidi >&2 || true
    die "Sibidi is not healthy after $attempt attempts."
  fi
  if [[ $health == *'"authMode":"open"'* ]]; then
    docker compose down
    die "Sibidi started in open mode and was stopped. Check BRIDGE_USERS."
  fi
  echo "$health"
}

print_summary() {
  log "Done"
  cat <<EOF
MCP endpoint:  https://${SIBIDI_DOMAIN:-localhost}/mcp

Before closing this session, check from another terminal that you can log in: ssh $APP_USER@<this server>

To monitor Sibidi every minute:
  echo '* * * * * root bash $APP_DIR/deploy/vps-healthcheck.sh' | sudo tee /etc/cron.d/sibidi-healthcheck

Back up $APP_DIR/data: losing trust-keypair.json invalidates every receipt already issued.
EOF
  if [[ -f /var/run/reboot-required ]]; then warn "The system updates need a reboot: sudo reboot"; fi
}

main() {
  trap 'echo "[sibidi] Stopped at line $LINENO. Fix the cause and run the script again." >&2' ERR
  cd /
  export BRIDGE_USERS=${BRIDGE_USERS:-} BRIDGE_INVITE_CODE=${BRIDGE_INVITE_CODE:-}
  export SIBIDI_DOMAIN=${SIBIDI_DOMAIN:-} SIBIDI_TRUST_PRIVATE_KEY=${SIBIDI_TRUST_PRIVATE_KEY:-}
  preflight
  update_system
  create_user
  harden_ssh
  configure_firewall
  install_docker
  fetch_code
  start_sibidi
  verify_sibidi
  print_summary
}

# Everything is defined above, so a partially transferred script does nothing. "exit" on the same line keeps
# bash from reading further if an update replaces this file while it runs.
main "$@"; exit
