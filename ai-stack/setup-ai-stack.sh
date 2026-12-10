#!/usr/bin/env bash
# Set up the Immich fork and its CPU embedding server. Vision inference is
# supplied separately via an OpenAI-compatible endpoint configured in .env.
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_DIR=$(dirname "$SCRIPT_DIR")
cd "$REPO_DIR"
export AI_MODELS_DIR=${AI_MODELS_DIR:-$REPO_DIR/llm-models}
skip_models=0
dry_run=0
uninstall=0
build_flag=--build

while [[ $# -gt 0 ]]; do
  case "$1" in
    --models-dir)
      [[ $# -ge 2 ]] || { echo '--models-dir requires a path' >&2; exit 2; }
      AI_MODELS_DIR=$(realpath -m -- "$2"); shift ;;
    --skip-build) build_flag=--no-build ;;
    --skip-models) skip_models=1 ;;
    --dry-run) dry_run=1 ;;
    --uninstall) uninstall=1 ;;
    -h|--help)
      echo "Usage: $0 [--models-dir DIR] [--skip-build] [--skip-models] [--dry-run] [--uninstall]"
      exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

run() {
  if ((dry_run)); then printf '%q ' "$@"; printf '\n'; else "$@"; fi
}
compose=(docker compose -f docker/docker-compose.yml -f ai-stack/docker-compose.ai.yml --env-file .env)
if ((uninstall)); then
  run "${compose[@]}" rm -sf immich-llm-embed
  exit 0
fi

if [[ ! -f .env ]]; then
  run cp docker/example.env .env
  if ((!dry_run)); then
    sed -i "s/^DB_PASSWORD=.*/DB_PASSWORD=$(openssl rand -hex 24)/" .env
  fi
fi

model="$AI_MODELS_DIR/embed/bge-m3-Q8_0.gguf"
if ((!skip_models)) && [[ ! -s $model ]]; then
  run mkdir -p "$(dirname "$model")"
  run curl --fail --location --continue-at - --retry 5 --output "$model.part" \
    https://huggingface.co/gpustack/bge-m3-GGUF/resolve/main/bge-m3-Q8_0.gguf
  run mv -- "$model.part" "$model"
fi
run "${compose[@]}" up -d "$build_flag"
if ((dry_run)); then exit 0; fi

for url in "http://127.0.0.1:${AI_EMBED_PORT:-51898}/health" 'http://127.0.0.1:2283/api/server/ping'; do
  for ((i=0; i<60; i++)); do
    if curl -fsS --max-time 5 "$url" >/dev/null 2>&1; then break; fi
    sleep 2
  done
  if ((i==60)); then echo "Health check timed out: $url" >&2; exit 1; fi
done
