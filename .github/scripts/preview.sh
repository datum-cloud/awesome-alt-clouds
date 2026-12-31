#!/usr/bin/env bash
# .github/scripts/preview.sh
# Names, basic auth, checks, preview databases and cleanup for per-branch
# Datum Compute previews.
# Ported from datum.net (.github/scripts/preview.sh). See docs/datum-compute-previews.md.
set -euo pipefail

DATUM_PROJECT="${DATUM_PROJECT:-datum-cloud}"
LOCATION="${LOCATION:-us-central-1}"
# Only previews use this prefix, so a preview command can never reach another
# workload in the shared project.
PREFIX="alt-cloud-pv-"
# Workloads that previews must never create, change, or destroy.
PROTECTED="awesome-alt-clouds-uk"
# Each preview has its own Turso database, <DB_PREFIX><slug>, copied from the
# production database on the first deploy and destroyed with the preview.
DB_PREFIX="alt-clouds-pv-"
# Databases that previews must never create, change, or destroy.
PROTECTED_DB="alt-cloud"
# Turso CLI release used by the preview workflows (pinned, checksum verified).
TURSO_CLI_VERSION="1.0.17"
TURSO_CLI_SHA256="6a75fa97e8de8edb05a476e41d5a9f86b3d023b69fec1266264313423ab0137e"

log() {
  printf '%s\n' "$*" >&2
}

die() {
  printf '::error::%s\n' "$*" >&2
  exit 1
}

# Instance names are <workload>-default-<location>-0 and must fit a 63
# character DNS label. datum.net found that workloads of 38 characters run but
# answer 503 (NoMatchingInterfaces) while 17 to 32 characters serve, so stop at 32.
max_workload() {
  local by_instance="$((63 - ${#LOCATION} - 11))"
  if [ "$by_instance" -lt 32 ]; then
    printf '%s\n' "$by_instance"
  else
    printf '%s\n' 32
  fi
}

# <readable part of the branch>-<6 hex of sha256(branch)>, sized so the
# workload name fits max_workload.
slug_for() {
  python3 -I -c '
import hashlib, re, sys
branch = sys.argv[1].removeprefix("refs/heads/")
if not branch:
    raise SystemExit("branch is empty")
room = int(sys.argv[2])
if room < 1:
    raise SystemExit("location name leaves no room for a slug")
norm = re.sub(r"[^a-z0-9]+", "-", branch.lower())
norm = re.sub(r"-+", "-", norm).strip("-")
readable = norm[:room].rstrip("-") or "branch"
digest = hashlib.sha256(branch.encode()).hexdigest()[:6]
print(f"{readable}-{digest}")
' "$1" "$(($(max_workload) - ${#PREFIX} - 7))"
}

assert_safe() {
  local name="$1" protected
  for protected in $PROTECTED; do
    if [ "$name" = "$protected" ]; then
      log "refusing to touch ${name}"
      return 1
    fi
  done
  case "$name" in
    "$PREFIX"*) ;;
    *)
      log "${name} is outside the preview prefix ${PREFIX}"
      return 1
      ;;
  esac
  if ! printf '%s' "$name" | grep -qE '^[a-z][a-z0-9-]*[a-z0-9]$'; then
    log "${name} is not a valid resource name"
    return 1
  fi
  if [ "${#name}" -gt "$(max_workload)" ]; then
    log "${name} is longer than $(max_workload) characters"
    return 1
  fi
}

workload_for() {
  local workload
  workload="${PREFIX}$(slug_for "$1")"
  assert_safe "$workload" || die "unsafe preview name: ${workload}"
  printf '%s\n' "$workload"
}

