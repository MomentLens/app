#!/usr/bin/env bash
# Sets up a fresh Ubuntu 24.04 server for MomentLens end to end: system packages, the
# Node, Bun, pnpm and Python versions the repo pins, the three users, the repo checkout and API build,
# Docker and the self-hosted Supabase stack (infra/supabase/setup.sh), the disk space photos land
# on, the systemd units, nginx, the firewall and TLS.
# Handbook §13 explains each step. Every step checks before it acts, so running the
# script again is safe, and running it again is also how the server picks up a new pin.
#
# It does not deploy later code changes (Handbook §13, "Deploying an update"), and it
# writes no secret but the key that signs links to this server's own files (FILES_SECRET), which it
# makes once. Fill in the rest of /etc/momentlens/api.env and worker.env yourself.
#
# Three users, so that a hole in one service stays in it (D-213). momentlens owns the checkout and
# builds it, and runs no service. momentlens-api and momentlens-worker each run one service, can
# edit no code, and are given only their own env file, which only root can read.
#
# From your own machine:
#   scp scripts/provision.sh root@SERVER_IP:/root/
#   ssh -t root@SERVER_IP 'bash /root/provision.sh --domain api.example.com --email you@example.com --mail-from noreply@example.com'
# Again on the dev server, for a new pin or a change to this file:
#   scp scripts/provision.sh momentlens:
#   ssh -t momentlens 'sudo bash provision.sh --domain api.momentlens.me'
# Or, logged in as a sudo user on the server:
#   sudo bash provision.sh --domain api.example.com --email you@example.com
#
#   --domain   hostname nginx serves and certbot certifies (required)
#   --email    Let's Encrypt account email. Passing it accepts Let's Encrypt's terms.
#              Leave it out to skip TLS until DNS points at this server.
#   --mail-from  sender address for Auth's emails. Passing it runs infra/supabase/setup.sh,
#              which asks for the Resend API key when run over ssh -t. A server that has
#              the stack already keeps its address, so there it can be left out.
#   --branch   branch to check out (default: the one the server is on, or main on a new server).
#              Its migrations go up first (server.mjs migrate --push), or this stops.
#   --repo     git URL to clone (default: the public MomentLens repo)

set -euo pipefail
umask 022

REPO_URL="https://github.com/MomentLens/app.git"
BRANCH="" # the one already checked out, or main on a new server
DOMAIN=""
EMAIL=""
MAIL_FROM=""

APP_USER="momentlens"
APP_HOME="/var/lib/momentlens" # kept outside the checkout so caches never land in the git tree
APP_DIR="/srv/momentlens"
# Root's own clone. Root runs setup.sh and installs deploy.sh from here, and never from the checkout,
# which the build user can edit (D-213). deploy.sh keeps its state in the same folder.
ROOT_REPO="/var/lib/momentlens-deploy/repo.git"
CONF_DIR="/etc/momentlens"
API_ENV="$CONF_DIR/api.env"
WORKER_ENV="$CONF_DIR/worker.env"
# The one file both services read before D-213. Its values are carried over once.
OLD_ENV="$APP_DIR/.env"
# Where photos land first (D-209), a disk space of its own, and the one file that holds it.
FILES_DIR="/var/lib/momentlens-files"
FILES_IMAGE="$FILES_DIR.img"
FILES_GROUP="momentlens-files"
# What the photo space leaves free for Postgres, Docker's images, builds and logs, and the least it
# is worth having: uploads go to R2 once 2 GB wait or under 2 GB is free.
FILES_LEAVE_GB=16
FILES_LEAST_GB=8
# Every open event holds a live connection (D-223), and a phone on one takes two of nginx's: from the
# phone, and to the API. The number is for each nginx process, and one process can end up with most of
# the phones, so it covers 14,000 of them alone (D-224). Ubuntu sets 768.
NGINX_CONNECTIONS=32768
# Files and connections that the API, and each nginx process, may have open.
OPEN_FILES=65536
API_KEYS="PORT SUPABASE_URL SUPABASE_PUBLISHABLE_KEY API_DATABASE_URL R2_ACCOUNT_ID R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY R2_BUCKET SENTRY_DSN SENTRY_ENVIRONMENT"
WORKER_KEYS="DATABASE_URL R2_ACCOUNT_ID R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY R2_BUCKET WORKER_SENTRY_DSN SENTRY_ENVIRONMENT"

log() { printf '\n==> %s\n' "$*"; }
note() { printf '    %s\n' "$*"; }
die() {
  printf '\nERROR: %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Usage: provision.sh --domain HOSTNAME [--email ADDRESS] [--mail-from ADDRESS] [--branch NAME] [--repo URL]
Run as root on a fresh Ubuntu 24.04 server. See the header of this file for details.
EOF
  exit "$1"
}

while [ $# -gt 0 ]; do
  case "$1" in
    -h | --help) usage 0 ;;
    --domain | --email | --mail-from | --branch | --repo)
      [ $# -ge 2 ] || die "$1 needs a value"
      case "$1" in
        --domain) DOMAIN="$2" ;;
        --email) EMAIL="$2" ;;
        --mail-from) MAIL_FROM="$2" ;;
        --branch) BRANCH="$2" ;;
        --repo) REPO_URL="$2" ;;
      esac
      shift 2
      ;;
    *) usage 1 ;;
  esac
done

# --- Preconditions ------------------------------------------------------------------

[ "$(id -u)" -eq 0 ] || die "Run as root, for example: sudo bash provision.sh --domain api.example.com"
[ -n "$DOMAIN" ] || usage 1
# The hostname goes into the nginx config, so accept hostname characters only.
[[ "$DOMAIN" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]] || die "Not a valid hostname: $DOMAIN"
if [ -n "$EMAIL" ]; then
  [[ "$EMAIL" =~ ^[^[:space:]@]+@[^[:space:]@]+$ ]] || die "Not a valid email address: $EMAIL"
fi

