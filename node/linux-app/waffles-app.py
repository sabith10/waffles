#!/usr/bin/env python3
# Waffles for Linux: the window and the tray icon (what Waffles.app is on a Mac and
# WafflesApp.exe on Windows). The node itself runs as the systemd user unit that
# `waffles service install` writes (waffles.service); this app shows it and drives it.
#
#   waffles-app               open the window (and the tray icon)
#   waffles-app --background  only the tray icon (the login item starts it this way)
#
# Uses what Ubuntu, Fedora and Debian desktops ship: Python 3, GTK 3 and WebKit2GTK 4.1
# (python3-gi, gir1.2-gtk-3.0, gir1.2-webkit2-4.1). Tray: AyatanaAppIndicator3 if it is
# there, else Gtk.StatusIcon (shown by GNOME's AppIndicator extension on Ubuntu, and by
# KDE, Xfce, Cinnamon, MATE). No tray at all: the window and the launcher still work.
# One copy per WAFFLES_HOME: opening it again shows the first one's window.
#
# Updates: the node binary and this app update from the server's waffles-linux.json (the
# SHA-256 of each file), checked a minute after launch and every six hours, like the Mac app.
import gi, hashlib, json, os, platform, signal, socket, subprocess, sys, threading, time, urllib.request

gi.require_version('Gtk', '3.0')
from gi.repository import GLib  # noqa: E402
# Wayland desktops find a window's name and icon by its app ID, which GTK takes from the
# program name: it has to match waffles.desktop, not this script's file name.
GLib.set_prgname('waffles')
from gi.repository import Gtk  # noqa: E402

try:
    gi.require_version('WebKit2', '4.1')
    from gi.repository import WebKit2
except (ValueError, ImportError):
    WebKit2 = None
Indicator = None
try:
    gi.require_version('AyatanaAppIndicator3', '0.1')
    from gi.repository import AyatanaAppIndicator3 as Indicator
except (ValueError, ImportError):
    pass

HOME = os.path.abspath(os.environ.get('WAFFLES_HOME') or os.path.join(os.path.expanduser('~'), '.waffles'))
HOME_ID = hashlib.sha256(HOME.encode()).hexdigest()[:12]
BIN = os.path.join(HOME, 'bin', 'waffles')
APP = os.path.join(HOME, 'bin', 'waffles-app')
UNIT = 'waffles.service' if HOME == os.path.join(os.path.expanduser('~'), '.waffles') else f'waffles-{HOME_ID}.service'
ICON = os.path.join(os.environ.get('XDG_DATA_HOME') or os.path.expanduser('~/.local/share'), 'icons', 'hicolor', 'scalable', 'apps', 'waffles.svg')
AUTOSTART = os.path.join(os.environ.get('XDG_CONFIG_HOME') or os.path.join(os.path.expanduser('~'), '.config'), 'autostart', 'waffles.desktop')
SETTINGS = os.path.join(HOME, 'app-settings.json')
NOTE = os.path.join(HOME, 'update-note.json')
ARCH = {'x86_64': 'x64', 'amd64': 'x64', 'aarch64': 'arm64', 'arm64': 'arm64'}.get(platform.machine().lower(), 'x64')


STARTING = '''<!doctype html><meta charset="utf-8"><body style="margin:0;height:100vh;display:grid;place-items:center;font:16px sans-serif;color:#15151a;background:#fff">
<div style="text-align:center"><h1 style="font:32px Georgia,serif;margin:0 0 10px">Waffles is starting…</h1><p style="margin:0;color:#555">With a lot of messages this can take a few minutes.</p></div>'''


def read(name, default=None):
    try:
        with open(os.path.join(HOME, name)) as f:
            return json.load(f)
    except Exception:
        return default


def token():
    try:
        with open(os.path.join(HOME, 'local-token')) as f:
            return f.read().strip()
    except Exception:
        return ''


def http(method, url, body=None, timeout=4):
    req = urllib.request.Request(url, method=method, data=None if body is None else json.dumps(body).encode(),
                                 headers={'content-type': 'application/json', 'x-waffles-token': token()})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(req, timeout=timeout) as r:
        return json.loads(r.read().decode() or 'null')


