#!/usr/bin/env bash
# Sets up the Linux layer and installs terminal coding tools for Automa.
#
#   linux-setup.sh setup           prepare the Debian layer (phone) or report (PC)
#   linux-setup.sh install <tool>  install one tool (claude|codex|gemini|opencode|kimi|imy)
#
# On a phone (Termux) the desktop-Linux agents (Claude Code, Codex) run inside a
# Debian userland through proot-distro; Node tools (Gemini, OpenCode, Kimi) run
# in Termux directly. On a computer everything installs natively. The script is
# safe to run again: each step skips work already done.
set -euo pipefail

DISTRO=debian

# Automa's terminal on a phone is narrow, and a terminal cuts a line that is
# too long in the middle of a word. This script's own messages are folded
# between words instead, to the width of the terminal they go to, and the lines
# after the first start under the text. $1: the terminal's file descriptor,
# $2: the width of the mark before the text, $3: the text. Anything that is not
# a terminal (a log, a pipe) gets the line whole, and so does a terminal whose
# width cannot be read or folded to.
folded() {
  local fd="$1" indent="$2" text="$3" width="" out
  if [ -t "$fd" ]; then
    # The terminal is held on descriptor 9 while its size is read: inside $( )
    # descriptor 1 is the pipe that collects the answer, not the terminal.
    { width="$(stty size <&9 2>/dev/null || true)"; } 9<&"$fd"
    width="${width##* }"
  fi
  case "$width" in
    ''|*[!0-9]*) printf '%s\n' "$text"; return 0 ;;
  esac
  width=$((width - indent))
  if [ "$width" -ge 16 ] \
    && out="$(printf '%s\n' "$text" | fold -s -w "$width" 2>/dev/null | sed -e "2,\$s/^/$(printf '%*s' "$indent" '')/" -e 's/ *$//')" \
    && [ -n "$out" ]; then
    printf '%s\n' "$out"
  else
    printf '%s\n' "$text"
  fi
}
say() { printf '\033[1;36m==>\033[0m '; folded 1 4 "$*"; }
warn() { { printf '\033[1;33m!\033[0m '; folded 2 2 "$*"; } >&2; }

on_phone() { [ -n "${PREFIX:-}" ] && case "$PREFIX" in *com.termux*) return 0;; esac; return 1; }

# termux_pkg_install / termux_apt_archives: Termux installs that survive
# Android clearing apt's download cache mid-download ("rename failed").
# shellcheck source=../termux-pkg.sh
. "$(dirname "${BASH_SOURCE[0]}")/../termux-pkg.sh"

# Unpacking Debian and installing into it are the heaviest things Automa does
# on a phone: every file goes through proot. They run at a lower priority, so
# the screen keeps answering while they work.
gently() { if command -v nice >/dev/null 2>&1; then nice -n 10 "$@"; else "$@"; fi; }

# Run a command inside the Debian layer. A login shell there does not always
# read ~/.bashrc, so the folders the installers put tools in are named here.
# pipefail: a download that fails in `curl … | bash` must not pass as success.
indeb() { gently proot-distro login "$DISTRO" -- bash -lc "set -o pipefail; export PATH=\"\$HOME/.local/bin:/usr/local/bin:\$PATH\" DEBIAN_FRONTEND=noninteractive; $1"; }
# The same, with Termux's files tree bound in at the same path (as a terminal
# has it), for a step that reads a file Automa ships, such as IMY's wheel.
indeb_files() { gently proot-distro login "$DISTRO" --bind "$(dirname "$PREFIX")" -- bash -lc "set -o pipefail; export PATH=\"\$HOME/.local/bin:/usr/local/bin:\$PATH\" DEBIAN_FRONTEND=noninteractive; $1"; }

# The folder Debian's files are in, when there is one. proot-distro 5 (Termux's
# current one, a rewrite) keeps them in containers/<name>/rootfs, and moves an
# install made by version 4 there from installed-rootfs/<name> the first time
# it is opened. The folders are asked, not `proot-distro list`: its options
# differ between the two. Version 5 has no `list --installed`, so that check
# answered "not installed" for good, and the install that followed ended with
# "container 'debian' already exists" on every phone that already had Debian.
linux_rootfs() {
  local base="$PREFIX/var/lib/proot-distro"
  if [ -d "$base/containers/$DISTRO/rootfs" ]; then
    printf '%s\n' "$base/containers/$DISTRO/rootfs"
  elif [ -d "$base/installed-rootfs/$DISTRO" ]; then
    printf '%s\n' "$base/installed-rootfs/$DISTRO"
  else
    return 1
  fi
}

