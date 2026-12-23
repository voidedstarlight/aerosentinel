#!/bin/sh
set -eu
umask 077
cd /tmp
if { [ ! -d /manager ] || [ -s /manager/client.crt ]; } && [ -s /client/ca.crt ] && cmp -s /client/ca.crt /server/ca.crt && openssl x509 -checkend 86400 -noout -in /client/client.crt; then
  exit 0
fi
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 30 \
  -subj /CN=DemoCA -keyout ca.key -out ca.crt
names="broker pi07"
if [ -d /manager ]; then names="$names manager"; fi
for name in $names; do
  if [ "$name" = broker ]; then dest=/server; elif [ "$name" = manager ]; then dest=/manager; mkdir -p "$dest"; else dest=/client; fi
  openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
    -subj "/CN=$name" -addext "subjectAltName=DNS:$name" -out request.csr -keyout "$dest/client.key"
  openssl x509 -req -in request.csr -CA ca.crt -CAkey ca.key -CAcreateserial \
    -copy_extensions copy -days 30 -out "$dest/client.crt"
  cp ca.crt "$dest/"
done
chown -R 1883:1883 /server
chown -R 1000:1000 /client
if [ -d /manager ]; then chown -R 1000:1000 /manager; fi
