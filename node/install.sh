#!/bin/sh
# Waffles: install it on this Mac or Linux machine.
#   curl -fsSL https://waffles.to/install.sh | sh
#   curl -fsSL https://waffles.to/install.sh | sh -s -- --dry-run
#
# On a Mac it installs Waffles.app (in /Applications, or ~/Applications if
# that can't be written), puts a `waffles` command in ~/.waffles/bin, signs you
# in, then starts the app, now and at every login. The app runs in the menu
# bar, keeps your chats ready for your AI, and has a window with all of them.
# It reads WhatsApp from the WhatsApp app on this Mac. It never sends there
# and never links a device. Running this again updates it in place.
#
# On Linux it puts `waffles` in ~/.waffles/bin and starts it as a systemd user unit.
# On a Linux desktop it also adds the Waffles window and tray app, a launcher in
# the app list, and starts the tray app at login.
#
#   --dry-run      say what it would do, change nothing      (WAFFLES_DRY_RUN=1)
#   --no-service   don't start it now or at login             (WAFFLES_NO_SERVICE=1)
#   --no-login     don't sign in now                          (WAFFLES_NO_LOGIN=1)
#   --no-claude    Mac: don't add Waffles to Claude Code      (WAFFLES_NO_CLAUDE=1)
#   --no-open      don't open the window at the end           (WAFFLES_NO_OPEN=1)
#   --from-source  Linux: run from source with Bun            (WAFFLES_FROM_SOURCE=1)
#   --uninstall    stop it and remove the program; keeps your keys and messages
#
# WAFFLES_SERVER (default https://waffles.to), WAFFLES_HOME (default ~/.waffles),
# WAFFLES_APP_DIR (Mac: the folder Waffles.app goes in), WAFFLES_REF (the git ref
# --from-source fetches, default main), WAFFLES_DL (where downloads come from,
# default $WAFFLES_SERVER/dl: to try a build before it is published).
set -eu

BASE="${WAFFLES_SERVER:-https://waffles.to}"
DL="${WAFFLES_DL:-$BASE/dl}"
DIR="${WAFFLES_HOME:-$HOME/.waffles}"
DIR="${DIR%/}"
BIN="$DIR/bin"
REPO="https://codeload.github.com/luqs1/waffles/tar.gz"
REF="${WAFFLES_REF:-main}"
DRY="${WAFFLES_DRY_RUN:-}"
NO_SERVICE="${WAFFLES_NO_SERVICE:-}"
NO_LOGIN="${WAFFLES_NO_LOGIN:-}"
NO_CLAUDE="${WAFFLES_NO_CLAUDE:-}"
NO_OPEN="${WAFFLES_NO_OPEN:-}"
FROM_SOURCE="${WAFFLES_FROM_SOURCE:-}"
UNINSTALL=""

for a in "$@"; do
  case "$a" in
    --dry-run) DRY=1 ;;
    --no-service) NO_SERVICE=1 ;;
    --no-login) NO_LOGIN=1 ;;
    --no-claude) NO_CLAUDE=1 ;;
    --no-open) NO_OPEN=1 ;;
    --from-source) FROM_SOURCE=1 ;;
    --uninstall) UNINSTALL=1 ;;
    -h | --help) sed -n '2,29p' "$0" 2>/dev/null || true; exit 0 ;;
    *) printf 'Unknown option: %s\n' "$a"; exit 1 ;;
  esac
done

say() { printf '%s\n' "$*"; }
# Run a command, or in a dry run just show it.
run() {
  if [ -n "$DRY" ]; then say "  would run: $*"; else "$@"; fi
}

OS="$(uname -s)"
case "$OS" in
  Darwin | Linux) ;;
  *) say "Sorry, Waffles runs on a Mac or Linux for now (this is $OS)."; exit 1 ;;
esac

# ── Mac: where things are, and small helpers ─────────────────────────────

# Where Waffles.app is, or should go: where it already is; else /Applications
# if this account may write there; else ~/Applications.
mac_app_dir() {
  if [ -n "${WAFFLES_APP_DIR:-}" ]; then printf '%s' "$WAFFLES_APP_DIR"
  elif [ -d /Applications/Waffles.app ] && [ -w /Applications ]; then printf /Applications
  elif [ -d "$HOME/Applications/Waffles.app" ]; then printf '%s' "$HOME/Applications"
  elif [ -w /Applications ]; then printf /Applications
  else printf '%s' "$HOME/Applications"
  fi
}