# A file of Debian's, seen from outside it. A link that points somewhere inside
# Debian leads nowhere out here, and still means the file is installed.
indeb_has() { [ -e "$1/$2" ] || [ -L "$1/$2" ]; }

# An install that was cut off (the phone restarted or froze, Android ended
# Termux, the terminal was closed) leaves the folder with part of Debian in it,
# and proot-distro calls that installed. A whole Debian has its list of
# packages (unpacked near the end), its shell and apt.
linux_whole() {
  [ -s "$1/var/lib/dpkg/status" ] && indeb_has "$1" usr/bin/apt-get && { indeb_has "$1" usr/bin/bash || indeb_has "$1" bin/bash; }
}

# Nothing of the user's is in it: only what Debian itself puts in root's home.
linux_untouched() {
  local entry
  for entry in "$1"/root/.[!.]* "$1"/root/* "$1"/home/*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    case "${entry##*/}" in .bashrc|.profile|.bash_logout|.hushlogin) continue ;; esac
    return 1
  done
  return 0
}

# The basics `ensure_linux` installs are all there, so apt has nothing to do.
linux_has_basics() {
  local tool
  [ -s "$1/etc/ssl/certs/ca-certificates.crt" ] || return 1
  for tool in curl git rg xz ps gpg; do
    indeb_has "$1" "usr/bin/$tool" || indeb_has "$1" "bin/$tool" || return 1
  done
}

# Takes away a Debian that was only partly installed. proot-distro does it
# first (it knows its own files); the folder itself goes when it could not.
remove_partial_linux() {
  local rootfs container
  proot-distro remove "$DISTRO" >/dev/null 2>&1 || true
  rootfs="$(linux_rootfs)" || return 0
  case "$rootfs" in
    */containers/"$DISTRO"/rootfs) container="${rootfs%/rootfs}" ;;
    *) container="$rootfs" ;;
  esac
  # Folders Debian made read-only would stop the removal.
  chmod -R u+rwX "$container" 2>/dev/null || true
  rm -rf "$container" 2>/dev/null || true
  ! linux_rootfs >/dev/null
}

ensure_wake_lock() { command -v termux-wake-lock >/dev/null 2>&1 && termux-wake-lock || true; }

