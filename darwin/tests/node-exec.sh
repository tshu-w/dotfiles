#!/bin/bash
# Tests how darwin/local/bin/.node-exec runs pi from leased copies of its package,
# against fake package versions under a temporary directory. Needs Homebrew's node.
set -euo pipefail

launcher=$(cd "$(dirname "$0")/../local/bin" && pwd)/.node-exec
root=$(realpath "$(mktemp -d "${TMPDIR:-/tmp}/node-exec-test.XXXXXX")")
# Ends only the background jobs of this shell still running.
cleanup() {
  for pid in $(jobs -pr); do
    kill "$pid" 2>/dev/null || :
    wait "$pid" 2>/dev/null || :
  done
  rm -rf "$root"
}
trap cleanup EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

mkdir -p "$root/bin" "$root/opt" "$root/cache"
sed "s|/opt/homebrew/opt/pi-coding-agent|$root/opt/pi-coding-agent|" "$launcher" >"$root/bin/pi"
[ "$(grep -c "$root/opt/pi-coding-agent" "$root/bin/pi")" = 1 ] || fail "the launcher no longer names the pi package once"
chmod 755 "$root/bin/pi"
export XDG_CACHE_HOME=$root/cache
pkgs=$root/cache/pi-pkg

# Installs a fake version and points the opt link at it, like brew upgrade.
install() {
  local lib=$root/Cellar/pi-coding-agent/$1/libexec/lib/node_modules/fake
  mkdir -p "$lib" "$root/Cellar/pi-coding-agent/$1/libexec/bin"
  cat >"$lib/cli.js" <<'EOF'
const fs = require("node:fs");
console.log(`${process.pid} ${fs.realpathSync(process.argv[1])}`);
if (process.argv[2] === "hold") setInterval(() => {}, 1e6);
EOF
  ln -s ../lib/node_modules/fake/cli.js "$root/Cellar/pi-coding-agent/$1/libexec/bin/pi"
  ln -sfn "../Cellar/pi-coding-agent/$1" "$root/opt/pi-coding-agent"
}

# Prints the leases of process $2 in the copy of $1.
leases() {
  (cd "$pkgs/$1/.leases" && ls -A | grep "^$2\." || :)
}

# Runs pi once and checks it ran from the copy of $1 under its own lease.
run() {
  local out
  out=$("$root/bin/pi")
  [ "${out#* }" = "$pkgs/$1/libexec/lib/node_modules/fake/cli.js" ] || fail "pi ran $out, not from the copy of $1"
  [ "$(leases "$1" "${out%% *}" | wc -l)" -eq 1 ] || fail "pi did not leave one lease in the copy of $1"
}

# Starts a pi that keeps running, and waits until it has started.
hold() {
  local out=$root/hold.$1
  "$root/bin/pi" hold >"$out" &
  for _ in $(seq 100); do
    [ -s "$out" ] && break
    sleep 0.1
  done
  [ "$(cut -d' ' -f1 "$out")" = "$!" ] || fail "the holder of $1 did not start"
  local lease
  lease=$(leases "$1" "$!")
  [ -n "$lease" ] && [ "$(cat "$pkgs/$1/.leases/$lease")" = "$(LC_ALL=C TZ=UTC0 ps -o lstart= -p "$!")" ] ||
    fail "the holder of $1 left no lease with its start time"
}

copies() {
  (cd "$pkgs" && ls -d -- */ 2>/dev/null | tr -d / | sort | xargs)
}

install 1.0.0
run 1.0.0
echo "ok - the first run clones the package"
[ "$(ls -A "$pkgs/1.0.0" | sort | xargs)" = ".leases libexec" ] || fail "the copy differs from the package"
[ -z "$(ls -A "$pkgs" | grep '^\.tmp\.' || :)" ] || fail "the first run left a temporary directory"

touch "$pkgs/1.0.0/marker"
run 1.0.0
[ -e "$pkgs/1.0.0/marker" ] || fail "a later run copied the package again"
echo "ok - later runs reuse the copy"

hold 1.0.0
h1=$!
sleep 1.1
install 2.0.0
pids=()
for i in $(seq 8); do
  "$root/bin/pi" >"$root/race.$i" &
  pids+=($!)
done
for pid in "${pids[@]}"; do
  wait "$pid" || fail "a concurrent first run failed"
done
for i in $(seq 8); do
  [ "$(cut -d' ' -f2 "$root/race.$i")" = "$pkgs/2.0.0/libexec/lib/node_modules/fake/cli.js" ] || fail "concurrent run $i ran $(cat "$root/race.$i")"
