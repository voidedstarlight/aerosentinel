#!/usr/bin/env bash
# Run on the CA workstation. Keep the private CA directory off deployment hosts.
set -euo pipefail
umask 077

if [[ $# != 3 ]]; then
  echo "Usage: $0 CA_DIRECTORY init DNS:hostname|IP:address  OR  $0 CA_DIRECTORY sensor DEVICE_ID" >&2
  exit 2
fi
root=$1
action=$2
identity=$3

issue() {
  local dir=$1 name=$2 cn=$3 usage=$4
  mkdir "$dir"
  openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
    -subj "/CN=$cn" -keyout "$dir/$name.key" -out "$dir/$name.csr"
  openssl x509 -req -in "$dir/$name.csr" -CA "$root/ca.crt" -CAkey "$root/ca.key" \
    -days 365 -out "$dir/$name.crt" -extfile <(
      echo "basicConstraints=critical,CA:FALSE"
      echo "keyUsage=critical,digitalSignature"
      echo "extendedKeyUsage=$usage"
      if [[ $usage == serverAuth ]]; then
        echo "subjectAltName=DNS:broker,$identity"
      fi
    )
  cp "$root/ca.crt" "$dir/"
}

case "$action" in
  init)
    if [[ ! $identity =~ ^(DNS:[a-zA-Z0-9.-]+|IP:[a-fA-F0-9.:]+)$ ]]; then
      echo "Specify DNS:hostname or IP:address matching the Pi's MQTT_HOST" >&2
      exit 2
    fi
    mkdir "$root"
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
      -days 3650 -subj "/CN=AeroSentinel MQTT CA" -addext "basicConstraints=critical,CA:TRUE" \
      -addext "keyUsage=critical,keyCertSign,cRLSign" -keyout "$root/ca.key" -out "$root/ca.crt"
    issue "$root/broker-certs" server broker serverAuth
    issue "$root/certs" client manager clientAuth
    mkdir "$root/sensors"
    ;;
  sensor)
    if [[ ! $identity =~ ^[a-zA-Z0-9_-]{1,64}$ || $identity == manager ]]; then
      echo "Supply a valid sensor DEVICE_ID. The manager identity is reserved." >&2
      exit 2
    fi
    issue "$root/sensors/$identity" client "$identity" clientAuth
    ;;
  *) echo "Choose init or sensor" >&2; exit 2 ;;
esac