ensure_linux() {
  if ! on_phone; then
    say "This is already a computer — no Linux layer is needed."
    return 0
  fi
  ensure_wake_lock
  if ! command -v proot-distro >/dev/null 2>&1; then
    say "Installing proot-distro (the Linux layer)"
    termux_pkg_install proot-distro
  fi
  # proot-distro is a Python program. After Termux updates Python (3.13 to
  # 3.14, say) its first line still names the old interpreter and every run
  # ends with "bad interpreter: No such file or directory" (exit 126).
  # Reinstalling it writes the current one in.
  if ! proot-distro list >/dev/null 2>&1; then
    say "Repairing proot-distro (its Python interpreter moved)"
    termux_pkg_install python
    mkdir -p "$(termux_apt_archives)/partial" 2>/dev/null || true
    pkg reinstall -y proot-distro || termux_pkg_install --reinstall proot-distro || true
    if ! proot-distro list >/dev/null 2>&1; then
      interpreter="$(head -n 1 "$(command -v proot-distro)" | sed 's/^#! *//')"
      warn "proot-distro still does not start (it wants $interpreter). Run in Termux: pkg install -y python proot-distro && pkg reinstall proot-distro"
      exit 1
    fi
  fi
  local rootfs
  if rootfs="$(linux_rootfs)" && ! linux_whole "$rootfs"; then
    if ! linux_untouched "$rootfs"; then
      warn "Debian is installed but damaged (its list of packages is missing), and your files are in it, so Automa leaves it alone. To start Debian again from nothing, which deletes what is in it, run in Termux: proot-distro reset $DISTRO"
      exit 1
    fi
    say "Debian was only partly installed: an earlier install was cut off. Removing that part and installing Debian again."
    if ! remove_partial_linux; then
      warn "The partly installed Debian could not be removed. Run in Termux: proot-distro remove $DISTRO   Then try again."
      exit 1
    fi
  fi
  if rootfs="$(linux_rootfs)"; then
    say "Debian is already installed."
  else
    say "Installing Debian (this downloads a few hundred MB, once)"
    if ! gently proot-distro install "$DISTRO"; then
      # proot-distro's own word that it is there counts, wherever it keeps it.
      if rootfs="$(linux_rootfs)" && linux_whole "$rootfs"; then
        say "Debian is already installed."
      else
        warn "Debian did not install. Check the connection and free space (about 1 GB), then try again."
        exit 1
      fi
    fi
    rootfs="$(linux_rootfs)" || rootfs=""
  fi
  # With the basics there apt is not started at all: it is slow inside the
  # layer, and a mirror that drops the connection would stop an install that
  # needed nothing from it.
  if [ -n "$rootfs" ] && linux_has_basics "$rootfs"; then
    say "Debian has the basics (git, ripgrep, curl)."
  else
    say "Updating Debian and installing the basics (git, ripgrep, curl, Node)"
    # apt mirrors drop connections on phones now and then: one more try.
    indeb "apt-get update -y || (sleep 5 && apt-get update -y)"
    indeb "apt-get install -y --no-install-recommends ca-certificates curl git ripgrep xz-utils procps gnupg >/dev/null"
  fi
  if ! indeb "command -v node >/dev/null 2>&1 && node -p 'process.versions.node.split(\".\")[0]>=20'" 2>/dev/null | grep -q true; then
    say "Installing Node.js 22 in Debian"
    if ! indeb "curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null 2>&1 && apt-get install -y nodejs >/dev/null"; then
      warn "Node.js did not install in Debian (nodesource.com unreachable?). Trying Debian's own package."
      # The lists of packages may be old when the basics were already there.
      indeb "apt-get install -y --no-install-recommends nodejs npm >/dev/null 2>&1 || { apt-get update -y && apt-get install -y --no-install-recommends nodejs npm >/dev/null; }"
    fi
  fi
  say "Linux layer is ready."
}

install_node_tool() {
  # Installs a Node CLI where it will run: Debian on a phone only when asked,
  # otherwise Termux (phone) or the computer directly.
  local pkg_name="$1"; local where="$2"
  if [ "$where" = "linux" ] && on_phone; then
    indeb "npm install -g $pkg_name"
  else
    if on_phone; then command -v node >/dev/null 2>&1 || termux_pkg_install nodejs-lts; fi
    npm install -g "$pkg_name"
  fi
}

# IMY (the imagenery Python CLI) gets its own virtual environment, linked as
# ~/.local/bin/imy. The wheel Automa ships next to this script is installed when
# present, so IMY matches this release; otherwise the one on PyPI. On a phone
# IMY lives in the Debian layer, where Python installs the prebuilt wheels IMY
# needs (pydantic's included) without compiling anything.
imy_package() {
  local bundled
  bundled="$(ls "$(dirname "${BASH_SOURCE[0]}")"/imy/imagenery-*.whl 2>/dev/null | sort -V | tail -n 1 || true)"
  if [ -n "$bundled" ]; then printf '%s' "$bundled"; else printf 'imagenery'; fi
}

# The steps that put IMY into its virtual environment, the same in Debian on a
# phone and on a computer. Run by `bash -c` with the package as $1: the path of
# the wheel, or "imagenery". Ends with 3 when Python is older than IMY needs,
# 4 when no virtual environment could be made, 5 when the package did not install.
IMY_VENV_STEPS='
venv="$HOME/.local/share/imy-venv"
python3 -c "import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)" || exit 3
if [ -x "$venv/bin/imy" ]; then verb=Updating; else verb=Installing; fi
printf "\033[1;36m==>\033[0m %s IMY\n" "$verb"
# A virtual environment an older Python left behind has no working pip: start it again.
if [ -d "$venv" ] && ! "$venv/bin/python" -m pip --version >/dev/null 2>&1; then
  python3 -m venv --clear "$venv" || exit 4
