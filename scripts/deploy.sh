#!/usr/bin/env bash
# Deploys the checked-out branch onto a server that scripts/provision.sh already set up:
# pull, install, build the API, and restart the API and worker.
#
# It installs no system packages, writes no secrets, and leaves nginx and TLS alone.
# When a pinned toolchain version changes, run provision.sh again instead.
#
# On the server:
#   sudo bash /srv/momentlens/scripts/deploy.sh
# From your own machine:
#   ssh SERVER 'sudo bash /srv/momentlens/scripts/deploy.sh'
#
#   --branch        branch to deploy (default: the one already checked out)
#   --skip-worker   leave the worker alone

set -euo pipefail
umask 022

APP_USER="momentlens"
APP_HOME="/var/lib/momentlens"
APP_DIR="/srv/momentlens"
ENV_FILE="$APP_DIR/.env"
BRANCH=""
SKIP_WORKER=0
ARGS=("$@") # kept for the re-run after the pull, since the loop below shifts them away
# Read before any function runs: bash 3.2 can drop BASH_SOURCE of a sourced file after a call.
SELF="${BASH_SOURCE[0]:-}"

log() { printf '\n==> %s\n' "$*"; }
note() { printf '    %s\n' "$*"; }
die() {
  printf '\nERROR: %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Usage: deploy.sh [--branch NAME] [--skip-worker]
Run as root on a server that scripts/provision.sh has already set up.
EOF
  exit "$1"
}

while [ $# -gt 0 ]; do
  case "$1" in
    -h | --help) usage 0 ;;
    --skip-worker)
      SKIP_WORKER=1
      shift
      ;;
    --branch)
      [ $# -ge 2 ] || die "--branch needs a value"
      BRANCH="$2"
      shift 2
      ;;
    *) usage 1 ;;
  esac
done

# --- Preconditions ------------------------------------------------------------------

[ "$(id -u)" -eq 0 ] || die "Run as root, for example: sudo bash $APP_DIR/scripts/deploy.sh"
[ -d "$APP_DIR/.git" ] || die "$APP_DIR is not a git checkout. Run scripts/provision.sh first."
[ -f /etc/systemd/system/momentlens-api.service ] ||
  die "momentlens-api.service does not exist. Run scripts/provision.sh first."

as_app() {
  runuser -u "$APP_USER" -- env HOME="$APP_HOME" PATH="/usr/local/bin:/usr/bin:/bin" HUSKY=0 "$@"
}
git_app() { as_app git -C "$APP_DIR" "$@"; }

[ -n "$BRANCH" ] || BRANCH="$(git_app rev-parse --abbrev-ref HEAD)"
[ "$BRANCH" != "HEAD" ] || die "The checkout is on a detached HEAD. Pass --branch NAME."

# Bash keeps reading the copy of this file it opened, and git checkout replaces the file rather than
# writing into it. Without a re-run, a branch that changes this script runs its new steps only on
# the second deploy: on 2026-11-18 the first deploy of feat/s-18-worker skipped fetching the face
# model and the worker crash-looped. Hash the running copy now so the pull below can be compared.
SELF_HASH=""
if [ -n "$SELF" ] && [ -f "$SELF" ]; then
  SELF_HASH="$(git_app hash-object --no-filters --stdin <"$SELF")"
fi

# --- Pull -----------------------------------------------------------------------------

log "Deploying $BRANCH"
# MOMENTLENS_DEPLOY_BEFORE is set only by the re-run below. It carries the first run's head, so
# the note still shows what this deploy moved, and it stops a second re-run.
BEFORE="${MOMENTLENS_DEPLOY_BEFORE:-$(git_app rev-parse HEAD)}"
git_app fetch --prune origin
git_app checkout "$BRANCH"
git_app merge --ff-only "origin/$BRANCH"
AFTER="$(git_app rev-parse HEAD)"
if [ -z "${MOMENTLENS_DEPLOY_BEFORE:-}" ] &&
  [ "$(git_app hash-object --no-filters scripts/deploy.sh)" != "$SELF_HASH" ]; then
  note "scripts/deploy.sh changed in the pull. Running the new copy."
  export MOMENTLENS_DEPLOY_BEFORE="$BEFORE"
  exec bash "$APP_DIR/scripts/deploy.sh" ${ARGS[@]+"${ARGS[@]}"}
