#!/usr/bin/env bash
# Regenerates the TEST-ONLY certificates used by test/cert-probe.spec.ts. Keys are throwaway and
# committed on purpose so CI needs no OpenSSL with custom-validity support (-not_before/-not_after
# need OpenSSL >= 3.4). Run from this directory.
set -euo pipefail
cd "$(dirname "$0")"
LONG_FROM=20260101000000Z LONG_TO=21260101000000Z

selfsigned() { # name keyalg san notBefore notAfter
	local name=$1 alg=$2 san=$3 from=$4 to=$5
	if [ "$alg" = ec ]; then openssl ecparam -name prime256v1 -genkey -noout -out "$name.key"; else openssl genrsa -out "$name.key" 2048 2>/dev/null; fi
	openssl req -x509 -new -key "$name.key" -subj "/CN=$san" -addext "subjectAltName=DNS:$san" \
		-not_before "$from" -not_after "$to" -out "$name.crt"
}

selfsigned rsa rsa rsa.test "$LONG_FROM" "$LONG_TO"
selfsigned ecdsa ec ecdsa.test "$LONG_FROM" "$LONG_TO"
selfsigned expired rsa expired.test 20200101000000Z 20210101000000Z

# Two-level chain: test CA → leaf for chain.test.
openssl genrsa -out ca.key 2048 2>/dev/null
openssl req -x509 -new -key ca.key -subj "/CN=HeartbeatFlare Test CA" -not_before "$LONG_FROM" -not_after "$LONG_TO" \
	-addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign" -out ca.crt
openssl genrsa -out chain.key 2048 2>/dev/null
openssl req -new -key chain.key -subj "/CN=chain.test" -out chain.csr
openssl x509 -req -in chain.csr -CA ca.crt -CAkey ca.key -set_serial 4242 -not_before "$LONG_FROM" -not_after "$LONG_TO" \
	-extfile <(printf 'subjectAltName=DNS:chain.test\n') -out chain.crt 2>/dev/null
rm -f chain.csr ca.srl
