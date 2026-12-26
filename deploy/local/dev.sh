#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
if [[ $1 == config ]]; then
  export POSTGRES_PASSWORD=${POSTGRES_PASSWORD:-validation-only} ADMIN_PASSWORD=${ADMIN_PASSWORD:-validation-only}
fi
if [[ ! -f .env && $1 != config ]]; then
  (set -C; printf 'POSTGRES_PASSWORD=%s\nADMIN_PASSWORD=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 24)" >.env)
fi
args=(docker compose -p aerosentinel-dev)
for app in manager sensor ground; do
  args+=(--env-file "deploy/$app/defaults.env" -f "deploy/$app/compose.yaml" -f "deploy/$app/compose.dev.yaml")
done
args+=(--env-file deploy/local/dev.env -f deploy/local/compose.dev.yaml)
if [[ -f .env ]]; then args+=(--env-file .env); fi
case "$1" in
  config) shift; exec "${args[@]}" config "$@" ;;
  logs) exec "${args[@]}" logs -f ;;
  down) exec "${args[@]}" down ;;
  reset)
    read -rp "Delete all aerosentinel-dev volumes including PostgreSQL? Type reset: " answer
    [[ $answer == reset ]] && "${args[@]}" down -v
    exit ;;
  all|web|manager) services=(proxy archive) ;;
  sensor|ground) services=("$1") ;;
  *) exit 2 ;;
esac
if [[ $1 == all ]]; then services+=(sensor ground); fi
"${args[@]}" up -d --build "${services[@]}"
case "$1" in
  web) exec npm run dev -w @aerosentinel/web ;;
  all)
    # Start the shared dependencies once, then follow each app independently.
    printf -v compose '%q ' "${args[@]}"
    exec concurrently --kill-others --names web,manager,sensor,ground,watch \
      --prefix-colors cyan,green,yellow,magenta,blue \
      "npm run dev -w @aerosentinel/web" \
      "${compose}logs -f --tail 20 --no-log-prefix manager" \
      "${compose}logs -f --tail 20 --no-log-prefix sensor" \
      "${compose}logs -f --tail 20 --no-log-prefix ground" \
      "${compose}watch --no-up manager sensor ground" ;;
  *) exec "${args[@]}" watch --no-up "$1" ;;
esac
