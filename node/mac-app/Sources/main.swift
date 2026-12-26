// Waffles.app: the node with a face.
//
// The app is what runs all the time. It starts at login (a launchd agent
// that runs this executable with --background), keeps the node (`waffles`, beside
// this executable) running as its child, sits in the menu bar, and has a
// window with every chat in it. Because the node is the app's child, macOS
// shows one name for all of it: Waffles.
//
// The executable (Contents/MacOS/<CFBundleExecutable>; build.sh names it):
//   <app>                 open the window
//   <app> --background    no window: menu bar only (how login starts it)
//   <app> --probe         print whether the app has Full Disk Access (never raises a prompt), and exit
//   <app> --background --self-check   print the menu while running, paused and resumed, then quit
//   <app> --check-update <path to a Waffles.app>   would the updater accept it? (for build.sh)
//   <app> --snapshot <url> <png> [w h]             render a page in the window and save a picture
//   <app> --snapshot-guide choose|blocked|every <png>   the Full Disk Access walk-through, as a picture
//   <app> --show-guide choose|blocked|every|files   the walk-through on screen, nothing else (files: the macOS 27 route)

import AppKit
import UniformTypeIdentifiers
import SwiftUI

if AppConfig.args.contains("--probe") {
  print(Permissions.probeJSON())
  exit(0)
}
if AppConfig.args.contains("--version") {
  print("\(AppConfig.version) (\(AppConfig.build))")
  exit(0)
}
if let i = AppConfig.args.firstIndex(of: "--check-update"), AppConfig.args.count > i + 1 {
  if let why = Updater.whyNotOurs(URL(fileURLWithPath: AppConfig.args[i + 1])) { print("no: \(why)"); exit(1) }
  print("yes")
  exit(0)
}

