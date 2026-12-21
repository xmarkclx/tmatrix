#!/bin/sh
# Usage: sh install.sh [--repo OWNER/REPO] [--version vX.Y.Z]
# Requires a published release; defaults to the official public repository.
# --checksums FILE uses already-downloaded checksums and FILE.sig (tmatrix update).
set -eu
# Ed25519 key that signs every release's checksums.txt (checksums.txt.sig).
# Keep in sync with internal/update/releasesig.PublicKey.
release_public_key='ENW+On2OTdEpZ8xKEwmDjlHFrJ/NxA6CR6OYY1cb5zA='
repo=${TMATRIX_REPO:-xmarkclx/tmatrix}
version=${TMATRIX_VERSION:-latest}
prefix=${TMATRIX_PREFIX:-"$HOME/.local"}
checksums=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --help) echo "Usage: install.sh [--repo OWNER/REPO] [--version vX.Y.Z] [--prefix /absolute/path] [--checksums FILE]"; exit 0 ;;
    --repo|--version|--prefix|--checksums) [ "$#" -ge 2 ] || { echo "Missing value for $1" >&2; exit 1; }; case "$1" in
    --repo) repo=$2; shift 2 ;;
    --version) version=$2; shift 2 ;;
    --prefix) prefix=$2; shift 2 ;;
    --checksums) checksums=$2; shift 2 ;;
    esac ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done
case "$repo" in
  ''|*[!a-zA-Z0-9_./-]*|/*|*/|*..*|*/*/*) echo 'Set --repo OWNER/REPO to the published TMatrix repository.' >&2; exit 1 ;;
  */*) ;;
  *) echo 'Repository must be OWNER/REPO.' >&2; exit 1 ;;
