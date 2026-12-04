#!/usr/bin/env sh
set -eu

# Offline reproducible Linux build and verification for Gate #72 replay binaries.
# Usage: ./build-replay-arm64.sh --out /abs/output/dir [--arch arm64|amd64|both]

OUT_DIR=""
ARCH="arm64"

while [ $# -gt 0 ]; do
  case "$1" in
    --out)
      OUT_DIR="$2"
      shift 2
      ;;
    --arch)
      ARCH="$2"
      shift 2
      ;;
    *)
      echo "unknown option: $1" >&2
      exit 2
      ;;
  esac
done

case "$OUT_DIR" in
  /*) ;;
  *)
    echo "--out must be an existing or creatable absolute path outside the repository" >&2
    exit 2
    ;;
esac

case "$ARCH" in
  arm64|amd64|both) ;;
  *)
    echo "--arch must be arm64, amd64, or both" >&2
    exit 2
    ;;
esac

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BENCH_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
REPO_ROOT="$(cd "$BENCH_DIR/../.." && pwd)"

case "$OUT_DIR" in
  "$REPO_ROOT"|"$REPO_ROOT"/*)
    echo "--out must be outside repository root $REPO_ROOT" >&2
    exit 2
    ;;
esac

mkdir -p "$OUT_DIR"
export CGO_ENABLED=0 GOTOOLCHAIN=local GOPROXY=off GOSUMDB=off GOOS=linux

build_arch() {
  target_arch="$1"
  export GOARCH="$target_arch"
  for role in worker supervisor-team; do
    out_bin="$OUT_DIR/gate72-replay-$role-$target_arch"
    rebuild_bin="$out_bin.rebuild"
    if [ "$role" = "worker" ]; then
      pkg="./cmd/gate72-replay-worker"
    else
      pkg="./cmd/gate72-replay-supervisor-team"
    fi
    (cd "$BENCH_DIR" && go build -mod=readonly -trimpath -buildvcs=false -o "$out_bin" "$pkg")
    (cd "$BENCH_DIR" && go build -a -mod=readonly -trimpath -buildvcs=false -o "$rebuild_bin" "$pkg")
    h1="$(sha256sum "$out_bin" | awk '{print $1}')"
    h2="$(sha256sum "$rebuild_bin" | awk '{print $1}')"
    if [ "$h1" != "$h2" ]; then
      echo "reproducibility mismatch for $out_bin: $h1 != $h2" >&2
      rm -f "$rebuild_bin"
      exit 1
    fi
    rm -f "$rebuild_bin"
    chmod 0755 "$out_bin"
    echo "PASS build $target_arch $role sha256=$h1"
  done
}

if [ "$ARCH" = "both" ]; then
  build_arch arm64
  build_arch amd64
else
  build_arch "$ARCH"
fi

host_machine="$(uname -m)"
inspector=""
case "$host_machine" in
  aarch64|arm64)
    if [ -x "$OUT_DIR/gate72-replay-supervisor-team-arm64" ]; then
      inspector="$OUT_DIR/gate72-replay-supervisor-team-arm64"
    fi
    ;;
  x86_64|amd64)
    if [ -x "$OUT_DIR/gate72-replay-supervisor-team-amd64" ]; then
      inspector="$OUT_DIR/gate72-replay-supervisor-team-amd64"
    fi
    ;;
esac

python3 -B - "$BENCH_DIR/measure" "$OUT_DIR" "$inspector" <<'EOF'
import json
import subprocess
import sys
from pathlib import Path

measure_dir = Path(sys.argv[1])
out_dir = Path(sys.argv[2])
inspector = sys.argv[3]
sys.path.insert(0, str(measure_dir))
import preflight

bins = sorted(out_dir.glob("gate72-replay-*"))
facts = {}
for path in bins:
    if path.name == "build-facts.json":
        continue
    if "supervisor-team" in path.name:
        preflight.elf(path, supervisor=True)
    else:
        preflight.elf(path, supervisor=False)
    if inspector:
        facts[path.name] = json.loads(subprocess.check_output([inspector, "--inspect-elf", str(path)], text=True))

if facts:
    (out_dir / "build-facts.json").write_text(json.dumps(facts, indent=2, sort_keys=True) + "\n", encoding="utf-8")
print(f"PASS preflight.elf checked {len(bins)} binaries (inspector={'yes' if inspector else 'skipped-cross-host'})")
EOF
