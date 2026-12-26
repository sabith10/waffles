# Waffles.app

The Mac app: what `install.sh` puts on a Mac. It is the thing that runs all
the time, so it is the thing macOS names: in Login Items, in the privacy
settings, in the Dock when its window is open.

```
Waffles.app/Contents/
  MacOS/WafflesApp           the app (Swift, AppKit + WebKit; universal)
  MacOS/waffles              the node (the Bun binary for that chip)
  Resources/ui/sidebar.html  the page the window shows
  Resources/AppIcon.icns
```

## What it does

- **Runs the node.** It starts `waffles daemon` as its child, restarts it if it
  stops (2 s, doubling to 30 s), and stops it when the app quits. If a node
  for the same `WAFFLES_HOME` is already running that it didn't start, it leaves
  it alone and says so in the menu.
- **A window with every chat.** The node's own page (`http://127.0.0.1:<port>/`,
  the same sidebar Claude shows, in its full layout: chat list beside the open
  chat) in a web view under a transparent title bar. Links to anywhere else
  open in the browser. Closing the window leaves the app in the menu bar.
  The gear beside New chat has the menu's settings and Check for updates, and a
  bar over the chat list offers **Restart to update** when an update is ready
  (`ui/src/desktop.js`; the app answers it in `main.swift`, `fromPage`).
- **A menu-bar item.** Who is signed in, connected or not, what WhatsApp is
  doing; Open Waffles, Pause / Resume, Start at Login, updates, Quit.
- **The one reader of WhatsApp.** Only its node reads WhatsApp's files; every
  other `waffles` asks it. Full Disk Access is asked for once, with the reason, before
  anything is read. See below.
- **Updates itself.** See below.

It starts at login through a launchd agent that `waffles service install` writes
(`node/src/service.ts`): the agent runs `Contents/MacOS/<app> --background`
under the label `dev.luqmaan.waffles`.
One app runs per `WAFFLES_HOME`; opening it again shows the first one's window.

## Build

Needs Apple's Command Line Tools (`swiftc`, `codesign`, `iconutil`) and Bun.
No Xcode.

```sh
sh node/mac-app/build.sh
```

gives, in `node/dist/`:

```
mac-app/arm64/Waffles.app      mac-app/x64/Waffles.app
Waffles-darwin-arm64.zip       Waffles-darwin-x64.zip      (about 23 and 26 MB)
Waffles-mac.zip                both chips: the website's download
waffles-macos.json             version, build number, sizes and SHA-256s
```

It always recompiles the node first, so a bundle never carries a `waffles` older
than the source. The build number is the time (`YYYYMMDDHHMM`), or `WAFFLES_BUILD`.

**Publish** by copying the two zips and `waffles-macos.json` to the server's
`$WAFFLES_DATA/dl/`. The installer and the app's updater both read
`/dl/waffles-macos.json`. Copy the zips first and the JSON last.

## Signing

macOS remembers a permission against the app's signature, not its name or
path. An ad-hoc signature is the hash of that one build, so every update would
be a stranger and lose Full Disk Access. A certificate gives every build one
identity. It does not have to be one Apple issued, or one anybody trusts: it
only has to stay the same. `signing.sh` decides:

| `WAFFLES_SIGN_ID` | Signed with | Designated requirement |
|---|---|---|
| unset (default) | a self-signed certificate "Waffles", made on first build and kept with its key in `~/.config/waffles-signing` (`WAFFLES_SIGN_DIR`) | `identifier "dev.luqmaan.waffles" and certificate leaf = H"…"`: the same for every build |
| `-` | ad-hoc | `cdhash H"…"`: new every build; permissions reset. For throwaway builds only |
| `Developer ID Application: … (TEAMID)` | a real Developer ID, hardened runtime; add `WAFFLES_NOTARY_PROFILE` to notarize and staple | Apple's, tied to the team |

