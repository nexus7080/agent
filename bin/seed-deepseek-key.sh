#!/usr/bin/env bash
set +x
set -eo pipefail

repo_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
if [[ -f "$repo_dir/.env" ]]; then
  source "$repo_dir/.env"
fi

: "${PROXY_ADMIN_TOKEN:?Set PROXY_ADMIN_TOKEN in .env or in the environment}"
if [[ "$PROXY_ADMIN_TOKEN" == *$'\r'* || "$PROXY_ADMIN_TOKEN" == *$'\n'* ]]; then
  printf 'PROXY_ADMIN_TOKEN must be a single line.\n' >&2
  exit 1
fi

remote=${1:-}
if [[ -z "$remote" ]]; then
  IFS= read -r -p 'SSH address (user@host): ' remote || true
fi
if [[ -z "$remote" || "$remote" == -* || "$remote" == *[[:space:]]* ]]; then
  printf 'Enter an SSH address such as user@192.0.2.10.\n' >&2
  exit 1
fi

proxy_port=${PROXY_HOST_PORT:-18080}
if [[ ! "$proxy_port" =~ ^[0-9]{1,5}$ ]] || (( 10#$proxy_port < 1 || 10#$proxy_port > 65535 )); then
  printf 'PROXY_HOST_PORT must be between 1 and 65535.\n' >&2
  exit 1
fi

key=
if [[ -t 0 ]]; then
  IFS= read -rs -p 'DeepSeek API key: ' key || true
  printf '\n' >&2
else
  IFS= read -r key || true
fi
if [[ ! "$key" =~ ^sk-[A-Za-z0-9_-]+$ ]]; then
  printf 'Enter a DeepSeek API key beginning with sk-.\n' >&2
  exit 1
fi

# Curl reads its config over SSH stdin, including the header and JSON body.
authorization=${PROXY_ADMIN_TOKEN//\\/\\\\}
authorization=${authorization//\"/\\\"}
{
  printf 'header = "Authorization: Bearer %s"\n' "$authorization"
  printf 'data-binary = "{\\"provider\\":\\"deepseek\\",\\"accessToken\\":\\"%s\\"}"\n' "$key"
} | ssh -T -- "$remote" \
  "curl --disable --config - --noproxy '*' --fail-with-body --silent --show-error -X PUT -H 'Content-Type: application/json' 'http://127.0.0.1:$((10#$proxy_port))/_admin/token'"
printf '\n'