# Stop Waffles, however it was started: the launchd agent (this install's or
# an older one's; `waffles service install` writes it again), an app opened by
# hand, a node left running on its own. Only ever touches the agent, the app
# copy at $1 and the node of this $DIR.
mac_stop() {
  app="$1"
  # The launchd agent's name: dev.luqmaan.waffles for ~/.waffles; any other
  # WAFFLES_HOME has its own (as `waffles service` names it), so stopping a second
  # node never stops the first.
  label=dev.luqmaan.waffles
  [ -z "${WAFFLES_HOME:-}" ] || label="$label.$(printf '%s' "$DIR" | shasum -a 256 | cut -c1-12)"
  plist="$HOME/Library/LaunchAgents/$label.plist"
  if [ -n "$DRY" ]; then
    say "  would stop Waffles if it is running (launchctl bootout gui/$(id -u)/$label; quit $app)"
    return 0
  fi
  launchctl bootout "gui/$(id -u)/$label" >/dev/null 2>&1 || true
  rm -f "$plist"
  pkill -f "$app/Contents/MacOS/" 2>/dev/null || true
  # The node says who it is in api.json; stop that one if it is still a Waffles node.
  pid="$(sed -n 's/.*"pid":\([0-9][0-9]*\).*/\1/p' "$DIR/api.json" 2>/dev/null || true)"
  n=0
  while [ "$n" -lt 30 ]; do
    alive=""
    pgrep -f "$app/Contents/MacOS/" >/dev/null 2>&1 && alive=1
    if [ -n "$pid" ] && ps -o command= -p "$pid" 2>/dev/null | grep -q 'waffles daemon'; then
      alive=1
      [ "$n" -eq 4 ] && kill "$pid" 2>/dev/null || true
    fi
    [ -z "$alive" ] && break
    n=$((n + 1)); sleep 0.5
  done
}

# Other WhatsApp connections Claude already has on this Mac (names only).
# Looks at Claude Code's and Claude Desktop's settings and at running
# programs; changes nothing.
other_whatsapp() {
  for f in "$HOME/.claude.json" "$HOME/Library/Application Support/Claude/claude_desktop_config.json"; do
    [ -f "$f" ] || continue
    plutil -extract mcpServers xml1 -o - "$f" 2>/dev/null | plutil -p - 2>/dev/null \
      | sed -n 's/^  "\([^"]*\)" => {.*/\1/p' | grep -i 'whatsapp' | grep -vi 'waffles' || true
  done | sort -u
  if pgrep -f 'whatsapp-bridge' >/dev/null 2>&1; then say "whatsapp-bridge (running now)"; fi
}

# ── Uninstall (either OS) ────────────────────────────────────────────────
if [ -n "$UNINSTALL" ]; then
  say "Removing Waffles from this computer..."
  if [ "$OS" = Darwin ]; then
    APP="$(mac_app_dir)/Waffles.app"
    mac_stop "$APP"
    if [ -d "$APP" ]; then run rm -rf "$APP"; fi
    # Claude Code: take back the entry this installer added (only if it is ours).
    if command -v claude >/dev/null 2>&1; then
      if claude mcp get waffles 2>/dev/null | grep -q "$BIN/waffles"; then
        run claude mcp remove -s user waffles >/dev/null 2>&1 || true
        say "Removed Waffles from Claude Code."
      fi
    fi
  else
    [ -x "$BIN/waffles" ] && { run "$BIN/waffles" service uninstall || true; }
    # The window and tray app, its launcher and its login item.
    if [ -z "$DRY" ]; then pkill -f "$BIN/waffles-app" 2>/dev/null || true; fi
    run rm -f "$BIN/waffles-app" "${XDG_DATA_HOME:-$HOME/.local/share}/applications/waffles.desktop" \
      "${XDG_CONFIG_HOME:-$HOME/.config}/autostart/waffles.desktop" \
      "${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/scalable/apps/waffles.svg"
  fi
  run rm -f "$BIN/waffles"
  run rm -rf "$DIR/src"
  say ""
  say "Removed the program. Your keys and messages are still in $DIR."
  say "To delete those too (this can't be undone):  rm -rf \"$DIR\""
  say "To unlink this device from your account: $BASE/account"
  say "The PATH line in your shell profile is harmless; delete the '# Waffles' lines if you like."
  exit 0
