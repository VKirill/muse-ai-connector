#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
PLIST_PATH="$HOME/Library/LaunchAgents/pro.vechkasov.muse-openai-proxy.plist"
LOG_DIR="$HOME/.muse-bridge/openai-proxy"
NODE_BIN="$(command -v node)"
PORT="${MUSE_OPENAI_PROXY_PORT:-7350}"

mkdir -p "$LOG_DIR" "$HOME/Library/LaunchAgents"
chmod 0755 "$REPO_ROOT/bin/muse-openai-proxy.mjs"

cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>pro.vechkasov.muse-openai-proxy</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>$REPO_ROOT/bin/muse-openai-proxy.mjs</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$REPO_ROOT</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>MUSE_OPENAI_PROXY_HOST</key>
    <string>127.0.0.1</string>
    <key>MUSE_OPENAI_PROXY_PORT</key>
    <string>$PORT</string>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$LOG_DIR/stdout.log</string>
  <key>StandardErrorPath</key>
  <string>$LOG_DIR/stderr.log</string>
</dict>
</plist>
EOF

launchctl bootout "gui/$(id -u)/pro.vechkasov.muse-openai-proxy" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST_PATH"
launchctl kickstart -k "gui/$(id -u)/pro.vechkasov.muse-openai-proxy"
sleep 1
curl -fsS "http://127.0.0.1:$PORT/health"
echo ""
