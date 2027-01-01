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
 */mqtt-ca.crt)
    [[ " $* " == *" --pinnedpubkey sha256//"* ]] || exit 1
    if [[ ${BAD_PIN:-} ]]; then exit 90; fi
    echo ca >"$dest" ;;
 */api/companion-enroll)
    [[ " $* " == *" --cacert "*"/ground-ca.crt --pinnedpubkey sha256//"* ]] || exit 1
    printf '{"password":"%064d"}' 1 > "$dest" ;;
 */api/*) printf '{"username":"station-1","device_id":"East sensor","zone_id":"East yard","port":8883,"password":"%064d"}' 1 > "$dest" ;;
 *) cp "$fixtures/${url##*/}" "$dest"
    if [[ ${CORRUPT:-} && $url == *.tar.gz ]]; then echo bad >> "$dest"; fi ;;
esac
CURL
# Redirect installer discovery to by-id symlinks without creating host devices.
export real_python=$(command -v python3) fixtures_dev="$tmp/dev"
mkdir -p "$fixtures_dev"/{serial,v4l}/by-id
radio="$fixtures_dev/serial/by-id/usb-FTDI_FT231X_USB_UART_DU0E69BX-if00-port0"
video="$fixtures_dev/v4l/by-id/usb-MACROSILICON_USB3.0_Capture_12843280-video-index0"
action4="$fixtures_dev/v4l/by-id/usb-DJI_OsmoAction4_123456789ABCDEF-video-index0"
ln -s /dev/null "$action4"
ln -s /dev/null "${action4%0}1"
ln -s /dev/null "$radio"
ln -s /dev/zero "$video"
ln -s /dev/null "${video%0}1"
ln -s /dev/null "$fixtures_dev/v4l/by-id/usb-GroupGets_PureThermal_x-video-index0"
cat >"$tmp/bin/python3" <<'PYTHON'
#!/usr/bin/env bash
if [[ ${2:-} == ground || ${2:-} == sensor || ${2:-} == companion ]]; then
  sed "s|/dev/serial/|$fixtures_dev/serial/|g; s|/dev/v4l/|$fixtures_dev/v4l/|g" | "$real_python" "$@"
else
  exec "$real_python" "$@"
fi
PYTHON
chmod +x "$tmp/bin/"*
unset GH_TOKEN
token=$(printf '%043d=.%064d' 0 1)
for app in manager sensor ground companion; do
  mkdir "$tmp/$app"
  cd "$tmp/$app"
  printf 'localhost\n%s\n115200\n' "$token" | bash "$fixtures/install-$app.sh"
  test -s .env
  compose_args='compose --env-file defaults.env --env-file .env --env-file release.env -f compose.yaml'
  (cd "$tmp" && "./$app/start.sh" && "./$app/stop.sh")
  [[ $(tail -n 2 calls) == "$compose_args up -d"$'\n'"$compose_args down" ]]
  echo 'SITE_SETTING=keep' >> .env
  if [[ $app == companion ]]; then
    grep -Fxq "LOITER_DEVICE=$action4" .env
    grep -Fxq "VIDEO_GID=$(stat -Lc %g "$action4")" .env
    grep -Fxq 'SERIAL_DEVICE=/dev/ttyAMA0' .env
    grep -q '^COMPANION_IMAGE=ghcr.io/.*/aerosentinel-companion:v' release.env
    grep -Fxq 'MANAGER_URL=https://localhost:1833' .env
    grep -Fxq 'COMPOSE_PROFILES=loiter' .env
    grep -Eq '^COMPANION_PASSWORD=[a-f0-9]{64}$' .env
    grep -Fxq 'ca' ground-ca.crt
    grep -Fxq 'https://localhost:1833/api/companion-enroll' requests
    cp .env enrolled
    if BAD_PIN=1 ./install.sh localhost "$token"; then exit 1; fi
    cmp .env enrolled
    test "$(grep -c '/api/companion-enroll' requests)" = 1
    sed -i "s|^LOITER_DEVICE=.*|LOITER_DEVICE=/dev/video0|" .env
    ./install.sh localhost "$token"
    test "$(grep -c '^COMPANION_PASSWORD=' .env)" = 1
    grep -Fxq 'SITE_SETTING=keep' .env
    ./update.sh companion-v1.2.3
    grep -q '/download/companion-v1.2.3/' requests
    grep -Fxq "LOITER_DEVICE=$action4" .env
    grep -Fxq "VIDEO_GID=$(stat -Lc %g "$action4")" .env
    grep -Fxq 'SERIAL_DEVICE=/dev/ttyAMA0' .env
  elif [[ $app != manager ]]; then
    if [[ $app == ground ]]; then
      grep -q "bluenviron/mavp2p:" compose.yaml
      grep -Fxq "RADIO_DEVICE=$radio" .env
      grep -Fxq "VIDEO_DEVICE=$video" .env
      grep -Fxq "RADIO_GID=$(stat -Lc %g "$radio")" .env
      grep -Fxq "RADIO_BAUD=115200" .env
      if ./install.sh localhost "$token" <<< invalid; then exit 1; fi
    fi
    grep -Fxq "VIDEO_GID=$(stat -Lc %g /dev/null)" .env
    if [[ $app == sensor ]]; then
      grep -qx 'DEVICE_ID=East sensor' .env
      grep -qx 'ZONE_ID=East yard' .env
      for args in "ignored" "ignored extra arguments"; do
        read -ra argv <<< "$args"
        printf 'localhost\n%s\n' "$token" | ./install.sh "${argv[@]}"
        grep -qx MANAGER_HOST=localhost .env
      done
    fi
    ./install.sh localhost "$token" <<< ""
    if [[ $app == ground ]]; then grep -Fxq "RADIO_BAUD=115200" .env; fi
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
