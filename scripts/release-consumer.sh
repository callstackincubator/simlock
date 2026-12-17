#!/usr/bin/env bash
# bash scripts/release-consumer.sh <package directory> <version> [--registry]
# Run in a read-only job. No workspace dependencies, device access or publication.
set -euo pipefail
archives=$(cd "$1" && pwd)
version=$2
work=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/simlock-consumer.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
cd "$archives"
shasum -a 256 -c SHA256SUMS.txt
cd "$work"
export npm_config_cache="$work/cache" SIMLOCK_HOME="$work/home" EXPECTED_VERSION="$version"
unset NODE_PATH
echo '{"private":true}' >package.json
cli="simlock-$version.tgz"
provider="simlock-e2e-$version.tgz"
if [[ ${3:-} == --registry ]]; then
  for name in @simlock/e2e simlock; do
    for attempt in 1 2 3 4; do
      if npm pack --silent --ignore-scripts --prefer-online --fetch-retries=0 "$name@$version"; then break; fi
      if [[ $attempt == 4 ]]; then
        echo "::error::$name@$version published but unverified: check the registry before retrying" >&2
        exit 1
      fi
      sleep $((attempt * 5))
    done
  done
  shasum -a 256 -c "$archives/SHA256SUMS.txt"
  archives=$work
fi
npm install --no-fund --no-audit --ignore-scripts "$archives/$cli" "$archives/$provider"
test "$(node_modules/.bin/simlock --version)" = "$version"
node --input-type=module <<'NODE'
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {simlockDevices} from '@simlock/e2e';
for (const name of ['simlock', '@simlock/e2e']) {
  const installed = JSON.parse(readFileSync(`node_modules/${name}/package.json`, 'utf8'));
  assert.equal(installed.name, name);
  assert.equal(installed.version, process.env.EXPECTED_VERSION);
}
const provider = simlockDevices({url:'https://example.invalid', token:'fixture', platform:'ios', device:'iPhone 16'});
assert.equal(provider.name, 'simlock');
assert.equal(typeof provider.acquire, 'function');
assert.equal(typeof provider.release, 'function');
NODE
