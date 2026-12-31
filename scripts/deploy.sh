#!/usr/bin/env bash
# Deploys a branch onto a server that scripts/provision.sh already set up: checks, pull, install,
# build the API, and restart the API, the worker and the copier. When the new version does not build or does not
# answer /health, it goes back to the last version that did and exits 1.
#
# It installs no system packages, writes no secrets, and leaves nginx and TLS alone. It stops before
# it changes anything when a pinned Node, Bun or Python differs from the server's, when the API's unit
# does not start Bun, or when the branch holds a migration the database lacks.
#
# It runs as root, so root runs only copies that no service can edit (D-213). provision.sh installs
# this file as /usr/local/sbin/momentlens-deploy, and that copy fetches the branch's own deploy.sh
# from GitHub into a folder of root's and runs it. Nothing under /srv/momentlens is run as root.
#
# From your own machine:
#   node scripts/server.mjs deploy [branch] [--skip-worker]
# On the server:
#   sudo momentlens-deploy [--branch NAME] [--skip-worker]
#
#   --branch        branch to deploy (default: the one already checked out)
#   --skip-worker   leave the worker and the copier alone

set -euo pipefail
umask 022

APP_USER="momentlens"
APP_HOME="/var/lib/momentlens"
APP_DIR="/srv/momentlens"
ENV_FILE="/etc/momentlens/api.env"
# Root's own: a bare clone, the branch's deploy.sh, and the last commit that passed /health.
STATE_DIR="/var/lib/momentlens-deploy"
ROOT_REPO="$STATE_DIR/repo.git"
GOOD_FILE="$STATE_DIR/good"
# The copier writes this every second (provision.sh describes it).
FILES_DIR="/var/lib/momentlens-files"
COPIER_STATUS="$FILES_DIR/status/copier.json"
BRANCH=""
SKIP_WORKER=0
ARGS=("$@") # kept for the run of the branch's own copy, since the loop below shifts them away

log() { printf '\n==> %s\n' "$*"; }
note() { printf '    %s\n' "$*"; }
die() {
  printf '\nERROR: %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'USAGE'
Usage: momentlens-deploy [--branch NAME] [--skip-worker]
Run as root on a server that scripts/provision.sh has already set up.
USAGE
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

[ "$(id -u)" -eq 0 ] || die "Run as root, for example: sudo momentlens-deploy"
[ -d "$APP_DIR/.git" ] || die "$APP_DIR is not a git checkout. Run scripts/provision.sh first."
[ -f /etc/systemd/system/momentlens-api.service ] ||
  die "momentlens-api.service does not exist. Run scripts/provision.sh first."
# A server set up before D-213 runs both services as one user from one .env, and its nginx does not
# tell the API who is calling, so the limit on failed invite codes would count every phone as one.
[ -f "$ENV_FILE" ] ||
  die "$ENV_FILE does not exist, so this server was set up before S-41. Run scripts/provision.sh once, then deploy again. Nothing was restarted."

as_app() {
  runuser -u "$APP_USER" -- env HOME="$APP_HOME" PATH="/usr/local/bin:/usr/bin:/bin" HUSKY=0 "$@"
}
git_app() { as_app git -C "$APP_DIR" "$@"; }
git_root() { git -C "$ROOT_REPO" "$@"; }

[ -n "$BRANCH" ] || BRANCH="$(git_app rev-parse --abbrev-ref HEAD)"
[ "$BRANCH" != "HEAD" ] || die "The checkout is on a detached HEAD. Pass --branch NAME."

# --- The branch, fetched as root ------------------------------------------------------

log "Deploying $BRANCH"
install -d -m 700 "$STATE_DIR"
[ -d "$ROOT_REPO" ] || git init -q --bare "$ROOT_REPO"
# provision.sh writes the address it cloned from. It is not read from the checkout's own git
# config, which the build user can edit.
REPO_URL="$(cat /etc/momentlens/repo 2>/dev/null || true)"
git_root fetch -q --depth 1 "${REPO_URL:-https://github.com/MomentLens/app.git}" "refs/heads/$BRANCH"

# What the checks below read, and the only commit this run may deploy.
CHECKED="$(git_root rev-parse FETCH_HEAD)"

# A branch that changes this script is deployed by its own copy. The first deploy of
# feat/s-18-worker ran the old one, which skipped the face model, and the worker crash-looped.
if [ -z "${MOMENTLENS_DEPLOY_COPY:-}" ]; then
  git_root show FETCH_HEAD:scripts/deploy.sh >"$STATE_DIR/deploy.sh"
  export MOMENTLENS_DEPLOY_COPY=1
  exec bash "$STATE_DIR/deploy.sh" ${ARGS[@]+"${ARGS[@]}"}
fi

# --- Checks that change nothing -------------------------------------------------------

# The version the branch's package.json pins for a runtime.
pinned() {
  git_root show FETCH_HEAD:package.json | python3 -c 'import json, sys
print(next(r["version"] for r in json.load(sys.stdin)["devEngines"]["runtime"] if r["name"] == sys.argv[1]))' "$1"
}
want_node="$(pinned node)"
have_node="$(/usr/local/bin/node --version 2>/dev/null || true)"
[ "$have_node" = "v$want_node" ] ||
  die "$BRANCH pins Node $want_node and this server has ${have_node:-none}. Run scripts/provision.sh. Nothing was changed."
want_bun="$(pinned bun)"
have_bun="$(/usr/local/bin/bun --version 2>/dev/null || true)"
[ "$have_bun" = "$want_bun" ] ||
  die "$BRANCH pins Bun $want_bun and this server has ${have_bun:-none}. Run scripts/provision.sh. Nothing was changed."
# A unit from before D-221 would run the new build on Node and say nothing.
grep -q '^ExecStart=/usr/local/bin/bun ' /etc/systemd/system/momentlens-api.service ||
  die "momentlens-api.service does not start the API on Bun. Run scripts/provision.sh. Nothing was changed."

if [ "$SKIP_WORKER" -eq 0 ]; then
  want_python="$(git_root show FETCH_HEAD:worker/.python-version | tr -d '[:space:]')"
  # As the build user, who owns that file. Root runs nothing under /srv/momentlens.
  have_python="$(as_app "$APP_DIR/worker/.venv/bin/python" --version 2>/dev/null || true)"
  case "$have_python" in
    "Python $want_python" | "Python $want_python."*) ;;
    *) die "$BRANCH pins Python $want_python and the worker has ${have_python:-none}. Run scripts/provision.sh. Nothing was changed." ;;
  esac
