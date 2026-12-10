#!/usr/bin/env bash
# One-command setup of the Campus Tickets stack (DATA-14): API, Oxigraph, regtest
# bitcoind. Run from anywhere:
#
#   docker/setup.sh                    # build the images from this checkout and start
#   docker/setup.sh --release v0.2.0   # pull the released images instead of building
#   docker/setup.sh --status           # what is running, and the URLs
#   docker/setup.sh --down             # stop (data kept)
#   docker/setup.sh --reset --yes      # stop and delete the stack's data volumes
#
# The first run writes docker/.env (mode 600): random RPC credentials and the
# sha256 of a new organizer token and a gate token, which it prints once and keeps
# in docker/.secrets/tokens (mode 600). Later runs keep both files.
#
# Options: --gate ID (the gate device, default north-1), --registry PATH (default
# ghcr.io/ahmetdoesreal/specialtopics), --dry-run (print the docker commands
# instead of running them; files are still written), --no-wait, -h/--help.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
COMPOSE_FILE="$HERE/docker-compose.yml"
ENV_FILE="${CAMPUS_TICKETS_ENV_FILE:-$HERE/.env}"
SECRETS_DIR="${CAMPUS_TICKETS_SECRETS_DIR:-$HERE/.secrets}"
REGISTRY=""
GATE_ID="north-1"
RELEASE=""
ACTION="up"
DRY_RUN=0
WAIT=1
ASSUME_YES=0

say() { printf '%s\n' "$*"; }
fail() {
  printf 'setup: %s\n' "$*" >&2
  exit 1
}
usage() { sed -n '2,19p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

while (($#)); do
  case "$1" in
    --release)
      [[ $# -ge 2 ]] || fail "--release needs a tag, e.g. --release v0.2.0"
      RELEASE="$2"
      shift
      ;;
    --registry)
      [[ $# -ge 2 && -n "$2" ]] || fail "--registry needs a path"
      REGISTRY="$2"
      shift
      ;;
    --gate)
      [[ $# -ge 2 ]] || fail "--gate needs a gate id"
      GATE_ID="$2"
      shift
      ;;
    --status) ACTION="status" ;;
    --down) ACTION="down" ;;
    --reset) ACTION="reset" ;;
    --yes) ASSUME_YES=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --no-wait) WAIT=0 ;;
    -h | --help)
      usage
      exit 0
      ;;
    *) fail "unknown option $1 (see --help)" ;;
  esac
  shift
done

[[ "$GATE_ID" =~ ^[A-Za-z0-9_-]{1,64}$ ]] || fail "gate id must be letters, digits, - or _ (at most 64)"
if [[ -n "$RELEASE" ]]; then
  [[ "$RELEASE" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] ||
    fail "release must be a tag like v0.2.0, got $RELEASE"
fi
if [[ -z "$REGISTRY" ]]; then
  case "$RELEASE" in
    v1.0.0) REGISTRY="ghcr.io/ahmetdoesreal/campus-tickets" ;;
    *) REGISTRY="ghcr.io/ahmetdoesreal/specialtopics" ;;
  esac
fi
[[ "$REGISTRY" =~ ^[a-z0-9][a-z0-9._/-]*[a-z0-9]$ ]] || fail "registry must be a lower-case path, got $REGISTRY"

# --- prerequisites ---------------------------------------------------------
need() { command -v "$1" >/dev/null 2>&1 || fail "$1 is not installed: $2"; }
need docker "install Docker Engine 24+ (https://docs.docker.com/engine/install/)"
need sha256sum "install coreutils"
need od "install coreutils"
docker compose version >/dev/null 2>&1 || fail "the Docker Compose v2 plugin is missing (docker compose version)"

compose() {
  if ((DRY_RUN)); then
    say "+ docker compose -f $COMPOSE_FILE --env-file $ENV_FILE $*"
  else
    docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" "$@"
  fi
}

random_hex() { od -An -tx1 -N"$1" /dev/urandom | tr -d ' \n'; }
sha256() { printf '%s' "$1" | sha256sum | cut -d' ' -f1; }
env_value() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -n1; }

set_env() {
  # Replace KEY=... in the env file, or add it.
  local key="$1" value="$2" tmp
  tmp="$(mktemp "$ENV_FILE.XXXXXX")"
  grep -v "^$key=" "$ENV_FILE" >"$tmp" || true
  printf '%s=%s\n' "$key" "$value" >>"$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$ENV_FILE"
}