# Turso database names: lowercase letters, digits and dashes. The database host
# is <db>-<org>.turso.io, so <db>-<org> must fit a 63 character DNS label.
assert_safe_db() {
  local name="$1" protected org="${TURSO_ORG:-}"
  for protected in $PROTECTED_DB; do
    if [ "$name" = "$protected" ]; then
      log "refusing to touch database ${name}"
      return 1
    fi
  done
  case "$name" in
    "$DB_PREFIX"*) ;;
    *)
      log "${name} is outside the preview database prefix ${DB_PREFIX}"
      return 1
      ;;
  esac
  if ! printf '%s' "$name" | grep -qE '^[a-z][a-z0-9-]*[a-z0-9]$'; then
    log "${name} is not a valid database name"
    return 1
  fi
  if [ -n "$org" ] && [ "$((${#name} + 1 + ${#org}))" -gt 63 ]; then
    log "${name}-${org} does not fit a DNS label"
    return 1
  fi
}

# The preview database of a workload: same <slug>, database prefix.
db_for_workload() {
  local db
  db="${DB_PREFIX}${1#"$PREFIX"}"
  assert_safe_db "$db" || die "unsafe preview database name: ${db}"
  printf '%s\n' "$db"
}

# The current workload, from PREVIEW_WORKLOAD or derived from PREVIEW_BRANCH.
current_workload() {
  local workload="${PREVIEW_WORKLOAD:-}"
  if [ -z "$workload" ]; then
    [ -n "${PREVIEW_BRANCH:-}" ] || die "PREVIEW_BRANCH is empty"
    workload="$(workload_for "$PREVIEW_BRANCH")"
  fi
  assert_safe "$workload" || die "unsafe preview name: ${workload}"
  printf '%s\n' "$workload"
}

# PREVIEW_BASIC_AUTH is user:password. There is no default: a preview without
# a credential would be public.
credentials() {
  local creds="${PREVIEW_BASIC_AUTH:-}"
  local user="${creds%%:*}"
  local pass="${creds#*:}"
  if [ -z "$creds" ] || [ "$user" = "$creds" ] || [ -z "$user" ] || [ -z "$pass" ]; then
    die "PREVIEW_BASIC_AUTH must be set to user:password"
  fi
  if [ -n "${GITHUB_ACTIONS:-}" ]; then
    printf '::add-mask::%s\n' "$pass" >&2
  fi
  printf '%s\n' "$creds"
}