elif [ ! -d "$venv" ]; then
  python3 -m venv "$venv" || exit 4
fi
# A newer pip is welcome, not needed: an update still goes through without a connection.
# --disable-pip-version-check: when pip could not be refreshed, its advice to update itself
# would be printed over what matters here (whether IMY installed).
"$venv/bin/python" -m pip install --quiet --disable-pip-version-check --upgrade pip >/dev/null 2>&1 || true
"$venv/bin/python" -m pip install --quiet --disable-pip-version-check --upgrade "$1" || exit 5
mkdir -p "$HOME/.local/bin"
ln -sf "$venv/bin/imy" "$HOME/.local/bin/imy"
'

# `imy` from Termux itself. On a phone IMY lives in the Debian layer, and what
# runs a project (App Studio, an agent, a Termux shell) is outside it and found
# no `imy`. This small command runs IMY in the layer, in the folder it was
# called from, and hands it Automa's free-models bridge when Automa started it
# (AUTOMA_IMY_BRIDGE_SCRIPT; in the layer the bridge runs on Debian's own Node).
write_imy_command() {
  local target="$PREFIX/bin/imy"
  mkdir -p "$PREFIX/bin"
  {
    printf '#!%s\n' "$PREFIX/bin/bash"
    printf '# Written by Automa (linux-setup.sh install imy): runs IMY in the Debian layer.\n'
    printf 'bridge=""\n'
    printf '[ -z "${AUTOMA_IMY_BRIDGE_SCRIPT:-}" ] || bridge="node $(printf %%q "$AUTOMA_IMY_BRIDGE_SCRIPT")"\n'
    printf 'exec proot-distro login %s --bind %q -- bash -lc %q imy "$PWD" "$bridge" "$@"\n' "$DISTRO" "$(dirname "$PREFIX")" \
      'export PATH="$HOME/.local/bin:/usr/local/bin:$PATH"; [ -z "$2" ] || export IMY_AUTOMA_BRIDGE="$2"; cd "$1" 2>/dev/null || true; shift 2; exec imy "$@"'
  } > "$target.new"
  chmod 755 "$target.new"
  mv -f "$target.new" "$target"
}

install_imy() {
  local package result=0
  package="$(imy_package)"
  if on_phone; then
    ensure_linux
    # Asked of Python itself: with it there, apt is not started (see ensure_linux).
    if ! indeb "python3 -c 'import venv, ensurepip, pip' >/dev/null 2>&1"; then
      say "Installing Python in Debian"
      # The lists of packages may be old when the basics were already there.
      indeb "apt-get install -y --no-install-recommends python3 python3-venv python3-pip >/dev/null 2>&1 || { apt-get update -y && apt-get install -y --no-install-recommends python3 python3-venv python3-pip >/dev/null; }"
    fi
    indeb_files "bash -c $(printf '%q' "$IMY_VENV_STEPS") imy-venv $(printf '%q' "$package")" || result=$?
  else
    if ! command -v python3 >/dev/null 2>&1; then
      warn "IMY needs Python 3.11 or newer. Install Python, then try again."
      exit 1
    fi
    bash -c "$IMY_VENV_STEPS" imy-venv "$package" || result=$?
  fi
  case "$result" in
    0) ;;
    3)
      if on_phone; then
        warn "IMY needs Python 3.11 or newer, and Debian's is older. Update Debian (Terminals > Shell: proot-distro login debian -- apt full-upgrade), then try again."
      else
        warn "IMY needs Python 3.11 or newer; this computer has Python $(python3 -c 'import sys; print("%d.%d" % sys.version_info[:2])')."
      fi
      exit 1
      ;;
    4)
      warn "Python could not make a virtual environment (Debian/Ubuntu: sudo apt install python3-venv)."
      exit 1
      ;;
    *)
      warn "IMY did not install. Check the connection and free space, then try again."
      exit 1
      ;;
  esac
  if on_phone; then
    if ! indeb 'imy --version'; then
      warn "IMY is installed but not answering in Debian yet. Open Terminals > Shell and run: proot-distro login debian -- imy --version"
      exit 1
    fi
    write_imy_command
    # The free models reach IMY through a small Node program Automa ships.
    if ! indeb 'command -v node >/dev/null 2>&1'; then
      warn "IMY is installed, but Debian has no Node.js, which its free models need. Open Terminals > Shell and run: proot-distro login debian -- apt-get install -y nodejs   Or give IMY a key of your own with: imy init"
    fi
  else
    "$HOME/.local/bin/imy" --version
  fi
}