# shellcheck source=/dev/null
. /etc/os-release
if [ "${ID:-}" != "ubuntu" ] || [ "${VERSION_ID:-}" != "24.04" ]; then
  die "This script needs Ubuntu 24.04 LTS. This server runs ${PRETTY_NAME:-an unknown OS}."
fi

case "$(uname -m)" in
  x86_64) NODE_ARCH="x64" BUN_ARCH="x64" UV_ARCH="x86_64" ;;
  aarch64) NODE_ARCH="arm64" BUN_ARCH="aarch64" UV_ARCH="aarch64" ;;
  *) die "Unsupported CPU architecture: $(uname -m)" ;;
esac

# The sender address an earlier run gave Auth, so running this again also re-applies setup.sh.
STACK_ENV="/opt/supabase/docker/.env"
if [ -z "$MAIL_FROM" ] && [ -f "$STACK_ENV" ]; then
  MAIL_FROM="$(sed -n 's/^SMTP_ADMIN_EMAIL=//p' "$STACK_ENV" | tail -n 1)"
fi

# Oracle Cloud's Ubuntu images ship iptables rules that reject everything except SSH, and
# ufw conflicts with them, so on those images the firewall step edits iptables instead.
# Delete this detection and the Oracle branch of the firewall step once nothing runs on Oracle.
ORACLE_IMAGE=0
if grep -qs 'InstanceServices' /etc/iptables/rules.v4; then
  ORACLE_IMAGE=1
fi

as_app() {
  runuser -u "$APP_USER" -- env HOME="$APP_HOME" PATH="/usr/local/bin:/usr/bin:/bin" HUSKY=0 "$@"
}

# --- System packages -----------------------------------------------------------------

log "Installing system packages"
export DEBIAN_FRONTEND=noninteractive
export NEEDRESTART_MODE=a
apt-get update
apt-get -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold upgrade
packages=(ca-certificates curl openssl git xz-utils build-essential nginx python3 certbot python3-certbot-nginx)
if [ "$ORACLE_IMAGE" -eq 1 ]; then
  echo 'iptables-persistent iptables-persistent/autosave_v4 boolean true' | debconf-set-selections
  echo 'iptables-persistent iptables-persistent/autosave_v6 boolean true' | debconf-set-selections
  packages+=(iptables-persistent)
else
  packages+=(ufw)
fi
apt-get install -y --no-install-recommends "${packages[@]}"

if [ -n "$MAIL_FROM" ]; then
  # Docker's own apt repository, because the self-hosted Supabase compose file needs Compose
  # 2.24.4 or later for the !reset and !override tags in infra/supabase.
  log "Installing Docker"
  if ! command -v docker >/dev/null || ! docker compose version >/dev/null 2>&1; then
    install -m 0755 -d /etc/apt/keyrings
    curl -fsSL --retry 3 https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
    chmod a+r /etc/apt/keyrings/docker.asc
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${UBUNTU_CODENAME:-$VERSION_CODENAME} stable" >/etc/apt/sources.list.d/docker.list
    apt-get update
    apt-get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
  fi
  systemctl enable --now docker
  note "$(docker compose version)"
fi

# Ubuntu installs its security updates soon after every boot. This server boots for an hour or two
# of work at a time, so they competed with it. Ninety minutes after boot, once for each boot, they
# still run on a long session, and on demo day they are done a day before (the server starts 30
# hours ahead, hb §13.3.2).
log "Putting unattended upgrades 90 minutes after boot"
for timer in apt-daily:80min apt-daily-upgrade:90min; do
  install -d -m 755 "/etc/systemd/system/${timer%%:*}.timer.d"
  cat >"/etc/systemd/system/${timer%%:*}.timer.d/momentlens.conf" <<EOF
[Timer]
OnCalendar=
OnBootSec=${timer##*:}
RandomizedDelaySec=0
Persistent=false
EOF
done
systemctl daemon-reload
systemctl restart apt-daily.timer apt-daily-upgrade.timer

# --- Users and checkout --------------------------------------------------------------

for user in momentlens-api momentlens-worker; do
  log "Creating the $user service user"
  id -u "$user" >/dev/null 2>&1 ||
    adduser --system --group --no-create-home --home /nonexistent --shell /usr/sbin/nologin "$user"
done

log "Creating the $APP_USER build user"
if ! id -u "$APP_USER" >/dev/null 2>&1; then
  adduser --system --group --home "$APP_HOME" --shell /usr/sbin/nologin "$APP_USER"
fi
# 751: the worker reads its face model from .insightface in here, and nobody can list the rest.
install -d -o "$APP_USER" -g "$APP_USER" -m 751 "$APP_HOME"
install -d -o "$APP_USER" -g "$APP_USER" -m 755 "$APP_DIR"

if [ -z "$BRANCH" ]; then
  BRANCH="main"
  if [ -d "$APP_DIR/.git" ]; then
    BRANCH="$(as_app git -C "$APP_DIR" rev-parse --abbrev-ref HEAD)"
    [ "$BRANCH" != HEAD ] || die "The checkout is on no branch, after a deploy that went back. Pass --branch NAME."
  fi
fi

log "Fetching $BRANCH from $REPO_URL"
install -d -m 700 "${ROOT_REPO%/*}"
[ -d "$ROOT_REPO" ] || git init -q --bare "$ROOT_REPO"
git -C "$ROOT_REPO" fetch -q --depth 1 "$REPO_URL" "refs/heads/$BRANCH"
CHECKED="$(git -C "$ROOT_REPO" rev-parse FETCH_HEAD)"

# The services restart below, so the database has to hold what this branch needs. A new server has
# no migrations yet, and its API waits for them (Handbook §13.3.2).
applied="$(docker exec supabase-db psql -U postgres -d postgres -tAc \
  'select version from supabase_migrations.schema_migrations' 2>/dev/null || true)"
if [ -n "$applied" ]; then
  unpushed=""
  for file in $(git -C "$ROOT_REPO" ls-tree --name-only "$CHECKED" supabase/migrations/); do
    name="${file##*/}"
    case "$name" in
      *.sql) printf '%s\n' "$applied" | grep -x "${name%%_*}" >/dev/null || unpushed="$unpushed $name" ;;
    esac
  done
  [ -z "$unpushed" ] ||
    die "The database lacks:$unpushed. From a checkout of $BRANCH, run: node scripts/server.mjs migrate --push. Then run this again. Both services still run as they were."
