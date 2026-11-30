#!/usr/bin/env bash
set -euo pipefail

: "${IMAGE_REF:?IMAGE_REF is required}"
: "${BUILD_LOG:?BUILD_LOG is required}"
: "${NPM_TOKEN_FILE:?NPM_TOKEN_FILE is required}"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
METADATA="$(mktemp)"
digest=""

record() {
    local code=$?
    echo "build run=${GITHUB_RUN_ID:-local} image=$IMAGE_REF digest=${digest:-none} exit=$code" >> "$BUILD_LOG"
    rm -f "$METADATA"
}

mkdir -p "$(dirname "$BUILD_LOG")"
trap record EXIT

tags=(--tag "$IMAGE_REF")
for tag in ${EXTRA_TAGS:-}; do
    tags+=(--tag "$tag")
done

docker buildx build \
    --file "$ROOT/docker/Dockerfile" \
    --secret id=npm_token,src="$NPM_TOKEN_FILE" \
    --provenance=false \
    --sbom=false \
    --push \
    --metadata-file "$METADATA" \
    "${tags[@]}" \
    "$ROOT"

digest=$(jq -r '."containerimage.digest" // empty' "$METADATA")
[[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "buildx returned no image digest" >&2; exit 1; }

if [ -n "${GITHUB_OUTPUT:-}" ]; then
    echo "digest=$digest" >> "$GITHUB_OUTPUT"
    echo "image-ref=$IMAGE_REF" >> "$GITHUB_OUTPUT"
fi
echo "built-digest=$digest"
