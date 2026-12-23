#!/usr/bin/env bash
# Generate a site trust anchor and two independent server keys on first install.
set -euo pipefail
umask 077
root=$1
host=$2
if [[ $host =~ ^[0-9.]+$ || $host == *:* ]]; then
  san="IP:$host"
else
  san="DNS:$host"
fi
[[ $host =~ ^[a-zA-Z0-9.:_-]+$ ]] || exit 2
mkdir "$root/broker-certs" "$root/certs"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
  -days 1825 -addext "subjectKeyIdentifier=hash" -subj "/CN=AeroSentinel Site CA" -addext "basicConstraints=critical,CA:TRUE" \
  -addext "keyUsage=critical,keyCertSign,cRLSign" -keyout "$tmp/ca.key" -out "$tmp/ca.crt"
issue() {
  local dest=$1 name=$2
  openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
    -subj "/CN=$name" -keyout "$dest/server.key" -out "$tmp/request"
  openssl x509 -req -in "$tmp/request" -CA "$tmp/ca.crt" -CAkey "$tmp/ca.key" \
    -days 825 -out "$dest/server.crt" -extfile <(
      echo "authorityKeyIdentifier=keyid:always"
      echo "subjectKeyIdentifier=hash"
      echo "basicConstraints=critical,CA:FALSE"
      echo "keyUsage=critical,digitalSignature"
      echo "extendedKeyUsage=serverAuth"
      echo "subjectAltName=DNS:$name,$san"
    )
}
issue "$root/broker-certs" broker
issue "$root/certs" manager
cp "$tmp/ca.crt" "$root/certs/"