done
[ "$(ls -A "$pkgs/2.0.0" | sort | xargs)" = ".leases libexec" ] || fail "concurrent first runs left $(ls -A "$pkgs/2.0.0" | xargs) in the copy"
[ -z "$(ls -A "$pkgs" | grep '^\.tmp\.' || :)" ] || fail "concurrent first runs left temporary directories"
echo "ok - concurrent first runs share one copy"
[ "$(copies)" = "1.0.0 2.0.0" ] || fail "copies are $(copies) while 1.0.0 has a live lease"
echo "ok - an old copy stays while its lease holder runs"

kill "$h1"
wait "$h1" 2>/dev/null || :
mkdir "$pkgs/foreign"
touch "$pkgs/file"
sleep 60 &
live=$!
mkdir "$pkgs/.tmp.$live.kept"
sh -c 'exit 0' &
dead=$!
wait "$dead"
mkdir "$pkgs/.tmp.$dead.gone"
touch "$pkgs/2.0.0/.leases/$dead.x"
run 2.0.0
[ "$(copies)" = "2.0.0 foreign" ] || fail "copies are $(copies) after the lease holder of 1.0.0 ended"
echo "ok - an old copy goes once its lease holders end"
[ -e "$pkgs/file" ] && [ -d "$pkgs/.tmp.$live.kept" ] || fail "cleanup removed what it should keep"
[ ! -e "$pkgs/.tmp.$dead.gone" ] || fail "cleanup kept a temporary directory of an ended run"
[ ! -e "$pkgs/2.0.0/.leases/$dead.x" ] || fail "cleanup kept the lease of an ended run"
echo "ok - cleanup removes only its own leftovers"
kill "$live"
wait "$live" 2>/dev/null || :
rmdir "$pkgs/foreign" "$pkgs/.tmp.$live.kept"
rm "$pkgs/file"

# A run that read the version just before an upgrade.
mkdir "$root/stale"
sed 's|^  pkg=$(realpath "$opt")$|  pkg='"$root"'/Cellar/pi-coding-agent/1.0.0|' "$root/bin/pi" >"$root/stale/pi"
! cmp -s "$root/bin/pi" "$root/stale/pi" || fail "the launcher no longer reads the version once"
chmod 755 "$root/stale/pi"
out=$("$root/stale/pi")
[ "${out#* }" = "$pkgs/1.0.0/libexec/lib/node_modules/fake/cli.js" ] || fail "the stale run ran $out"
[ "$(copies)" = "1.0.0 2.0.0" ] || fail "copies are $(copies) after a stale run"
run 2.0.0
[ "$(copies)" = "2.0.0" ] || fail "copies are $(copies) after the stale run ended"
echo "ok - a stale run spares the copy new runs use"

mkdir -p "$root/cache2"
touch "$root/cache2/pi-pkg"
out=$(XDG_CACHE_HOME=$root/cache2 "$root/bin/pi" 2>"$root/err")
[ "${out#* }" = "$root/Cellar/pi-coding-agent/2.0.0/libexec/lib/node_modules/fake/cli.js" ] || fail "pi ran $out when it could not copy"
grep -q 'could not copy' "$root/err" || fail "pi did not say it could not copy"
echo "ok - pi runs from the Cellar when it cannot copy"

out=$("$root/stale/pi")
sleep 60 &
reused=$!
echo "Thu Jan  1 00:00:00 1970" >"$pkgs/1.0.0/.leases/$reused.x"
run 2.0.0
[ "$(copies)" = "2.0.0" ] || fail "copies are $(copies) after a pid got reused"
kill "$reused"
wait "$reused" 2>/dev/null || :
echo "ok - a lease of a reused pid counts as ended"

out=$("$root/stale/pi")
sleep 60 &
writing=$!
: >"$pkgs/1.0.0/.leases/$writing.x"
run 2.0.0
[ "$(copies)" = "1.0.0 2.0.0" ] && [ -e "$pkgs/1.0.0/.leases/$writing.x" ] ||
  fail "copies are $(copies) while a lease of a live pid is being written"
kill "$writing"
wait "$writing" 2>/dev/null || :
run 2.0.0
[ "$(copies)" = "2.0.0" ] || fail "copies are $(copies) after the lease writer ended"
echo "ok - a lease being written counts as live"

# Lease holders may run in other time zones and locales.
TZ=Pacific/Auckland LC_ALL=fr_FR.UTF-8 hold 2.0.0
for version in 3.0.0 4.0.0; do
  install $version
  hold $version
done
install 5.0.0
# Distinct times, in case cleanup ever orders copies by them.
touch -t 202601010000 "$pkgs/2.0.0"
touch -t 202601010100 "$pkgs/3.0.0"
touch -t 202601010200 "$pkgs/4.0.0"
TZ=America/New_York run 5.0.0
[ "$(copies)" = "2.0.0 3.0.0 4.0.0 5.0.0" ] || fail "copies are $(copies) while their lease holders run"
echo "ok - copies stay while their lease holders run, however many"
