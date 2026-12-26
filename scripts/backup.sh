#!/usr/bin/env bash
# Backs the server up to R2: the whole database, its roles, and the env files that hold the signing
# keys, in one encrypted file (D-213). `node scripts/server.mjs down` sends this script to the
# server over ssh and runs it as root before it deallocates the VM.
#
# The file is encrypted to the certificate in /etc/momentlens/backup-cert.pem. The server cannot
# open it: the private key is on Ukasha's machine, in ~/.momentlens/backup-key.pem, where
# `server.mjs backup-key` made it. One file for each day of the month, so 31 at most.
#
# To restore, download backups/day-<dd>.cms from the bucket and, on the machine with the key:
#   openssl cms -decrypt -binary -inform DER -in day-26.cms -inkey ~/.momentlens/backup-key.pem -out day-26.tar
#   tar -xf day-26.tar
# It holds db.dump, roles.sql, q_jobs.copy, a_jobs.copy, api.env, worker.env and supabase.env. Then,
# on a server provision.sh has set up, with Auth, Realtime and both services stopped and the three
# env files put back, as supabase_admin in the database's container:
#   1. pg_restore db.dump into an empty database. Two errors, that pgmq.q_jobs and pgmq.a_jobs do
#      not exist, are expected.
#   2. select pgmq.create('jobs'), then copy pgmq.q_jobs and pgmq.a_jobs from their files, then
#      select setval(pg_get_serial_sequence('pgmq.q_jobs', 'msg_id'), max(msg_id)) from pgmq.q_jobs.
#   3. deploy, which gives the worker's login its rights again.
# Steps 1 and 2 were rehearsed on 2026-12-26 against the image the server runs.
set -euo pipefail
umask 077

CONF_DIR="${MOMENTLENS_CONF_DIR:-/etc/momentlens}"
STACK_ENV="${MOMENTLENS_STACK_ENV:-/opt/supabase/docker/.env}"
DB="${MOMENTLENS_DB_CONTAINER:-supabase-db}"

die() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}
get_env() { sed -n "s/^$1=//p" "$CONF_DIR/worker.env" | tail -n 1; }

# A function, so bash has read the whole script before any of it runs. It arrives on stdin.
main() {
  local cert="$CONF_DIR/backup-cert.pem" key size sum status account bucket id secret
  [ -f "$cert" ] || die "the server has no backup key yet. Ukasha runs once: node scripts/server.mjs backup-key"
  [ -f "$CONF_DIR/worker.env" ] || die "$CONF_DIR/worker.env does not exist. Run scripts/provision.sh once"
  account="$(get_env R2_ACCOUNT_ID)"
  bucket="$(get_env R2_BUCKET)"
  id="$(get_env R2_ACCESS_KEY_ID)"
  secret="$(get_env R2_SECRET_ACCESS_KEY)"
  [ -n "$account" ] && [ -n "$bucket" ] && [ -n "$id" ] && [ -n "$secret" ] ||
    die "an R2_ variable is empty in $CONF_DIR/worker.env"

  # On the disk and not in /tmp, which can be memory. Deleted however this ends.
  WORK="$(mktemp -d /var/tmp/momentlens-backup.XXXXXX)"
  trap 'rm -rf "$WORK"' EXIT
  mkdir "$WORK/files"

  docker exec "$DB" pg_dump -U supabase_admin -d postgres -Fc >"$WORK/files/db.dump"
  docker exec "$DB" pg_dumpall -U supabase_admin --roles-only >"$WORK/files/roles.sql"
  # pg_dump leaves out what an extension owns, and pgmq owns its queues, so a restored database
  # would have no `jobs` queue and none of the waiting jobs.
  docker exec "$DB" psql -U supabase_admin -d postgres -c 'copy pgmq.q_jobs to stdout' >"$WORK/files/q_jobs.copy"
  docker exec "$DB" psql -U supabase_admin -d postgres -c 'copy pgmq.a_jobs to stdout' >"$WORK/files/a_jobs.copy"
  # Reads the dump's own table of contents, which a dump that was cut short does not have. Not
  # `grep -q`, which stops reading early and makes the pipe fail.
  docker exec -i "$DB" pg_restore --list <"$WORK/files/db.dump" |
    grep 'TABLE DATA public media ' >/dev/null ||
    die "the dump does not hold the media table"
  cp "$CONF_DIR/api.env" "$CONF_DIR/worker.env" "$WORK/files/"
  cp "$STACK_ENV" "$WORK/files/supabase.env"

  tar -C "$WORK/files" -cf "$WORK/backup.tar" .
  openssl cms -encrypt -binary -aes-256-cbc -outform DER -in "$WORK/backup.tar" \
    -out "$WORK/backup.cms" "$cert"
  size="$(wc -c <"$WORK/backup.cms" | tr -d ' ')"
  sum="$(openssl dgst -sha256 -r "$WORK/backup.cms" | cut -d' ' -f1)"

  key="backups/day-$(date -u +%d).cms"
  # R2 refuses the file unless its bytes match the hash. The keys go in on stdin, because every
  # user on the machine can read a command line. The status is read and compared, because curl 8.14
  # was seen to exit 0 on a 403 with --fail and --retry together.
  status="$(printf 'user = "%s:%s"\n' "$id" "$secret" |
    curl -K - -sS --retry 3 --max-time 600 -o /dev/null -w '%{http_code}' \
      --aws-sigv4 "aws:amz:auto:s3" -H "x-amz-content-sha256: $sum" \
      -T "$WORK/backup.cms" "${MOMENTLENS_R2_URL:-https://$account.r2.cloudflarestorage.com}/$bucket/$key" || true)"
  [ "$status" = 200 ] || die "R2 did not take the backup. It answered HTTP ${status:-000}"
  printf 'Backed up to R2: %s, %s KB, encrypted.\n' "$key" "$((size / 1024))"
}
main </dev/null
