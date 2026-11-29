#!/usr/bin/env bash
# Canonical, reproducible build of crates/certificate-probe → src/wasm/certificate-probe.wasm.
#
# The .wasm is committed so deploy pipelines (GitHub Actions, GitLab CI) need no Rust toolchain;
# CI runs `scripts/build-wasm.sh --check` to prove the committed binary matches the source.
# The build runs in a digest-pinned linux/amd64 Rust image (same toolchain as
# crates/certificate-probe/rust-toolchain.toml) with Debian's clang/llvm 19 for ring's C code, taken
# from a fixed snapshot.debian.org date.
#
#   scripts/build-wasm.sh          rebuild and overwrite src/wasm/certificate-probe.wasm
#   scripts/build-wasm.sh --check  rebuild into crates/certificate-probe/target and fail if it differs
set -euo pipefail

IMAGE='rust:1.100.0-slim-trixie@sha256:24516ae4487ab804e3db145c93f7240e58e225587ab9b7c62ea31a218727bf67'
DEBIAN_SNAPSHOT='20261125T000000Z'
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CRATE="$ROOT/crates/certificate-probe"
ARTIFACT="$ROOT/src/wasm/certificate-probe.wasm"
# Inside the repo (not $TMPDIR) so Docker VMs that only share $HOME (Colima, Docker Desktop) see it.
OUT="$CRATE/target/docker-out"
rm -rf "$OUT" && mkdir -p "$OUT"

docker run --rm --platform linux/amd64 \
	-v "$CRATE:/src:ro" -v "$OUT:/out" -w /src \
	-e CARGO_TARGET_DIR=/tmp/target \
	"$IMAGE" bash -euo pipefail -c '
		# Debian packages come from a fixed snapshot so clang/llvm cannot drift under the pinned image.
		rm -f /etc/apt/sources.list.d/debian.sources
		echo "deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/'"$DEBIAN_SNAPSHOT"' trixie main" \
			>/etc/apt/sources.list
		apt-get -o Acquire::Retries=5 update -qq
		apt-get install -y -qq --no-install-recommends clang-19 llvm-19 >/dev/null
		clang-19 --version | head -1
		rustup target add wasm32-wasip1 >/dev/null
		CC_wasm32_wasip1=clang-19 AR_wasm32_wasip1=llvm-ar-19 \
			cargo build --locked --release --target wasm32-wasip1 --quiet
		cp /tmp/target/wasm32-wasip1/release/certificate_probe.wasm /out/certificate-probe.wasm
	'

built="$OUT/certificate-probe.wasm"
sha() { shasum -a 256 "$1" | cut -d' ' -f1; }

if [ "${1:-}" = "--check" ]; then
	if [ "$(sha "$built")" != "$(sha "$ARTIFACT")" ]; then
		echo "src/wasm/certificate-probe.wasm does not match crates/certificate-probe — run scripts/build-wasm.sh and commit" >&2
		echo "  committed: $(sha "$ARTIFACT")" >&2
		echo "  rebuilt:   $(sha "$built")" >&2
		exit 1
	fi
	echo "certificate-probe.wasm matches source ($(sha "$built"), $(wc -c <"$built" | tr -d ' ') bytes)"
else
	cp "$built" "$ARTIFACT"
	echo "wrote src/wasm/certificate-probe.wasm ($(sha "$ARTIFACT"), $(wc -c <"$ARTIFACT" | tr -d ' ') bytes)"
fi
