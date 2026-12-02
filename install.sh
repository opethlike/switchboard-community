#!/bin/sh
# Run from a downloaded release folder. No Homebrew, sudo or npm required.
set -eu
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if [ "${1:-}" = '--help' ]; then
  echo 'Usage: ./install.sh   (interactive macOS installer)'
  exit 0
fi
if [ "$#" -ne 0 ]; then echo 'Unknown option. Use ./install.sh --help.' >&2; exit 1; fi
if [ "$(uname -s)" != 'Darwin' ]; then echo 'This installer supports macOS. Windows is not packaged yet.' >&2; exit 1; fi
if [ "$(/usr/bin/id -u)" = '0' ]; then echo 'Install Switchboard as your normal macOS user, without sudo.' >&2; exit 1; fi
if [ ! -t 0 ] || [ ! -t 1 ]; then echo 'Open this installer in Terminal, or double-click Install Switchboard.command.' >&2; exit 1; fi
OS_VERSION=$(/usr/bin/sw_vers -productVersion)
OS_MAJOR=$(echo "$OS_VERSION" | /usr/bin/cut -d. -f1)
OS_MINOR=$(echo "$OS_VERSION" | /usr/bin/cut -d. -f2)
if [ "$OS_MAJOR" -lt 13 ] || { [ "$OS_MAJOR" -eq 13 ] && [ "$OS_MINOR" -lt 5 ]; }; then
  echo 'This installer needs macOS 13.5 or newer. Optional Ollama needs macOS 14 or newer.' >&2
  exit 1
fi

NODE=''
usable_node() {
  [ -x "$1" ] && "$1" -e 'const n=Number(process.versions.node.split(".")[0]);process.exit([22,24,26].includes(n)?0:1)' >/dev/null 2>&1
}
for candidate in "$(command -v node || true)" "$HOME/.local/share/switchboard/node/bin/node" "$HOME/.local/bin/node" /opt/homebrew/bin/node /usr/local/bin/node; do
  if [ -n "$candidate" ] && usable_node "$candidate"; then NODE=$candidate; break; fi
done
if [ -z "$NODE" ]; then
  if [ -e "${SWITCHBOARD_HOME:-$HOME/.switchboard}/hub-runtime.json" ]; then
    echo 'An existing hub runtime is registered. Stop it and use its existing setup before installing another runtime.' >&2
    exit 1
  fi
  echo 'Switchboard needs a supported Node runtime. No supported Node 22, 24 or 26 was found.'
  echo 'Install a private Node 24 LTS from https://nodejs.org for Switchboard?'
  echo 'It stays under ~/.local/share/switchboard/node and does not replace your system Node or edit your shell settings.'
  printf 'Download and install Node? (yes/no) [no]: '
  read -r answer
  case "$answer" in y|Y|yes|YES) ;; *) echo 'Cancelled. Install a supported Node from https://nodejs.org and run this installer again.'; exit 1 ;; esac
  ARCH=$(uname -m)
  if [ "$ARCH" = 'arm64' ] || [ "$(/usr/sbin/sysctl -n hw.optional.arm64 2>/dev/null || true)" = '1' ]; then ARCH=arm64
  elif [ "$ARCH" = 'x86_64' ]; then ARCH=x64
  else echo 'Unsupported Mac architecture.' >&2; exit 1; fi
  STAGE=$(mktemp -d "${TMPDIR:-/tmp}/switchboard-node.XXXXXX")
  chmod 700 "$STAGE"
  trap 'rm -rf "$STAGE"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' HUP TERM
  /usr/bin/curl --fail --location --proto '=https' --proto-redir '=https' --connect-timeout 20 --max-time 120 --output "$STAGE/SHASUMS256.txt" https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt
  ENTRY=$(/usr/bin/awk -v arch="$ARCH" '$2 ~ "^node-v24\\.[0-9]+\\.[0-9]+-darwin-" arch "\\.tar\\.gz$" {print $1 " " $2}' "$STAGE/SHASUMS256.txt")
  if [ "$(printf '%s\n' "$ENTRY" | /usr/bin/wc -l | tr -d ' ')" != '1' ]; then echo 'Unexpected Node download manifest.' >&2; exit 1; fi
  CHECKSUM=${ENTRY%% *}
  ARCHIVE=${ENTRY#* }
  if ! printf '%s' "$CHECKSUM" | /usr/bin/grep -Eq '^[a-f0-9]{64}$'; then echo 'Invalid Node checksum.' >&2; exit 1; fi
  VERSION=${ARCHIVE#node-}
  VERSION=${VERSION%-darwin-*}
  /usr/bin/curl --fail --location --proto '=https' --proto-redir '=https' --connect-timeout 20 --max-time 600 --output "$STAGE/$ARCHIVE" "https://nodejs.org/dist/$VERSION/$ARCHIVE"
  printf '%s  %s\n' "$CHECKSUM" "$STAGE/$ARCHIVE" > "$STAGE/checksum.txt"
  /usr/bin/shasum -a 256 -c "$STAGE/checksum.txt"
  /usr/bin/tar -xzf "$STAGE/$ARCHIVE" -C "$STAGE"
  CANDIDATE="$STAGE/${ARCHIVE%.tar.gz}"
  usable_node "$CANDIDATE/bin/node" || { echo 'Downloaded Node could not run on this Mac.' >&2; exit 1; }
  NODE_ROOT="$HOME/.local/share/switchboard/node"
  if [ -e "$NODE_ROOT" ] || [ -L "$NODE_ROOT" ]; then echo 'A private Node installation already exists but is not usable. It was preserved; repair or move it before retrying.' >&2; exit 1; fi
  mkdir -p "$(dirname "$NODE_ROOT")"
  mv "$CANDIDATE" "$NODE_ROOT"
  NODE="$NODE_ROOT/bin/node"
  rm -rf "$STAGE"
  trap - EXIT HUP INT TERM
fi
echo "Using Node $("$NODE" --version)"
exec "$NODE" "$DIR/bin/switchboard.js" setup --install