**Back up `~/.config/waffles-signing`.** Lose it and the next build has a new
identity: every user's Full Disk Access switch stops matching (they must
remove Waffles from the list and add it again), and installed apps refuse the
update (they only take one signed by the same certificate) until the install
line is run again.

What the self-signed identity does and does not do:

- It keeps privacy permissions across updates. Checked in `tccd`'s log on
  macOS 26.6: the stored requirement names the certificate, and a different
  build signed with it matches.
- It runs on other people's Macs without the certificate being installed or
  trusted there: the signature is valid and satisfies its own requirement with
  the certificate in no keychain.
- It does **not** satisfy Gatekeeper. That only matters for a copy with the
  quarantine flag, which a browser download gets and a `curl` download does
  not. The installer uses `curl`, so nothing is asked. A zip downloaded in a
  browser and double-clicked would be refused ("unidentified developer"). A
  Developer ID with notarization is the fix for that, not a requirement for
  the install line.
- Login Items shows the app's name and icon because the agent names the app
  (`AssociatedBundleIdentifiers`). Without a team identifier macOS may still
  label it as from an unidentified developer.

**Since the rename** the app is `dev.luqmaan.waffles`, signed with its own
certificate. Apps signed before can't take it as an update; people reinstall,
and it is published under its own manifest, `waffles-macos.json`, while
`waffles-mac.json` stays frozen for the old apps.

**The Developer ID.** Every published copy after build 202612242157 is signed with our Developer ID and notarized
(`WAFFLES_SIGN_ID`, `WAFFLES_NOTARY_PROFILE`), the per-chip zips and the website's download alike; the self-signed
certificate is for local builds. How installed apps follow:

- Self-signed 0.2.2 to 0.2.5 name the Developer ID as their next signer (`WAFFLES_NEXT_SIGNER`, Info.plist
  `WafflesNextSigner`) and take the update. To macOS it is a new app: Full Disk Access goes off, and Accessibility
  still shows on but does nothing, even switched off and on. The app removes that entry on its first start under a new
  signer (`StaleAccessibility`) and, if the overlay was on, asks for it again.
- The website's copies since 0.2.2 have the Developer ID already: nothing changes for them.
- Older apps know no next signer, so the server offers them 0.2.5 first. A minute later that one updates itself.

To change signer again, publish at least one build signed the old way that names the next one: its designated
requirement, as `codesign -d -r-` prints it. build.sh refuses one that doesn't parse.

## Permissions

WhatsApp for Mac keeps its messages in a group container
(`~/Library/Group Containers/group.net.whatsapp.WhatsApp.shared`).

| macOS | What reading it takes |
|---|---|
| 12, 13, 14 | Nothing. (Group containers are protected from macOS 15; 14 protects only `~/Library/Containers`.) |
| 15 to 26 | macOS asks *"Waffles" would like to access data from other apps* (Don't Allow / Allow), showing our `NSAppDataUsageDescription`. The answer lasts only for that run of the program that asked (macOS 15 release notes: "that consent applies only for the duration of that app instance"), so it is asked again at every login and update. **Full Disk Access** is the lasting answer. |
| 27 and later | Nothing is asked: reading another team's container is denied until the person allows it, once, under Privacy & Security › **Files & Folders** (macOS 27 release notes). Full Disk Access also works, but 27.3 turned it into a long warning walk, and apps can no longer open the privacy database. |

Checked on macOS 26.6 in `tccd`'s log: the request is made in the name of the
*responsible* program. For the app and its child node that is
the app's bundle id; for a `waffles` started by Claude Desktop (which disclaims
responsibility for what it starts) it is that `waffles`; for a `waffles` started by a
terminal it is the terminal. Every new responsible program is a new question.
Not yet checked live: that switching Full Disk Access on silences it for the
app's child (Apple and Apple's forum staff say children inherit), and whether
a node restarted inside one run of the app is asked again.

### One reader