cmd_self_test() {
  local a long token_command
  a="$(slug_for "feat/foo")"
  [ "$a" = "$(slug_for "feat/foo")" ] || die "slug is not stable"
  [ "$a" = "$(slug_for "refs/heads/feat/foo")" ] || die "refs/heads/ was not stripped"
  [ "$a" != "$(slug_for "feat-foo")" ] || die "two branches mapped to one slug"
  case "$a" in
    feat-foo-??????) ;;
    *) die "unexpected slug ${a}" ;;
  esac
  case "$(slug_for "???")" in
    branch-??????) ;;
    *) die "a branch of symbols did not fall back to branch-<hash>" ;;
  esac
  long="$(workload_for "feature/this-is-a-very-long-branch-name-that-must-be-truncated")"
  [ "${#long}" -le "$(max_workload)" ] || die "${long} is too long"
  ! assert_safe "awesome-alt-clouds-uk" 2> /dev/null || die "guard allowed awesome-alt-clouds-uk"
  ! assert_safe "other-app" 2> /dev/null || die "guard allowed a name outside the prefix"
  [ "$(db_for_workload "${PREFIX}${a}")" = "${DB_PREFIX}${a}" ] || die "database name does not follow the slug"
  [ "$(db_for_workload "$long")" = "${DB_PREFIX}${long#"$PREFIX"}" ] || die "long database name is wrong"
  ! assert_safe_db "alt-cloud" 2> /dev/null || die "guard allowed the production database"
  ! assert_safe_db "alt-clouds-pv" 2> /dev/null || die "guard allowed a database outside the prefix"
  ! assert_safe_db "other-db" 2> /dev/null || die "guard allowed a database outside the prefix"
  ! assert_safe_db "alt-clouds-pv-Bad_Name" 2> /dev/null || die "guard allowed an invalid database name"
  ! TURSO_ORG="$(printf 'o%.0s' $(seq 1 40))" assert_safe_db "${DB_PREFIX}${a}" 2> /dev/null ||
    die "guard allowed a database host longer than a DNS label"
  [ "$(PREVIEW_DB_NAME="${DB_PREFIX}dispatch-1" current_db)" = "${DB_PREFIX}dispatch-1" ] ||
    die "PREVIEW_DB_NAME was not honoured"
  ! (PREVIEW_DB_NAME="alt-cloud" current_db) > /dev/null 2>&1 || die "PREVIEW_DB_NAME allowed the production database"
  ! (PREVIEW_DB_NAME="other-db" current_db) > /dev/null 2>&1 || die "PREVIEW_DB_NAME allowed a database outside the prefix"
  ! (PREVIEW_DB_NAME="${DB_PREFIX}x; rm" current_db) > /dev/null 2>&1 || die "PREVIEW_DB_NAME allowed an invalid name"
  ! (PREVIEW_DB_TOKEN_EXPIRY="1h; x" PREVIEW_DB_NAME="${DB_PREFIX}ok" cmd_db_token) > /dev/null 2>&1 ||
    die "a malformed token expiry was accepted"
  ! (PREVIEW_DB_TOKEN_EXPIRY="1h" PREVIEW_DB_NAME="${DB_PREFIX}ok" cmd_db_token) > /dev/null 2>&1 ||
    die "an hourly token expiry was accepted"
  token_command="$(
    turso_ready() { :; }
    turso() { printf '%s\n' "$*"; }
    PREVIEW_DB_TOKEN_EXPIRY="1d" PREVIEW_DB_NAME="${DB_PREFIX}ok" cmd_db_token
  )"
  [ "$token_command" = "db tokens create ${DB_PREFIX}ok --expiration 1d" ] ||
    die "a one-day token expiry was not passed to the Turso CLI"
  # Every command that changes or destroys Datum resources must refuse production
  # (and anything outside the preview prefix) BEFORE it calls datumctl. datumctl and
  # turso are stubbed to exit 97 here, so a regression fails the test instead of
  # reaching the real project.
  local cmd target code
  for cmd in cmd_cleanup cmd_failsafe cmd_auth; do
    for target in awesome-alt-clouds-uk alt-cloud-website-proxy other-app; do
      code=0
      (
        datumctl() { exit 97; }
        turso() { exit 97; }
        PREVIEW_WORKLOAD="$target" PREVIEW_BASIC_AUTH="u:p" "$cmd"
      ) > /dev/null 2>&1 || code=$?
      [ "$code" != 0 ] && [ "$code" != 97 ] || die "${cmd} did not refuse ${target} before calling datumctl (exit ${code})"
    done
  done
  code=0
  (
    turso() { exit 97; }
    PREVIEW_DB_NAME="alt-cloud" cmd_db_destroy
  ) > /dev/null 2>&1 || code=$?
  [ "$code" != 0 ] && [ "$code" != 97 ] || die "cmd_db_destroy did not refuse the production database (exit ${code})"
  local policy
  policy="$(auth_manifest "test-user:test-password" "${PREFIX}example" | tail -n 1)"
  EXPECTED_WORKLOAD="${PREFIX}example" POLICY_JSON="$policy" python3 -I -c '
import json, os, sys
refs = json.loads(os.environ["POLICY_JSON"])["spec"]["targetRefs"]
expected = [{"group": "gateway.networking.k8s.io", "kind": "HTTPRoute", "name": os.environ["EXPECTED_WORKLOAD"]}]
if refs != expected:
    print(f"basic auth targetRefs are {refs}, want {expected}", file=sys.stderr)
    sys.exit(1)
' || die "basic auth policy does not target only the proxy route"
  log "preview name and auth scope checks passed"
}