install_tool() {
  local tool="$1"
  case "$tool" in
    claude)
      if on_phone; then
        ensure_linux
        say "Installing Claude Code in Debian"
        # The native installer first; the npm package when it cannot run here.
        # Kept as separate steps: an earlier one-liner let a failed installer
        # pass as success because its PATH fix-up ran as the fallback branch.
        if ! indeb 'curl -fsSL https://claude.ai/install.sh | bash'; then
          warn "The Claude Code installer did not finish; installing the npm package instead."
          indeb 'npm install -g @anthropic-ai/claude-code'
        fi
        indeb 'grep -q ".local/bin" ~/.bashrc 2>/dev/null || echo "export PATH=\"\$HOME/.local/bin:\$PATH\"" >> ~/.bashrc'
        if ! indeb 'command -v claude >/dev/null 2>&1 && claude --version'; then
          warn "Claude Code is installed but not answering in Debian yet. Open Terminals > Shell and run: proot-distro login debian -- claude --version"
          exit 1
        fi
      else
        say "Installing Claude Code"
        if ! curl -fsSL https://claude.ai/install.sh | bash; then
          warn "The Claude Code installer did not finish; installing the npm package instead."
          npm install -g @anthropic-ai/claude-code
        fi
        export PATH="$HOME/.local/bin:$PATH"
        command -v claude >/dev/null 2>&1 || { warn "Claude Code did not end up on PATH. Open a new shell and run: claude --version"; exit 1; }
      fi
      ;;
    codex)
      if on_phone; then ensure_linux; fi
      say "Installing Codex"
      install_node_tool "@openai/codex" linux
      ;;
    gemini)
      say "Installing Gemini CLI"
      install_node_tool "@google/gemini-cli" termux
      ;;
    opencode)
      say "Installing OpenCode"
      install_node_tool "opencode-ai" termux
      ;;
    kimi)
      say "Installing Kimi CLI"
      install_node_tool "@moonshot/kimi-cli" termux
      ;;
    imy)
      install_imy
      ;;
    shell)
      say "The shell needs no install."
      ;;
    *)
      warn "Unknown tool: $tool"
      exit 2
      ;;
  esac
  say "Done. Open $tool from the Terminals screen."
}

# One setup or install at a time on this device: a second one, seeing the
# first one's Debian half unpacked, deleted it to start over. The lock is a
# link whose target is the holder's process id (made in one step, so two
# can't both take it); a holder that is gone leaves a stale lock, taken over.
LOCK="${TMPDIR:-/tmp}/automa-linux-setup.lock"
take_lock() {
  local holder tries=0
  # A TMPDIR that does not exist yet (a fresh computer, a cleaned folder)
  # made every try fail, as if the lock were held.
  mkdir -p "${LOCK%/*}" 2>/dev/null || true
  while ! ln -s "$$" "$LOCK" 2>/dev/null; do
    holder="$(readlink "$LOCK" 2>/dev/null || true)"
    if [ -n "$holder" ] && kill -0 "$holder" 2>/dev/null; then
      warn "Another Linux setup or install is running on this device (process $holder). Wait for it to finish, then try again."
      exit 3
    fi
    tries=$((tries + 1))
    if [ "$tries" -gt 5 ]; then
      warn "Could not take the setup lock ($LOCK). Remove it if no setup is running, then try again."
      exit 3
    fi
    # Gone: take it over, unless someone else did meanwhile.
    [ "$(readlink "$LOCK" 2>/dev/null || true)" = "$holder" ] && rm -f "$LOCK"
  done
  trap 'rm -f "$LOCK"' EXIT
}

action="${1:-}"
case "$action" in
  setup|install) take_lock ;;
esac
case "$action" in
  setup) ensure_linux ;;
  install) install_tool "${2:?usage: linux-setup.sh install <tool>}" ;;
  *) warn "usage: linux-setup.sh setup | install <tool>"; exit 2 ;;
esac
