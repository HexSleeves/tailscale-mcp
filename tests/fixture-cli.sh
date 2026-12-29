#!/bin/sh
set -eu
test -z "${TAILSCALE_OAUTH_CLIENT_SECRET:-}" || exit 1
case "${FIXTURE_MODE:-}" in
  member)
    case "$*" in
      "status --json") echo '{"BackendState":"Running","CurrentTailnet":{"StableID":"T123CNTRL","Name":"Local","MagicDNSSuffix":"example.ts.net","MagicDNSEnabled":true},"Peer":{"private":{"ID":"n2","HostName":"desk","TaildropTarget":1},"other":{"ID":"n3","HostName":"phone","TaildropTarget":5},"another":{"ID":"n4","TaildropTarget":9}},"Self":{"ID":"n1","Online":true,"CapMap":{"https://tailscale.com/cap/file-sharing":[],"private-fixture":[]}}}' ;;
      "lock status --json") echo '{"Enabled":false}' ;;
      *) exit 1 ;;
    esac
    exit 0 ;;
  slow) exec sleep 3 ;;
  large) head -c 9000000 /dev/zero; head -c 9000000 /dev/zero >&2 ;;
  fail) echo "invalid hostname $*" >&2; exit 1 ;;
esac
if [ "$1" = up ]; then
  case "$*" in
    "up --accept-routes=true --accept-dns=false"|"up --accept-routes=false --accept-dns=false") exit 0 ;;
    *) exit 1 ;;
  esac
fi
if [ "$1" = status ]; then
  echo '{"Peer":{"a":{"ID":"a","HostName":"peer"}}}'
else
  echo "$*"
fi
