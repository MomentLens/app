#!/usr/bin/env bash
# Runs the self-hosted Supabase stack (Postgres with pgmq and Auth) on the server, from Supabase's
# own docker/ folder at a pinned commit plus docker-compose.override.yml from this folder.
# PostgREST, the Envoy gateway and Realtime are not run: the API talks to Postgres directly, nginx
# routes Auth (D-164), and the album's live connection is the API's own WebSocket (D-223).
# provision.sh calls it; running it again is safe and is how a setting below reaches the server.
#
# First run: generates every Supabase secret into /opt/supabase/docker/.env (chmod 600, never in
# git), then writes SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY (the anon JWT) and API_DATABASE_URL into
# the API's /etc/momentlens/api.env, and DATABASE_URL into the worker's worker.env beside it. Later
# runs keep the secrets and re-apply the settings.
#
# The Resend API key is asked for when stdin is a terminal (ssh -t) and SMTP is not set yet.
# Without it, Auth runs but no recovery email is sent.
#
# Usage, as root: bash setup.sh --domain api.example.com --mail-from noreply@example.com

set -euo pipefail
umask 022 # the containers read volumes/ as other users; .env alone is chmod 600

# Supabase's master branch on 2026-10-28. Moving the pin pulls new images; read docker/CHANGELOG.md.
SUPABASE_COMMIT="831d6302c7361c0a5115a91e953bdf084eb85330"
SUPABASE_DIR="/opt/supabase"
STACK_DIR="$SUPABASE_DIR/docker"
STACK_ENV="$STACK_DIR/.env"
API_ENV="/etc/momentlens/api.env"
WORKER_ENV="/etc/momentlens/worker.env"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVICES=(db auth)
# Run by earlier versions of this script, and stopped by this one: rest and api-gw by D-164,
# realtime by S-67. A server provisioned before this runs it once and the container goes.
RETIRED=(rest api-gw realtime)
# Auth's port on the host, set in docker-compose.override.yml.
AUTH="http://127.0.0.1:9999"
# Where the API reaches Auth: nginx on loopback, which provision.sh sets up in Envoy's old place.
LOOPBACK_URL="http://127.0.0.1:54321"

DOMAIN=""
MAIL_FROM=""

log() { printf '\n==> %s\n' "$*"; }
note() { printf '    %s\n' "$*"; }
die() {
  printf '\nERROR: %s\n' "$*" >&2
  exit 1
}

while [ $# -gt 0 ]; do
  case "$1" in
    --domain | --mail-from)
      [ $# -ge 2 ] || die "$1 needs a value"
      case "$1" in
        --domain) DOMAIN="$2" ;;
        --mail-from) MAIL_FROM="$2" ;;
      esac
      shift 2
      ;;
    *) die "Usage: setup.sh --domain HOSTNAME --mail-from ADDRESS" ;;
  esac
done

[ "$(id -u)" -eq 0 ] || die "Run as root"
[[ "$DOMAIN" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]] || die "Pass --domain with a valid hostname"
[[ "$MAIL_FROM" =~ ^[^[:space:]@]+@[^[:space:]@]+$ ]] || die "Pass --mail-from with an email address"
command -v docker >/dev/null || die "Docker is not installed. provision.sh installs it."
export PATH="/usr/local/bin:$PATH" # add-new-auth-keys.sh needs the node provision.sh installs

# Replaces KEY's line in FILE, or appends it. Values are written as given, unquoted.
set_env() {
  local file="$1" key="$2" value="$3" tmp
  tmp="$(mktemp)"
  awk -v k="$key" -v v="$value" 'BEGIN { done = 0 }
    index($0, k "=") == 1 { if (!done) print k "=" v; done = 1; next }
    { print }
    END { if (!done) print k "=" v }' "$file" >"$tmp"
  cat "$tmp" >"$file" # keeps the file's owner and mode
  rm -f "$tmp"
}
get_env() { sed -n "s/^$2=//p" "$1" | tail -n 1; }

log "Fetching Supabase's docker/ folder at $SUPABASE_COMMIT"
install -d -m 755 "$SUPABASE_DIR"
if [ ! -d "$SUPABASE_DIR/.git" ]; then
  git -C "$SUPABASE_DIR" init -q
  git -C "$SUPABASE_DIR" remote add origin https://github.com/supabase/supabase.git
  git -C "$SUPABASE_DIR" sparse-checkout set --no-cone /docker/
fi
if [ "$(git -C "$SUPABASE_DIR" rev-parse -q --verify HEAD || true)" != "$SUPABASE_COMMIT" ]; then
  git -C "$SUPABASE_DIR" fetch -q --depth 1 --filter=blob:none origin "$SUPABASE_COMMIT"
  # .env and volumes/db/data are untracked, so checkout leaves them alone.
  git -C "$SUPABASE_DIR" checkout -q --force "$SUPABASE_COMMIT"
