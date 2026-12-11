#!/bin/bash
set -euo pipefail
# Exercise the installed LaunchAgent only on a disposable CI account.
[[ "${RUNNER_ENVIRONMENT:-}" == github-hosted && "${RUNNER_OS:-}" == macOS ]]
export TABANVIL_CONFIG_DIR="$RUNNER_TEMP/tabanvil-config"
export TABANVIL_DATA_DIR="$RUNNER_TEMP/tabanvil-data"
project="$RUNNER_TEMP/project with spaces"
mkdir "$project"
origin=http://127.0.0.1:18765
label=io.github.hifeiwenchao.tabanvil
target="gui/$(id -u)/$label"
plist="$HOME/Library/LaunchAgents/$label.plist"
opt="$(brew --prefix tabanvil)"
old_keg=$(cd "$opt" && pwd -P)
log="$RUNNER_TEMP/setup.log"
tabanvil serve --host 127.0.0.1 --port 18765 >"$log" 2>&1 &
setup_pid=$!
cleanup() {
  if kill -0 "$setup_pid" 2>/dev/null; then kill "$setup_pid" || true; fi
  tabanvil service uninstall || true
}
trap cleanup EXIT
for ((i=0; i<150; i++)); do
  setup=$(grep -Eo 'http://127\.0\.0\.1:[0-9]+/setup/[0-9a-f]{64}' "$log" | head -1 || true)
  if [[ -n "$setup" ]]; then break; fi
  kill -0 "$setup_pid"
  sleep 0.2
done
test -n "$setup"
curl -fsS --max-time 90 -H "Origin: ${setup%/setup/*}" --data-urlencode "folder=$project" \
  --data 'port=18765&password=123456&background=yes' "$setup" | grep -q '后台工作台已就绪'
wait "$setup_pid"
tabanvil service status
test "$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:0' "$plist")" = "$opt/libexec/bin/tabanvil"
cookies="$RUNNER_TEMP/login.cookies"
status=$(curl -sS -o /dev/null -w '%{http_code}' -c "$cookies" -H "Origin: $origin" \
  --data 'password=123456&next=/' "$origin/tabanvil/login")
test "$status" = 303
curl -fsS -b "$cookies" "$origin/api/workspaces" | grep -Fq "$project"

# Bump the disposable tap's packaging revision to force Homebrew to create a new keg.
formula="$(brew --repository hifeiwenchao/tabanvil)/Formula/tabanvil.rb"
ruby - "$formula" <<'RUBY'
file = ARGV.fetch(0)
source = File.read(file)
if source.match?(/^  revision (\d+)$/)
  source.sub!(/^  revision (\d+)$/) { "  revision #{Integer($1) + 1}" }
else
  source.sub!(/^  version .*$/) { |line| "#{line}\n  revision 1" }
end
File.write(file, source)
RUBY
brew upgrade tabanvil
brew cleanup --prune=all tabanvil
test ! -d "$old_keg"
test -x "$opt/libexec/bin/tabanvil"
launchctl kickstart -k "$target"
for ((i=0; i<60; i++)); do
  if tabanvil service status >/dev/null 2>&1; then break; fi
  sleep 1
done
tabanvil service status
curl -fsS -b "$cookies" "$origin/api/workspaces" | grep -Fq "$project"