Only the node this app runs reads WhatsApp's files (`node/src/mac.ts`; the
app marks it with `WAFFLES_APP`). Every other `waffles` on the Mac (Claude Code's and
Claude Desktop's `waffles mcp`, the CLI, a bare `waffles daemon`) talks to that node
over the local API, starts the app if it isn't running (`launchctl kickstart`
of its login agent, else `open -g -j -a Waffles --args --background`), and
never runs a node of its own while the app is installed. A node that isn't
the app's (Claude Desktop's extension on a Mac without the app) runs Waffles's
own chats and reports WhatsApp as `wa_needs_app`, reading nothing.

### Asking once

- On 15–26, until the person has chosen, the app starts its node with
  `WAFFLES_WA_HOLD=1`: the node reads nothing from WhatsApp and reports
  `wa_needs_access`. Once they are signed in (the moment WhatsApp could start
  coming in) the app opens its walk-through with **Open Privacy Settings** or
  **Not Now** (stays in the menu). With Full Disk Access already on, or on
  macOS 12–14 and 27+, there is no hold.
- The app's icon in that window can be dragged into the Full Disk Access list
  (15–26; 27.3 removed drag-and-drop there). Usually it is already listed,
  switched off: looking for Full Disk Access opens the privacy database, and
  that attempt is what lists an app.
- It looks for Full Disk Access in a way that cannot prompt (opening the
  privacy database, which only Full Disk Access allows), from a fresh child
  process, every few seconds while the window is open and whenever the person
  comes back to Waffles. When the switch goes on it restarts the node; if the
  node is still refused, it starts the whole app again (once), so macOS judges
  a fresh process. If System Settings quits Waffles to apply the switch, Waffles
  starts again by itself.
- On 27+, where the database is closed to apps, the node's status says whether
  it can read; coming back to Waffles from System Settings restarts the node
  (no question is asked there).
- It opens the walk-through by itself only then, when macOS refused the read
  (once per run), and once ever when it reads but macOS will keep asking
  (unless an earlier version saved a per-launch preference). Otherwise it is a menu item.

`<app> --probe` prints `{"fullDiskAccess":…}` for whoever is responsible for
the process (run from a terminal, that is the terminal).

## Updates

Every six hours (and a minute after launch) the app fetches
`<server>/dl/waffles-macos.json`. If its `build` is higher than the app's, it
downloads the zip for this chip to a temporary folder and checks, before
touching anything: size and SHA-256 from the manifest; that it has the
running app's bundle id (or the next one it names, `WafflesNextBundleId`),
sealed and intact; and that it satisfies the running app's own designated
requirement (or, for the next identity, only `WafflesNextSigner`), so a server that has been taken over cannot
hand out someone else's app (with an ad-hoc build there is no signer to match,
and only the first two are checked). Then it renames the old bundle aside,
renames the new one into place, and starts again: under launchd by exiting
with a failure status (the agent restarts it), otherwise, and always into a
new identity (the agent still names the old executable), with `open`.

With **Update Automatically** on (the default) that happens while the window
is closed; otherwise the menu and the window say **Restart to Update**. If the app's folder
can't be written the menu says to run the install line again, which always
works. `kill -USR1 <pid>` makes it look and install now.

## Flags

```
<app>                open the window
<app> --background    menu bar only (how login starts it)
<app> --probe         does Waffles have Full Disk Access? (never prompts)
<app> --version
<app> --check-update <Waffles.app>          would the updater accept this bundle?
<app> --snapshot <url> <png> [w h]          picture of the window showing a page
<app> --snapshot-guide choose|blocked|every <png>  picture of the Full Disk Access walk-through
<app> --render-guide choose|blocked|every <png>    the same, drawn off screen (no window shown, no screen capture)
```

(`<app>` is `Contents/MacOS/<CFBundleExecutable>`.) `WAFFLES_HOME`,
`WAFFLES_PORT` and `WAFFLES_SERVER` mean what they mean to `waffles`.