# Writes step outputs for the selected branch. The run number keeps a re-run of
# the same commit on a new tag: Datum does not replace an instance whose image
# tag is unchanged.
cmd_names() {
  local branch="${PREVIEW_BRANCH:-}" slug workload sha tag
  [ -n "$branch" ] || die "PREVIEW_BRANCH is empty"
  slug="$(slug_for "$branch")"
  workload="${PREFIX}${slug}"
  assert_safe "$workload" || die "unsafe preview name: ${workload}"
  sha="${PREVIEW_SHA:-$(git rev-parse HEAD)}"
  tag="preview-${slug}-${sha::7}-${PREVIEW_RUN:-0}"
  printf 'slug=%s\n' "$slug"
  printf 'workload=%s\n' "$workload"
  printf 'db=%s\n' "$(db_for_workload "$workload")"
  printf 'tag=%s\n' "$tag"
  printf 'image=%s:%s\n' "${IMAGE_REPO:-ghcr.io/datum-cloud/awesome-alt-clouds-compute}" "$tag"
}

# Returns 0 if the resource exists, 1 if it does not, and fails on any other error.
resource_exists() {
  local kind="$1" name="$2" err
  err="$(mktemp)"
  if datumctl get "$kind" "$name" -n default --project "$DATUM_PROJECT" -o name > /dev/null 2> "$err"; then
    rm -f "$err"
    return 0
  fi
  if grep -q 'NotFound' "$err"; then
    rm -f "$err"
    return 1
  fi
  cat "$err" >&2
  rm -f "$err"
  die "could not read ${kind}/${name}"
}

auth_manifest() {
  PREVIEW_CREDS="$1" PREVIEW_WORKLOAD="$2" python3 -I -c '
import base64, hashlib, json, os, sys
user, password = os.environ["PREVIEW_CREDS"].split(":", 1)
workload = os.environ["PREVIEW_WORKLOAD"]
digest = hashlib.sha1(password.encode(), usedforsecurity=False).digest()
secret = {
    "apiVersion": "v1",
    "kind": "Secret",
    "metadata": {"name": workload + "-basic-auth", "namespace": "default"},
    "type": "Opaque",
    "stringData": {".htpasswd": user + ":{SHA}" + base64.b64encode(digest).decode()},
}
policy = {
    "apiVersion": "gateway.envoyproxy.io/v1alpha1",
    "kind": "SecurityPolicy",
    "metadata": {"name": workload, "namespace": "default"},
    "spec": {
        "targetRefs": [{"group": "gateway.networking.k8s.io", "kind": "HTTPRoute", "name": workload}],
        "basicAuth": {"users": {"group": "", "kind": "Secret", "name": workload + "-basic-auth"}},
    },
}
sys.stdout.write(json.dumps(secret) + "\n---\n" + json.dumps(policy) + "\n")
'
}

# Creates or updates <workload>-basic-auth and the Envoy SecurityPolicy on the
# workload's HTTPRoute (the same two resources the console creates). The HTTPRoute
# exists only after the first deploy.
cmd_auth() {
  local workload creds manifest status=0
  workload="$(current_workload)" || exit 1
  creds="$(credentials)"
  manifest="$(mktemp)"
  chmod 600 "$manifest"
  auth_manifest "$creds" "$workload" > "$manifest"
  datumctl apply -f "$manifest" --project "$DATUM_PROJECT" || status=$?
  rm -f "$manifest"
  [ "$status" -eq 0 ] || die "could not apply basic auth for ${workload}"
  log "basic auth applied for ${workload}"
}