esac
case "$version" in *[!a-zA-Z0-9._-]*|'') echo 'Invalid release version.' >&2; exit 1 ;; esac
case "$prefix" in /*) ;; *) echo 'Prefix must be an absolute path.' >&2; exit 1 ;; esac
if [ -n "$checksums" ] && { [ ! -f "$checksums" ] || [ ! -f "$checksums.sig" ]; }; then
  echo 'The --checksums file and its .sig signature must both exist.' >&2; exit 1
fi
case $(uname -s) in Linux) os=linux ;; Darwin) os=darwin ;; *) echo 'Use WSL or the Windows release ZIP.' >&2; exit 1 ;; esac
case $(uname -m) in x86_64|amd64) arch=amd64 ;; arm64|aarch64) arch=arm64 ;; *) echo 'Supported CPUs: amd64 and arm64.' >&2; exit 1 ;; esac
for tool in curl tar install; do
  command -v "$tool" >/dev/null 2>&1 || { echo "Missing prerequisite: $tool" >&2; exit 1; }
done
temp=$(mktemp -d)
lock=
reserved=
busy=
cleanup() {
  status=$?
  rm -rf "$temp"
  if [ -n "$lock" ]; then rmdir "$lock"; fi
  if [ "$status" -ne 0 ]; then
    # Reserve 75 and 76 for outcomes the deferred updater understands.
    if [ -n "$busy" ]; then exit 75; fi
    if [ -n "$reserved" ]; then exit 76; fi
    case "$status" in 75|76) exit 1 ;; esac
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' HUP TERM

node_ready() {
  command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1 &&
    node -e 'const [major,minor]=process.versions.node.split(".").map(Number);if(!((major===20&&minor>=19)||(major===22&&minor>=12)||major>22))process.exit(1)' >/dev/null 2>&1 &&
    npm --version >/dev/null 2>&1
}
find_brew() {
  if command -v brew >/dev/null 2>&1; then command -v brew
  elif [ -x /opt/homebrew/bin/brew ]; then echo /opt/homebrew/bin/brew
  elif [ -x /usr/local/bin/brew ]; then echo /usr/local/bin/brew
  else return 1
  fi
}
# Persist only paths we actually add, not the caller's entire environment.
runtime_paths=
if [ "$os" = darwin ] && ! node_ready; then
  if ! brew_command=$(find_brew); then
    echo 'Installing Homebrew for missing runtimes. Homebrew may request administrator access or Command Line Tools.'
    curl -fsSL --proto '=https' https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh -o "$temp/homebrew-install.sh"
    /bin/bash "$temp/homebrew-install.sh" || {
      echo 'Homebrew installation failed. Resolve its reported requirements and rerun this installer.' >&2; exit 1;
    }
    brew_command=$(find_brew) || { echo 'Homebrew was not found after installation.' >&2; exit 1; }
  fi
  if ! node_ready; then
    echo 'Installing Node.js and npm with Homebrew (node@24).'
    "$brew_command" install node@24
    node_prefix=$("$brew_command" --prefix node@24)
    runtime_paths="$node_prefix/bin"
    export PATH="$node_prefix/bin:$PATH"
  fi

fi
node_ready || { echo 'Node.js 20.19 or 22.12+ and working npm are required. Install them and rerun.' >&2; exit 1; }
release_label="Selected release"
if [ "$version" = latest ]; then
  release_label="Latest release"
  curl -fsSL --proto '=https' "https://api.github.com/repos/$repo/releases/latest" -o "$temp/release.json"
  version=$(node -e 'const fs=require("fs");const j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));if(!/^v?[0-9]+\.[0-9]+\.[0-9]+(?:[-.][A-Za-z0-9.-]+)?$/.test(j.tag_name||""))process.exit(1);process.stdout.write(j.tag_name)' "$temp/release.json")
fi
tag=$version
case "$tag" in v*) archive_version=${tag#v} ;; *) archive_version=$tag; tag=v$tag ;; esac
archive="tmatrix_${archive_version}_${os}_${arch}.tar.gz"
base="https://github.com/$repo/releases/download/$tag"
echo "Downloading TMatrix $tag ($os/$arch)…"
curl -fsSL --proto '=https' "$base/$archive" -o "$temp/$archive"
if [ -n "$checksums" ]; then
  # The caller already verified these against the same release tag.
  cp "$checksums" "$temp/checksums.txt"
  cp "$checksums.sig" "$temp/checksums.txt.sig"
else
  curl -fsSL --proto '=https' "$base/checksums.txt" -o "$temp/checksums.txt"
  curl -fsSL --proto '=https' "$base/checksums.txt.sig" -o "$temp/checksums.txt.sig"
fi
# Verify the release signature, then exactly the requested archive, before
# unpacking or executing anything.
node - "$temp" "$archive" "$release_public_key" <<'NODE'
const fs=require('fs'),crypto=require('crypto'),path=require('path');
const [dir,name,publicKey]=process.argv.slice(2);
const checksums=fs.readFileSync(path.join(dir,'checksums.txt'));
const signature=Buffer.from(fs.readFileSync(path.join(dir,'checksums.txt.sig'),'utf8').trim(),'base64');
const key=crypto.createPublicKey({key:Buffer.concat([Buffer.from('302a300506032b6570032100','hex'),Buffer.from(publicKey,'base64')]),format:'der',type:'spki'});
if(signature.length!==64||!crypto.verify(null,checksums,key,signature))throw new Error('Release signature verification failed; refusing to install');
const matches=checksums.toString('utf8').split(/\r?\n/).filter(line=>line.trim().split(/\s+/)[1]===name);
if(matches.length!==1)throw new Error('Archive checksum missing or ambiguous');
const expected=matches[0].trim().split(/\s+/)[0];
const actual=crypto.createHash('sha256').update(fs.readFileSync(path.join(dir,name))).digest('hex');
if(!/^[a-f0-9]{64}$/.test(expected)||actual!==expected)throw new Error('Archive checksum mismatch');
NODE
tar -xzf "$temp/$archive" -C "$temp"
[ -f "$temp/tmatrix" ] && [ -f "$temp/engine/dist/index.js" ] || { echo 'Incomplete release bundle.' >&2; exit 1; }
# Install platform-specific Codex dependencies before replacing an existing install.
echo "Installing engine dependencies (npm ci)…"
# Production dependencies need no install scripts; never run package code here.
(cd "$temp/engine" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
# Serialize installers; a crashed installer leaves an explicit lock for inspection.
mkdir -p "$prefix/bin" "$prefix/lib/tmatrix/releases"
lock="$prefix/lib/tmatrix/install.lock"
if ! mkdir "$lock" 2>/dev/null; then
  lock=
  echo 'Another install is running, or install.lock needs inspection after an interrupted install.' >&2
  exit 1
fi
# Reserve an idle engine before changing the CLI, settings, or OS service.
# Busy workers leave intake running and can retry the installer after finishing.
if "$temp/tmatrix" upgrade prepare; then
  reserved=1
else
  prepare_status=$?
  echo 'Upgrade deferred. The existing installation is unchanged; retry when workers are idle.' >&2
  # Match the exit code from tmatrix upgrade prepare for a busy engine.
  if [ "$prepare_status" -eq 75 ]; then busy=1; fi
  exit 1
fi
# Unique immutable bundles retain the previous installation for recovery.
bundle=$(mktemp -d "$prefix/lib/tmatrix/releases/${archive_version}.XXXXXX")
mv "$temp/engine" "$bundle/engine"
install -m 755 "$temp/tmatrix" "$bundle/tmatrix"
# Report the installed and verified target builds before switching the CLI.
if [ -x "$prefix/bin/tmatrix" ]; then
  current_identity=$("$prefix/bin/tmatrix" --version 2>/dev/null) || current_identity="unknown (could not read installed version)"
  echo "Currently installed CLI: $current_identity"
else
  echo "Currently installed CLI: none"
fi
target_identity=$("$bundle/tmatrix" --version)
echo "$release_label ($tag): $target_identity"
# Atomic rename works even while the old executable is in use.
ln -s "$bundle/tmatrix" "$temp/tmatrix-link"
mv -f "$temp/tmatrix-link" "$prefix/bin/.tmatrix-new"
mv -f "$prefix/bin/.tmatrix-new" "$prefix/bin/tmatrix"
export PATH="$prefix/bin:$PATH"
# Persist PATH without interpolating executable shell syntax from custom paths.
node --input-type=module - "$prefix/bin${runtime_paths:+:$runtime_paths}" <<'NODE'
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const entry = Buffer.from("\n# TMatrix installer\nexport PATH=" + quote(process.argv[2]) + ':"$PATH"\n');
for (const name of ['.profile', '.bashrc', '.zshrc']) {
  const file = path.join(os.homedir(), name);
  const existing = fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0);
  if (!existing.includes(entry)) fs.appendFileSync(file, entry);
}
NODE
echo "Installed: $prefix/bin/tmatrix (open a new terminal to refresh PATH)"
echo "Authenticate Codex: $bundle/engine/node_modules/.bin/codex login"
# The new CLI refreshes the OS service after the idle engine has exited.
# First installs defer service creation until the user connects with credentials.
echo "Restarting the TMatrix service after verifying that no workers are active…"
if ! "$prefix/bin/tmatrix" --engine-dir "$bundle/engine" setup; then
  echo "Service setup incomplete. Bundle retained at $bundle; rerun tmatrix setup after resolving the reported error. Previous releases are retained." >&2
  exit 1
fi