def health():
    ports = []
    api = read('api.json', {}) or {}
    if api.get('port'):
        ports.append(int(api['port']))
    default = int(os.environ.get('WAFFLES_PORT', '7790'))
    if default not in ports:
        ports.append(default)
    for p in ports:
        base = f'http://127.0.0.1:{p}'
        try:
            j = http('GET', base + '/health')
            if j and j.get('app') == 'waffles' and j.get('home') == HOME_ID:
                return dict(j, base=base)
        except Exception:
            pass
    return None


def rpc(base, method, params=None):
    try:
        return (http('POST', base + '/rpc', {'method': method, 'params': params or {}}) or {}).get('result')
    except Exception:
        return None


def systemctl(*args):
    return subprocess.run(['systemctl', '--user', *args], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0


def server():
    if os.environ.get('WAFFLES_UPDATE_SERVER'):
        return os.environ['WAFFLES_UPDATE_SERVER'].rstrip('/')
    try:
        with open(os.path.join(HOME, 'server-reach.json')) as f:
            import re
            m = re.search(r'https://[^"]+', f.read())
            if m:
                return m.group(0).rstrip('/')
    except Exception:
        pass
    return 'https://waffles.to'


def auto_update():
    s = read('app-settings.json', {}) or {}
    return s.get('autoUpdate', True) is not False


def fetch(path, timeout):
    # Named: Cloudflare, in front of the server, refuses Python's default user agent.
    req = urllib.request.Request(server() + path, headers={'User-Agent': 'Waffles-Linux'})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


class Updater:
    """The node binary, from /dl/waffles-linux.json: { version, build, notes?, x64: {file, sha256}, arm64: {…} }."""

    def __init__(self, changed):
        self.state, self.version, self.error, self.notes, self.version_ready = 'idle', '', '', [], False
        self.changed = changed

    def check(self, by_hand=False):
        if self.state in ('checking', 'downloading'):
            return
        threading.Thread(target=self._check, args=(by_hand,), daemon=True).start()

    def _set(self, st):
        self.state = st
        GLib.idle_add(self.changed)

    def _check(self, by_hand):
        self._set('checking')
        try:
            m = json.loads(fetch('/dl/waffles-linux.json', 20).decode())
            want = (m.get(ARCH) or {})
            sha, name = (want.get('sha256') or '').lower(), want.get('file')
            self.version, self.notes = m.get('version', ''), [n for n in (m.get('notes') or []) if isinstance(n, str)][:3]
            if len(sha) != 64 or not name:
                raise Exception("the server's update file is incomplete")
            self.version_ready = False
            changed = False
            for path, entry in ((BIN, want), (APP, m.get('app') or {})):
                esha, ename = (entry.get('sha256') or '').lower(), entry.get('file')
                if len(esha) != 64 or not ename:
                    continue
                with open(path, 'rb') as f:
                    if hashlib.sha256(f.read()).hexdigest() == esha:
                        continue
                if not by_hand and not auto_update():
                    self.version_ready = True
                    continue
                self._set('downloading')
                data = fetch('/dl/' + urllib.request.quote(ename), 300)
                if hashlib.sha256(data).hexdigest() != esha:
                    raise Exception("the download didn't match its checksum")
                tmp = path + '.download'
                with open(tmp, 'wb') as f:
                    f.write(data)
                os.chmod(tmp, 0o755)
                os.replace(tmp, path)  # a running program's file can be replaced on Linux
                changed = True
            if not changed:
                return self._set('up-to-date')
            with open(NOTE, 'w') as f:
                json.dump({'version': self.version, 'notes': self.notes, 'pending': True}, f)
            systemctl('restart', UNIT)
            self._set('updated')
            GLib.idle_add(restart_self)
        except urllib.error.HTTPError as e:
            self.error = 'no Linux updates are published yet' if e.code == 404 else str(e)
            self._set('failed')
        except Exception as e:
            self.error = str(e)
            self._set('failed')


class App:
    def __init__(self, background):
        self.last, self.status, self.whatsapp, self.window, self.web = None, None, None, None, None
        # The node's page in the window: the address it was asked from, whether it is there, and since when
        # it has been loading (0: it isn't). `asking`: for a link to it. `retrying`: a next try is planned.
        self.loaded, self.arrived, self.loading, self.asking, self.retrying = None, False, 0, False, False
        self.paused = not systemctl('is-active', '--quiet', UNIT) and os.path.exists(os.path.join(HOME, 'paused'))
        self.updater = Updater(self.rebuild)
        self.menu = Gtk.Menu()
        if Indicator:
            self.tray = Indicator.Indicator.new('waffles', ICON if os.path.exists(ICON) else 'mail-message-new', Indicator.IndicatorCategory.APPLICATION_STATUS)
            self.tray.set_title('Waffles')
            self.tray.set_status(Indicator.IndicatorStatus.ACTIVE)
            self.tray.set_menu(self.menu)
        else:
            self.tray = Gtk.StatusIcon()
            self.tray.set_from_file(ICON) if os.path.exists(ICON) else self.tray.set_from_icon_name('mail-message-new')
            self.tray.set_title('Waffles')
            self.tray.set_tooltip_text('Waffles')
            self.tray.connect('activate', lambda *_: self.open_window())
            self.tray.connect('popup-menu', lambda icon, button, t: (self.rebuild(), self.menu.popup(None, None, Gtk.StatusIcon.position_menu, icon, button, t)))
        self.rebuild()
        GLib.timeout_add_seconds(5, self.refresh)
        GLib.timeout_add_seconds(60, self.first_check)
        threading.Thread(target=self._poll, daemon=True).start()
        if not background:
            self.open_window()
        note = read('update-note.json', {}) or {}
        if note.get('pending'):
            GLib.idle_add(self.rebuild)

    # ── state ──
    def _poll(self):
        h = None if self.paused else health()
        st = rpc(h['base'], 'status') if h else None
        wa = rpc(h['base'], 'bridge', {'op': 'status', 'network': 'whatsapp'}) if h else None
        self.last, self.status, self.whatsapp = h, st, wa
        GLib.idle_add(self.rebuild)
        GLib.idle_add(self.keep_page)

    def refresh(self):
        threading.Thread(target=self._poll, daemon=True).start()
        return True

    def first_check(self):
        self.updater.check()
        GLib.timeout_add_seconds(6 * 3600, lambda: (self.updater.check(), True)[1])
        return False

    def status_line(self):
        if self.paused:
            return 'Paused: nothing is being read'
        h = self.last
        if not h:
            return 'Starting…'
        if not h.get('signedIn'):
            return 'Not signed in yet: open Waffles to sign in'
        a = (self.status or {}).get('agent') or {}
        if a.get('on') and isinstance(a.get('problem'), str):
            return 'Agent: needs Claude Code or Codex signed in'
        return 'Connected' if h.get('connected') else 'Not connected to the server yet'

    def source_lines(self):
        out = []
        bridges = (self.status or {}).get('bridges') or {}
        for key, name in (('slack', 'Slack'), ('teams', 'Teams'), ('discord', 'Discord'), ('email', 'Email')):
            b = bridges.get(key) or {}
            if b.get('status') != 'linked':
                continue
            imp, stalled = b.get('import') or {}, (b.get('stalled') or {}).get('code')
            if imp.get('total') and imp.get('done', 0) < imp['total']:
                out.append(f"{name}: importing {imp['done']} of {imp['total']}")
            elif stalled and stalled.endswith('_app_closed'):
                out.append(f'{name}: open {name} so new messages come in')
            elif stalled or b.get('error'):
                out.append(f"{name}: couldn't be read just now")
        return out

    # ── the menu (the Mac menu's rows) ──
    def rebuild(self):
        for c in self.menu.get_children():
            self.menu.remove(c)

        def add(menu, text, act=None, check=None):
            i = Gtk.CheckMenuItem(label=text) if check is not None else Gtk.MenuItem(label=text)
            if check is not None:
                i.set_active(check)
            i.set_sensitive(act is not None)
            if act:
                i.connect('activate', lambda *_: act())
            menu.append(i)
            return i

        add(self.menu, self.status_line())
        for l in self.source_lines():
            add(self.menu, l)
        self.menu.append(Gtk.SeparatorMenuItem())
        if (read('update-note.json', {}) or {}).get('pending'):
            add(self.menu, 'Updated: see what changed', self.show_note)
        add(self.menu, 'Open Waffles', self.open_window)
        if time.localtime().tm_mon in (12, 1):  # node/src/wrapped.ts, inSeason
            add(self.menu, 'Your year on WhatsApp…', self.show_year)
        a = (self.status or {}).get('agent')
        if a is not None and self.last and self.last.get('signedIn') and not self.paused:
            if a.get('digest'):
                add(self.menu, f"Your agent picked up {a['digest']} thing{'s' if a['digest'] != 1 else ''}…", self.open_window)
            add(self.menu, 'Always-on agent', self.toggle_agent, check=bool(a.get('on')))
        if self.paused:
            add(self.menu, 'Resume', self.resume)
        else:
            add(self.menu, 'Pause', self.pause)
        self.menu.append(Gtk.SeparatorMenuItem())
        settings = Gtk.MenuItem(label='Settings')
        more = Gtk.Menu()
        name = ((self.status or {}).get('user') or {}).get('name')
        if name:
            add(more, f'Signed in as {name}')
        add(more, 'Start at login', self.toggle_login, check=os.path.exists(AUTOSTART))
        add(more, 'Update automatically', self.toggle_auto, check=auto_update())
        more.append(Gtk.SeparatorMenuItem())
        add(more, f"Waffles {((self.last or {}).get('version') or '')}".strip())
        u = self.updater
        if u.state == 'checking':
            add(more, 'Looking for updates…')
        elif u.state == 'downloading':
            add(more, f'Downloading Waffles {u.version}…')
        else:
            if u.version_ready:
                add(more, f'Update available: Waffles {u.version}', lambda: self.updater.check(True))
            elif u.state == 'up-to-date':
                add(more, 'Up to date')
            elif u.state == 'failed':
                add(more, f"Couldn't check for updates: {u.error}")
            add(more, 'Check for updates…', lambda: self.updater.check(True))
        add(more, 'About Waffles', self.about)
        settings.set_submenu(more)
        self.menu.append(settings)
        self.menu.append(Gtk.SeparatorMenuItem())
        add(self.menu, 'Quit Waffles', self.quit)
        self.menu.show_all()
        return False

    # ── actions ──
    def open_window(self):
        if WebKit2 is None:
            # No WebKit2GTK here: the same page in the browser.
            subprocess.Popen([BIN, 'open'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            return
        if self.window is None:
            self.window = Gtk.Window(title='Waffles')
            self.window.set_default_size(1100, 760)
            self.window.set_wmclass('waffles', 'Waffles')
            if os.path.exists(ICON):
                self.window.set_icon_from_file(ICON)
            self.web = WebKit2.WebView()
            self.web.connect('decide-policy', self.policy)
            self.web.connect('create', self.new_window)
            self.web.connect('load-changed', self.load_changed)
            self.web.connect('load-failed', self.load_failed)
            self.web.connect('web-process-terminated', lambda *_: self.lost_page())
            self.window.add(self.web)
            self.window.connect('delete-event', lambda w, e: w.hide() or True)  # closing leaves the tray icon
            self.waiting_page()
        self.window.show_all()
        self.window.present()
        self.keep_page()

    # Get the node's page into the window if it isn't there: when it is opened, and every few seconds
    # while it is open. Never raises the window. A page that is up is left alone, also while the node
    # restarts: it reconnects by itself, and may hold something half typed.
    def keep_page(self):
        if self.web is None or not self.window.get_visible() or self.asking:
            return False
        if self.arrived and (not self.last or self.last['base'] == self.loaded):
            return False
        if self.loading and time.time() - self.loading < 60:
            return False
        self.asking = True
        threading.Thread(target=self._ask_page, daemon=True).start()
        return False

    # Through a one-time link: without one the node only serves a page that says to open Waffles from
    # its app, so that is never shown. Off the window's thread: a busy node takes a while to answer.
    def _ask_page(self):
        base = url = None
        try:
            h = health()
            if h:
                base = h['base']
                url = (http('POST', base + '/open') or {}).get('url')
        except Exception:
            pass
        GLib.idle_add(self._go_page, base, url)

    def _go_page(self, base, url):
        self.asking = False
        if url:
            self.loaded, self.arrived, self.loading = base, False, time.time()
            self.web.load_uri(url)
        elif not self.retrying:
            self.retrying = True

            def again():
                self.retrying = False
                return self.keep_page()
            GLib.timeout_add_seconds(2, again)
        return False

    def waiting_page(self):
        self.web.load_html(STARTING, None)

    def lost_page(self):
        self.arrived, self.loading = False, 0
        self.waiting_page()  # the next look, within seconds, asks again

    def load_changed(self, web, event):
        if event == WebKit2.LoadEvent.FINISHED and self.loading and (web.get_uri() or '').startswith(self.loaded):
            self.arrived, self.loading = True, 0

    def load_failed(self, web, event, uri, error):
        if not self.loading or not uri.startswith(self.loaded):
            return False
        self.lost_page()
        return True  # not WebKit's own error page

    def policy(self, web, decision, kind):
        # Anything that isn't the node's own page opens in the browser.
        if kind in (WebKit2.PolicyDecisionType.NAVIGATION_ACTION, WebKit2.PolicyDecisionType.NEW_WINDOW_ACTION):
            uri = decision.get_navigation_action().get_request().get_uri()
            if not uri.startswith('http://127.0.0.1:') and not uri.startswith('about:') and not uri.startswith('data:'):
                self.open_outside(uri)
                decision.ignore()
                return True
        return False

    def new_window(self, web, action):
        # window.open() (the sign-in button) comes here, not through decide-policy.
        self.open_outside(action.get_request().get_uri())
        return None  # no second Waffles window

    def open_outside(self, uri):
        subprocess.Popen(['xdg-open', uri], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def show_year(self):
        # The year on WhatsApp plays in our own window (ui/src/wrapped.js). The page may
        # still be loading: ask until it is there, for ten seconds.
        self.open_window()
        if self.web is None:
            return  # no WebKit here: the page is in the browser
        left = [40]

        def ask():
            left[0] -= 1
            self.web.run_javascript('window.wafflesWrapped ? (document.querySelector(".wrapped") || window.wafflesWrapped(), document.title = "Waffles year") : 0', None, None)
            return left[0] > 0 and self.web.get_title() != 'Waffles year'
        GLib.timeout_add(250, ask)

    def toggle_agent(self):
        h = self.last
        if h:
            on = bool(((self.status or {}).get('agent') or {}).get('on'))
            rpc(h['base'], 'agent', {'op': 'off' if on else 'on'})
        self.refresh()

    def pause(self):
        self.paused = True
        open(os.path.join(HOME, 'paused'), 'w').close()
        systemctl('stop', UNIT)
        self.last = None
        self.rebuild()

    def resume(self):
        self.paused = False
        try:
            os.remove(os.path.join(HOME, 'paused'))
        except OSError:
            pass
        systemctl('start', UNIT)
        self.refresh()

    def toggle_login(self):
        # The node's unit and this login item go together (the Mac's Start at Login).
        if os.path.exists(AUTOSTART):
            os.remove(AUTOSTART)
            systemctl('disable', UNIT)
        else:
            write_autostart()
            systemctl('enable', UNIT)
        self.rebuild()

    def toggle_auto(self):
        s = read('app-settings.json', {}) or {}
        s['autoUpdate'] = not auto_update()
        with open(SETTINGS, 'w') as f:
            json.dump(s, f)
        self.rebuild()

    def dialog(self, title, text):
        d = Gtk.MessageDialog(transient_for=self.window, message_type=Gtk.MessageType.INFO, buttons=Gtk.ButtonsType.OK, text=title)
        d.format_secondary_text(text)
        d.run()
        d.destroy()

    def show_note(self):
        n = read('update-note.json', {}) or {}
        n['pending'] = False
        with open(NOTE, 'w') as f:
            json.dump(n, f)
        self.dialog('Waffles is updated', '\n'.join('• ' + x for x in n.get('notes') or []) or 'Waffles was updated to the newest version.')
        self.rebuild()

    def about(self):
        n = read('update-note.json', {}) or {}
        notes = n.get('notes') or []
        self.dialog('About Waffles', f"Waffles {((self.last or {}).get('version') or '')}" + ('\n\nWhat changed last:\n' + '\n'.join('• ' + x for x in notes) if notes else ''))

    def quit(self):
        d = Gtk.MessageDialog(transient_for=self.window, message_type=Gtk.MessageType.QUESTION, buttons=Gtk.ButtonsType.NONE, text='Keep Waffles running?')
        d.format_secondary_text("Waffles keeps your chats ready for your AI while it runs in the tray. If you quit, your AI can't see new messages until you open Waffles again.")
        d.add_buttons('Quit', Gtk.ResponseType.OK, 'Keep running', Gtk.ResponseType.CANCEL)
        d.set_default_response(Gtk.ResponseType.CANCEL)
        r = d.run()
        d.destroy()
        if r != Gtk.ResponseType.OK:
            return
        systemctl('stop', UNIT)
        Gtk.main_quit()


def restart_self():
    # The app file was replaced: run the new one (it opens no window), and leave.
    subprocess.Popen([APP, '--background', '--after-update'], start_new_session=True)
    Gtk.main_quit()
    return False


def write_autostart():
    os.makedirs(os.path.dirname(AUTOSTART), exist_ok=True)
    with open(AUTOSTART, 'w') as f:
        f.write(f'[Desktop Entry]\nType=Application\nName=Waffles\nExec={os.path.join(HOME, "bin", "waffles-app")} --background\nIcon=waffles\nX-GNOME-Autostart-enabled=true\nNoDisplay=true\n')


def refresh_icon():
    # Updates replace this launcher without running the installer again.
    from pathlib import Path
    icon = Path(ICON)
    artwork = '''<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="240" height="240" viewBox="0 0 240 240"><rect width="240" height="240" rx="53" fill="#731615"/><defs><g id="ff2" fill="#fff"><g transform="matrix(1 0 -0.14 1 0 0)"><g transform="translate(0.000 0.000) scale(1.000000)"><path d="M0 -102 C0 -132 14 -157 42 -157 C71 -157 68 -122 51 -122 C40 -122 44 -137 38 -137 Q38 -137 38 -102 V-100 H0Z M0 -66 h38 V-9 Q38 28 -7 28 C-30 28 -29 0 -16 0 C-6 0 -8 10 -4 10 Q0 10 0 -10Z"/></g><g transform="translate(70.000 0.000) scale(1.000000)"><path d="M0 -102 C0 -132 14 -157 42 -157 C71 -157 68 -122 51 -122 C40 -122 44 -137 38 -137 Q38 -137 38 -102 V-51 H0Z M0 -17 h38 V-9 Q38 28 -7 28 C-30 28 -29 0 -16 0 C-6 0 -8 10 -4 10 Q0 10 0 -10Z"/></g><g fill="#fff"><path d="M66 -96 H-18 Q-31 -96 -31 -83 V-83 Q-31 -70 -18 -70 H66Z"/><path d="M112 -96 H126 Q139 -96 139 -83 V-83 Q139 -70 126 -70 H112Z"/><path d="M-4 -47 H-18 Q-31 -47 -31 -34 V-34 Q-31 -21 -18 -21 H-4Z"/><path d="M42 -47 H126 Q139 -47 139 -34 V-34 Q139 -21 126 -21 H42Z"/></g></g></g></defs><g transform="translate(59.490 184.000) scale(1.000000)"><use xlink:href="#ff2"/></g></svg>'''
    try:
        if icon.is_file() and icon.read_bytes().strip() == artwork.encode():
            return
        icon.parent.mkdir(parents=True, exist_ok=True)
        from tempfile import NamedTemporaryFile
        with NamedTemporaryFile(dir=icon.parent, delete=False) as tmp:
            tmp.write(artwork.encode())
        os.replace(tmp.name, icon)
    except OSError:
        pass  # A read-only icon directory shouldn't prevent launch.


def refresh_name():
    # The same for the app menu and autostart entries, which called the app "Waffles (alpha)" up to 0.2.4.
    menu = os.path.join(os.environ.get('XDG_DATA_HOME') or os.path.expanduser('~/.local/share'), 'applications', 'waffles.desktop')
    for path in (menu, AUTOSTART):
        try:
            with open(path) as f:
                old = f.read()
            new = old.replace('Name=Waffles (alpha)\n', 'Name=Waffles\n')
            if new != old:
                with open(path, 'w') as f:
                    f.write(new)
        except OSError:
            pass


def main():
    background = '--background' in sys.argv
    # One copy per home: a second one asks the first to show its window, then leaves.
    sock_path = f'\0waffles-app-{HOME_ID}'
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    # Just updated: the old copy is still leaving, so wait for it a little.
    for _ in range(40 if '--after-update' in sys.argv else 1):
        try:
            s.bind(sock_path)
            break
        except OSError:
            time.sleep(0.25)
    else:
        try:
            c = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            c.connect(sock_path)
            c.sendall(b'show')
        except OSError:
            pass
        return
    s.listen(4)
    refresh_icon()
    refresh_name()
    app = App(background)

    def serve():
        while True:
            conn, _ = s.accept()
            conn.close()
            GLib.idle_add(app.open_window)
    threading.Thread(target=serve, daemon=True).start()
    signal.signal(signal.SIGINT, signal.SIG_DFL)
    Gtk.main()


if __name__ == '__main__':
    main()