fi

# ── Shared helpers ───────────────────────────────────────────────────────

# Put waffles on PATH for new terminals, in each profile given that exists
# (the first one is created if it's missing).
add_to_path() {
  # shellcheck disable=SC2016 # $HOME and $PATH expand in the profile, not here.
  LINE='export PATH="$HOME/.waffles/bin:$PATH"'
  [ "$DIR" = "$HOME/.waffles" ] || LINE="export PATH=\"$BIN:\$PATH\""
  first=1
  for rc in "$@"; do
    if [ "$first" = 1 ] || [ -f "$rc" ]; then
      if ! grep -qs '.waffles/bin' "$rc" && ! grep -qsF "$BIN" "$rc"; then
        if [ -n "$DRY" ]; then say "  would add to $rc: $LINE"; else printf '\n# Waffles\n%s\n' "$LINE" >> "$rc"; fi
      fi
    fi
    first=0
  done
}

start_and_sign_in() {
  if [ -z "$NO_SERVICE" ]; then
    if ! run "$BIN/waffles" service install; then
      say ""
      say "Waffles couldn't start itself here. Run it under whatever keeps programs"
      say "running on this machine (tmux, runit, a container's command):"
      say "  $BIN/waffles daemon"
    fi
  fi
  if [ -z "$NO_LOGIN" ]; then
    say ""
    say "Now sign in. Open the link below (a browser opens it if there's one here)."
    run "$BIN/waffles" login
  fi
}

# The window and tray app (what Waffles.app is on a Mac): Python 3 with GTK 3 and
# WebKit2GTK, which desktop Linux ships. Installs only if the server publishes it.
# Without a desktop, or without those libraries, `waffles open` shows the same
# page in the browser.
linux_app() {
  APPS="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
  ICONS="${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/scalable/apps"
  AUTO="${XDG_CONFIG_HOME:-$HOME/.config}/autostart"
  if [ -n "$DRY" ]; then
    say "  would fetch (optional): $DL/waffles-app.py -> $BIN/waffles-app"
    say "  would write $APPS/waffles.desktop, $AUTO/waffles.desktop and $ICONS/waffles.svg"
    return 0
  fi
  curl -fsSL "$DL/waffles-app.py" -o "$BIN/waffles-app.download" 2>/dev/null || { rm -f "$BIN/waffles-app.download"; return 0; }
  chmod +x "$BIN/waffles-app.download" && mv -f "$BIN/waffles-app.download" "$BIN/waffles-app"
  mkdir -p "$APPS" "$ICONS"
  printf '%s\n' '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="240" height="240" viewBox="0 0 240 240"><rect width="240" height="240" rx="53" fill="#731615"/><defs><g id="ff2" fill="#fff"><g transform="matrix(1 0 -0.14 1 0 0)"><g transform="translate(0.000 0.000) scale(1.000000)"><path d="M0 -102 C0 -132 14 -157 42 -157 C71 -157 68 -122 51 -122 C40 -122 44 -137 38 -137 Q38 -137 38 -102 V-100 H0Z M0 -66 h38 V-9 Q38 28 -7 28 C-30 28 -29 0 -16 0 C-6 0 -8 10 -4 10 Q0 10 0 -10Z"/></g><g transform="translate(70.000 0.000) scale(1.000000)"><path d="M0 -102 C0 -132 14 -157 42 -157 C71 -157 68 -122 51 -122 C40 -122 44 -137 38 -137 Q38 -137 38 -102 V-51 H0Z M0 -17 h38 V-9 Q38 28 -7 28 C-30 28 -29 0 -16 0 C-6 0 -8 10 -4 10 Q0 10 0 -10Z"/></g><g fill="#fff"><path d="M66 -96 H-18 Q-31 -96 -31 -83 V-83 Q-31 -70 -18 -70 H66Z"/><path d="M112 -96 H126 Q139 -96 139 -83 V-83 Q139 -70 126 -70 H112Z"/><path d="M-4 -47 H-18 Q-31 -47 -31 -34 V-34 Q-31 -21 -18 -21 H-4Z"/><path d="M42 -47 H126 Q139 -47 139 -34 V-34 Q139 -21 126 -21 H42Z"/></g></g></g></defs><g transform="translate(59.490 184.000) scale(1.000000)"><use xlink:href="#ff2"/></g></svg>' > "$ICONS/waffles.svg"
  printf '[Desktop Entry]\nType=Application\nName=Waffles\nExec=%s\nIcon=waffles\nTerminal=false\nCategories=Network;Chat;\nStartupWMClass=waffles\n' "$BIN/waffles-app" > "$APPS/waffles.desktop"
  if [ -z "$NO_SERVICE" ]; then
    mkdir -p "$AUTO"
    printf '[Desktop Entry]\nType=Application\nName=Waffles\nExec=%s --background\nIcon=waffles\nX-GNOME-Autostart-enabled=true\nNoDisplay=true\n' "$BIN/waffles-app" > "$AUTO/waffles.desktop"
  fi
  command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$APPS" >/dev/null 2>&1 || true
  if ! python3 -c 'import gi; gi.require_version("Gtk","3.0"); gi.require_version("WebKit2","4.1")' >/dev/null 2>&1; then
    say "The Waffles window needs GTK and WebKit for Python. Until then it opens in your browser."
    say "  Ubuntu/Debian: sudo apt install python3-gi gir1.2-gtk-3.0 gir1.2-webkit2-4.1"
    say "  Fedora:        sudo dnf install python3-gobject gtk3 webkit2gtk4.1"
  fi
  LINUX_APP=1
}