# No credentials must give 401, the credentials must give 200. DNS and the edge
# lag a new instance, a new SecurityPolicy takes a few seconds to reach the
# edge, and unikernel instances have answered 503 for a few minutes after a
# rollout (docs/datum-compute.md), so both checks retry.
cmd_verify() {
  local url="${PREVIEW_URL:-}" creds code="000" i
  [ -n "$url" ] || die "PREVIEW_URL is empty"
  creds="$(credentials)"
  for i in $(seq 1 24); do
    code="$(curl -s -o /dev/null -m 15 -w '%{http_code}' "${url}/" || true)"
    log "attempt ${i}: GET / without credentials -> ${code:-000}"
    [ "$code" = 401 ] && break
    if [ "$code" = 200 ]; then
      log "::warning::${url} answered 200 without credentials; waiting for the auth policy"
    fi
    sleep 5
  done
  [ "$code" = 401 ] || die "expected 401 without credentials within 2 minutes, got ${code:-000}"
  for i in $(seq 1 24); do
    code="$(curl -s -o /dev/null -m 15 -u "$creds" -w '%{http_code}' "${url}/" || true)"
    log "attempt ${i}: GET / with credentials -> ${code:-000}"
    [ "$code" = 200 ] && return 0
    sleep 15
  done
  die "expected 200 with credentials within 6 minutes, got ${code:-000}"
}

delete_if_present() {
  local kind="$1" name="$2"
  if resource_exists "$kind" "$name"; then
    datumctl delete "$kind" "$name" -n default --project "$DATUM_PROJECT"
    log "deleted ${kind}/${name}"
  else
    log "${kind}/${name} is already gone"
  fi
}

# compute destroy leaves the basic-auth Secret and the SecurityPolicy, so
# delete them explicitly. Safe to run more than once.
# True when ${1}/ answers 401 without credentials (the basic-auth policy is in
# front of it), polling for up to a minute.
asks_for_credentials() {
  local url="$1" code="000" i
  for i in $(seq 1 12); do
    code="$(curl -s -o /dev/null -m 15 -w '%{http_code}' "${url}/" || true)"
    log "attempt ${i}: GET / without credentials -> ${code:-000}"
    [ "$code" = 401 ] && return 0
    sleep 5
  done
  return 1
}
# After a failed or cancelled deploy. A preview is removed only when its branch is
# deleted or its pull request closed (preview-autoclean.yml), or by hand
# (preview-cleanup.yml): a failed run NEVER destroys it. If it does not answer 401
# without credentials, basic auth is applied again; if it still does not, it is
# left running and the run reports it: the site is then public, though the admin
# console still checks the Basic password itself (ADMIN_PREVIEW_CREDENTIALS_SHA256)
# or uses JumpCloud.
cmd_failsafe() {
  local workload host="" status=0
  workload="$(current_workload)" || exit 1
  if ! resource_exists workload "$workload"; then
    log "workload ${workload} does not exist; nothing to protect"
    return 0
  fi
  host="$(datumctl get httpproxy "$workload" -n default --project "$DATUM_PROJECT" -o json 2> /dev/null |
    jq -r '.status.hostnames[0] // empty' 2> /dev/null || true)"
  if [ -n "$host" ] && asks_for_credentials "https://${host}"; then
    log "::warning::the deploy did not finish, but https://${host} still asks for credentials: kept as it is"
    return 0
  fi
  log "::warning::${workload} did not answer 401 without credentials; applying basic auth again"
  set +e
  (
    set -e
    cmd_auth
  )
  status=$?
  set -e
  if [ "$status" = 0 ] && [ -z "$host" ]; then
    host="$(datumctl get httpproxy "$workload" -n default --project "$DATUM_PROJECT" -o json 2> /dev/null |
      jq -r '.status.hostnames[0] // empty' 2> /dev/null || true)"
  fi
  if [ "$status" = 0 ] && [ -n "$host" ] && asks_for_credentials "https://${host}"; then
    log "::warning::basic auth applied again; https://${host} asks for credentials: kept"
    return 0
  fi
  log "::error::${workload} could not be confirmed behind basic auth and was left running: check https://${host:-<unknown>}/ by hand"
}
cmd_cleanup() {
  local workload
  workload="$(current_workload)" || exit 1
  if resource_exists workload "$workload"; then
    datumctl compute destroy "$workload" --project "$DATUM_PROJECT" --yes
    log "destroyed workload ${workload}"
  else
    log "workload ${workload} is already gone"
  fi
  delete_if_present secret "${workload}-basic-auth"
  delete_if_present securitypolicy "$workload"
}