fi
# A copy, not a link into the checkout: root runs this file, and the build user can edit the
# checkout (D-213). An earlier version of this script made it a link, so that goes first.
rm -f "$STACK_DIR/docker-compose.override.yml"
install -m 644 "$HERE/docker-compose.override.yml" "$STACK_DIR/docker-compose.override.yml"

log "Preparing $STACK_ENV"
if [ ! -f "$STACK_ENV" ]; then
  cp "$STACK_DIR/.env.example" "$STACK_ENV"
  chmod 600 "$STACK_ENV"
  (cd "$STACK_DIR" && sh utils/generate-keys.sh --update-env >/dev/null)
  (cd "$STACK_DIR" && sh utils/add-new-auth-keys.sh --update-env >/dev/null)
  rm -f "$STACK_ENV.old"
  note "Generated new secrets."
fi
# JWT_JWKS went with Realtime, the only service that read it (S-67). JWT_KEYS, from the same
# utils/add-new-auth-keys.sh run, still catches a bad key generation.
for key in JWT_SECRET POSTGRES_PASSWORD ANON_KEY_ASYMMETRIC JWT_KEYS; do
  [ -n "$(get_env "$STACK_ENV" "$key")" ] || die "$key is empty in $STACK_ENV. Move the file aside and run again."
done

# Upstream's .env.example sets COMPOSE_FILE=docker-compose.yml, which stops Docker Compose from
# loading docker-compose.override.yml unless it is listed there too.
set_env "$STACK_ENV" COMPOSE_FILE "docker-compose.yml:docker-compose.override.yml"
# Every setting here mirrors supabase/config.toml or the hosted project's Auth settings.
set_env "$STACK_ENV" SUPABASE_PUBLIC_URL "https://$DOMAIN"
# Email links are built from this, so it must be the public URL or reset links point nowhere.
set_env "$STACK_ENV" API_EXTERNAL_URL "https://$DOMAIN/auth/v1"
# Auth sends users here when a redirect is not allow-listed, so the fallback also opens the app.
set_env "$STACK_ENV" SITE_URL "momentlens://reset-password"
set_env "$STACK_ENV" ADDITIONAL_REDIRECT_URLS "momentlens://reset-password"
set_env "$STACK_ENV" JWT_EXPIRY 3600
set_env "$STACK_ENV" DISABLE_SIGNUP false
set_env "$STACK_ENV" ENABLE_EMAIL_SIGNUP true
# Upstream's default asks every new user to confirm their email, and nothing in the app handles it.
set_env "$STACK_ENV" ENABLE_EMAIL_AUTOCONFIRM true
set_env "$STACK_ENV" ENABLE_ANONYMOUS_USERS false
set_env "$STACK_ENV" ENABLE_PHONE_SIGNUP false
set_env "$STACK_ENV" ENABLE_PHONE_AUTOCONFIRM false
set_env "$STACK_ENV" SMTP_HOST smtp.resend.com
set_env "$STACK_ENV" SMTP_PORT 465
set_env "$STACK_ENV" SMTP_USER resend
set_env "$STACK_ENV" SMTP_ADMIN_EMAIL "$MAIL_FROM"
set_env "$STACK_ENV" SMTP_SENDER_NAME MomentLens

if [[ "$(get_env "$STACK_ENV" SMTP_PASS)" != re_* ]]; then
  if [ -t 0 ]; then
    read -rsp "    Resend API key (starts re_, input hidden; Enter to skip): " smtp_pass
    echo
    if [ -n "$smtp_pass" ]; then
      [[ "$smtp_pass" == re_* ]] || die "That is not a Resend API key"
      set_env "$STACK_ENV" SMTP_PASS "$smtp_pass"
    fi
  fi
  [[ "$(get_env "$STACK_ENV" SMTP_PASS)" == re_* ]] ||
    note "SMTP is not set, so recovery emails will not send. Run this script again over ssh -t to add the key."
fi

log "Starting ${SERVICES[*]}"
# Stops and removes PostgREST and Envoy where an earlier run started them. nginx takes Envoy's
# loopback port 54321 after this.
(cd "$STACK_DIR" && docker compose rm --stop --force "${RETIRED[@]}" >/dev/null)
(cd "$STACK_DIR" && docker compose pull --quiet "${SERVICES[@]}" && docker compose up -d --remove-orphans "${SERVICES[@]}")

log "Checking the stack"
ok=0
for _ in $(seq 1 60); do
  if curl -fsS -o /dev/null $AUTH/health; then
    ok=1
    break
  fi
  sleep 2
done
[ "$ok" -eq 1 ] || die "Auth is not answering on $AUTH. Read: cd $STACK_DIR && docker compose logs auth"
curl -fsS $AUTH/.well-known/jwks.json | grep -q '"ES256"' ||
  die "The JWKS has no ES256 key, so apps/api cannot verify tokens. Check JWT_KEYS in $STACK_ENV."