# ── Mac ──────────────────────────────────────────────────────────────────
if [ "$OS" = Darwin ]; then
  case "$(uname -m)" in
    arm64) ARCH=arm64 ;;
    x86_64)
      # An Intel shell on Apple silicon (Rosetta) should still get the native build.
      if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = "1" ]; then ARCH=arm64; else ARCH=x64; fi ;;
    *) say "Sorry, this Mac's chip ($(uname -m)) isn't supported."; exit 1 ;;
  esac
  MACOS="$(sw_vers -productVersion 2>/dev/null || echo 0)"
  if [ "${MACOS%%.*}" -lt 12 ] 2>/dev/null; then
    say "Sorry, Waffles needs macOS 12 or later (this Mac has $MACOS)."
    exit 1
  fi
  APPDIR="$(mac_app_dir)"
  APP="$APPDIR/Waffles.app"
  WAS=""; [ -d "$APP" ] && WAS=1
  OLD_NODE=""; [ -f "$BIN/waffles" ] && [ ! -L "$BIN/waffles" ] && OLD_NODE=1

  if [ -n "$WAS" ]; then say "Updating Waffles in $APPDIR (macOS $MACOS, $ARCH)..."
  else say "Installing Waffles in $APPDIR (macOS $MACOS, $ARCH)..."; fi

  # 1. Download the app to a temporary folder and check it before touching anything.
  if [ -n "$DRY" ]; then
    say "  would fetch: $DL/waffles-macos.json (the version, and each download's SHA-256)"
    say "  would fetch: $DL/Waffles-darwin-$ARCH.zip, check its SHA-256, and unpack it in a temporary folder"
  else
    TMP="$(mktemp -d "${TMPDIR:-/tmp}/waffles-install.XXXXXX")"
    trap 'rm -rf "$TMP"' EXIT
    curl -fsSL "$DL/waffles-macos.json" -o "$TMP/mac.json" \
      || { say "Couldn't download from $BASE. Check your connection and try again."; exit 1; }
    FILE="$(plutil -extract "$ARCH.file" raw -o - "$TMP/mac.json" 2>/dev/null || echo "Waffles-darwin-$ARCH.zip")"
    WANT="$(plutil -extract "$ARCH.sha256" raw -o - "$TMP/mac.json" 2>/dev/null || true)"
    VERSION="$(plutil -extract version raw -o - "$TMP/mac.json" 2>/dev/null || echo '?')"
    case "$FILE" in */* | "") FILE="Waffles-darwin-$ARCH.zip" ;; esac
    say "  downloading Waffles $VERSION"
    curl -fSL --progress-bar "$DL/$FILE" -o "$TMP/app.zip"
    GOT="$(shasum -a 256 "$TMP/app.zip" | cut -d' ' -f1)"
    if [ -z "$WANT" ] || [ "$GOT" != "$WANT" ]; then
      say "The download doesn't match its checksum, so nothing was installed. Try again in a minute."
      exit 1
    fi
    ditto -x -k "$TMP/app.zip" "$TMP/new"
    # The app's executable is whatever its Info.plist names (it changes with the signing identity).
    EXE="$(plutil -extract CFBundleExecutable raw -o - "$TMP/new/Waffles.app/Contents/Info.plist" 2>/dev/null || true)"
    [ -n "$EXE" ] && [ -x "$TMP/new/Waffles.app/Contents/MacOS/$EXE" ] && [ -x "$TMP/new/Waffles.app/Contents/MacOS/waffles" ] || { say "The download is incomplete, so nothing was installed."; exit 1; }
    # Downloaded files can carry a quarantine flag; this one came from us, checksum checked.
    xattr -dr com.apple.quarantine "$TMP/new/Waffles.app" 2>/dev/null || true
  fi

  # 2. Stop the copy that is running (an older install included). Keys,
  #    sign-in and messages live in $DIR and are not touched.
  [ -n "$OLD_NODE" ] && say "  moving your existing install into the app (your sign-in and messages stay as they are)"
  mac_stop "$APP"

  # 3. Put the app in place.
  run mkdir -p "$APPDIR" "$BIN"
  run chmod 700 "$DIR"
  if [ -n "$DRY" ]; then
    say "  would put Waffles.app in $APPDIR"
  else
    rm -rf "$APP.old"
    [ -d "$APP" ] && mv "$APP" "$APP.old"
    if ! mv "$TMP/new/Waffles.app" "$APP"; then
      [ -d "$APP.old" ] && mv "$APP.old" "$APP"
      say "Couldn't write to $APPDIR. Nothing was changed."
      exit 1
    fi
    rm -rf "$APP.old"
    /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$APP" >/dev/null 2>&1 || true
  fi

  # 4. The `waffles` command: a link into the app, so it is always the app's version.
  run rm -f "$BIN/waffles"
  run ln -s "$APP/Contents/MacOS/waffles" "$BIN/waffles"
  # zsh is the Mac default; bash too if used.
  add_to_path "$HOME/.zshrc" "$HOME/.bash_profile"

  # 5. Sign in first, so the first read of your chats has somewhere to go.
  SIGNED_IN=""; grep -qs '"deviceToken"' "$DIR/config.json" && SIGNED_IN=1
  if [ -n "$SIGNED_IN" ]; then
    say "  already signed in on this Mac"
  elif [ -z "$NO_LOGIN" ]; then
    say ""
    say "Now sign in. A browser window opens: sign in, then press \"Link this Mac\"."
    if ! run "$BIN/waffles" login; then
      say ""
      say "Sign-in didn't finish, so Waffles isn't running yet. When you're ready:"
      say "  $BIN/waffles login && $BIN/waffles service install"
      exit 1
    fi
  fi

  # 6. Start the app, now and at every login. It runs the node.
  if [ -z "$NO_SERVICE" ]; then
    if [ -n "$DRY" ]; then
      say "  would run: $BIN/waffles service install   (starts Waffles.app now and at every login)"
    else
      "$BIN/waffles" service install >/dev/null
      # Give it a moment to come up and reach the server, so the status below is the real one.
      n=0
      while [ "$n" -lt 40 ]; do
        "$BIN/waffles" status 2>/dev/null | grep '^Node:' | grep -v 'not running' | grep -qv 'not connected' && break
        n=$((n + 1)); sleep 0.5
      done
    fi
    if [ -z "$NO_OPEN" ]; then
      if [ -n "${WAFFLES_HOME:-}" ]; then run open --env "WAFFLES_HOME=$DIR" "$APP"; else run open "$APP"; fi
    fi
  fi

  # 7. Claude Code, if it is here: add Waffles's tools, by absolute path.
  CLAUDE_LINE="claude mcp add -s user waffles -- $BIN/waffles mcp"
  ADDED=""
  if [ -z "$NO_CLAUDE" ] && command -v claude >/dev/null 2>&1; then
    if [ -n "$DRY" ]; then
      say "  would run (unless Claude Code already has Waffles): $CLAUDE_LINE"
    elif claude mcp get waffles >/dev/null 2>&1; then
      ADDED=had
    elif claude mcp add -s user waffles -- "$BIN/waffles" mcp >/dev/null 2>&1; then
      ADDED=now
    fi
  fi

  say ""
  if [ -n "$DRY" ]; then say "Dry run: nothing was changed."
  elif [ -n "$WAS" ]; then say "Waffles is updated."
  else say "Waffles is installed."; fi
  if [ -z "$DRY" ]; then "$BIN/waffles" status 2>/dev/null | sed 's/^/  /' || true; fi
  say ""
  if [ -n "$DRY" ]; then say "What you would have:"; else say "What you have now:"; fi
  say "  Waffles.app   in $APPDIR. It runs in the menu bar and starts when you log in."
  say "                Open it to see all your chats in one window."
  say "  waffles       the command, at $BIN/waffles (on your PATH in new terminal windows)."
  say ""
  say "What it reads: your WhatsApp chats, from the WhatsApp app on this Mac. They are"
  say "kept on this Mac, in $DIR. It never sends to WhatsApp and never links a device."
  say "Your AI sees a chat when it reads it through Waffles's tools."
  MAJOR="${MACOS%%.*}"
  if [ "$MAJOR" -ge 27 ] 2>/dev/null; then
    say ""
    say "One step is left, and Waffles's window walks you through it: macOS keeps other"
    say "apps' data private until you allow it, once, in System Settings > Privacy &"
    say "Security > Files & Folders > Waffles > WhatsApp. Nothing else asks."
  elif [ "$MAJOR" -ge 15 ] 2>/dev/null; then
    say ""
    say "One step is left, and Waffles's window walks you through it: switch Waffles on in"
    say "System Settings > Privacy & Security > Full Disk Access. Without it, this version"
    say "of macOS asks \"Waffles would like to access data from other apps\" every time"
    say "Waffles starts; with it, never. Waffles reads nothing from WhatsApp until you choose."
  fi
  say ""
  case "$ADDED" in
    now)
      say "Claude Code: added, for every project, with"
      say "  $CLAUDE_LINE"
      say "Start a new Claude Code session and ask \"what's new in my chats?\". (Undo: claude mcp remove -s user waffles)" ;;
    had)
      say "Claude Code already has Waffles (see: claude mcp get waffles). Nothing changed there." ;;
    *)
      say "To use it from Claude Code, run this once:"
      say "  $CLAUDE_LINE"
      say "Claude Desktop local setup: $BASE/add" ;;
  esac
  OTHERS="$(other_whatsapp 2>/dev/null || true)"
  if [ -n "$OTHERS" ]; then
    say ""
    say "Heads up: Claude on this Mac already has another WhatsApp connection:"
    printf '%s\n' "$OTHERS" | sed 's/^/  /'
    say "Waffles doesn't use it or need it. Waffles reads the WhatsApp app's own data on"
    say "this Mac; it doesn't link a device and can't send. With both switched on, Claude"
    say "has two WhatsApp sources and may use either. Keep the other one only if you want"
    say "Claude to send WhatsApp messages through it. Nothing of yours was changed."
  fi
  exit 0
fi

# ── Linux ────────────────────────────────────────────────────────────────
case "$(uname -m)" in
  x86_64 | amd64) ARCH=x64 ;;
  aarch64 | arm64) ARCH=arm64 ;;
  *) say "Sorry, this machine's chip ($(uname -m)) isn't supported. x86_64 and arm64 are."; exit 1 ;;
esac

# The published binaries need glibc. On musl (Alpine) run from source.
if [ -f /etc/alpine-release ] || (ldd --version 2>&1 | grep -qi musl); then
  [ -n "$FROM_SOURCE" ] || say "This system uses musl, so Waffles will run from source with Bun."
  FROM_SOURCE=1
fi

say "Installing Waffles for Linux ($ARCH) in $DIR..."
run mkdir -p "$BIN"
run chmod 700 "$DIR"

# Is there a published binary for this machine? (A one-byte read, so a dry run can ask too.)
has_binary() { curl -fsS -r 0-0 -o /dev/null "$DL/waffles-linux-$ARCH" 2>/dev/null; }

if [ -z "$FROM_SOURCE" ] && has_binary; then
  run curl -fsSL "$DL/waffles-linux-$ARCH" -o "$BIN/waffles.download"
  run chmod +x "$BIN/waffles.download"
  run mv -f "$BIN/waffles.download" "$BIN/waffles"
  # The sidebar `waffles open` shows, if the server publishes it. Optional.
  if [ -n "$DRY" ]; then
    say "  would fetch (optional): $DL/ui/sidebar.html"
  elif curl -fsSL "$DL/ui/sidebar.html" -o "$DIR/ui.download" 2>/dev/null; then
    mkdir -p "$DIR/ui" && mv -f "$DIR/ui.download" "$DIR/ui/sidebar.html"
  else
    rm -f "$DIR/ui.download"
  fi
else
  # No binary for this machine yet: run the same code from source with Bun.
  [ -n "$FROM_SOURCE" ] || say "No published Linux binary for $ARCH on $BASE yet; running from source with Bun instead."
  BUN="$(command -v bun 2>/dev/null || true)"
  [ -n "$BUN" ] || { [ -x "$HOME/.bun/bin/bun" ] && BUN="$HOME/.bun/bin/bun"; } || true
  if [ -z "$BUN" ]; then
    say ""
    say "Running from source needs Bun (https://bun.sh). Install it, then run this again:"
    say "  curl -fsSL https://bun.sh/install | bash"
    exit 1
  fi
  command -v tar >/dev/null 2>&1 || { say "Running from source needs tar."; exit 1; }
  SRC="$DIR/src"
  say "Fetching the source ($REF) into $SRC..."
  if [ -n "$DRY" ]; then
    say "  would run: curl -fsSL $REPO/$REF | tar -xz --strip-components=1 -C $SRC"
  else
    rm -rf "$SRC.new" && mkdir -p "$SRC.new"
    curl -fsSL "$REPO/$REF" | tar -xz --strip-components=1 -C "$SRC.new"
    rm -rf "$SRC" && mv "$SRC.new" "$SRC"
  fi
  run sh -c "cd '$SRC/node' && '$BUN' install --production --frozen-lockfile >/dev/null"
  # The sidebar `waffles open` shows. Optional: the node works without it.
  if [ -n "$DRY" ]; then
    say "  would build the sidebar: cd $SRC/ui && bun install && bun build.ts"
  elif ! (cd "$SRC/ui" && "$BUN" install --frozen-lockfile >/dev/null 2>&1 && "$BUN" build.ts >/dev/null 2>&1); then
    say "(Couldn't build the sidebar; Waffles works without it.)"
  fi
  if [ -n "$DRY" ]; then
    say "  would write $BIN/waffles: exec $BUN $SRC/node/src/cli.ts \"\$@\""
  else
    printf '#!/bin/sh\n# Waffles, from source (install.sh --from-source)\nexec "%s" "%s" "$@"\n' "$BUN" "$SRC/node/src/cli.ts" > "$BIN/waffles.download"
    chmod +x "$BIN/waffles.download"
    mv -f "$BIN/waffles.download" "$BIN/waffles"
  fi
fi

LINUX_APP=""
linux_app
add_to_path "$HOME/.bashrc" "$HOME/.zshrc" "$HOME/.profile"
start_and_sign_in
# With a desktop, open the window now (it also puts Waffles in the tray), as the Mac does.
if [ -n "$LINUX_APP" ] && [ -z "$DRY" ] && [ -z "$NO_OPEN" ] && { [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; }; then
  nohup "$BIN/waffles-app" >/dev/null 2>&1 &
fi

say ""
if [ -n "$NO_SERVICE" ]; then
  say "Installed. Start the node with:  $BIN/waffles daemon"
else
  say "All set. Waffles runs in the background:  waffles status"
fi
say "Use it from your agents:  claude mcp add -s user waffles -- waffles mcp"
say "                          codex mcp add waffles -- waffles mcp"
say "(Open a new terminal first so it can find 'waffles'. fish: fish_add_path $BIN)"