port_free() {
  # True when nothing on 127.0.0.1 accepts connections on the port.
  ! (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null
}

write_env() {
  umask 077
  mkdir -p "$SECRETS_DIR"
  chmod 700 "$SECRETS_DIR"
  local organizer gate
  organizer="org-$(random_hex 24)"
  gate="gate-$(random_hex 24)"
  {
    say "# Written by docker/setup.sh on $(date -u +%Y-%m-%dT%H:%M:%SZ). Local stack only."
    say "BITCOIN_RPC_USER=campus"
    say "BITCOIN_RPC_PASSWORD=$(random_hex 24)"
    say "CAMPUS_TICKETS_API_TOKENS=organizer:setup-organizer:$(sha256 "$organizer"),gate:$GATE_ID:$(sha256 "$gate")"
    say "CAMPUS_TICKETS_API_PORT=8000"
    say "CAMPUS_TICKETS_OXIGRAPH_PORT=7878"
    say "CAMPUS_TICKETS_BITCOIND_PORT=18443"
  } >"$ENV_FILE"
  {
    say "# Device tokens for the local stack, written once by docker/setup.sh."
    say "organizer setup-organizer $organizer"
    say "gate $GATE_ID $gate"
  } >"$SECRETS_DIR/tokens"
  chmod 600 "$ENV_FILE" "$SECRETS_DIR/tokens"
  say "New device tokens (also in $SECRETS_DIR/tokens; the API keeps only their sha256):"
  say "  organizer  setup-organizer  $organizer"
  say "  gate       $GATE_ID  $gate"
}

show_urls() {
  local api_port
  api_port="$(env_value CAMPUS_TICKETS_API_PORT)"
  say "API:       http://127.0.0.1:${api_port:-8000}  (try: curl http://127.0.0.1:${api_port:-8000}/events)"
  say "Oxigraph:  http://127.0.0.1:$(env_value CAMPUS_TICKETS_OXIGRAPH_PORT)"
  say "bitcoind:  127.0.0.1:$(env_value CAMPUS_TICKETS_BITCOIND_PORT) (regtest RPC; credentials in $ENV_FILE)"
  say "Tokens:    $SECRETS_DIR/tokens"
}

case "$ACTION" in
  down)
    [[ -f "$ENV_FILE" ]] || fail "no $ENV_FILE: nothing was set up here"
    compose down
    say "Stopped. Data volumes kept; docker/setup.sh starts it again."
    exit 0
    ;;
  reset)
    [[ -f "$ENV_FILE" ]] || fail "no $ENV_FILE: nothing was set up here"
    ((ASSUME_YES)) || fail "--reset deletes the stack's volumes (chain and store data); add --yes to confirm"
    compose down -v
    say "Stopped and deleted the data volumes. $ENV_FILE and the tokens are kept."
    exit 0
    ;;
  status)
    [[ -f "$ENV_FILE" ]] || fail "no $ENV_FILE: run docker/setup.sh first"
    compose ps
    show_urls
    exit 0
    ;;
esac

# --- up --------------------------------------------------------------------
if [[ -f "$ENV_FILE" ]]; then
  say "Keeping $ENV_FILE and the existing tokens."
else
  write_env
fi

if [[ -n "$RELEASE" ]]; then
  set_env CAMPUS_TICKETS_IMAGES "$REGISTRY"
  set_env CAMPUS_TICKETS_VERSION "${RELEASE#v}"
else
  version="$(sed -n 's/^version = "\(.*\)"$/\1/p' "$ROOT/pyproject.toml" | head -n1)"
  set_env CAMPUS_TICKETS_IMAGES campus-tickets
  set_env CAMPUS_TICKETS_VERSION "${version:-1.0.1}"
  set_env CAMPUS_TICKETS_REVISION "$(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || echo unknown)"
fi

# Ports: refuse early with the name of the setting, instead of a compose error.
running="$( ((DRY_RUN)) || docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" ps -q 2>/dev/null || true)"
if [[ -z "$running" ]]; then
  for key in CAMPUS_TICKETS_API_PORT CAMPUS_TICKETS_OXIGRAPH_PORT CAMPUS_TICKETS_BITCOIND_PORT; do
    port="$(env_value "$key")"
    port_free "$port" || fail "port $port is in use; set $key in $ENV_FILE to a free port"
  done
fi

up_args=(up -d)
((WAIT)) && up_args+=(--wait)
if [[ -n "$RELEASE" ]]; then
  say "Pulling $REGISTRY images ${RELEASE#v}…"
  compose pull api bitcoind oxigraph
  compose "${up_args[@]}" --no-build
else
  say "Building the images from $ROOT…"
  compose "${up_args[@]}" --build
fi

if ((DRY_RUN)); then
  say "Dry run: nothing was started."
else
  say "Campus Tickets is up."
fi
show_urls