note "Auth answers and publishes an ES256 key."
docker exec supabase-db psql -U postgres -tAc "select 1 from pg_available_extensions where name = 'pgmq'" | grep -q 1 ||
  die "This Postgres image has no pgmq extension, which the migrations need."
note "pgmq is available."

log "Setting the API's database login"
# The migration ..._api_database_role.sql creates momentlens_api and switches it to service_role.
# A fresh database may not have that migration yet, so this creates the role too, as postgres,
# which then holds ADMIN OPTION on it, as the migration needs. The password goes in on stdin, never
# on a command line. Hex, so it needs no quoting in SQL or in a URL.
api_password="$(get_env "$STACK_ENV" API_DB_PASSWORD)"
if [ -z "$api_password" ]; then
  api_password="$(openssl rand -hex 32)"
  set_env "$STACK_ENV" API_DB_PASSWORD "$api_password"
fi
printf '%s\n' \
  "do \$\$ begin if not exists (select from pg_catalog.pg_roles where rolname = 'momentlens_api') then create role momentlens_api login noinherit; end if; end \$\$;" \
  "alter role momentlens_api password '$api_password';" |
  docker exec -i supabase-db psql -q -v ON_ERROR_STOP=1 -U postgres -d postgres ||
  die "Could not set the momentlens_api password. Read: docker logs supabase-db"
note "momentlens_api can log in."

log "Setting the worker's database login"
# It used to log in as postgres, which can read and change every table (D-213). worker-role.sql
# holds its rights. They need the migrations' tables, which a new server does not have yet, so there
# the first deploy after the migrations sets them.
worker_password="$(get_env "$STACK_ENV" WORKER_DB_PASSWORD)"
if [ -z "$worker_password" ]; then
  worker_password="$(openssl rand -hex 32)"
  set_env "$STACK_ENV" WORKER_DB_PASSWORD "$worker_password"
fi
psql_db() { docker exec -i supabase-db psql -q -v ON_ERROR_STOP=1 -U postgres -d postgres "$@"; }
printf '%s\n' \
  "do \$\$ begin if not exists (select from pg_catalog.pg_roles where rolname = 'momentlens_worker') then create role momentlens_worker login noinherit; end if; end \$\$;" \
  "alter role momentlens_worker password '$worker_password';" |
  psql_db || die "Could not set the momentlens_worker password. Read: docker logs supabase-db"
# worker-role.sql names columns up to S-55's migration, so it waits for that one's media column.
if [ "$(psql_db -tAc "select exists (select from information_schema.columns where table_schema = 'public' and table_name = 'media' and column_name = 'public_thumbhash')" </dev/null)" = t ]; then
  psql_db -1 <"$HERE/worker-role.sql" || die "worker-role.sql failed"
  note "momentlens_worker can log in, with the rights in worker-role.sql."
else
  note "momentlens_worker can log in. It has no rights until the migrations are pushed and momentlens-deploy runs."
fi

log "Closing pg_net to the API"
docker exec -i supabase-db psql -q -v ON_ERROR_STOP=1 -U supabase_admin -d postgres <"$HERE/close-pg-net.sql" ||
  die "pg_net is still open to the API. The line above says to whom."
note "The API cannot send HTTP requests from Postgres."

log "Writing the Supabase variables into $API_ENV and $WORKER_ENV"
# The anon JWT, signed by Auth's ES256 key. The app and the API send it as their Supabase key, and
# Auth ignores it. Realtime used to verify it; the variable stays because the app still sends the
# key. The sb_publishable_ key needed Envoy to swap it for this JWT, so it is not used any more
# (D-164).
anon="$(get_env "$STACK_ENV" ANON_KEY_ASYMMETRIC)"
if [ -f "$API_ENV" ] && [ -f "$WORKER_ENV" ]; then
  set_env "$API_ENV" SUPABASE_URL "$LOOPBACK_URL"
  set_env "$API_ENV" SUPABASE_PUBLISHABLE_KEY "$anon"
  # The API's own login, which runs as service_role (D-164).
  set_env "$API_ENV" API_DATABASE_URL "postgresql://momentlens_api:$api_password@127.0.0.1:5432/postgres"
  # Straight to Postgres on loopback: a session connection, which the worker's queue lock needs (D-123).
  set_env "$WORKER_ENV" DATABASE_URL "postgresql://momentlens_worker:$worker_password@127.0.0.1:5432/postgres"
  note "Done. Restart the API and the worker to pick them up."
else
  note "$API_ENV or $WORKER_ENV does not exist yet. provision.sh creates them; run this script again after."
fi

log "Done"
note "For apps/mobile/.env and the EAS environments:"
note "  EXPO_PUBLIC_SUPABASE_URL=https://$DOMAIN"
note "  EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY=$anon"
note "The anon JWT is public by design. It expires 5 years after this stack's first run."
note "The service-role JWT and the database passwords stay on this server."
