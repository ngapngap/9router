#!/bin/sh
set -eu

if [ "${NINEROUTER_GO_CANARY:-}" != 1 ]; then
  echo 'Go canary requires NINEROUTER_GO_CANARY=1' >&2
  exit 1
fi
if [ "$#" -ne 0 ]; then
  echo 'Go canary does not accept a replacement child command' >&2
  exit 1
fi
# Preserve default-volume ownership setup. Custom DATA_DIR mounts must already
# be writable by node; never recursively chown an arbitrary path from env.
if [ "$(id -u)" = 0 ]; then
  chown -R node:node /app/data /app/data-home 2>/dev/null || true
  exec su-exec node /app/go-pipe
fi
if [ "$(id -u)" = "$(id -u node)" ]; then
  exec /app/go-pipe
fi
echo 'Go canary entrypoint must run as root or the image node user' >&2
exit 1