fi
if [ "$BEFORE" = "$AFTER" ]; then
  note "Already at $AFTER. Rebuilding anyway, in case an earlier run stopped half way."
else
  note "$BEFORE -> $AFTER"
fi

# --- API ------------------------------------------------------------------------------

log "Installing dependencies and building the API"
# Filtered to the API and its workspace dependencies. The server never runs apps/mobile.
as_app pnpm --dir "$APP_DIR" install --filter "api..." --frozen-lockfile
as_app pnpm --dir "$APP_DIR" --filter api build

log "Restarting momentlens-api"
systemctl restart momentlens-api

# --- Worker ---------------------------------------------------------------------------

WORKER_READY=0
WORKER_RESTARTED=0
if [ -f "$APP_DIR/worker/requirements.txt" ] &&
  [ -f "$APP_DIR/worker/app/main.py" ] &&
  [ -f /etc/systemd/system/momentlens-worker.service ]; then
  WORKER_READY=1
fi

if [ "$WORKER_READY" -eq 0 ]; then
  note "Skipped: worker/app/main.py, worker/requirements.txt or the unit does not exist yet."
elif [ "$SKIP_WORKER" -eq 1 ]; then
  note "Skipped because --skip-worker was passed."
else
  # A failed deploy may already have advanced HEAD without restarting the worker.
  log "Updating the worker"
  # provision.sh makes this venv with uv, which leaves pip out of it, so uv installs here too.
  venv_py="$APP_DIR/worker/.venv/bin/python"
  [ -x "$venv_py" ] || die "worker/.venv is missing. Run scripts/provision.sh."
  as_app /usr/local/bin/uv pip install --no-config --python "$venv_py" --no-deps --requirement "$APP_DIR/worker/requirements.txt"
  # The worker never downloads its model, and exits at start without it (D-169). The fetch
  # skips a zip already there with the hash in worker/models.sha256, so this costs a hash check
  # on every deploy after the first. An older branch has no fetch, and no model to load.
  if [ -f "$APP_DIR/worker/app/ai/fetch_model.py" ]; then
    log "Checking the InsightFace model"
    as_app env -C "$APP_DIR/worker" .venv/bin/python -m app.ai.fetch_model ||
      die "buffalo_l could not be fetched or failed its hash check, so the worker was not restarted. The lines above say why."
  fi
  systemctl enable momentlens-worker
  systemctl restart momentlens-worker
  WORKER_RESTARTED=1
fi

# --- Check ----------------------------------------------------------------------------

API_PORT="$( (sed -n 's/^PORT=\([0-9][0-9]*\)[[:space:]]*$/\1/p' "$ENV_FILE" 2>/dev/null || true) | tail -n 1)"
API_PORT="${API_PORT:-3000}" # apps/api falls back to 3000 when PORT is empty

# /health reads one row from Postgres, so a 200 means the API is up and reaches its database.
log "Checking the API on port $API_PORT"
code="000"
for _ in $(seq 1 15); do
  code="$(curl -s --max-time 5 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$API_PORT/health" || true)"
  [ "$code" = "200" ] && break
  sleep 1
done
[ "$code" = "200" ] ||
  die "The API's /health answered HTTP $code, not 200. Read its log with: journalctl -u momentlens-api -n 50"
note "The API's /health answered HTTP 200."

# systemd restarts a worker that crashes on start, so the unit can read active while every start
# fails, as it did on 2026-11-18 when GUI OpenCV could not load libGL. /health on 8000 answers only
# once the worker has imported everything and started its loop (worker/app/main.py).
if [ "$WORKER_RESTARTED" -eq 1 ]; then
  log "Checking the worker on port 8000"
  code="000"
  for _ in $(seq 1 60); do
    code="$(curl -s --max-time 5 -o /dev/null -w '%{http_code}' http://127.0.0.1:8000/health || true)"
    [ "$code" = "200" ] && break
    sleep 1
  done
  [ "$code" = "200" ] ||
    die "The worker's /health did not answer within 60 s. Read its log with: journalctl -u momentlens-worker -n 50"
  note "The worker's /health answered HTTP 200."
fi

log "Done"
note "Logs: journalctl -u momentlens-api -f    and    journalctl -u momentlens-worker -f"
