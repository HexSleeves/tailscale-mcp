#!/bin/sh
set -eu
test -z "${TAILSCALE_OAUTH_CLIENT_SECRET:-}" || exit 1
if [ "$1" = status ]; then
  echo '{"Peer":{"a":{"ID":"a","HostName":"peer"}}}'
else
  echo "$*"
fi