fi

# On 29 November 52 profile requests failed on a column whose migration nobody had pushed.
applied="$(docker exec supabase-db psql -U postgres -d postgres -tAc \
  'select version from supabase_migrations.schema_migrations')" ||
  die "Could not read which migrations the database has. Nothing was changed."
unpushed=""
for file in $(git_root ls-tree --name-only FETCH_HEAD supabase/migrations/); do
  name="${file##*/}"
  case "$name" in
    *.sql) printf '%s\n' "$applied" | grep -qx "${name%%_*}" || unpushed="$unpushed $name" ;;
  esac
done
[ -z "$unpushed" ] ||
  die "The database lacks:$unpushed. From a checkout of $BRANCH, run: node scripts/server.mjs migrate --push. Then deploy again. Nothing was changed."

# --- Build, restart, check ------------------------------------------------------------

API_PORT="$( (sed -n 's/^PORT=\([0-9][0-9]*\)[[:space:]]*$/\1/p' "$ENV_FILE" 2>/dev/null || true) | tail -n 1)"
API_PORT="${API_PORT:-3000}" # apps/api falls back to 3000 when PORT is empty

# Waits for a 200 from a URL, trying once a second.
answers() {
  local url="$1" tries="$2" code="000"
  for _ in $(seq 1 "$tries"); do
    code="$(curl -s --max-time 5 -o /dev/null -w '%{http_code}' "$url" || true)"
    [ "$code" = "200" ] && return 0
    sleep 1
  done
  note "$url answered HTTP $code."
  return 1
}

