#!/usr/bin/env bash
# No arguments builds the base and every profile. Pass default or a profile
# name to rebuild only that image.
set -euo pipefail
cd "$(dirname "$0")/.."

# Read only the image setting, without executing .env or exporting secrets.
if [[ -z ${SANDBOX_IMAGE:-} && -f .env ]]; then
  SANDBOX_IMAGE=$(sed -nE "s/^[[:space:]]*SANDBOX_IMAGE[[:space:]]*=[[:space:]]*['\"]?([^'\" #]+).*/\1/p" .env | tail -1)
fi
base=${SANDBOX_IMAGE:-agent-sandbox:latest}
repo=${base%@*}
if [[ ${repo##*/} == *:* ]]; then repo=${repo%:*}; fi

build_profile() {
  local name=$1
  if [[ ! $name =~ ^[a-z][a-z0-9_-]{0,62}$ || $name == default || ! -f sandbox/profiles/$name/Dockerfile ]]; then
    echo "Invalid or missing sandbox profile: $name" >&2
    exit 1
  fi
  if [[ $repo:$name == "${base%@*}" || ($repo == "${base%@*}" && $name == latest) ]]; then
    echo "Profile $name would overwrite the base image" >&2
    exit 1
  fi
  docker image inspect "$base" >/dev/null || {
    echo "Build the base image first with $0 default" >&2
    exit 1
  }
  docker build --build-arg "BASE_IMAGE=$base" -t "$repo:$name" "sandbox/profiles/$name"
}

if (( $# > 1 )); then
  echo "Usage: $0 [default|PROFILE]" >&2
  exit 1
elif (( $# == 0 )) || [[ $1 == default ]]; then
  docker build -t "$base" sandbox
  if (( $# == 0 )); then
    shopt -s nullglob
    for file in sandbox/profiles/*/Dockerfile; do
      dir=${file%/*}
      build_profile "${dir##*/}"
    done
  fi
else
  build_profile "$1"
fi
