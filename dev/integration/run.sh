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
run_suite() {
  compose up -d --no-build --wait lnbits || return 1
  compose run --rm --no-deps client || return 1
  compose restart lnbits || return 1
  compose up -d --no-build --no-recreate --no-deps --wait lnbits || return 1
  compose run --rm --no-deps client /app/.venv/bin/python /test/scenarios.py resume
}

if ! run_suite; then
  compose logs --tail 60 lnbits relay policy tls
  exit 1
fi
