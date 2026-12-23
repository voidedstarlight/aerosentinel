#!/bin/sh
set -eu
if [ -s /server/server.crt ] && [ -s /client/ca.crt ] &&
   { [ ! -d /manager ] || [ -s /manager/server.crt ]; } &&
   openssl x509 -checkend 86400 -noout -in /server/server.crt; then
  exit 0
fi
bash /generate.sh /tmp 127.0.0.1
cp /tmp/broker-certs/* /server/
cp /tmp/certs/ca.crt /client/
cp /tmp/certs/ca.crt /server/
chown -R 1883:1883 /server
chown -R 1000:1000 /client
if [ -d /manager ]; then
  cp /tmp/certs/* /manager/
  chown -R 1000:1000 /manager
fi