// In the wrong place? Move, then hand over (Install.swift).
if !ShellWindow.offscreen && !ShellWindow.guideOnly && !AppConfig.args.contains("--self-check") {
  Install.settle()
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate, NSWindowDelegate {
  private var statusItem: NSStatusItem!
  private let node = NodeSupervisor()
  private let updater = Updater()
  private var permissions: PermissionController!
  private var main: MainWindowController?
  private var overlay: OverlayController?
  private let overlayPermission = OverlayPermissionController()
  private var lockFD: Int32 = -1
  private var quitFromMenu = false
  private var permissionShownOnce = false
  private var chooseShownOnce = false
  private var grantedAt: Date?
  private var relaunchedForGrant = false
  private var lastAccessCheck = Date.distantPast
  private var lastAccessKey = ""
  private var signals: [DispatchSourceSignal] = []
  private let showNote = Notification.Name("\(AppConfig.bundleId).show.\(AppConfig.homeId)")

  // ── Launch ──────────────────────────────────────────────────────────────

  func applicationWillFinishLaunching(_ notification: Notification) {
    NSApp.appearance = NSAppearance(named: .aqua) // light only, like the brand
    // One app per home. A second launch hands over to the first and leaves.
    if ShellWindow.offscreen || ShellWindow.guideOnly { _ = NSApp.setActivationPolicy(.accessory); return }
    try? FileManager.default.createDirectory(atPath: AppConfig.home, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    lockFD = open(AppConfig.home + "/app.lock", O_CREAT | O_RDWR, 0o600)
    if lockFD < 0 || flock(lockFD, LOCK_EX | LOCK_NB) != 0 {
      if !AppConfig.background { DistributedNotificationCenter.default().postNotificationName(showNote, object: nil, userInfo: nil, deliverImmediately: true) }
      exit(0)
    }
    AppConfig.keepLog()
    NSApp.setActivationPolicy(AppConfig.background || ShellWindow.offscreen ? .accessory : .regular)
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    if !ShellWindow.offscreen && !ShellWindow.guideOnly {
      // Was this start an update? Then keep a note to show once (UpdateNote.swift). Before our own start line.
      UpdateNote.recordLaunch()
      // One line per start, for whoever reads app.log: which copy, and whether macOS lets it read other apps' data.
      AppConfig.log("Waffles \(AppConfig.version) (\(AppConfig.build)) started from \(Bundle.main.bundlePath)\(AppConfig.startedByLaunchd ? " by launchd" : ""); Full Disk Access: \(Permissions.hasFullDiskAccess().map { $0 ? "on" : "off" } ?? "can't tell on this macOS")")
    }
    NSApp.mainMenu = buildMainMenu()
    permissions = PermissionController(
      // Full Disk Access just went on: a fresh node reads without being asked.
      onGranted: { [weak self] in self?.grantedAt = Date(); self?.node.restart() },
      // macOS 27: back from Files & Folders. Reading again asks nothing there, so just try.
      onReturned: { [weak self] in
        guard let self, Permissions.route == .filesAndFolders, self.permissions.need == .blocked else { return }
        self.node.restart()
      })
    // On macOS 15–26 the node doesn't touch WhatsApp until the person has
    // chosen how (Permissions.swift); after that it reads as usual.
    node.extraEnv = { Permissions.shouldHold(fullDiskAccess: Permissions.hasFullDiskAccess()) ? ["WAFFLES_WA_HOLD": "1"] : [:] }
    if ShellWindow.offscreen || ShellWindow.guideOnly { return takePictures() }
    statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    statusItem.button?.image = Brand.menuBarIcon()
    statusItem.button?.toolTip = "Waffles"
    let menu = NSMenu()
    menu.delegate = self
    menu.autoenablesItems = false
    statusItem.menu = menu

    permissions.onChange = { [weak self] in self?.refresh() }
    node.onChange = { [weak self] in self?.refresh() }
    updater.onChange = { [weak self] in self?.refresh() }
    updater.mayRestartQuietly = { [weak self] in !(self?.main?.isVisible ?? false) }
    updater.willRelaunch = { [weak self] in self?.node.shutdown() }
    updater.showUpdating = { [weak self] version, renamed in
      guard let m = self?.main, m.isVisible else { return false }
      m.showUpdating(version, renamed: renamed)
      return true
    }

    // launchd, the installer and `kill` say SIGTERM: quit properly, taking the node with us.
    for sig in [SIGTERM, SIGINT] {
      signal(sig, SIG_IGN)
      let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
      src.setEventHandler { [weak self] in self?.quit() }
      src.resume()
      signals.append(src)
    }

    // `kill -USR1 <pid>`: look for an update now, and install it if there is one.
    signal(SIGUSR1, SIG_IGN)
    let usr1 = DispatchSource.makeSignalSource(signal: SIGUSR1, queue: .main)
    usr1.setEventHandler { [weak self] in self?.updater.check(userAsked: true, installWhenReady: true) }
    usr1.resume()
    signals.append(usr1)

    DistributedNotificationCenter.default().addObserver(forName: showNote, object: nil, queue: .main) { [weak self] _ in self?.showWindow() }

    if AppConfig.isDefaultHome && !AppConfig.args.contains("--self-check") &&
        !FileManager.default.fileExists(atPath: AppConfig.home + "/node.db") &&
        UserDefaults.standard.object(forKey: Usage.key) == nil {
      awaitingSetup = true
      return showSetup()
    }
    startCapture()
  }

  private var awaitingSetup = false
  private var setup: NSWindow?
  @objc private func showSetup() {
    if setup == nil {
      let view = Welcome(first: awaitingSetup) { [weak self] sharing in
        guard let self else { return }
        UserDefaults.standard.set(sharing && Usage.available, forKey: Usage.key)
        self.setup?.orderOut(nil)
        self.setup = nil
        if self.awaitingSetup {
          self.awaitingSetup = false
          UserDefaults.standard.set(true, forKey: "offerConnector")
          Usage.capture(.setup)
          UserDefaults.standard.set(true, forKey: "showWindowOnce")
          self.startCapture()
        }
      }
      let host = NSHostingController(rootView: view)
      let w = NSWindow(contentViewController: host)
      w.title = awaitingSetup ? "Welcome to Waffles" : "Permissions & Usage"
      w.titleVisibility = .hidden
      w.styleMask = [.titled, .fullSizeContentView]
      if !awaitingSetup { w.styleMask.insert(.closable) }
      w.titlebarAppearsTransparent = true
      w.isReleasedWhenClosed = false
      w.delegate = self
      w.setContentSize(host.view.fittingSize)
      w.center()
      setup = w
    }
    NSApp.activate(ignoringOtherApps: true)
    setup?.makeKeyAndOrderFront(nil)
  }

  func windowWillClose(_ notification: Notification) {
    if notification.object as? NSWindow === setup { setup = nil }
  }

  private func startCapture() {
    if !AppConfig.args.contains("--self-check") { Usage.capture(.launch) }
    node.start()
    updater.start()
    // The overlay on WhatsApp, Slack, Discord and Teams (Overlay.swift): off unless the person turned it on.
    let o = OverlayController(node: node)
    o.wantsAccessibility = { [weak self] in self?.overlayPermission.show() }
    o.start()
    overlay = o
    if AppConfig.args.contains("--self-check") { return selfCheck() }
    if !AppConfig.background || UserDefaults.standard.bool(forKey: "showWindowOnce") {
      UserDefaults.standard.removeObject(forKey: "showWindowOnce")
      showWindow()
    }
  }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    showWindow()
    return true
  }

  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

  // ⌘Q in the window: most people mean "close this", not "stop giving Claude
  // my chats". Ask once which they want. Logging out or shutting down never asks.
  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    let system = NSAppleEventManager.shared().currentAppleEvent?.attributeDescriptor(forKeyword: AEKeyword(kAEQuitReason)) != nil
    if awaitingSetup || quitFromMenu || system || node.state == .paused { return .terminateNow }
    // Asked to quit while somebody else is in front: System Settings, after
    // Full Disk Access was switched on ("Quit & Reopen", "Quit Now"). Come
    // back by ourselves, so the new permission takes and nothing stops.
    if !NSApp.isActive {
      if permissions.isVisible || grantedAt != nil { updater.relaunch(showWindow: false) }
      return .terminateNow
    }
    let key = "quitChoice"
    if let c = UserDefaults.standard.string(forKey: key) {
      if c == "quit" { return .terminateNow }
      main?.window.close()
      return .terminateCancel
    }
    let a = NSAlert()
    a.messageText = "Keep Waffles running?"
    a.informativeText = "Waffles keeps your chats ready for your AI while it runs in the menu bar. If you quit, your AI can't see new messages until you open Waffles again."
    a.addButton(withTitle: "Keep Running")
    a.addButton(withTitle: "Quit")
    a.showsSuppressionButton = true
    a.suppressionButton?.title = "Do this every time"
    let quit = a.runModal() == .alertSecondButtonReturn
    if a.suppressionButton?.state == .on { UserDefaults.standard.set(quit ? "quit" : "keep", forKey: key) }
    if quit { return .terminateNow }
    main?.window.close()
    return .terminateCancel
  }

  func applicationWillTerminate(_ notification: Notification) { node.shutdown() }

  // ── Window ──────────────────────────────────────────────────────────────

  @objc func showWindow() {
    if awaitingSetup { return showSetup() }
    if main == nil {
      let m = MainWindowController()
      m.onResume = { [weak self] in self?.node.resume() }
      m.onDesktop = { [weak self] in self?.fromPage($0) }
      m.onVisibility = { [weak self] visible in
        guard !visible else { self?.offerConnector(); return }
        // The note was in front of them: that was its one showing.
        if self?.main?.noteShown == true { UpdateNote.markSeen(); self?.main?.hideNote() }
        self?.updater.applyIfQuiet()
      }
      main = m
    }
    main?.update(node: node)
    main?.show()
    if let n = UpdateNote.current, let m = main, !m.noteShown, !ShellWindow.offscreen {
      m.showNote(n) { UpdateNote.markSeen() }
    }
  }

  private func offerConnector() {
    guard AppConfig.isDefaultHome, UserDefaults.standard.bool(forKey: "offerConnector"),
          node.state == .running, node.user != nil, main?.isVisible == true,
          !permissions.isVisible, setup == nil, main?.window.attachedSheet == nil else { return }
    showConnector()
  }

  @objc private func showConnector() {
    guard !awaitingSetup else { return }
    // Clear before showWindow, which calls onVisibility synchronously.
    UserDefaults.standard.removeObject(forKey: "offerConnector")
    if main?.isVisible != true { showWindow() }
    guard let parent = main?.window, parent.attachedSheet == nil else { return }
    let view = Connect { [weak parent] in
      if let sheet = parent?.attachedSheet { parent?.endSheet(sheet) }
    }
    let sheet = NSWindow(contentViewController: NSHostingController(rootView: view))
    sheet.title = "Connect your AI"
    parent.beginSheet(sheet)
  }

  @objc func reloadWindow() {
    main?.reload()
    main?.update(node: node)
  }

  // ── State ───────────────────────────────────────────────────────────────

  // What the node says is wrong with WhatsApp's database, if anything.
  private var whatsappProblem: String? {
    guard let w = node.whatsapp else { return nil }
    // The node's `problem` (the same as error.code): wa_db_unreadable, wa_not_installed, wa_not_signed_in, wa_read_failed.
    for k in ["problem", "code", "reason"] { if let v = w[k] as? String, v.hasPrefix("wa_") { return v } }
    if let r = w["reason"] as? String, r.contains("Full Disk Access") { return "wa_db_unreadable" }
    return nil
  }
  private var whatsappReading: Bool { (node.whatsapp?["status"] as? String) == "linked" }

  private func refresh() {
    defer { offerConnector(); main?.showDesktop(desktopState()) }
    if case .failed = updater.phase { main?.endUpdating() }
    main?.update(node: node)
    statusItem.button?.image = Brand.menuBarIcon(hollowDot: node.state != .running)
    statusItem.button?.appearsDisabled = node.state == .paused

    // Does WhatsApp need Full Disk Access? Asked when the node's answer
    // changes, and now and then. The walk-through opens by itself only
    // twice: whenever macOS has refused the read (once per run), and the
    // first time ever that macOS is going to keep asking. After that it
    // waits in the menu.
    guard node.state == .running, !node.external, node.whatsapp != nil else { return }
    // Switched on, node restarted, still refused: this run of the app is
    // what macOS judged. Start the whole app again, once.
    if let g = grantedAt, whatsappProblem == "wa_db_unreadable", !relaunchedForGrant, Date().timeIntervalSince(g) > 4, Date().timeIntervalSince(g) < 60 {
      relaunchedForGrant = true
      AppConfig.log("Full Disk Access is on but the node still can't read; starting the app again")
      return updater.relaunch(showWindow: false)
    }
    let key = "\(whatsappProblem ?? "-")/\(whatsappReading)/\(node.user != nil)"
    guard key != lastAccessKey || Date().timeIntervalSince(lastAccessCheck) > 300 else { return }
    lastAccessKey = key
    lastAccessCheck = Date()
    permissions.update(problem: whatsappProblem, reading: whatsappReading) { [weak self] need in
      guard let self else { return }
      if self.main?.window.attachedSheet != nil { self.lastAccessKey = ""; return }
      switch need {
      case .choose:
        // The first time WhatsApp can come in, and nothing has been read yet:
        // the moment to explain and ask. Once signed in, once per run.
        if self.node.user != nil, !self.chooseShownOnce { self.chooseShownOnce = true; self.permissions.show() }
      case .blocked:
        if !self.permissionShownOnce { self.permissionShownOnce = true; self.permissions.show() }
      case .everyLaunch:
        // Respect a per-launch preference saved by an earlier release.
        if Permissions.choice != "ask", !UserDefaults.standard.bool(forKey: "fdaGuideShown") {
          UserDefaults.standard.set(true, forKey: "fdaGuideShown")
          self.permissions.show()
        }
      case .none: break
      }
    }
  }

  // The one line at the top of the menu: what is wrong and needs them, if
  // anything, else "Connected". Sources that are fine are not listed.
  private func statusLine() -> String {
    switch node.state {
    case .paused: return "Paused: nothing is being read"
    case .missing: return "The node is missing from the app"
    case .starting: return "Starting…"
    case .running: break
    }
    guard node.user != nil else { return "Not signed in yet" }
    if node.external { return "Running outside the app (an older install)" }
    if let w = whatsappLine() { return w }
    if let o = otherSourceLines().first { return o }
    if let a = agent, a["on"] as? Bool == true, a["problem"] is String { return "Agent: needs Claude Code or Codex signed in" }
    return node.health?.connected == true ? "Connected" : "Not connected to the server yet"
  }

  // WhatsApp, only when it needs them (or is still bringing in history).
  private func whatsappLine() -> String? {
    if permissions.need == .blocked { return "WhatsApp: macOS won't let Waffles read it" }
    if permissions.need == .choose || whatsappProblem == "wa_needs_access" { return "WhatsApp: waiting for you to let Waffles read it" }
    guard let w = node.whatsapp else { return nil }
    if w["status"] as? String == "linked" {
      if let p = w["import"] as? [String: Any], let done = p["done"] as? Int, let total = p["total"] as? Int, total > 0, done < total {
        return "WhatsApp: bringing in all history, \(done) of \(total)"
      }
      if (w["stalled"] as? [String: Any])?["code"] as? String == "wa_app_closed" { return "WhatsApp: open WhatsApp so new messages come in" }
      if whatsappProblem == "wa_read_failed" { return "WhatsApp: couldn't be read just now" }
      return nil
    }
    switch whatsappProblem {
    case "wa_not_installed": return "WhatsApp: the Mac app isn't installed"
    case "wa_not_signed_in": return "WhatsApp: open it and sign in"
    default: return nil // not switched on: their choice, nothing to say
    }
  }

  // Slack, Teams, email, iMessage and Telegram, once the person has connected them: a line for each
  // one that needs them (the node's `status` lists the bridges that are on).
  // Fine ones and off ones say nothing.
  private func otherSourceLines() -> [String] {
    guard let bridges = node.status?["bridges"] as? [String: Any] else { return [] }
    var out: [String] = []
    for (key, name) in [("slack", "Slack"), ("teams", "Teams"), ("email", "Email"), ("imessage", "iMessage"), ("telegram", "Telegram")] {
      guard let b = bridges[key] as? [String: Any], (b["status"] as? String) == "linked" else { continue }
      let stalled = (b["stalled"] as? [String: Any])?["code"] as? String
      if let p = b["import"] as? [String: Any], let done = p["done"] as? Int, let total = p["total"] as? Int, total > 0, done < total {
        out.append("\(name): importing \(done) of \(total)")
      } else if let code = stalled, code.hasSuffix("_app_closed") {
        out.append("\(name): open \(key == "email" ? "Mail" : name) so new messages come in")
      } else if stalled != nil || b["error"] is [String: Any] {
        out.append("\(name): couldn't be read just now")
      }
    }
    return out
  }

  // The always-on agent (node `agent` / `waffles agent`), from the node's status.
  private var agent: [String: Any]? { node.status?["agent"] as? [String: Any] }

  // ── Menu bar ────────────────────────────────────────────────────────────

  // Kept short: one status line, the few things people use, and the rest
  // under Settings.
  func menuNeedsUpdate(_ menu: NSMenu) {
    menu.removeAllItems()
    @discardableResult
    func add(_ title: String, _ action: Selector?, key: String = "", enabled: Bool = true, on: Bool = false, to m: NSMenu? = nil) -> NSMenuItem {
      let i = NSMenuItem(title: title, action: action, keyEquivalent: key)
      i.target = self
      i.isEnabled = enabled && action != nil
      i.state = on ? .on : .off
      (m ?? menu).addItem(i)
      return i
    }
    add("Permissions & Usage…", #selector(showSetup))
    if awaitingSetup {
      add("Quit Waffles", #selector(quit))
      return
    }
    if AppConfig.isDefaultHome { add("Connect your AI…", #selector(showConnector)) }
    add(statusLine(), nil)
    // Just updated: one row, the first time the menu opens; it opens the window's note (UpdateNote.swift).
    if !(main?.noteShown ?? false), UpdateNote.takeMenuRow() { add("Updated: see what changed", #selector(showWindow)) }
    if case .ready(let v) = updater.phase { add("Restart to Update to \(v)", #selector(installUpdate)) }
    switch permissions.need {
    case .blocked, .choose: add("Let Waffles Read WhatsApp…", #selector(showPermission))
    case .everyLaunch: add("Stop macOS Asking Every Time…", #selector(showPermission))
    case .none: break
    }
    menu.addItem(.separator())
    add("Open Waffles", #selector(showWindow), key: "o")
    // In December and January (node/src/wrapped.ts, inSeason).
    if [12, 1].contains(Calendar(identifier: .gregorian).component(.month, from: Date())) { add("Your Year on WhatsApp…", #selector(showYear), enabled: node.state == .running) }
    if let a = agent, node.state == .running {
      let digest = a["digest"] as? Int ?? 0
      if digest > 0 { add("Your Agent Picked Up \(digest) Thing\(digest == 1 ? "" : "s")…", #selector(showWindow)) }
      add("Always-On Agent", #selector(toggleAgent), on: a["on"] as? Bool == true)
    }
    if node.state == .paused {
      add("Resume", #selector(togglePause))
    } else {
      add("Pause", #selector(togglePause), enabled: !node.external)
    }

    // Settings: what people rarely need.
    let more = NSMenu()
    more.autoenablesItems = false
    if node.state == .running, let name = node.user?["name"] as? String { add("Signed in as \(name)", nil, to: more) }
    add("Start at Login", #selector(toggleLogin), on: startsAtLogin, to: more)
    add("Update Automatically", #selector(toggleAuto), on: updater.automatic, to: more)
    if let o = overlay {
      add("Overlay", #selector(toggleOverlay), on: o.setting.on, to: more)
      if o.setting.on {
        for a in ChatApp.allCases {
          let i = add(a.name, #selector(toggleOverlayApp(_:)), on: o.setting.apps[a] == true, to: more)
          i.indentationLevel = 1
          i.representedObject = a.rawValue
        }
      }
    }
    more.addItem(.separator())
    add("Waffles \(AppConfig.version) (\(AppConfig.build))", nil, to: more)
    let updated = UpdateNote.updatedLine
    switch updater.phase {
    case .ready: if let updated { add(updated, nil, to: more) }
    case .downloading(let v): add("Downloading Waffles \(v)…", nil, to: more)
    case .checking: add("Looking for updates…", nil, to: more)
    case .upToDate: add(updated.map { "Up to date · \($0.prefix(1).lowercased() + $0.dropFirst())" } ?? "Up to date", nil, to: more)
    case .failed(let why): add(why, nil, to: more)
    case .idle: if let updated { add(updated, nil, to: more) }
    }
    switch updater.phase {
    case .ready, .downloading, .checking: break
    default: add("Check for Updates…", #selector(checkUpdate), to: more)
    }
    add("About Waffles", #selector(showAbout), to: more)
    let settings = add("Settings", nil)
    settings.submenu = more
    settings.isEnabled = true

    menu.addItem(.separator())
    add("Quit Waffles", #selector(quit), key: "q")
  }

  // ── The same things in the window (ui/src/desktop.js) ────────────────────

  // The menu's settings and update line, for the page: its gear and its update bar.
  private func desktopState() -> [String: Any] {
    var update: [String: Any]
    switch updater.phase {
    case .idle: update = ["phase": "idle"]
    case .checking: update = ["phase": "checking"]
    case .upToDate: update = ["phase": "current"]
    case .downloading(let v): update = ["phase": "downloading", "version": v]
    case .ready(let v): update = ["phase": "ready", "version": v]
    case .failed(let why): update = ["phase": "failed", "message": why]
    }
    if let u = UpdateNote.updatedLine { update["updated"] = updater.phase == .upToDate ? u.prefix(1).lowercased() + u.dropFirst() : u }

    var switches: [[String: Any]] = []
    if let a = agent, node.state == .running {
      switches.append(["id": "agent", "label": "Always-on agent", "note": "Answers other people's agents while you're away", "on": a["on"] as? Bool == true])
    }
    if let o = overlay {
      switches.append(["id": "overlay", "label": "Overlay", "on": o.setting.on])
      if o.setting.on {
        for a in ChatApp.allCases { switches.append(["id": "overlay:\(a.rawValue)", "label": a.name, "on": o.setting.apps[a] == true, "sub": true]) }
      }
    }
    switches.append(["id": "autoUpdate", "label": "Update automatically", "on": updater.automatic])
    switches.append(["id": "login", "label": "Start at login", "on": startsAtLogin])

    var buttons: [[String: Any]] = []
    if AppConfig.isDefaultHome { buttons.append(["id": "connect", "label": "Connect your AI…"]) }
    buttons.append(["id": "permissions", "label": "Permissions & usage…"])
    if !node.external, node.state == .running { buttons.append(["id": "pause", "label": "Pause Waffles"]) }
    return ["version": AppConfig.version, "build": AppConfig.build, "update": update, "switches": switches, "buttons": buttons]
  }

  // A press in the page. Each switch says which way it should be, so a second press can't undo the first.
  private func fromPage(_ m: [String: Any]) {
    let id = m["id"] as? String ?? ""
    switch m["op"] as? String {
    case "set":
      guard let on = m["on"] as? Bool else { return }
      switch id {
      case "agent": if (agent?["on"] as? Bool == true) != on { toggleAgent() }
      case "overlay": if let o = overlay, o.setting.on != on { toggleOverlay() }
      case "autoUpdate": if updater.automatic != on { updater.automatic = on }
      case "login": if startsAtLogin != on { toggleLogin() }
      default:
        guard id.hasPrefix("overlay:"), let a = ChatApp(rawValue: String(id.dropFirst("overlay:".count))), let o = overlay else { return }
        var s = o.setting
        s.apps[a] = on
        o.set(s)
      }
    case "picture": return takePicture(m)
    case "do":
      switch id {
      case "install": installUpdate()
      case "check": checkUpdate()
      case "connect": showConnector()
      case "permissions": showSetup()
      case "pause": if node.state == .running, !node.external { node.pause() }
      default: return
      }
    default: break // hello: the answer below
    }
    main?.showDesktop(desktopState())
  }

  // About: the version and the build, and when (and from what) it last updated.
  @objc private func showAbout() {
    NSApp.activate(ignoringOtherApps: true)
    NSApp.orderFrontStandardAboutPanel(options: [
      .applicationVersion: AppConfig.version,
      .version: "build \(AppConfig.build)",
      .credits: UpdateNote.aboutCredits(),
    ])
  }

  // The year on WhatsApp plays in our own window (ui/src/wrapped.js).
  @objc private func showYear() {
    showWindow()
    main?.playYear()
  }

  // A card from it: onto the clipboard (and WhatsApp opened, to paste it in), or into a file the person picks.
  private func takePicture(_ m: [String: Any]) {
    guard let s = m["data"] as? String, let png = Data(base64Encoded: s), let image = NSImage(data: png) else { return }
    if let id = m["id"] as? String, id == "copy" || id == "send" {
      let b = NSPasteboard.general
      b.clearContents()
      let item = NSPasteboardItem()
      item.setData(png, forType: .png)
      if let t = image.tiffRepresentation { item.setData(t, forType: .tiff) }
      b.writeObjects([item])
      if id == "send", let url = URL(string: "whatsapp://send"), !NSWorkspace.shared.open(url), let w = main?.window {
        let a = NSAlert()
        a.messageText = "WhatsApp isn't on this Mac"
        a.informativeText = "The picture is copied: paste it wherever you like."
        a.beginSheetModal(for: w)
      }
      return
    }
    guard let w = main?.window, w.attachedSheet == nil else { return }
    let p = NSSavePanel()
    p.nameFieldStringValue = ((m["name"] as? String) ?? "waffles-wrapped") + ".png"
    p.allowedContentTypes = [.png]
    p.directoryURL = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
    p.beginSheetModal(for: w) { r in
      guard r == .OK, let url = p.url else { return }
      do { try png.write(to: url) } catch { NSAlert(error: error).beginSheetModal(for: w) }
    }
  }

  @objc private func showPermission() { permissions.show() }
  @objc private func toggleOverlay() {
    guard let o = overlay else { return }
    var s = o.setting
    s.on.toggle()
    Usage.capture(.overlay)
    o.set(s)
  }
  @objc private func toggleOverlayApp(_ item: NSMenuItem) {
    guard let o = overlay, let a = (item.representedObject as? String).flatMap(ChatApp.init(rawValue:)) else { return }
    var s = o.setting
    s.apps[a] = !(s.apps[a] ?? true)
    o.set(s)
  }
  // The kill switch, from the menu: the node stops any turn in flight at once.
  @objc private func toggleAgent() {
    guard let base = node.health?.base else { return }
    let on = agent?["on"] as? Bool == true
    node.api.rpc(base, "agent", ["op": on ? "off" : "on"]) { [weak self] _ in self?.node.refreshNow() }
  }
  @objc private func togglePause() { node.state == .paused ? node.resume() : node.pause() }
  @objc private func checkUpdate() { updater.check(userAsked: true) }
  @objc private func installUpdate() { updater.install() }
  @objc private func toggleAuto() { updater.automatic.toggle() }
  @objc private func quit() {
    quitFromMenu = true
    NSApp.terminate(nil)
  }

  // Start at login is the launchd agent `waffles service install` writes. From
  // here it only writes or removes the file (WAFFLES_SERVICE_QUIET): loading it
  // now would start a second copy of us, and unloading it would stop this one.
  private var startsAtLogin: Bool { FileManager.default.fileExists(atPath: AppConfig.servicePlist) }
  @objc private func toggleLogin() {
    let on = startsAtLogin
    let p = Process()
    p.executableURL = URL(fileURLWithPath: AppConfig.nodeBinary)
    p.arguments = ["service", on ? "uninstall" : "install"]
    var env = AppConfig.env
    env["WAFFLES_HOME"] = AppConfig.home
    env["WAFFLES_SERVICE_QUIET"] = "1"
    p.environment = env
    p.standardOutput = FileHandle.nullDevice
    p.standardError = FileHandle.nullDevice
    try? p.run()
    p.waitUntilExit()
  }

  // ── Main menu (so ⌘C, ⌘V, ⌘W, ⌘R work in the window) ─────────────────────

  private func buildMainMenu() -> NSMenu {
    let bar = NSMenu()
    func sub(_ title: String, _ items: [NSMenuItem]) {
      let m = NSMenu(title: title)
      items.forEach { m.addItem($0) }
      let i = NSMenuItem(title: title, action: nil, keyEquivalent: "")
      i.submenu = m
      bar.addItem(i)
    }
    func item(_ t: String, _ a: Selector?, _ k: String = "", mods: NSEvent.ModifierFlags = .command, target: AnyObject? = nil) -> NSMenuItem {
      let i = NSMenuItem(title: t, action: a, keyEquivalent: k)
      i.keyEquivalentModifierMask = mods
      i.target = target
      return i
    }
    sub("Waffles", [
      item("About Waffles", #selector(showAbout), target: self),
      item("Check for Updates…", #selector(checkUpdate), target: self),
      .separator(),
      item("Hide Waffles", #selector(NSApplication.hide(_:)), "h"),
      item("Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", mods: [.command, .option]),
      .separator(),
      item("Quit Waffles", #selector(NSApplication.terminate(_:)), "q"),
    ])
    sub("Edit", [
      item("Undo", Selector(("undo:")), "z"), item("Redo", Selector(("redo:")), "z", mods: [.command, .shift]), .separator(),
      item("Cut", #selector(NSText.cut(_:)), "x"), item("Copy", #selector(NSText.copy(_:)), "c"), item("Paste", #selector(NSText.paste(_:)), "v"),
      item("Select All", #selector(NSText.selectAll(_:)), "a"),
    ])
    sub("View", [
      item("Reload", #selector(reloadWindow), "r", target: self),
      item("Enter Full Screen", #selector(NSWindow.toggleFullScreen(_:)), "f", mods: [.command, .control]),
    ])
    let win = NSMenu(title: "Window")
    [item("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"), item("Close", #selector(NSWindow.performClose(_:)), "w"), .separator(),
     item("Waffles", #selector(showWindow), "0", target: self)].forEach { win.addItem($0) }
    let wi = NSMenuItem(title: "Window", action: nil, keyEquivalent: "")
    wi.submenu = win
    bar.addItem(wi)
    NSApp.windowsMenu = win
    return bar
  }

  private func takePictures() {
    if let i = AppConfig.args.firstIndex(of: "--snapshot"), AppConfig.args.count > i + 2 { snapshot(Array(AppConfig.args[(i + 1)...])) }
    // `--render-guide choose|blocked|every <png>`: the same, drawn off screen (no screen capture, no window shown).
    if let i = AppConfig.args.firstIndex(of: "--render-guide"), AppConfig.args.count > i + 2 {
      let kind = AppConfig.args[i + 1]
      let ok = permissions.renderPNG(kind == "blocked" ? .blocked : kind == "choose" ? .choose : .everyLaunch, to: AppConfig.args[i + 2])
      print(ok ? "wrote \(AppConfig.args[i + 2])" : "couldn't draw the guide")
      exit(ok ? 0 : 1)
    }
    // `--render-overlay <thread|halo|companion|ink> <off|following|live|settled|suggestion|expanded> <dark|light> <png> [midnight|oxblood|mono]`:
    // the drawing over a pretend conversation, off screen.
    if let i = AppConfig.args.firstIndex(of: "--render-overlay"), AppConfig.args.count > i + 4 {
      let a = AppConfig.args
      let ok = OverlayRender.png(style: OverlayStyleName(rawValue: a[i + 1]) ?? .thread, state: a[i + 2], dark: a[i + 3] != "light", tint: a.count > i + 5 ? OverlayTint(rawValue: a[i + 5]) ?? .midnight : .midnight, to: a[i + 4])
      print(ok ? "wrote \(a[i + 4])" : "couldn't draw it")
      exit(ok ? 0 : 1)
    }
    // `--overlay-selftest`: every style through every state, checked off screen.
    if AppConfig.args.contains("--overlay-selftest") { exit(OverlaySelfTest.run() ? 0 : 1) }
    // `--render-overlay-guide <png>`: the overlay's Accessibility window, drawn off screen.
    if let i = AppConfig.args.firstIndex(of: "--render-overlay-guide"), AppConfig.args.count > i + 1 {
      let ok = overlayPermission.renderPNG(to: AppConfig.args[i + 1])
      print(ok ? "wrote \(AppConfig.args[i + 1])" : "couldn't draw the guide")
      exit(ok ? 0 : 1)
    }
    // `--show-guide choose|blocked|every|files`: the walk-through in a window on screen, as it opens for
    // someone (files: the macOS 27 Files & Folders route, on any macOS). For pictures taken from outside, in a VM.
    if let i = AppConfig.args.firstIndex(of: "--show-guide"), AppConfig.args.count > i + 1 {
      let kind = AppConfig.args[i + 1]
      if kind == "files" { Permissions.routeForPicture = .filesAndFolders }
      permissions.showForSnapshot(kind == "blocked" || kind == "files" ? .blocked : kind == "choose" ? .choose : .everyLaunch)
      permissions.show()
    }
    if let i = AppConfig.args.firstIndex(of: "--snapshot-guide"), AppConfig.args.count > i + 2 {
      let kind = AppConfig.args[i + 1]
      permissions.showForSnapshot(kind == "blocked" ? .blocked : kind == "choose" ? .choose : .everyLaunch)
      capture(permissions.windowNumber, AppConfig.args[i + 2], after: 1.5)
    }
  }

  // `<app> --background --self-check`: start as usual, print what the menu
  // says once the node is up, pause, print, resume, print, quit. For build.sh
  // and for checking a build without clicking anything.
  private func selfCheck() {
    func dump(_ label: String) {
      menuNeedsUpdate(statusItem.menu!)
      print("── \(label)")
      func list(_ m: NSMenu, _ pad: String) {
        for i in m.items {
          print(i.isSeparatorItem ? "\(pad)────" : "\(pad)\(i.state == .on ? "✓" : " ") \(i.title)\(i.isEnabled ? "" : "   (info)")\(i.submenu != nil ? " ▸" : "")")
          if let sub = i.submenu { list(sub, pad + "    ") }
        }
      }
      list(statusItem.menu!, "   ")
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 8) {
      dump("running")
      self.togglePause()
      dump("paused")
      self.togglePause()
      DispatchQueue.main.asyncAfter(deadline: .now() + 7) {
        dump("resumed")
        self.quit()
      }
    }
  }

  // ── Pictures for the README (`--snapshot <url> <png> [w h]`) ─────────────

  private func snapshot(_ a: [String]) {
    guard let url = URL(string: a[0]) else { exit(2) }
    let out = a[1]
    showWindow()
    guard let main else { exit(2) }
    if a.count > 3, let w = Double(a[2]), let h = Double(a[3]) { main.window.setContentSize(NSSize(width: w, height: h)) }
    main.loadForSnapshot(url)
    capture(main.window.windowNumber, out, after: 4)
  }

  private func capture(_ window: Int, _ out: String, after: TimeInterval) {
    DispatchQueue.main.asyncAfter(deadline: .now() + after) {
      let p = Process()
      p.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
      p.arguments = ["-x", "-o", "-l", "\(window)", out]
      try? p.run()
      p.waitUntilExit()
      print(FileManager.default.fileExists(atPath: out) ? "wrote \(out)" : "screencapture couldn't save \(out)")
      exit(0)
    }
  }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.run()