fi

log "Checking out $BRANCH"
if [ -d "$APP_DIR/.git" ]; then
  as_app git -C "$APP_DIR" fetch --prune origin
  as_app git -C "$APP_DIR" checkout "$BRANCH"
  as_app git -C "$APP_DIR" merge --ff-only "$CHECKED"
elif [ -z "$(ls -A "$APP_DIR")" ]; then
  as_app git clone --branch "$BRANCH" "$REPO_URL" "$APP_DIR"
else
  die "$APP_DIR is not empty and is not a git checkout. Move its contents aside and run again."
fi

# --- The photo space -----------------------------------------------------------------

# One file, FILES_IMAGE, holds a file system of its own, so photos can never use up the space
# Postgres needs, and Postgres can never use up theirs. The whole size is taken at once. To change
# the size, wait until `server.mjs status` shows nothing waiting, stop the services, delete the file
# and run this again: everything in it is in R2 by then.
#
#   temp/      nginx's half-sent uploads
#   incoming/  finished uploads that nobody has claimed yet
#   waiting/   files that are not in R2 yet. Completion links an upload in here, and the worker
#              writes here
#   kept/      files that are in R2 too. The oldest go first when space runs low
#   notes/     the copier's own notes of copies it has started
#   status/    copier.json, which the copier writes every second
#
# A file's path inside incoming/, waiting/ and kept/ is its object key. The folder is the only
# record of where a file is.
#
# status/copier.json is the one place that says whether new files go to this disk:
#   {"boot": "<boot id>", "at": <seconds>, "accepting": true, "held": false}
# `at` is CLOCK_MONOTONIC, which no clock change moves, and `boot` is /proc/sys/kernel/random/boot_id,
# because that clock starts again at every boot. The API and the worker use the disk when `boot` is
# this boot's, `at` is under 10 s old and `accepting` is true, and R2 otherwise. The copier decides
# `accepting` from the limits in arch §5, FILES_TO_R2, and FILES_HOLD, a file that
# server.mjs makes while it waits for waiting/ to empty. /run is empty after a boot, and so is the hold.
# `held` is true during that wait, and completion then claims nothing from incoming/.
log "Setting up the photo space"
getent group "$FILES_GROUP" >/dev/null || groupadd --system "$FILES_GROUP"
usermod -aG "$FILES_GROUP" www-data # nginx takes and serves the files
install -d -m 755 "$FILES_DIR"
FILES_READY=1
if [ ! -f "$FILES_IMAGE" ]; then
  rm -f "$FILES_IMAGE.new" # from a run that stopped halfway, before the free space is read
  free_gb="$(df --output=avail -BG "${FILES_IMAGE%/*}" | tail -n 1 | tr -dc '0-9')"
  size_gb=$((free_gb - FILES_LEAVE_GB))
  if [ "$size_gb" -lt "$FILES_LEAST_GB" ]; then
    FILES_READY=0
    note "The disk has $free_gb GB free and the photo space needs $((FILES_LEAST_GB + FILES_LEAVE_GB)), so photos go to R2 alone."
  else
    note "$free_gb GB are free, so photos get $size_gb GB."
    (umask 077 && fallocate -l "${size_gb}G" "$FILES_IMAGE.new")
    # nodiscard, because a discard gives the space back to the disk it was taken from. The inode
    # tables are written now, and not in the background of the first uploads.
    mkfs.ext4 -q -m 0 -i 65536 -E nodiscard,lazy_itable_init=0,lazy_journal_init=0 "$FILES_IMAGE.new"
    mv "$FILES_IMAGE.new" "$FILES_IMAGE"
  fi
fi
if [ "$FILES_READY" -eq 1 ]; then
cat >/usr/local/sbin/momentlens-files-mount <<EOF
#!/bin/sh
# Written by scripts/provision.sh. Mounts the photo space, after the repairs a crash can leave.
set -eu
mountpoint -q $FILES_DIR && exit 0
e2fsck -p $FILES_IMAGE || [ \$? -le 1 ]
# Direct, so a photo is not held in memory twice.
mount -o noatime,nodev,nosuid,noexec "\$(losetup --find --show --nooverlap --direct-io=on $FILES_IMAGE)" $FILES_DIR
EOF
chmod 755 /usr/local/sbin/momentlens-files-mount
# When it cannot be mounted, the folders and the status file are missing, and the API and the worker
# go on with R2 alone. So they want this unit and do not require it.
cat >/etc/systemd/system/momentlens-files.service <<EOF
[Unit]
Description=MomentLens photo space
Before=nginx.service
RequiresMountsFor=$FILES_IMAGE

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/momentlens-files-mount

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable momentlens-files
systemctl restart momentlens-files # does nothing when it is mounted already
mountpoint -q "$FILES_DIR" || die "$FILES_DIR is not mounted. Read: journalctl -u momentlens-files"
# 2770: whatever is made in here belongs to the group, whichever service made it.
chown "root:$FILES_GROUP" "$FILES_DIR"
chmod 750 "$FILES_DIR"
install -d -o root -g "$FILES_GROUP" -m 2770 "$FILES_DIR"/{incoming,waiting,kept}
install -d -o www-data -g "$FILES_GROUP" -m 2770 "$FILES_DIR/temp"
install -d -o momentlens-worker -g "$FILES_GROUP" -m 2750 "$FILES_DIR"/{notes,status}
fi # FILES_READY

# --- Pinned toolchain ----------------------------------------------------------------

# Node and Bun are pinned in package.json's devEngines.runtime, which pnpm 12 reads on a developer's
# machine (D-199). The API's unit runs /usr/local/bin/bun (D-221), and Node runs pnpm and the build,
# so the server installs the same versions here. Ubuntu's own python3 reads the JSON, because Node is
# not installed yet.
pinned() {
  python3 -c 'import json, sys
print(next(r["version"] for r in json.load(open(sys.argv[1]))["devEngines"]["runtime"] if r["name"] == sys.argv[2]))' "$APP_DIR/package.json" "$1"
}
NODE_VERSION="$(pinned node)"
BUN_VERSION="$(pinned bun)"
PNPM_VERSION="$(sed -n 's/.*"packageManager": *"pnpm@\([0-9][0-9.]*\)".*/\1/p' "$APP_DIR/package.json")"
PYTHON_VERSION="$(tr -d '[:space:]' <"$APP_DIR/worker/.python-version")"
# uv installs whichever Python worker/.python-version names, so a new Python pin needs no change
# here. Pin uv to a release at least two weeks old, as D-199 does for every tool.
UV_VERSION="0.13.9"
[ -n "$NODE_VERSION" ] || die "package.json has no Node version in devEngines.runtime"
[ -n "$PNPM_VERSION" ] || die "package.json has no pnpm version in packageManager"
[ -n "$PYTHON_VERSION" ] || die "worker/.python-version is empty"

log "Installing Node $NODE_VERSION"
if [ "$(/usr/local/bin/node --version 2>/dev/null || true)" != "v$NODE_VERSION" ]; then
  tarball="node-v$NODE_VERSION-linux-$NODE_ARCH.tar.xz"
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  curl -fsSL --retry 3 -o "$tmp/$tarball" "https://nodejs.org/dist/v$NODE_VERSION/$tarball"
  curl -fsSL --retry 3 -o "$tmp/SHASUMS256.txt" "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt"
  sum_line="$(awk -v f="$tarball" '$2 == f' "$tmp/SHASUMS256.txt")"
  [ -n "$sum_line" ] || die "nodejs.org publishes no checksum for $tarball"
  (cd "$tmp" && printf '%s\n' "$sum_line" | sha256sum --check --strict -) || die "Checksum mismatch for $tarball"
  # Remove the previous release's bundled npm and corepack so two versions never mix.
  rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack
  tar -xJf "$tmp/$tarball" -C /usr/local --strip-components=1 --no-same-owner
  rm -rf "$tmp"
  trap - EXIT
fi
note "node $(/usr/local/bin/node --version)"

log "Installing Bun $BUN_VERSION"
if [ "$(/usr/local/bin/bun --version 2>/dev/null || true)" != "$BUN_VERSION" ]; then
  bun_zip="bun-linux-$BUN_ARCH.zip"
  bun_url="https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION"
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  curl -fsSL --retry 3 -o "$tmp/$bun_zip" "$bun_url/$bun_zip"
  curl -fsSL --retry 3 -o "$tmp/SHASUMS256.txt" "$bun_url/SHASUMS256.txt"
  sum_line="$(awk -v f="$bun_zip" '$2 == f' "$tmp/SHASUMS256.txt")"
  [ -n "$sum_line" ] || die "Bun's release publishes no checksum for $bun_zip"
  (cd "$tmp" && printf '%s\n' "$sum_line" | sha256sum --check --strict -) || die "Checksum mismatch for $bun_zip"
  python3 -m zipfile -e "$tmp/$bun_zip" "$tmp"
  # A new file renamed over the old one, because Linux refuses to write into a program that is running.
  install -m 0755 "$tmp/bun-linux-$BUN_ARCH/bun" /usr/local/bin/bun.new
  mv /usr/local/bin/bun.new /usr/local/bin/bun
  rm -rf "$tmp"
  trap - EXIT
fi
note "bun $(/usr/local/bin/bun --version)"

log "Installing pnpm $PNPM_VERSION"
if [ "$(/usr/local/bin/pnpm --version 2>/dev/null || true)" != "$PNPM_VERSION" ]; then
  /usr/local/bin/npm install --global "pnpm@$PNPM_VERSION"
fi
note "pnpm $(/usr/local/bin/pnpm --version)"

log "Installing uv $UV_VERSION and Python $PYTHON_VERSION"
if [ "$(/usr/local/bin/uv --version 2>/dev/null | awk '{print $2}' || true)" != "$UV_VERSION" ]; then
  uv_tarball="uv-$UV_ARCH-unknown-linux-gnu.tar.gz"
  uv_url="https://github.com/astral-sh/uv/releases/download/$UV_VERSION/$uv_tarball"
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  curl -fsSL --retry 3 -o "$tmp/$uv_tarball" "$uv_url"
  curl -fsSL --retry 3 -o "$tmp/$uv_tarball.sha256" "$uv_url.sha256"
  (cd "$tmp" && sha256sum --check --strict "$uv_tarball.sha256") || die "Checksum mismatch for $uv_tarball"
  tar -xzf "$tmp/$uv_tarball" -C "$tmp"
  install -m 0755 "$tmp/uv-$UV_ARCH-unknown-linux-gnu/uv" "$tmp/uv-$UV_ARCH-unknown-linux-gnu/uvx" /usr/local/bin/
  rm -rf "$tmp"
  trap - EXIT
fi
note "$(/usr/local/bin/uv --version)"
# Outside the service user's home, so root installs it and the service user only reads it.
export UV_PYTHON_INSTALL_DIR=/opt/uv-python
install -d -m 755 "$UV_PYTHON_INSTALL_DIR"
# --no-config on every uv call: uv reads a uv.toml from the folder it runs in, and over ssh that
# is the login user's home, which the service user cannot open ("Permission denied").
/usr/local/bin/uv python install --no-config "$PYTHON_VERSION"
PYTHON_BIN="$(/usr/local/bin/uv python find --no-config --no-project "$PYTHON_VERSION")"
note "python $("$PYTHON_BIN" --version)"

# --- App -----------------------------------------------------------------------------

log "Preparing $API_ENV and $WORKER_ENV"
ENV_CREATED=0
install -d -o root -g root -m 755 "$CONF_DIR"
# Which repository momentlens-deploy fetches as root.
printf '%s\n' "$REPO_URL" >"$CONF_DIR/repo"
# Writes FILE with the given keys, each with its value from the old .env, or empty. systemd reads
# the file as root before it changes user, so the service itself never needs to open it.
split_env() {
  local file="$1" key
  shift
  [ ! -f "$file" ] || return 0
  ENV_CREATED=1
  (
    umask 077
    for key in "$@"; do
      printf '%s=%s\n' "$key" "$( (sed -n "s/^$key=//p" "$OLD_ENV" 2>/dev/null || true) | tail -n 1)"
    done >"$file"
  )
}
# shellcheck disable=SC2086 # one word for each key
split_env "$API_ENV" $API_KEYS
# shellcheck disable=SC2086
split_env "$WORKER_ENV" $WORKER_KEYS
if [ -f "$OLD_ENV" ] && [ "$ENV_CREATED" -eq 1 ]; then
  note "Copied the values from $OLD_ENV."
fi
chown root:root "$API_ENV" "$WORKER_ENV"
chmod 600 "$API_ENV" "$WORKER_ENV"
# The photo space's settings, for each file that lacks them. A value already there stays.
add_env() {
  grep -q "^$2=" "$1" || printf '%s=%s\n' "$2" "$3" >>"$1"
}
# A last line with no newline would take the first of them onto itself.
# shellcheck disable=SC1003
sed -i -e '$a\' "$API_ENV" "$WORKER_ENV"
if [ "$FILES_READY" -eq 1 ]; then
  add_env "$API_ENV" FILES_DIR "$FILES_DIR"
  add_env "$API_ENV" FILES_URL "https://$DOMAIN/files"
  add_env "$API_ENV" FILES_SECRET "$(openssl rand -hex 32)"
  add_env "$WORKER_ENV" FILES_DIR "$FILES_DIR"
  add_env "$WORKER_ENV" FILES_TO_R2 ""
fi
API_PORT="$(sed -n 's/^PORT=\([0-9][0-9]*\)[[:space:]]*$/\1/p' "$API_ENV" | tail -n 1)"
API_PORT="${API_PORT:-3000}" # apps/api falls back to 3000 when PORT is empty

log "Preparing the worker's Python environment"
# A venv made by another Python, such as the 3.12 one before D-199, is made again.
venv_py="$APP_DIR/worker/.venv/bin/python"
if [ -x "$venv_py" ] && ! as_app "$venv_py" --version 2>/dev/null | grep "^Python $PYTHON_VERSION\." >/dev/null; then
  note "worker/.venv runs $(as_app "$venv_py" --version 2>&1 || true), not $PYTHON_VERSION. Making it again."
  rm -rf "$APP_DIR/worker/.venv"
fi
if [ ! -x "$venv_py" ]; then
  as_app /usr/local/bin/uv venv --no-config --python "$PYTHON_BIN" "$APP_DIR/worker/.venv"
fi
WORKER_READY=0
COPIER_READY=0
if [ -f "$APP_DIR/worker/requirements.txt" ]; then
  as_app /usr/local/bin/uv pip install --no-config --python "$venv_py" --no-deps --requirement "$APP_DIR/worker/requirements.txt"
  [ -f "$APP_DIR/worker/app/main.py" ] && WORKER_READY=1
  if [ "$FILES_READY" -eq 1 ] && [ -f "$APP_DIR/worker/app/copier.py" ]; then COPIER_READY=1; fi
  # buffalo_l into $APP_HOME/.insightface/models, checked against worker/models.sha256. The
  # worker never downloads it and exits at start without it (D-169).
  if [ -f "$APP_DIR/worker/app/ai/fetch_model.py" ]; then
    log "Fetching the InsightFace model"
    as_app env -C "$APP_DIR/worker" .venv/bin/python -m app.ai.fetch_model ||
      die "buffalo_l could not be fetched or failed its hash check. The lines above say why. Run this script again once that is fixed."
    chmod -R a+rX "$APP_HOME/.insightface" # an earlier umask may have hidden it from the worker
  fi
else
  note "worker/requirements.txt does not exist yet, so no worker dependencies were installed."
fi

log "Installing dependencies and building the API"
# Filtered to the API and its workspace dependencies. The server never runs apps/mobile.
as_app pnpm --dir "$APP_DIR" install --filter "api..." --frozen-lockfile
as_app pnpm --dir "$APP_DIR" --filter api build

# --- Supabase ------------------------------------------------------------------------

if [ -n "$MAIL_FROM" ]; then
  log "Self-hosted Supabase"
  setup_dir="$(mktemp -d)"
  git -C "$ROOT_REPO" archive "$CHECKED" infra/supabase | tar -x -C "$setup_dir"
  bash "$setup_dir/infra/supabase/setup.sh" --domain "$DOMAIN" --mail-from "$MAIL_FROM"
  rm -rf "$setup_dir"
else
  note "Skipped the self-hosted Supabase stack because no --mail-from was given."
fi

# --- systemd -------------------------------------------------------------------------

log "Writing systemd units"
# Every service sees the disk read-only but for the photo space, cannot gain rights and cannot reach
# the hardware.
# There is no MemoryDenyWriteExecute, because Bun and ONNX Runtime compile code as they run.
hardening="NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
CapabilityBoundingSet="
# The group and the umask let each service move and delete what another one wrote there.
files="SupplementaryGroups=$FILES_GROUP
UMask=0007
ReadWritePaths=$FILES_DIR"

# CPUWeight: the default is 100, which Docker's containers have. When everything wants the 2 cores,
# the API comes first and the worker last. MemoryMax: a service over it is killed and restarted
# alone, where a full machine lets the kernel pick Postgres. The worker reached 1.5 GB on a photo
# with 225 faces.
#
# The API's two --no- flags: Bun reads a .env in its folder and downloads a package it cannot find,
# both without being asked (D-222).
cat >/etc/systemd/system/momentlens-api.service <<EOF
[Unit]
Description=MomentLens Express API
# Supabase runs in Docker on this machine. Restart=always covers the seconds before Postgres
# accepts connections after a boot.
After=network-online.target docker.service momentlens-files.service
Wants=network-online.target momentlens-files.service

[Service]
Type=simple
User=momentlens-api
WorkingDirectory=$APP_DIR/apps/api
EnvironmentFile=$API_ENV
Environment=NODE_ENV=production
ExecStart=/usr/local/bin/bun --no-env-file --no-install --preload ./dist/instrument.js dist/index.js
Restart=always
RestartSec=5
CPUWeight=200
MemoryMax=1G
# One for each live connection. A program starts with 1,024.
LimitNOFILE=$OPEN_FILES
$hardening
$files

[Install]
WantedBy=multi-user.target
EOF

cat >/etc/systemd/system/momentlens-worker.service <<EOF
[Unit]
Description=MomentLens AI Worker
After=network-online.target docker.service momentlens-files.service
Wants=network-online.target momentlens-files.service

[Service]
Type=simple
User=momentlens-worker
WorkingDirectory=$APP_DIR/worker
EnvironmentFile=$WORKER_ENV
# The face model is in the build user's home, where fetch_model puts it.
Environment=HOME=$APP_HOME
ExecStart=$APP_DIR/worker/.venv/bin/python -m app.main
Restart=always
RestartSec=10
CPUWeight=50
MemoryMax=3G
$hardening
$files

[Install]
WantedBy=multi-user.target
EOF

# Sends what is in waiting/ to R2 (D-209). A service of its own, so a worker that restarts or is
# killed over its memory does not stop the copies. It runs as the worker's user, with its settings.
cat >/etc/systemd/system/momentlens-copier.service <<EOF
[Unit]
Description=MomentLens copier, from the photo space to R2
After=network-online.target momentlens-files.service
Wants=network-online.target
Requires=momentlens-files.service
# Not after a deploy of a version from before it.
ConditionPathExists=$APP_DIR/worker/app/copier.py
# It never gives up: photos wait on this disk alone until it runs.
StartLimitIntervalSec=0

[Service]
Type=simple
User=momentlens-worker
WorkingDirectory=$APP_DIR/worker
EnvironmentFile=$WORKER_ENV
ExecStart=$APP_DIR/worker/.venv/bin/python -m app.copier
Restart=always
RestartSec=2
CPUWeight=50
MemoryMax=512M
$hardening
$files

[Install]
WantedBy=multi-user.target
EOF

# nginx makes its folder for half-sent uploads as it starts, so the space has to be there first.
install -d -m 755 /etc/systemd/system/nginx.service.d
cat >/etc/systemd/system/nginx.service.d/momentlens.conf <<'EOF'
[Unit]
After=momentlens-files.service
Wants=momentlens-files.service
EOF

systemctl daemon-reload
systemctl enable momentlens-api
systemctl restart momentlens-api
if [ "$WORKER_READY" -eq 1 ]; then
  systemctl enable momentlens-worker
  systemctl restart momentlens-worker
else
  note "The worker unit is written but not started, because worker/app/main.py or worker/requirements.txt does not exist yet."
fi
if [ "$COPIER_READY" -eq 1 ]; then
  systemctl enable momentlens-copier
  systemctl restart momentlens-copier
else
  note "This branch has no copier, or this server no photo space, so photos go to R2 alone."
fi
# Nothing reads the old file now. Moved and not deleted, in case a value in it was missed.
if [ -f "$OLD_ENV" ]; then
  install -o root -g root -m 600 "$OLD_ENV" "$CONF_DIR/before-split.env"
  rm -f "$OLD_ENV"
  note "Moved $OLD_ENV to $CONF_DIR/before-split.env. Delete it once both services work."
fi

log "Installing momentlens-deploy"
git -C "$ROOT_REPO" show "$CHECKED:scripts/deploy.sh" >/usr/local/sbin/momentlens-deploy.new
chmod 755 /usr/local/sbin/momentlens-deploy.new
mv /usr/local/sbin/momentlens-deploy.new /usr/local/sbin/momentlens-deploy

# --- nginx ---------------------------------------------------------------------------

log "Configuring nginx for $DOMAIN"
site="/etc/nginx/sites-available/momentlens"
if [ -f "$site" ] && ! grep -qF "server_name $DOMAIN;" "$site"; then
  die "$site already exists for a different hostname. Remove it, or pass the hostname it already has."
fi

# Written whole on every run, its TLS lines included, so a change here reaches a server that is
# already up. certbot edited this file once, and only renews the certificate now (D-213).
write_site() {
  local live="/etc/letsencrypt/live/$DOMAIN" listen="    listen 80;" redirect=""
  if [ -f "$live/fullchain.pem" ]; then
    listen="    listen 443 ssl http2;
    ssl_certificate $live/fullchain.pem;
    ssl_certificate_key $live/privkey.pem;"
    [ ! -f /etc/letsencrypt/options-ssl-nginx.conf ] ||
      listen="$listen
    include /etc/letsencrypt/options-ssl-nginx.conf;"
    [ ! -f /etc/letsencrypt/ssl-dhparams.pem ] ||
      listen="$listen
    ssl_dhparam /etc/letsencrypt/ssl-dhparams.pem;"
    # In a location, so certbot's own location for a renewal's check still wins.
    redirect="server {
    listen 80;
    server_name $DOMAIN;
    location / {
        return 301 https://\$host\$request_uri;
    }
}
"
  fi
  # What the API's two internal addresses are told about a link.
  # shellcheck disable=SC2016 # nginx's variables, not the shell's
  local asked='        proxy_set_header Host $host;
        proxy_set_header X-File-Method $file_method;
        proxy_set_header X-File-Key $file_key;
        proxy_set_header X-File-Expires $file_expires;
        proxy_set_header X-File-Signature $file_signature;'
  # $arg_e and $arg_s are read here, because the check is a request of its own with no query.
  # shellcheck disable=SC2016
  local upload='            if ($request_method != PUT) { return 405; }
            set $file_method PUT;
            set $file_expires $arg_e;
            set $file_signature $arg_s;
            rewrite ^ /incoming/$file_key break;
            client_body_temp_path '"$FILES_DIR"'/temp;
            client_body_buffer_size 512k;
            dav_methods PUT;
            create_full_put_path on;
            dav_access user:rw group:rw;'
  cat >"$site" <<EOF
# Written by scripts/provision.sh. Change it there: an edit made here is lost on its next run.

# Who a request to Auth counts against. A token refresh counts against nobody: the app signs a guest
# out when a refresh is refused, 150 guests can share a venue's one address, and a refresh token is
# too long to guess. Matched on the exact address the app sends, so nothing else can pass as one.
map \$request_uri \$auth_caller {
    default \$remote_addr;
    "/auth/v1/token?grant_type=refresh_token" "";
}
limit_req_zone \$auth_caller zone=momentlens_auth:10m rate=60r/m;

${redirect}server {
$listen
    server_name $DOMAIN;
    client_max_body_size 1m;   # photos go to /files/ below or to R2, never to
                               # the API. Keep this small on purpose: it's a
                               # guardrail against anyone accidentally adding a
                               # route that proxies files.

    # nginx compresses HTML alone unless told otherwise. An album page goes from 15.2 to 2.6 KB.
    gzip on;
    gzip_types application/json;
    gzip_min_length 1024;
    gzip_proxied any;
    gzip_vary on;

    # The address is always the one nginx sees, never one the caller sent: the API counts failed
    # invite codes by it, and Auth counts sign-ins.
    location / {
        proxy_pass http://127.0.0.1:$API_PORT;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$remote_addr;
        proxy_set_header X-Forwarded-Proto \$scheme;
    }

    # The live connection of an open event, a WebSocket (D-223). Without the Upgrade and Connection
    # headers the API sees a plain request and answers 404, and the album stops updating by itself.
    # nginx closes a connection that is quiet for 60 s. The API pings each phone every 30 s.
    location ~ "^/events/[^/]+/live/?\$" {
        proxy_pass http://127.0.0.1:$API_PORT;
        proxy_http_version 1.1;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$remote_addr;
        proxy_set_header X-Forwarded-Proto \$scheme;
    }

    # Two addresses of the API's that only nginx calls, below. Any case, because Express ignores it.
    location ~* ^/internal(/|\$) {
        return 404;
    }

    # Photos on this server's own disk (D-209). nginx takes and gives the bytes itself, once the API
    # has checked the link, so none pass through Express (root invariant 5). A link is
    #   https://$DOMAIN/files/up/{key}?e={expiry}&s={signature}     to PUT
    #   https://$DOMAIN/files/view/{key}?e={expiry}&s={signature}   to GET
    # with the expiry in Unix seconds, and as its signature the HMAC-SHA256 in hex, under
    # FILES_SECRET, of four lines joined by \\n: the method, the key, the expiry, and the content
    # type of a PUT or nothing for a GET. No log here: a link is a key to a photo until it expires,
    # and nginx writes the whole link into its error log too.
    location /files/ {
        access_log off;
        error_log /dev/null;
        root $FILES_DIR;
        types { image/jpeg jpg; image/webp webp; }
        auth_request /files/check;

        # 40 MB and 1 MB are MAX_PHOTO_BYTES and MAX_THUMB_BYTES in packages/shared-types. nginx
        # writes to temp/ and renames, so a half-sent photo never has a name. It replaces a file that
        # is there already and ignores If-None-Match, so nothing reads incoming/: completion links the
        # file into waiting/ (D-212).
        location ~ "^/files/up/(?<file_key>[0-9a-f-]{36}/upload\.jpg)\$" {
            client_max_body_size 40m;
$upload
        }
        location ~ "^/files/up/(?<file_key>[0-9a-f-]{36}/upload_thumb\.webp)\$" {
            client_max_body_size 1m;
$upload
        }

        # The client thumbnail is unblurred and never published (root invariant 13), so no link
        # shows it, whoever signed it.
        location ~ "^/files/view/(?<file_key>[0-9a-f-]{36}/(?!upload_thumb\.)[A-Za-z0-9_-]+\.(jpg|webp))\$" {
            if (\$request_method !~ ^(GET|HEAD)\$) { return 405; }
            set \$file_method GET;
            set \$file_expires \$arg_e;
            set \$file_signature \$arg_s;
            try_files /waiting/\$file_key /kept/\$file_key @files_moved;
            # The copier can move the file between the look and the read.
            error_page 404 = @files_moved;
        }

        return 404;
    }
    # The API answers 204 for a good link and 403 for any other. It gets no body.
    location = /files/check {
        internal;
        access_log off;
        error_log /dev/null;
        proxy_pass http://127.0.0.1:$API_PORT/internal/files/check;
        # The cap was checked before this. nginx checks the length again here, and the 1m above would
        # refuse every photo over it.
        client_max_body_size 0;
        proxy_pass_request_body off;
        proxy_set_header Content-Length "";
$asked
    }
    # Reached only with a good link whose file has left this disk. The API redirects to R2.
    location @files_moved {
        access_log off;
        error_log /dev/null;
        rewrite ^ /internal/files/moved? break;
        proxy_pass http://127.0.0.1:$API_PORT;
$asked
    }

    # Self-hosted Supabase, through the loopback server on 54321 below, which routes to Auth and
    # Realtime (infra/supabase). The app talks to those two only. There is no PostgREST: the API
    # reads Postgres directly (D-164).
    location /auth/v1/ {
        limit_req zone=momentlens_auth burst=30 nodelay;
        limit_req_status 429;
        error_page 429 @too_many;
        proxy_pass http://127.0.0.1:54321;
        proxy_set_header Host \$host;
        # nginx does not send an empty header, and Auth counts nothing without this one
        # (GOTRUE_RATE_LIMIT_HEADER in infra/supabase/docker-compose.override.yml).
        proxy_set_header X-Real-IP \$auth_caller;
        proxy_set_header X-Forwarded-For \$remote_addr;
        proxy_set_header X-Forwarded-Proto \$scheme;
    }
    # In the form Auth uses, so the app says "Too many attempts. Wait a minute and try again."
    location @too_many {
        default_type application/json;
        return 429 '{"code":429,"error_code":"over_request_rate_limit","msg":"Request rate limit reached"}';
    }
    # Without the Upgrade and Connection headers the WebSocket never opens, and the album's live
    # status stops updating with no error anywhere (S-31). The long timeout keeps idle sockets open.
    location /realtime/v1/ {
        proxy_pass http://127.0.0.1:54321;
        proxy_http_version 1.1;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$remote_addr;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
EOF
}
# Raises the two limits in nginx's main file, which no file it includes can set. Safe to run again.
raise_nginx_limits() {
  local conf="$1"
  awk -v connections="$NGINX_CONNECTIONS" -v files="$OPEN_FILES" '
    /^[ \t]*worker_rlimit_nofile[ \t]/ { next }
    /^[ \t]*events[ \t]*\{/ { print "worker_rlimit_nofile " files ";" }
    { sub(/^[ \t]*worker_connections[ \t]+[0-9]+/, "    worker_connections " connections); print }
  ' "$conf" >"$conf.new"
  grep -q "^ *worker_connections $NGINX_CONNECTIONS;" "$conf.new" ||
    die "$conf has no worker_connections line, so nginx would turn phones away past its default."
  cat "$conf.new" >"$conf"
  rm -f "$conf.new"
}
# Tests the whole configuration and loads it. On a failure the old files go back, because nginx
# would not start with the new ones after a reboot either.
load_site() {
  if ! nginx -t; then
    [ ! -f "$site.before" ] || cp "$site.before" "$site"
    cp "$nginx_conf.before" "$nginx_conf"
    die "nginx refuses the new configuration. The old one is back in place."
  fi
  systemctl enable nginx
  systemctl reload-or-restart nginx
}
[ ! -f "$site" ] || cp "$site" "$site.before"
write_site
nginx_conf="/etc/nginx/nginx.conf"
cp "$nginx_conf" "$nginx_conf.before"
raise_nginx_limits "$nginx_conf"
ln -sfn "$site" /etc/nginx/sites-enabled/momentlens

# Takes the place of Supabase's Envoy gateway on loopback 54321, which setup.sh stopped above
# (D-164). The public site and the API both send Auth and Realtime traffic here. X-Real-IP passes
# through as the public site sent it, because Auth counts by it.
loopback="/etc/nginx/sites-available/momentlens-supabase"
cat >"$loopback" <<'EOF'
server {
    listen 127.0.0.1:54321;
    client_max_body_size 1m;

    # Auth serves from /, so the prefix comes off, as Envoy did.
    location /auth/v1/ {
        proxy_pass http://127.0.0.1:9999/;
        proxy_set_header X-Forwarded-Prefix /auth/v1;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }

    # The app's WebSocket and nothing else of Realtime's, so its tenant API stays closed. Realtime
    # reads the tenant from the first label of Host, and its self-hosted seed names it realtime-dev.
    location = /realtime/v1/websocket {
        proxy_pass http://127.0.0.1:4000/socket/websocket;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host realtime-dev.supabase-realtime;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }

    location / {
        return 404;
    }
}
EOF
ln -sfn "$loopback" /etc/nginx/sites-enabled/momentlens-supabase
rm -f /etc/nginx/sites-enabled/default
load_site

# --- Firewall ------------------------------------------------------------------------

log "Opening SSH, HTTP and HTTPS"
if [ "$ORACLE_IMAGE" -eq 1 ]; then
  for port in 80 443; do
    iptables -C INPUT -p tcp --dport "$port" -j ACCEPT 2>/dev/null ||
      iptables -I INPUT -p tcp --dport "$port" -j ACCEPT
  done
  netfilter-persistent save
  note "Oracle has a second firewall. Allow TCP 80 and 443 in the VCN security list as well."
else
  # Allow every port sshd listens on before enabling ufw, so this session is not cut off.
  ssh_ports="$(sshd -T 2>/dev/null | awk '$1 == "port" {print $2}' || true)"
  for port in ${ssh_ports:-22}; do
    ufw allow "$port/tcp"
  done
  ufw allow 'Nginx Full'
  ufw --force enable
fi

# --- TLS -----------------------------------------------------------------------------

log "TLS for $DOMAIN"
# nginx reads a certificate only when it loads, so every renewal reloads it.
install -d -m 755 /etc/letsencrypt/renewal-hooks/deploy
printf '#!/bin/sh\nsystemctl reload nginx\n' >/etc/letsencrypt/renewal-hooks/deploy/momentlens-nginx
chmod 755 /etc/letsencrypt/renewal-hooks/deploy/momentlens-nginx
if certbot certificates -d "$DOMAIN" 2>/dev/null | grep 'Certificate Name' >/dev/null; then
  note "A certificate already exists. server.mjs up and certbot's timer renew it."
elif [ -n "$EMAIL" ]; then
  if certbot certonly --nginx --non-interactive --agree-tos --email "$EMAIL" -d "$DOMAIN"; then
    write_site
    load_site
    note "Certificate installed."
  else
    note "certbot failed, most likely because $DOMAIN does not point at this server yet."
    note "Once DNS resolves here, run this script again with --email."
  fi
else
  note "Skipped because no --email was given. Once DNS resolves here, run this script again with --email."
fi

# --- Check ---------------------------------------------------------------------------

log "Checking the API"
code="000"
for _ in $(seq 1 15); do
  code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$API_PORT/" || true)"
  [ "$code" != "000" ] && break
  sleep 1
done
if [ "$code" = "000" ]; then
  note "The API is not answering on port $API_PORT. Read its log with: journalctl -u momentlens-api -n 50"
else
  note "The API answered on port $API_PORT with HTTP $code."
fi

log "Done"
if [ "$ENV_CREATED" -eq 1 ]; then
  note "Fill in any empty value in $API_ENV and $WORKER_ENV, then run: systemctl restart momentlens-api momentlens-worker momentlens-copier"
fi
if [ -f /var/run/reboot-required ]; then
  note "The package upgrade needs a reboot. Run: reboot"
fi
note "Point the DNS A record for $DOMAIN at this server if it does not already."
note "Next, run the InsightFace spike on this server (Handbook §14, Phase 0)."
