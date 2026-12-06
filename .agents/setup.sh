#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

if [ "$(id -u)" -eq 0 ]; then
  SUDO=""
else
  SUDO="sudo"
fi

if [ -f "$HOME/.bashrc" ]; then
  sed -i '/case \$- in/,/esac/d' "$HOME/.bashrc" 2>/dev/null || true
fi

read_build_version() {
  local key="$1"
  if command -v jq >/dev/null 2>&1; then
    jq -r --arg k "$key" '.[$k]' "$REPO_ROOT/config/build.json"
  else
    python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$REPO_ROOT/config/build.json" "$key"
  fi
}

ensure_path_dir() {
  local dir="$1"
  local line="export PATH=\"${dir}:\$PATH\""
  case ":$PATH:" in
    *":${dir}:"*) ;;
    *)
      export PATH="${dir}:$PATH"
      if [ -f "$HOME/.bashrc" ]; then
        grep -qxF "$line" "$HOME/.bashrc" || echo "$line" >> "$HOME/.bashrc"
      fi
      ;;
  esac
}

HUGO_VERSION="$(read_build_version hugo)"
GO_VERSION="$(read_build_version go)"
NODE_MAJOR="$(read_build_version node)"
PNPM_VERSION="$(read_build_version pnpm)"

ARCH="$(dpkg --print-architecture)"

if ! (command -v hugo >/dev/null 2>&1 && hugo version | grep -q "extended" && hugo version | grep -qE "v${HUGO_VERSION}([^0-9]|$)"); then
  TMP_DEB="$(mktemp /tmp/hugo_extended.XXXXXX.deb)"
  curl -fsSL "https://github.com/gohugoio/hugo/releases/download/v${HUGO_VERSION}/hugo_extended_${HUGO_VERSION}_linux-${ARCH}.deb" -o "$TMP_DEB"
  $SUDO DEBIAN_FRONTEND=noninteractive dpkg -i "$TMP_DEB"
  rm -f "$TMP_DEB"
fi

if ! (command -v go >/dev/null 2>&1 && go version | grep -qE "go${GO_VERSION}([^0-9]|$)"); then
  TMP_GO="$(mktemp /tmp/go.XXXXXX.tar.gz)"
  curl -fsSL "https://go.dev/dl/go${GO_VERSION}.linux-${ARCH}.tar.gz" -o "$TMP_GO"
  $SUDO rm -rf /usr/local/go
  $SUDO tar -C /usr/local -xzf "$TMP_GO"
  rm -f "$TMP_GO"
fi
ensure_path_dir "/usr/local/go/bin"

NVM_DIR_PATH="${NVM_DIR:-/opt/nvm}"
if ! (command -v node >/dev/null 2>&1 && node -v | grep -qE "^v${NODE_MAJOR}\."); then
  if [ -s "$NVM_DIR_PATH/nvm.sh" ]; then
    set +eu
    export NVM_DIR="$NVM_DIR_PATH"
    # shellcheck disable=SC1091
    . "$NVM_DIR/nvm.sh"
    nvm install "$NODE_MAJOR"
    nvm alias default "$NODE_MAJOR"
    NODE_BIN="$(nvm which "$NODE_MAJOR")"
    set -eu
    NODE_PREFIX="$(dirname "$(dirname "$NODE_BIN")")"
    ln -sfn "$NODE_PREFIX" "$NVM_DIR/current"
    ensure_path_dir "$NVM_DIR/current/bin"
    hash -r
  else
    echo "Error: Node v${NODE_MAJOR} is required and nvm was not found at $NVM_DIR_PATH/nvm.sh" >&2
    exit 1
  fi
fi

if ! (command -v pnpm >/dev/null 2>&1 && [ "$(pnpm -v)" = "${PNPM_VERSION}" ]); then
  npm install -g "pnpm@${PNPM_VERSION}"
  hash -r
fi

if [ -f "$REPO_ROOT/requirements.txt" ]; then
  pip3 install --quiet --no-input -r "$REPO_ROOT/requirements.txt" 2>/dev/null \
    || pip3 install --quiet --no-input --break-system-packages -r "$REPO_ROOT/requirements.txt"
fi

pnpm install --frozen-lockfile

hugo version | grep -q "extended"
hugo version | grep -qE "v${HUGO_VERSION}([^0-9]|$)"
go version | grep -qE "go${GO_VERSION}([^0-9]|$)"
node -v | grep -qE "^v${NODE_MAJOR}\."
[ "$(pnpm -v)" = "${PNPM_VERSION}" ]
python3 -c "import PIL"
