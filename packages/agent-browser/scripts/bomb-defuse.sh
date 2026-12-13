#!/bin/bash
# bomb-defuse.sh — one-shot repair for the sidebar browser's FIREWALL_UNAVAILABLE state.
# What it does: unprivileged dry run (print the plan), then — only after you confirm —
# a real sudo install of the root firewall, then an automatic re-check.
# The agent never presses sudo for you: the password and the confirmation must come from
# your own keyboard. This script only collapses three copy-pastes into one command.
set -u
cd "$(dirname "$0")/.."   # agent-browser package root
CHROMIUM="${DSH_AGENT_BROWSER_CHROMIUM:-/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge}"
USER_NAME="${USER:-$(id -un)}"
echo "═══ step 1: dry run (no password, plan only) ═══"
/bin/bash scripts/install-firewall.sh \
  --chromium "$CHROMIUM" \
  --dry-run --slots 16 --gid-base 42000 --port-base 43120 --user "$USER_NAME"
echo
echo "If the output above prints execution_authorized:false plus the root action list, the dry run worked."
echo "Note: the script never rotates the gid range automatically — if gid 42000 collides with an existing"
echo "group on this machine it exits with an error. Pick a free range and tell the firewall canary about it."
echo
read -r -p "═══ you have read the plan. install for real? type YES to continue (anything else exits) ═══ " ans
[ "$ans" = "YES" ] || { echo "aborted; no system file was touched."; exit 0; }
GID=42000
echo "═══ step 2: real install (your password is required) ═══"
sudo /bin/bash scripts/install-firewall.sh \
  --chromium "$CHROMIUM" \
  --slots 16 --gid-base "$GID" --port-base 43120 --user "$USER_NAME" || { echo "install failed; nothing was half-installed — see the error above."; exit 1; }
echo "═══ step 3: re-check ═══"
/bin/bash scripts/firewall-fwctl.sh status 2>/dev/null || true
ls /usr/local/libexec/dsh-agent-browser/manifest.json && echo "root in place ✔ — the sidebar browser recovers on the next page open (no host restart needed)"
echo "to roll back: sudo /bin/bash scripts/rollback-firewall.sh (see docs/firewall-install.md for arguments)"
