#!/usr/bin/env bash
set -euo pipefail

unit=tabanvil.service
systemctl --user show-environment >/dev/null
if [[ $(systemctl --user show "$unit" --property=LoadState --value) != not-found ]]; then
  echo "Run this test with a user that has no existing $unit" >&2
  exit 1
fi

scratch=$(mktemp -d)
install_dir="$scratch/package % 测试"
launcher="$install_dir/bin/tabanvil"
export TABANVIL_CONFIG_DIR="$scratch/config % 测试"
export TABANVIL_DATA_DIR="$scratch/data % 测试"
cleanup() {
  if [[ $? != 0 ]]; then
    journalctl --user --unit="$unit" --lines=40 --no-pager >&2 || true
    if [[ -x "$launcher" ]]; then "$launcher" service uninstall || true; fi
  fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT

mkdir "$install_dir" "$scratch/workspace"
tar -xzf "$1" -C "$install_dir" --strip-components=1
port=$(node -e "const server = require('node:net').createServer(); server.listen(0, '127.0.0.1', () => { console.log(server.address().port); server.close(); });")
origin="http://127.0.0.1:$port"
printf '%s\n' 'systemd-smoke-password' | "$launcher" init --workspace "$scratch/workspace" --origin "$origin" --password-stdin

wait_for_login() {
  for ((attempt=0; attempt<40; attempt++)); do
    if curl --silent --fail --max-time 2 "$origin/tabanvil/login" >/dev/null; then return; fi
    sleep 1
  done
  echo "The workbench login page did not become ready" >&2
  return 1
}

"$launcher" service install
systemctl --user is-enabled "$unit"
wait_for_login
pid=$(systemctl --user show "$unit" --property=MainPID --value)
[[ "$pid" -gt 0 ]]
systemctl --user restart "$unit"
wait_for_login
[[ $(systemctl --user show "$unit" --property=MainPID --value) != "$pid" ]]

"$launcher" service uninstall
[[ $(systemctl --user show "$unit" --property=LoadState --value) == not-found ]]
[[ -s "$TABANVIL_CONFIG_DIR/connections.key" ]]
[[ -s "$TABANVIL_DATA_DIR/workbench.sqlite" ]]
