#!/bin/sh
set -eu

project="tipgram-relay-test-$$"
compose() {
  docker compose -p "$project" -f dev/integration/compose.yaml "$@"
}
trap 'compose down --volumes --remove-orphans' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

compose build lnbits
if ! compose up --no-build --attach client --exit-code-from client; then
  compose logs --tail 60 lnbits relay tls
  exit 1
fi
