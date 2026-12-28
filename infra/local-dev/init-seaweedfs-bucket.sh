#!/bin/sh
set -eu

BUCKET="${DEV_S3_BUCKET:-app-base-local}"
MASTER="${SEAWEEDFS_MASTER:-seaweedfs:9333}"
FILER="${SEAWEEDFS_FILER:-seaweedfs:8888}"

# Validate bucket name (strict DNS-compliant S3 naming: 3..63 chars, lowercase/digits/dots/hyphens, no IPv4)
BUCKET_LEN="${#BUCKET}"
if [ "$BUCKET_LEN" -lt 3 ] || [ "$BUCKET_LEN" -gt 63 ]; then
  echo "[seaweedfs-init] invalid bucket name length (${BUCKET_LEN}): $BUCKET" >&2
  exit 1
fi
case "$BUCKET" in
  ''|*[!a-z0-9.-]*|-*|*-|.*|*.|*..*|*.-*|*-.*)
    echo "[seaweedfs-init] invalid bucket name: $BUCKET" >&2
    exit 1
    ;;
esac
if printf '%s\n' "$BUCKET" | grep -Eq '^[0-9]+(\.[0-9]+){3}$'; then
  echo "[seaweedfs-init] invalid bucket name (IPv4 literal forbidden): $BUCKET" >&2
  exit 1
fi

echo "[seaweedfs-init] ensuring S3 bucket '${BUCKET}' exists via ${MASTER} / ${FILER}..."
OUT="$(printf 's3.bucket.create -name %s\n' "$BUCKET" | weed shell -master="$MASTER" -filer="$FILER" 2>&1)" || {
  if printf '%s' "$OUT" | grep -qiE 'already exists|BucketAlreadyOwnedByYou|BucketAlreadyExists'; then
    echo "[seaweedfs-init] bucket '${BUCKET}' already exists."
    exit 0
  fi
  echo "[seaweedfs-init] failed to ensure bucket '${BUCKET}': ${OUT}" >&2
  exit 1
}

if printf '%s' "$OUT" | grep -qiE 'error|failed'; then
  if printf '%s' "$OUT" | grep -qiE 'already exists|BucketAlreadyOwnedByYou|BucketAlreadyExists'; then
    echo "[seaweedfs-init] bucket '${BUCKET}' already exists."
    exit 0
  fi
  echo "[seaweedfs-init] weed shell reported error: ${OUT}" >&2
  exit 1
fi

echo "[seaweedfs-init] bucket '${BUCKET}' ready."