# ---- Preview databases (Turso) ---------------------------------------------
# The Turso CLI reads TURSO_API_TOKEN (a platform API token) from the
# environment; no `turso auth login` is needed.

# Installs the pinned Turso CLI into $RUNNER_TEMP/turso-bin and puts it on PATH
# for later steps (GITHUB_PATH).
cmd_install_turso() {
  local dir="${RUNNER_TEMP:-/tmp}/turso-bin" tarball
  tarball="$(mktemp)"
  curl -fsSLo "$tarball" \
    "https://github.com/tursodatabase/turso-cli/releases/download/v${TURSO_CLI_VERSION}/turso-cli_Linux_x86_64.tar.gz"
  printf '%s  %s\n' "$TURSO_CLI_SHA256" "$tarball" | sha256sum -c - > /dev/null ||
    die "turso-cli ${TURSO_CLI_VERSION} checksum mismatch"
  mkdir -p "$dir"
  tar -xzf "$tarball" -C "$dir" turso
  rm -f "$tarball"
  [ -n "${GITHUB_PATH:-}" ] && printf '%s\n' "$dir" >> "$GITHUB_PATH"
  "$dir/turso" --version >&2
}

# install-turso adds its directory to GITHUB_PATH, which only takes effect in the
# NEXT workflow step; prefer that binary directly so install-turso and a db-*
# command can share one step.
turso() {
  local bin="${RUNNER_TEMP:-/tmp}/turso-bin/turso"
  if [ -x "$bin" ]; then "$bin" "$@"; else command turso "$@"; fi
}

turso_ready() {
  [ -n "${TURSO_API_TOKEN:-}" ] || die "TURSO_API_TOKEN is not set"
  if [ -n "${GITHUB_ACTIONS:-}" ]; then
    printf '::add-mask::%s\n' "$TURSO_API_TOKEN" >&2
  fi
  if [ -n "${TURSO_ORG:-}" ]; then
    turso org switch "$TURSO_ORG" > /dev/null || die "could not select Turso organization ${TURSO_ORG}"
  fi
}

# The preview database: PREVIEW_DB_NAME when set (used by dispatched jobs, which get the name
# from the dispatch payload after scripts/lib/db_target.py validated it), otherwise derived from
# the workload. Either way assert_safe_db has the last word: only alt-clouds-pv-* is ever touched.
current_db() {
  local db="${PREVIEW_DB_NAME:-}"
  if [ -n "$db" ]; then
    assert_safe_db "$db" || die "unsafe preview database name: ${db}"
    printf '%s\n' "$db"
    return
  fi
  local workload
  workload="$(current_workload)" || exit 1
  db_for_workload "$workload"
}

# Creates the preview database as a copy of production, unless it exists.
# PREVIEW_RESET_DB=true destroys it first, for a fresh copy.
cmd_db_ensure() {
  local db
  db="$(current_db)" || exit 1
  turso_ready
  if [ "${PREVIEW_RESET_DB:-false}" = "true" ]; then
    turso db destroy "$db" --yes > /dev/null 2>&1 && log "destroyed database ${db} (reset_db)" ||
      log "database ${db} did not exist (reset_db)"
  fi
  if turso db show "$db" > /dev/null 2>&1; then
    log "database ${db} exists; keeping its data"
  else
    turso db create "$db" --from-db "$PROTECTED_DB" --wait > /dev/null ||
      die "could not create database ${db} from ${PROTECTED_DB}"
    log "created database ${db} from ${PROTECTED_DB}"
  fi
}

