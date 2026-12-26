# Waffles on Windows

Status, 2026-12-17. Everything below was checked in a throwaway Windows 11 VM (Enterprise Evaluation 24H2, build 26100, Defender on, no Microsoft account):

- The node runs, and starts at login with no console window.
- The tray app runs the node and shows the sidebar in a window.
- The installer installs, updates and uninstalls, and adds Waffles to Claude Code.
- WhatsApp comes in with its message text once it is connected. WhatsApp for Windows encrypts the text on disk, so connecting restarts WhatsApp once to read the key from the person's own app (below). Nothing is read before that.

## Pieces

- **The node.** `bun build --target=bun-windows-x64`. Run `sh node/build.sh windows` to get `dist/waffles-windows-x64.exe`. If the .NET SDK is installed, the same command also builds the tray app (`dist/waffles-windows-app.zip`) and writes `dist/waffles-windows.json` (version, plus a SHA-256 for each file).
- **The tray app** (`node/win-app`, about 300 lines of C#). It is `WafflesApp.exe`, built for .NET Framework 4.8 (part of every Windows 10 and 11) with WinForms and WebView2 (the runtime ships with Windows 11). Nothing extra has to be installed. Any OS with the .NET SDK can build it (`EnableWindowsTargeting`).
  - It runs `waffles.exe daemon` as its child, with the window hidden and output appended to `daemon.log`. If the node stops, it restarts it after 2 s, doubling up to 30 s.
  - It passes the node the settings saved in `service.json`.
  - It has a tray icon whose menu shows sign-in, connection and WhatsApp status, plus Open, Start at login and Quit.
  - Its window shows the node's own page in WebView2. Links to other sites open in the browser. The page's gear has the app's settings.
  - The first run's setup is shown in the same window: Welcome before sign-in, then Connect your apps and Connect your AI. It is one page (`ui/src/setup.js`) built into `WafflesApp.exe`; it has no token and asks the app for each thing (`Onboarding.cs`). Adding Waffles to an AI app is `node/src/ai-apps.ts`.
  - Without the WebView2 runtime, Waffles opens in the browser and offers Microsoft's download. Usage sharing then stays off, because nobody was asked.
  - One copy runs per `WAFFLES_HOME`. Opening it again shows the window of the copy already running.
  - It writes its pid to `app.json`, so `waffles service stop` and `waffles service uninstall` can find it.
  - Windows 11 puts new tray icons behind the ^ overflow arrow until the user pins them.
- **Start at login** (`waffles service install|uninstall|restart|stop`). This is a value under `HKCU\…\CurrentVersion\Run`, which needs no administrator. It appears in Task Manager › Startup apps.
  - With the tray app beside `waffles.exe`, the value is `WafflesApp.exe --background`.
  - Without it, the value is `wafflesd.exe supervise --home <home>`.
    - `wafflesd.exe` is `waffles.exe` with the PE Subsystem field set to GUI, which is the only thing `--windows-hide-console` changes. `waffles service install` makes it on the user's machine, so only one file is downloaded.
    - `node/src/supervise.ts` restarts the node when it stops (at most once every 10 s) and writes `daemon.log`, rotated at 10 MB.
  - `WAFFLES_SERVICE_QUIET=1` only writes or removes the value. The app's "Start at login" switch uses this.
- **Stopping and replacing.** Stopping means ending the app or supervisor first, then the node. A program that is running can't be overwritten, but it can be renamed, so updates move the old copy aside as `*.old`. This matters because Claude Code's `waffles mcp` may be running.
- **Installer** (`node/install.ps1`, served at `/install.ps1`).
  - Run it with `irm …/install.ps1 | iex`. Options can also be passed as switches when it is run as a script block.
  - The sequence:
    1. Check the SHA-256.
    2. Stop the running copy.
    3. Put `waffles.exe` and the app into `%USERPROFILE%\.waffles\bin`, and write the build number to `installed.json`. The app's updater only checks by itself when that file is there. Copies installed before 24 December 2026 don't have it: **Check for updates…** once, or the install command again, fixes that.
    4. Add that folder to the user's PATH.
    5. Add the Start menu entry and the one in Settings › Apps, as `Waffles-setup.exe` does. Until the app's updater brings that setup along, uninstalling from Settings runs `bin\uninstall.ps1`, this script's own `-Uninstall`.
    6. Start, in the tray.
    7. Run `claude mcp add -s user waffles <path>\waffles.exe mcp`.
    8. Open the app's window, where the person signs in. Without the app, with `-NoService`, or over SSH, sign-in happens in the terminal before step 6 instead.
  - It has `-DryRun` and `-Uninstall`; uninstalling keeps keys and messages.
  - It works in Windows PowerShell 5.1 and in PowerShell 7.
- **Privacy of files.** Windows has no mode bits. `%USERPROFILE%\.waffles` inherits the profile's access list (the user, SYSTEM, Administrators).

## Checked in the Windows 11 VM

| Check | Result |
|---|---|
| `install.ps1` for real (local download server, no sign-in) | installs; update stops the running app and node and replaces them; uninstall removes the Run value, processes, files, the PATH entry and the Claude Code entry, and keeps the data |
| Logon (reboot, auto-logon), filmed from the VM's display at ~0.6 s intervals | no console window, with the tray app or with `wafflesd.exe`; the node runs in the desktop session with the saved settings |
| Run value / Startup apps | `Win32_StartupCommand` lists "Waffles"; the app's quiet switch removes and restores it without stopping anything |
| The tray app's window | shows the sidebar (WebView2 Runtime 159) |
| Defender (real-time on; a custom scan of the install folder) | no detections for the unsigned `waffles.exe` or `WafflesApp.exe` |
| SmartScreen | files that `install.ps1` downloads carry no Mark of the Web, so no prompt. The same `WafflesApp.exe` downloaded by a browser (Zone.Identifier set) and double-clicked gives "Windows protected your PC" → More info → Run anyway, until it is signed |
| Claude Code (native installer, no sign-in), then the installer again | "Claude Code: added"; `claude mcp list` → `Waffles … √ Connected` |
| Node test suite on Windows | all files pass. Two exceptions: `chromium-idb` (its fixture archive carries macOS `._` entries; reported to the lib's owner), and `whatsapp-local`, which passes when run directly but crawls when its large stderr goes through a PowerShell 5.1 pipe (harness only). The `waffles service` round trip through the registry passes (`WAFFLES_TEST_WINDOWS_SERVICE=1`) |
| Reading a WebView2 IndexedDB while WebView2 writes to it (the tray app's own WebView2, on a page writing 500 rows/s) | 14 reads in 40 s from another process: 0 errors, 0 damage, each read saw new rows, the app was unaffected while LevelDB compacted. `stat` sees the log grow live, so the reader's change detection works |

## WhatsApp

WhatsApp for Windows has been WhatsApp Web inside Edge WebView2 since 9 December 2025. The data is in `%LOCALAPPDATA%\Packages\5319275A.WhatsAppDesktop_<id>\LocalCache\EBWebView\Default\IndexedDB\https_web.whatsapp.com_0.indexeddb.leveldb`. The owner's install (2.2645.101.0, checked through the read-only mount, structure and counts only) holds 477 MB:

- `model-storage.message`: 54,267 records. In plain fields, each has the key `<fromMe>_<chat jid>_<stanza id>[_<participant>]`, `type`, `t`, `author`, `ack`, quoted id, mentions and media flags.
- The words and captions are only in `msgRowOpaqueData` = `{_data, iv, _keyId, _scheme}`. None of the 54,267 has a plain body.
- `chat` (unreadCount, archive, group name), `contact` (39,280 records: saved name, push name, phone number for @lid ids) and `group-metadata` (subject).
- `LocalState\sessions\…\*.db` (genericStorage, contacts, …) are SQLite files encrypted whole, with DPAPI-NG and device-bound keys.

`node/src/bridges/whatsapp-windows.ts` reads those plain fields behind the `Bridge` contract. It uses the shared Chromium reader (`node/src/lib`, owned by `slack`).

- It reads file by file, with a cursor on LevelDB's sequence number, and keeps no store in memory.
- The first import covers a year by default.
- After that it handles new arrivals, messages deleted for everyone (`revoked`) or for me (the record goes), and WhatsApp's own unread and archive state.
- Each message's text is what was typed, decrypted with the key taken at connect (below). A message with nothing typed shows its kind: `[Photo]`, `[Voice message]`, …
- A photo is read when someone looks at it, and no copy is kept (`photo`). WhatsApp keeps the pictures it has shown lately, decrypted, in `Service Worker/CacheStorage` beside `IndexedDB`, under each picture's `filehash` (`node/src/lib/wa-media.ts`). When it has dropped one, there is the small preview inside the message, or nothing. On a real ZapZap store (24 December 2026, counts only) 3,617 photos gave 190 whole pictures, nearly all from the last 30 days, 2,138 previews and 1,289 with neither; about 50 ms each. Not tried on Windows yet.

Run on the owner's real store (bench `test/bench/wa-win-real.ts`, counts only):

- 50,671 messages from 553 chats (including the 13 whose values Chromium kept in blob files); 382 of 426 DMs and all 127 groups have names; 42,892 of 42,981 senders are named; the owner's number is read correctly.
- Import: 17–32 s. Heap after the import: 48 MB (process RSS 300 MB to 1 GB, depending on how much the allocator keeps after the import). Noticing one new record: 1 ms.
- On fixtures it passes on macOS and on Windows 11.

These figures are from before the key was read (structure and counts only). The live app, signed in, was checked later: see the next section.

### Message text: connecting takes the key

Released in 0.2.3 (24 December 2026). There is no activity-only mode any more: the bridge is not connected until it has the key. The same code reads ZapZap on Linux, which keeps WhatsApp Web's store the same way.

- **What connecting does.** WhatsApp's page derives the AES-CBC key for `msgRowOpaqueData` with Web Crypto every time it starts. Connecting (the Connect button, or `waffles whatsapp link`) restarts the app once with a debugging port on this computer, adds one script to the page that wraps `SubtleCrypto.deriveKey`, and reads the derived key (`node/src/lib/wa-capture.ts`, `node/src/bridges/whatsapp-unlock.ts`). It then restarts the app without the port. WhatsApp is closed with its own Exit (Waffles opens the menu of its icon by the clock and presses the last item), never by force: signed in, it only hides when its window is closed, and it ignores Windows' shutdown request; its connection keys are in local storage, which Chromium writes to disk late, and someone was signed out after a forced restart on 24 December 2026. The debugging port is set only once WhatsApp has closed, and Waffles looks that it is gone when WhatsApp is back. The page is never reloaded or paused. Because it restarts the person's WhatsApp, it never happens by itself.
- **No administrator.** On Windows the port is asked for with `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` in the person's own environment. Every WebView2 app started in those seconds would see it too, so it is set only while the key is read and then put back. ZapZap gets `QTWEBENGINE_REMOTE_DEBUGGING` for that one run. It is closed with SIGTERM to its own process, which it takes as an ordinary quit; `flatpak kill` loses what it had not saved yet.
- **The key.** The candidate that decrypts the store is kept in `bridges/whatsapp-windows/key.json`, readable only by its owner, and removed on unlink. It was the same across restarts of one linked device. `waffles whatsapp unlock` takes it again, which is what a re-link of WhatsApp on the computer is expected to need; messages that had no words then get them.
- **Checked.** In a Windows 11 VM with WhatsApp 2.2649.103.0 linked to a real account: 93,413 of 99,907 messages had text, the environment was left as it was, and the app stayed signed in. On Linux with ZapZap 7.5.1 (Flatpak): 43,438 of 46,499. The rest are media and other messages with nothing typed.
- **Not checked.** A re-link; more than a few hours of use; a plain (non-Flatpak) ZapZap; noticing by itself that the key has stopped fitting; Chrome or Edge, which ignore a debugging port on the default profile and would need an extension.
- **While the port is open** (about ten seconds) any program on the computer could drive WhatsApp through it.

### The other way to the words, and risk

The owner asked for this so he can decide knowingly. This route (deriving the key from what is on disk) is not built.

- **Mechanism.** Each `msgRowOpaqueData` is a ciphertext (a multiple of 16 bytes, so AES-CBC is likely) with a 16-byte IV. It is decrypted under a key derived with HKDF from a Web Crypto key stored in `wawc_db_enc.keys`. That key is marked non-extractable, but Chromium writes its raw bytes into IndexedDB anyway, in the same folder.
- **Work.** Recovering text needs four steps:
  1. Decode Blink's serialised `CryptoKey`.
  2. Find the HKDF salt and info, and the cipher, in WhatsApp Web's shipped JavaScript.
  3. Confirm the derivation doesn't also need a value kept elsewhere (for example in the DPAPI-protected SQLite).
  4. Decrypt row by row.

  Estimate: one to two weeks to first success, if no device-bound input is involved. If one is, the work is the DPAPI-NG / device-id chain a forensics tool (ZAPiXDESK) follows.
- **Upkeep.** The `_scheme` field shows the format is versioned. Meta replaced the whole storage design in Dec 2025, and any update can break this. A tool that does this is a standing maintenance cost.
- **Risks.**
  - It deliberately circumvents another vendor's at-rest encryption of the user's data. WhatsApp's terms forbid reverse engineering, and anti-circumvention law (DMCA §1201; the EU's narrower interoperability exception) makes it a legal question for a product, not just a technical one.
  - Waffles would carry code that decrypts a person's entire WhatsApp history. That is exactly what infostealer malware does, so expect antivirus heuristics and reputational trouble.
  - Meta could respond by binding the key to DPAPI or the TPM, which would end it.
  - The account risk is low: nothing is sent to WhatsApp and no device is linked.
- **Authorisation, the second route.** There is no official API for personal WhatsApp. The WhatsApp Business Platform doesn't cover personal chats. The routes that read text are therefore:
  - a linked device (whatsmeow; unofficial, with the account-restriction risk the Mac moved away from);
  - the app's debugging port (what `unlock` uses, briefly; it can run code inside WhatsApp, sending included);
  - screen reading (UI Automation; only what is rendered, flaky);
  - "Export chat" (manual, one chat at a time).

## Testing

- In a Windows VM: see "Checked in the Windows 11 VM" above. That VM has been deleted.
- Under Wine 11 on Linux: Bun's Windows build runs.

  ```sh
  export WINEPREFIX=/tmp/waffleswin/prefix WINEDEBUG=-all WINEPATH='Z:\tmp\waffleswin\bun-windows-x64'
  cd node && wine bun.exe test test/windows.test.ts        # WAFFLES_TEST_WINDOWS_SERVICE=1 adds the registry round trip
  ```

  The registry, `tasklist`, process ends and the PE subsystem behave the same under Wine. SmartScreen, Defender, Startup apps and WebView2 don't; for those use a VM. PowerShell doesn't run under Wine.

## Still to do

- Publish: copy `waffles-windows-x64.exe`, `waffles-windows-app.zip` and then `waffles-windows.json` to `$WAFFLES_DATA/dl/`, and deploy the `/install.ps1` route and the "this computer" link-page wording.
- Code signing (Azure Trusted Signing, or an OV certificate), so a browser download doesn't get the SmartScreen prompt.
- Tray app polish: updates, a first-run hint to pin the icon, a designed icon (the current one is drawn in code).