# Builds and restarts whatever is checked out. run_release calls it in a
# subshell, so `die` ends the release only.
release() {
  log "Installing dependencies and building the API"
  # Filtered to the API and its workspace dependencies. The server never runs apps/mobile.
  as_app pnpm --dir "$APP_DIR" install --filter "api..." --frozen-lockfile
  as_app pnpm --dir "$APP_DIR" --filter api build

  log "Restarting momentlens-api"
  systemctl restart momentlens-api
  # /health reads one row from Postgres, so a 200 means the API is up and reaches its database.
  answers "http://127.0.0.1:$API_PORT/health" 15 ||
    die "The API's /health did not answer 200. Read its log with: journalctl -u momentlens-api -n 50"
  note "The API's /health answered HTTP 200."

  if [ "$SKIP_WORKER" -eq 1 ]; then
    note "Left the worker and the copier alone because --skip-worker was passed."
    return 0
  fi
  if ! { [ -f "$APP_DIR/worker/requirements.txt" ] && [ -f "$APP_DIR/worker/app/main.py" ] &&
    [ -f /etc/systemd/system/momentlens-worker.service ]; }; then
    note "Skipped: worker/app/main.py, worker/requirements.txt or the unit does not exist yet."
    return 0
  fi

  # Runs even when the commit has not moved: an earlier deploy may have stopped before this.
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

  # systemd restarts a worker that crashes on start, so the unit can read active while every start
  # fails, as it did on 2026-11-18 when GUI OpenCV could not load libGL. /health on 8000 answers
  # only once the worker has imported everything and started its loop (worker/app/main.py).
  log "Checking the worker on port 8000"
  answers http://127.0.0.1:8000/health 60 ||
    die "The worker's /health did not answer within 60 s. Read its log with: journalctl -u momentlens-worker -n 50"
  note "The worker's /health answered HTTP 200."

  # An older version has no copier, and reads R2 alone. server.mjs empties the disk before a deploy.
  [ -f "$APP_DIR/worker/app/copier.py" ] || return 0
  if [ ! -f /etc/systemd/system/momentlens-copier.service ]; then
    note "This server has no photo space, so photos go to R2 alone. Run scripts/provision.sh to add it."
    return 0
  fi
  # The API and the worker run on R2 alone without it, and a fix must still reach the server.
  if ! mountpoint -q "$FILES_DIR"; then
    note "The photo space is not mounted, so the copier was left alone. Read: journalctl -u momentlens-files"
    return 0
  fi
  log "Restarting momentlens-copier"
  systemctl enable momentlens-copier
  # Until the new one writes it again, uploads go to R2.
  rm -f "$COPIER_STATUS"
  systemctl restart momentlens-copier
  for _ in $(seq 1 30); do
    [ ! -f "$COPIER_STATUS" ] || break
    sleep 1
  done
  [ -f "$COPIER_STATUS" ] ||
    die "The copier wrote no status within 30 s. Read its log with: journalctl -u momentlens-copier -n 50"
  note "The copier runs."
}

# Runs `release` and leaves its exit code in RESULT. Always a plain command, never in an `if` or
# before an `||`: bash turns `set -e` off for everything under those, subshells included, and a
# failed build would then go on to restart the API.
RESULT=0
run_release() {
  set +e
  (
    set -e
    release
  )
  RESULT=$?
  set -e
}

# The worker's rights, before a worker that needs them starts. From root's clone, as postgres.
rights="$(git_root show FETCH_HEAD:infra/supabase/worker-role.sql 2>/dev/null || true)"
if [ -n "$rights" ]; then
  log "Setting what the worker's database login may do"
  printf '%s\n' "$rights" |
    docker exec -i supabase-db psql -q -1 -v ON_ERROR_STOP=1 -U postgres -d postgres ||
    die "worker-role.sql failed. Nothing was restarted."
fi

BEFORE="$(git_app rev-parse HEAD)"
# What to go back to: the last commit that passed, because HEAD can be one that never did.
GOOD="$(cat "$GOOD_FILE" 2>/dev/null || true)"
GOOD="${GOOD:-$BEFORE}"
git_app fetch --prune origin
git_app checkout "$BRANCH"
# The commit the checks read, and not origin/$BRANCH, which can have moved on since then.
git_app merge --ff-only "$CHECKED"
AFTER="$(git_app rev-parse HEAD)"
[ "$AFTER" = "$CHECKED" ] ||
  die "Not possible to fast-forward: the server's $BRANCH is at $AFTER, and GitHub's is at $CHECKED. Nothing was restarted."
if [ "$BEFORE" = "$AFTER" ]; then
  note "Already at $AFTER. Rebuilding anyway, in case an earlier run stopped half way."
else
  note "$BEFORE -> $AFTER"
fi

run_release
if [ "$RESULT" -ne 0 ]; then
  [ "$GOOD" != "$AFTER" ] ||
    die "The deploy failed, and $AFTER is also the last version that worked, so there is nothing to go back to."
  log "The deploy failed. Going back to $GOOD"
  git_app checkout --detach "$GOOD"
  run_release
  [ "$RESULT" -eq 0 ] ||
    die "Going back to $GOOD failed too, so the server may be down. The lines above say why."
  die "$AFTER did not work, so the server went back to $GOOD and runs that. The lines above say what failed."
fi
# Not after --skip-worker: that run says nothing about whether this commit's worker starts, and a
# later rollback would trust it.
[ "$SKIP_WORKER" -eq 1 ] || printf '%s\n' "$AFTER" >"$GOOD_FILE"

# Auth writes a row here for every sign-in and refresh and never deletes one (D-213). Nothing reads
# them, so a failure is not the deploy's.
docker exec supabase-db psql -q -U postgres -d postgres -c \
  "delete from auth.audit_log_entries where created_at < now() - interval '30 days'" ||
  note "Auth's old history rows were not deleted."

log "Done"
note "Logs: journalctl -u momentlens-api -f    and    journalctl -u momentlens-worker -f"