# Prints the preview database's libsql:// URL (not a secret).
cmd_db_url() {
  local db url
  db="$(current_db)" || exit 1
  turso_ready
  url="$(turso db show "$db" --url)" || die "could not read the URL of ${db}"
  case "$url" in
    libsql://"$db"-*) ;;
    *) die "unexpected URL for ${db}: ${url}" ;;
  esac
  printf '%s\n' "$url"
}

# Prints a new token for the preview database, masked in the job log first.
# PREVIEW_DB_TOKEN_DAYS sets the expiry (default 30); PREVIEW_DB_TOKEN_EXPIRY (for example
# 1d) overrides it with a Turso duration in days, for short-lived job tokens.
cmd_db_token() {
  local db token days="${PREVIEW_DB_TOKEN_DAYS:-30}" expiry="${PREVIEW_DB_TOKEN_EXPIRY:-}"
  db="$(current_db)" || exit 1
  case "$days" in
    '' | *[!0-9]*) die "PREVIEW_DB_TOKEN_DAYS must be a number of days" ;;
  esac
  if [ -n "$expiry" ]; then
    printf '%s' "$expiry" | grep -qE '^[0-9]{1,3}d$' || die "PREVIEW_DB_TOKEN_EXPIRY must be in days (for example 1d or 7d)"
  else
    expiry="${days}d"
  fi
  turso_ready
  token="$(turso db tokens create "$db" --expiration "$expiry")" || die "could not create a token for ${db}"
  [ -n "$token" ] || die "empty token for ${db}"
  if [ -n "${GITHUB_ACTIONS:-}" ]; then
    printf '::add-mask::%s\n' "$token" >&2
  fi
  printf '%s\n' "$token"
}

# Destroys the preview database. Safe to run more than once, and for a branch
# that never had a preview: a failure is a warning, never a failed cleanup.
cmd_db_destroy() {
  local db
  db="$(current_db)" || exit 1
  turso_ready
  if turso db destroy "$db" --yes > /dev/null 2>&1; then
    log "destroyed database ${db}"
  else
    log "::warning::database ${db} was not destroyed (already gone, or Turso refused)"
  fi
}

# Prints the previews in the project as a Markdown table.
cmd_list() {
  datumctl get workloads -n default --project "$DATUM_PROJECT" -o json |
    PREFIX="$PREFIX" PROTECTED="$PROTECTED" python3 -I -c '
import json, os, sys
prefix = os.environ["PREFIX"]
protected = set(os.environ["PROTECTED"].split())
rows = []
for item in json.load(sys.stdin).get("items") or []:
    meta = item.get("metadata") or {}
    name = meta.get("name", "")
    if not name.startswith(prefix) or name in protected:
        continue
    images = []
    def walk(node):
        if isinstance(node, dict):
            for key, value in node.items():
                if key == "image" and isinstance(value, str):
                    images.append(value)
                else:
                    walk(value)
        elif isinstance(node, list):
            for value in node:
                walk(value)
    walk(item.get("spec") or {})
    rows.append((meta.get("creationTimestamp", ""), name, images[0] if images else ""))
if not rows:
    print("No previews.")
    raise SystemExit
print("| Workload | Created | Image |")
print("| --- | --- | --- |")
for created, name, image in sorted(rows):
    print(f"| `{name}` | {created} | `{image}` |")
'
}

main() {
  case "${1:-}" in
    self-test) cmd_self_test ;;
    names) cmd_names ;;
    credentials-check) credentials > /dev/null ;;
    auth) cmd_auth ;;
    verify) cmd_verify ;;
    cleanup) cmd_cleanup ;;
    failsafe) cmd_failsafe ;;
    list) cmd_list ;;
    install-turso) cmd_install_turso ;;
    db-ensure) cmd_db_ensure ;;
    db-url) cmd_db_url ;;
    db-token) cmd_db_token ;;
    db-destroy) cmd_db_destroy ;;
    *) die "usage: preview.sh self-test|names|credentials-check|auth|verify|failsafe|cleanup|list|install-turso|db-ensure|db-url|db-token|db-destroy" ;;
  esac
}

main "$@"
