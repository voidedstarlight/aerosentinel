#!/usr/bin/env bash
# Exercise release bootstrap, re-enrollment and updates without contacting hosts.
set -euo pipefail
export fixtures="$PWD/dist/releases" real_docker
real_docker=$(command -v docker)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/bin"
export PATH="$tmp/bin:$PATH"
cat >"$tmp/bin/docker" <<'DOCKER'
#!/usr/bin/env bash
echo "$*" >> calls
if [[ " $* " == *" config "* ]]; then exec "$real_docker" "$@"; fi
DOCKER
cat >"$tmp/bin/curl" <<'CURL'
#!/usr/bin/env bash
set -eu
dest=${!#}
url=${@: -3:1}
echo "$url" >> requests
case "$url" in
 */mqtt-ca.crt) echo ca >"$dest" ;;
 */api/*) printf '{"username":"station-1","device_id":"East sensor","zone_id":"East yard","port":8883,"password":"%064d"}' 1 > "$dest" ;;
 *) cp "$fixtures/${url##*/}" "$dest"
    if [[ ${CORRUPT:-} && $url == *.tar.gz ]]; then echo bad >> "$dest"; fi ;;
esac
CURL
chmod +x "$tmp/bin/"*
unset GH_TOKEN
token=$(printf '%043d=.%064d' 0 1)
for app in manager sensor ground companion; do
  mkdir "$tmp/$app"
  cd "$tmp/$app"
  if [[ $app == companion ]]; then
    bash "$fixtures/install-companion.sh" </dev/null
  else
    printf 'localhost\n%s\n' "$token" | bash "$fixtures/install-$app.sh"
  fi
  test -s .env
  compose_args='compose --env-file defaults.env --env-file .env --env-file release.env -f compose.yaml'
  (cd "$tmp" && "./$app/start.sh" && "./$app/stop.sh")
  [[ $(tail -n 2 calls) == "$compose_args up -d"$'\n'"$compose_args down" ]]
  echo 'SITE_SETTING=keep' >> .env
  if [[ $app == companion ]]; then
    grep -Fxq 'SERIAL_DEVICE=/dev/ttyAMA0' .env
    grep -q '^COMPANION_IMAGE=ghcr.io/.*/aerosentinel-companion:v' release.env
    if grep -q '/api/' requests; then exit 1; fi
    ./update.sh companion-v1.2.3
    grep -q '/download/companion-v1.2.3/' requests
    grep -Fxq 'SERIAL_DEVICE=/dev/ttyAMA0' .env
  elif [[ $app != manager ]]; then
    if [[ $app == ground ]]; then grep -q "bluenviron/mavp2p:" compose.yaml; fi
    if [[ $app == sensor ]]; then
      grep -qx 'DEVICE_ID=East sensor' .env
      grep -qx 'ZONE_ID=East yard' .env
      for args in "ignored" "ignored extra arguments"; do
        read -ra argv <<< "$args"
        printf 'localhost\n%s\n' "$token" | ./install.sh "${argv[@]}"
        grep -qx MANAGER_HOST=localhost .env
      done
    fi
    ./install.sh localhost "$token"
    test "$(grep -c ' pull$' calls)" = 1
    expected=2
    if [[ $app == sensor ]]; then expected=4; fi
    test "$(grep -c '/api/' requests)" = "$expected"
    grep -q '^SITE_SETTING=keep$' .env
  fi
  cp .env before
  echo '# obsolete' >> defaults.env
  if CORRUPT=yes ./update.sh >failure.log 2>&1; then exit 1; fi
  grep -q 'checksum mismatch' failure.log
  grep -q obsolete defaults.env
  ./update.sh
  grep -q 'latest/download/' requests
  ./update.sh v1.2.3
  grep -q '/download/v1.2.3/' requests
  cmp .env before
  [[ -x start.sh && -x stop.sh ]]
  if grep -q obsolete defaults.env; then exit 1; fi
done
