// The overlay: Waffles drawn lightly over WhatsApp, Slack, Discord and Teams, in
// the chat app's own window, so people keep messaging there and see their
// agents' work on the message it is about. Off unless the person turns it on
// (Settings in the menu, or their AI with their yes: waffles_settings
// `overlay`); its look is `overlayStyle` (thread, halo, companion, ink) in `overlayTint` (midnight, oxblood, mono). The
// setting is $WAFFLES_HOME/overlay.json, which the node writes too (node/src/overlay.ts).
//
// What it does, and with which permission:
//   - Follows the chat app's front window (moves, resizes; hidden when the
//     app isn't in front, is minimised or full screen), from the window server.
//   - With Accessibility: which chat is open (WhatsApp's header button,
//     NavigationBar_HeaderViewButton; Slack's, Discord's and Teams' window title), and
//     the frames of the conversation, its bubbles and the text box
//     (OverlayGeometry.swift). Frames only: never a message's text. Whether
//     the text box is empty is read as a count of characters, nothing more.
//     The node matches the name to its chats and says which message an item
//     is about by its place from the end (node `overlay`).
//     Without Accessibility nothing is drawn (the Accessibility window asks).
//   - Draws on a transparent panel that never takes the keyboard and lets
//     every click through except on a mark, the draft's Copy, or the open card
//     (OverlayDraw.swift).
//   - Never sends anything, into the chat app or anywhere: a draft an agent
//     left is shown by the text box, with Copy, nothing more.
//
// Strings the person sees: the agents' own lines and names from the node,
// "Following", "Copy"/"Copied", and in Thread, Halo, Companion and Ink the
// few words each style puts beside its mark (OverlayDraw.swift `words`).
//
// WAFFLES_OVERLAY_SHAPES=1 (development): app.log gets the shape of each title
// and header it read, every letter and digit as "x" except the words an app
// adds itself ("Slack", "Channel", "DM", "Discord"…), to confirm what each
// app's title looks like without writing any name down.

import AppKit
import ApplicationServices

// ── The setting ─────────────────────────────────────────────────────────

enum ChatApp: String, CaseIterable {
  case whatsapp, slack, discord, teams
  var name: String { ["whatsapp": "WhatsApp", "slack": "Slack", "discord": "Discord", "teams": "Teams"][rawValue]! }

  // The real apps, plus (for the driver in a VM) WAFFLES_OVERLAY_APPS="bundle.id=whatsapp,other.id=slack".
  static let bundles: [String: ChatApp] = {
    var m: [String: ChatApp] = ["net.whatsapp.WhatsApp": .whatsapp, "com.tinyspeck.slackmacgap": .slack, "com.hnc.Discord": .discord, "com.microsoft.teams2": .teams]
    for pair in (AppConfig.env["WAFFLES_OVERLAY_APPS"] ?? "").split(separator: ",") {
      let kv = pair.split(separator: "=").map(String.init)
      if kv.count == 2, let a = ChatApp(rawValue: kv[1]) { m[kv[0]] = a }
    }
    return m
  }()
}

struct OverlaySetting: Equatable {
  var on = false
  var apps: [ChatApp: Bool] = [.whatsapp: true, .slack: true, .discord: true, .teams: true]
  var style: OverlayStyleName = .thread
  var tint: OverlayTint = .midnight

  static var path: String { AppConfig.home + "/overlay.json" }
  static func read() -> OverlaySetting {
    var s = OverlaySetting()
    guard let d = FileManager.default.contents(atPath: path), let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any] else { return s }
    s.on = j["on"] as? Bool == true
    for a in ChatApp.allCases { if let v = (j["apps"] as? [String: Any])?[a.rawValue] as? Bool { s.apps[a] = v } }
    if let st = (j["style"] as? String).flatMap(OverlayStyleName.init(rawValue:)) { s.style = st }
    if let t = (j["tint"] as? String).flatMap(OverlayTint.init(rawValue:)) { s.tint = t }
    return s
  }
  func write() {
    let obj: [String: Any] = ["on": on, "apps": Dictionary(uniqueKeysWithValues: ChatApp.allCases.map { ($0.rawValue, apps[$0] ?? true) }), "style": style.rawValue, "tint": tint.rawValue]
    guard let d = try? JSONSerialization.data(withJSONObject: obj, options: [.prettyPrinted, .sortedKeys]) else { return }
    let tmp = Self.path + ".tmp"
    FileManager.default.createFile(atPath: tmp, contents: d + Data("\n".utf8), attributes: [.posixPermissions: 0o600])
    _ = try? FileManager.default.replaceItemAt(URL(fileURLWithPath: Self.path), withItemAt: URL(fileURLWithPath: tmp))
    if !FileManager.default.fileExists(atPath: Self.path) { try? FileManager.default.moveItem(atPath: tmp, toPath: Self.path) }
  }
}

// ── Accessibility, read only ────────────────────────────────────────────

enum AXRead {
  // Never raises the system prompt.
  static var trusted: Bool { AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: false] as CFDictionary) }

  static func attr(_ e: AXUIElement, _ n: String) -> CFTypeRef? {
    var v: CFTypeRef?
    return AXUIElementCopyAttributeValue(e, n as CFString, &v) == .success ? v : nil
  }
  static func str(_ e: AXUIElement, _ n: String) -> String { (attr(e, n) as? String) ?? "" }
  static func kids(_ e: AXUIElement) -> [AXUIElement] { (attr(e, kAXChildrenAttribute) as? [AXUIElement]) ?? [] }
  static func frame(_ e: AXUIElement) -> CGRect? {
    guard let p = attr(e, kAXPositionAttribute), let s = attr(e, kAXSizeAttribute) else { return nil }
    var pt = CGPoint.zero, sz = CGSize.zero
    guard AXValueGetValue(p as! AXValue, .cgPoint, &pt), AXValueGetValue(s as! AXValue, .cgSize, &sz) else { return nil }
    let r = CGRect(origin: pt, size: sz)
    guard r.usable else {
      var pid: pid_t = 0
      AXUIElementGetPid(e, &pid)
      let app = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier ?? "pid \(pid)"
      OverlayTrouble.note("read \(app)", "\(app) says \(r) for \(str(e, kAXRoleAttribute)) \(str(e, "AXIdentifier"))")
      return nil
    }
    return r
  }
  static func find(_ e: AXUIElement, id: String, depth: Int = 0) -> AXUIElement? {
    if str(e, "AXIdentifier") == id { return e }
    if depth > 40 { return nil }
    for k in kids(e) { if let r = find(k, id: id, depth: depth + 1) { return r } }
    return nil
  }
}

// Where the app's front window is (top-left screen coordinates, as AX and
// the window list give them), its title when we may read it, and whether
// it is full screen.
struct AppWindow: Equatable {
  var frame: CGRect
  var title: String?
  var fullScreen: Bool
}

final class AppWatcher {
  let app: ChatApp
  let pid: pid_t
  private let ax: AXUIElement
  private var header: AXUIElement?
  init(app: ChatApp, pid: pid_t) {
    self.app = app
    self.pid = pid
    ax = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(ax, 0.25)
  }

  // Accessibility: the focused window. Without: the window list.
  func window(trusted: Bool) -> AppWindow? {
    if trusted, let w = focusedWindow() {
      if (AXRead.attr(w, kAXMinimizedAttribute) as? Bool) == true { return nil }
      guard let f = AXRead.frame(w), f.width > 80, f.height > 80 else { return nil }
      let full = (AXRead.attr(w, "AXFullScreen") as? Bool) == true
      return AppWindow(frame: f, title: AXRead.str(w, kAXTitleAttribute), fullScreen: full)
    }
    return listedWindow()
  }

  private func focusedWindow() -> AXUIElement? {
    if let w = AXRead.attr(ax, kAXFocusedWindowAttribute) { return (w as! AXUIElement) }
    if let w = AXRead.attr(ax, kAXMainWindowAttribute) { return (w as! AXUIElement) }
    return nil
  }

  private func listedWindow() -> AppWindow? {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return nil }
    // Front to back: the first big normal window of this app.
    for w in list where (w[kCGWindowOwnerPID as String] as? Int32) == pid && (w[kCGWindowLayer as String] as? Int) == 0 {
      guard let b = w[kCGWindowBounds as String] as? [String: Any], let r = CGRect(dictionaryRepresentation: b as CFDictionary), r.width > 200, r.height > 200 else { continue }
      let full = NSScreen.screens.contains { s in let f = topLeft(s.frame); return abs(f.minX - r.minX) < 1 && abs(f.minY - r.minY) < 1 && abs(f.width - r.width) < 1 && abs(f.height - r.height) < 1 }
      return AppWindow(frame: r, title: nil, fullScreen: full)
    }
    return nil
  }

  // The open chat's name in WhatsApp's header (AXDescription of
  // NavigationBar_HeaderViewButton). Slack and Discord: none (their window
  // title names the chat).
  func headerName() -> String? {
    guard app == .whatsapp, let w = focusedWindow() else { return nil }
    if let h = header, AXRead.str(h, "AXIdentifier") == "NavigationBar_HeaderViewButton" {
      let d = AXRead.str(h, kAXDescriptionAttribute)
      if !d.isEmpty { return d }
    }
    header = AXRead.find(w, id: "NavigationBar_HeaderViewButton")
    guard let h = header else { return nil }
    let d = AXRead.str(h, kAXDescriptionAttribute)
    return d.isEmpty ? AXRead.str(h, kAXTitleAttribute) : d
  }

}

// AX and the window list measure from the top left of the main screen; AppKit from its bottom left.
private var mainHeight: CGFloat { NSScreen.screens.first?.frame.height ?? 0 }
func topLeft(_ r: NSRect) -> CGRect { CGRect(x: r.minX, y: mainHeight - r.maxY, width: r.width, height: r.height) }
func cocoa(_ r: CGRect) -> NSRect { NSRect(x: r.minX, y: mainHeight - r.maxY, width: r.width, height: r.height) }

// The shape of a title or header, for WAFFLES_OVERLAY_SHAPES: every letter
// and digit "x", except the words the apps put there themselves.
func overlayShape(_ s: String?) -> String {
  guard let s, !s.isEmpty else { return "none" }
  let keep: Set<String> = ["slack", "discord", "whatsapp", "channel", "private", "dm", "direct", "message", "messages", "group", "huddle", "canvas", "thread", "threads", "you", "friends", "activity", "later", "home", "unreads", "dms"]
  var out = ""
  var word = ""
  func flush() {
    out += keep.contains(word.lowercased()) ? word : String(repeating: "x", count: word.count)
    word = ""
  }
  for ch in s {
    if ch.isLetter || ch.isNumber { word.append(ch) } else {
      flush()
      out += ch.isWhitespace ? " " : (ch.unicodeScalars.first.map { $0.value < 0x2000 || "|·›-–—()#@*!•".contains(ch) } == true ? String(ch) : "?")
    }
  }
  flush()
  return "\"\(out)\""
}

// ── The node, read only ────────────────────────────────────────────────

final class OverlayAPI {
  private let node: NodeSupervisor
  private let session: URLSession = {
    let c = URLSessionConfiguration.ephemeral
    c.timeoutIntervalForRequest = 4
    c.connectionProxyDictionary = [:]
    return URLSession(configuration: c)
  }()
  init(node: NodeSupervisor) { self.node = node }

  // {result} or {error:{code,message}}, on the main queue.
  func call(_ method: String, _ params: [String: Any], _ done: @escaping ([String: Any]?, [String: Any]?) -> Void) {
    guard let base = node.baseURL else { return done(nil, ["message": "Waffles isn't running."]) }
    var req = URLRequest(url: URL(string: base + "/rpc")!)
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "content-type")
    req.setValue(node.api.token, forHTTPHeaderField: "x-waffles-token")
    req.httpBody = try? JSONSerialization.data(withJSONObject: ["method": method, "params": params])
    session.dataTask(with: req) { data, _, _ in
      let j = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
      DispatchQueue.main.async { done(j?["result"] as? [String: Any], j?["error"] as? [String: Any] ?? (j == nil ? ["message": "Waffles didn't answer."] : nil)) }
    }.resume()
  }
}

// The node's event stream (GET /events, server-sent events), while a chat app is in front: a
// message in or out, an agent turn starting or ending, a suggestion made. Each says "look again
// now", so the drawing turns live as the agents start, not at the next poll. Only the event's
// type is looked at; nothing in it is kept or logged.
final class OverlayEvents: NSObject, URLSessionDataDelegate {
  private let node: NodeSupervisor
  private let poke: () -> Void
  private var session: URLSession?
  private var task: URLSessionDataTask?
  private var buffer = Data()
  private var stopped = false
  private static let wanted: Set<String> = ["message", "assist", "agent", "digest", "chat"]

  init(node: NodeSupervisor, poke: @escaping () -> Void) {
    self.node = node
    self.poke = poke
    super.init()
  }

  func start() {
    stopped = false
    guard task == nil, let base = node.baseURL, let url = URL(string: base + "/events") else { return }
    let c = URLSessionConfiguration.ephemeral
    c.timeoutIntervalForRequest = 60 * 60
    c.connectionProxyDictionary = [:]
    let s = URLSession(configuration: c, delegate: self, delegateQueue: nil)
    var req = URLRequest(url: url)
    req.setValue(node.api.token, forHTTPHeaderField: "x-waffles-token")
    req.setValue("text/event-stream", forHTTPHeaderField: "accept")
    session = s
    buffer = Data()
    task = s.dataTask(with: req)
    task?.resume()
  }

  func stop() {
    stopped = true
    task?.cancel()
    task = nil
    session?.invalidateAndCancel()
    session = nil
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    buffer.append(data)
    var any = false
    // One event per "\n\n"; its type from the JSON on its data: line.
    while let r = buffer.range(of: Data("\n\n".utf8)) {
      let chunk = buffer.subdata(in: buffer.startIndex..<r.lowerBound)
      buffer.removeSubrange(buffer.startIndex..<r.upperBound)
      guard let line = String(data: chunk, encoding: .utf8)?.split(separator: "\n").first(where: { $0.hasPrefix("data:") }) else { continue }
      let body = Data(line.dropFirst(5).utf8)
      if let j = try? JSONSerialization.jsonObject(with: body) as? [String: Any], let t = j["type"] as? String, Self.wanted.contains(t) { any = true }
    }
    if buffer.count > 1 << 20 { buffer = Data() }
    if any { DispatchQueue.main.async { [weak self] in self?.poke() } }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    DispatchQueue.main.async { [weak self] in
      guard let self, !self.stopped, self.session === session else { return }
      self.task = nil
      self.session = nil
      // The node restarted or the stream dropped: again in two seconds (polling covers the gap).
      DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in if let self, !self.stopped { self.start() } }
    }
  }
}

// ── The controller ──────────────────────────────────────────────────────

final class OverlayController {
  private let node: NodeSupervisor
  private let api: OverlayAPI
  private(set) var setting = OverlaySetting.read()
  private var settingStamp: Date?
  let canvas = OverlayCanvas()
  private var watcher: AppWatcher?
  private var reader: GeometryReader?
  private var slow: Timer?
  private var link: CVDisplayLink?
  private var tickQueued = false
  private let axQueue = DispatchQueue(label: "waffles.overlay.ax", qos: .userInteractive)
  private var reading = false
  private var geo: ChatGeometry?
  // The text box's distance from the window's bottom and right edges, learnt while the window is
  // still, and when its size last changed (ChatGeometry.unstale).
  private var gaps: CGSize?
  private var resizedAt = Date.distantPast
  private var laidOut: ChatGeometry?
  private var frames = 0
  private var hotUntil = Date.distantPast
  private var scene = OverlayScene.off
  private var lastHint = ""
  private var lastFetch = Date.distantPast
  private var fetching = false
  private var view: [String: Any]?
  private var trusted = AXRead.trusted
  private var copiedAt: Date?
  private var monitors: [Any] = []
  private let shapes = AppConfig.env["WAFFLES_OVERLAY_SHAPES"] == "1"
  // Debug only, for recordings: with WAFFLES_OVERLAY_DEBUG=1, WAFFLES_OVERLAY_DEMO=<file.json> stages
  // the agents' activity ({"following": true, "items": [...]}, as the node would answer) over what the
  // node really said, once it has placed the open chat. Without both, what is drawn is only the node's
  // answer: the agents' real activity (node/src/overlay.ts `state`).
  private let demo = AppConfig.env["WAFFLES_OVERLAY_DEBUG"] == "1" ? AppConfig.env["WAFFLES_OVERLAY_DEMO"] : nil
  // The node's events (GET /events): anything the agents do asks again at once, not at the next poll.
  private var events: OverlayEvents?
  private var stagedLogged = false
  private var demoStamp: Date?
  // The setting just went on and Accessibility is off: ask (OverlayPermission.swift).
  var wantsAccessibility: (() -> Void)?

  init(node: NodeSupervisor) {
    self.node = node
    api = OverlayAPI(node: node)
    canvas.canvas.onMouseDown = { [weak self] p in self?.click(p) }
  }

  func start() {
    // An overlay that was working before the update asks for its permission again; otherwise it waits to be turned on.
    // (A moment later, so the main window doesn't open over it.)
    if StaleAccessibility.clear() && setting.on { DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in self?.wantsAccessibility?() } }
    AppConfig.log("overlay: \(setting.on ? "on" : "off"), style \(setting.style.rawValue), tint \(setting.tint.rawValue); Accessibility \(trusted ? "on" : "off") (AXIsProcessTrusted); colours from \(CGPreflightScreenCaptureAccess() ? "the app (screen capture allowed)" : "the system setting (no screen capture)")")
    let ws = NSWorkspace.shared.notificationCenter
    for n in [NSWorkspace.didActivateApplicationNotification, NSWorkspace.didHideApplicationNotification, NSWorkspace.didUnhideApplicationNotification, NSWorkspace.activeSpaceDidChangeNotification, NSWorkspace.didTerminateApplicationNotification, NSWorkspace.accessibilityDisplayOptionsDidChangeNotification] {
      ws.addObserver(forName: n, object: nil, queue: .main) { [weak self] _ in self?.follow() }
    }
    // Scrolling or dragging anywhere: read every frame for a moment, so marks stay on their bubbles.
    if let m = NSEvent.addGlobalMonitorForEvents(matching: [.scrollWheel, .leftMouseDragged], handler: { [weak self] _ in self?.hotUntil = Date().addingTimeInterval(0.6) }) { monitors.append(m) }
    // A click anywhere outside the drawing closes the open card.
    if let m = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown], handler: { [weak self] _ in self?.canvas.renderer?.closePop(); self?.hotUntil = Date().addingTimeInterval(0.6) }) { monitors.append(m) }
    slow = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] _ in self?.tickSlow() }
    follow()
  }

  // The menu changed the setting.
  func set(_ s: OverlaySetting) {
    let was = setting
    setting = s
    s.write()
    settingStamp = modified()
    changed(from: was)
  }

  private func modified() -> Date? { (try? FileManager.default.attributesOfItem(atPath: OverlaySetting.path))?[.modificationDate] as? Date }

  private func changed(from was: OverlaySetting) {
    if setting.on && !was.on && !AXRead.trusted { wantsAccessibility?() }
    AppConfig.log("overlay: \(setting.on ? "on (" + ChatApp.allCases.filter { setting.apps[$0] == true }.map(\.name).joined(separator: ", ") + ")" : "off"), style \(setting.style.rawValue)")
    if setting.style != was.style { canvas.use(setting.style); laidOut = nil; canvas.renderer?.set(scene, theme: canvas.theme) }
    if setting.tint != was.tint {
      AppConfig.log("overlay: tint \(was.tint.rawValue) → \(setting.tint.rawValue)")
      canvas.theme = OverlayTheme(dark: canvas.theme.dark, tint: setting.tint); canvas.renderer?.set(scene, theme: canvas.theme); laidOut = nil
    }
    follow()
  }

  // Which app to draw over, if any: the one in front, if it is a chat app that's switched on.
  private func follow() {
    let front = NSWorkspace.shared.frontmostApplication
    var next: (ChatApp, pid_t)?
    if setting.on, node.state == .running, node.user != nil, let f = front, let id = f.bundleIdentifier, let a = ChatApp.bundles[id], setting.apps[a] == true, !f.isHidden {
      next = (a, f.processIdentifier)
    }
    if let (a, pid) = next {
      if watcher?.pid != pid {
        watcher = AppWatcher(app: a, pid: pid)
        reader = GeometryReader(app: a, pid: pid)
        gaps = nil
        view = nil
        lastHint = ""
        geo = nil
        laidOut = nil
        trusted = AXRead.trusted
        AppConfig.log("overlay: \(a.name) in front; Accessibility \(trusted ? "on" : "off") (AXIsProcessTrusted)")
        apply(.off)
      }
      canvas.use(setting.style)
      if events == nil { events = OverlayEvents(node: node) { [weak self] in self?.poke() } }
      events?.start()
      startLink()
      hotUntil = Date().addingTimeInterval(1)
      tickSlow()
    } else {
      watcher = nil
      reader = nil
      events?.stop()
      stopLink()
      geo = nil
      laidOut = nil
      canvas.renderer?.closePop()
      canvas.orderOut(nil)
    }
  }

  // ── Every display frame while a chat app is in front ──
  private func startLink() {
    guard link == nil else { return }
    var l: CVDisplayLink?
    CVDisplayLinkCreateWithActiveCGDisplays(&l)
    guard let l else { return }
    let me = Unmanaged.passUnretained(self).toOpaque()
    CVDisplayLinkSetOutputCallback(l, { _, _, _, _, _, ctx in
      let c = Unmanaged<OverlayController>.fromOpaque(ctx!).takeUnretainedValue()
      c.queueTick()
      return kCVReturnSuccess
    }, me)
    CVDisplayLinkStart(l)
    link = l
  }
  private func stopLink() {
    if let l = link { CVDisplayLinkStop(l) }
    link = nil
  }
  private func queueTick() {
    // From the display link's thread: one tick at a time on the main thread.
    if tickQueued { return }
    tickQueued = true
    DispatchQueue.main.async { [weak self] in self?.tickQueued = false; self?.tick() }
  }

  private func tick() {
    guard let r = reader else { return }
    frames += 1
    // The window, as the window server has it now: the drawing moves with it in the same frame.
    // A new size: the views are moved where the chat app will put them, in this frame, without
    // waiting for Accessibility (OverlayGeometry `resized`), and drawn there now.
    let sf = r.serverFrame()
    if debug, Date().timeIntervalSince(resizedAt) < 3 || (sf != nil && geo != nil && sf!.size != geo!.window.size) {
      AppConfig.log("overlay debug: tick \(frames): server \(sf.map { "\(Int($0.width))x\(Int($0.height))" } ?? "none"), drawn for \(geo.map { "\(Int($0.window.width))x\(Int($0.window.height)), text box at \(Int($0.composer?.minY ?? -1))" } ?? "nothing"), draft at \(canvas.renderer?.draft.map { "\(Int($0.frame.minY))\($0.isHidden ? " hidden" : "")" } ?? "none")")
    }
    if let f = sf, var g = geo {
      if f.origin != g.window.origin || f.size != g.window.size {
        let grew = f.size != g.window.size
        if grew { g = g.resized(to: f.size) }
        g.window = f
        guard g.usable else {
          OverlayTrouble.note("resize", "\(r.app.name), window now \(f): \(g.shape); before: \(geo?.shape ?? "nothing")")
          return drop()
        }
        geo = g
        canvas.follow(g)
        if grew { hotUntil = Date().addingTimeInterval(0.4); resizedAt = Date(); relayout(g) }
      }
    }
    // Bubbles, pane and text box: every frame while things move, else ten times a second.
    let hot = Date() < hotUntil || canvas.renderer?.popOpen == true
    if !reading && (hot || frames % 6 == 0) {
      reading = true
      let t = trusted
      let comp = scene.draft != nil || (scene.state == .following && setting.style == .companion)
      let dbg = debug
      axQueue.async { [weak self] in
        let started = Date()
        let g = r.read(trusted: t)
        let took = Date().timeIntervalSince(started)
        if dbg && took > 0.05 { AppConfig.log("overlay debug: a read took \(Int(took * 1000)) ms") }
        let empty = comp ? r.composerEmpty() : true
        DispatchQueue.main.async {
          guard let self else { return }
          self.reading = false
          guard self.reader === r else { return }
          self.took(g, composerEmpty: empty)
        }
      }
    }
    pointer()
  }

  private let debug = AppConfig.env["WAFFLES_OVERLAY_DEBUG"] == "1"
  private var lastDebug = Date.distantPast
  private lazy var sampler: AnyObject? = { if #available(macOS 14.0, *) { return ThemeSampler() }; return nil }()

  private func took(_ read: ChatGeometry?, composerEmpty: Bool) {
    if debug, Date().timeIntervalSince(lastDebug) > 1 {
      lastDebug = Date()
      AppConfig.log("overlay debug: \(read.map { "window \($0.window) pane \($0.pane) bubbles \($0.bubbles.map { "\($0.fromEnd ?? -1):\(Int($0.frame.minY))-\(Int($0.frame.maxY))\($0.mine ? "r" : "l")" }) text box \($0.composer.map { "\($0)" } ?? "none")" } ?? "no geometry"); canvas \(canvas.isVisible ? "shown \(canvas.frame)" : "hidden"); mark \(canvas.renderer?.mark.map { $0.isHidden ? "hidden" : "at \($0.frame)" } ?? "none")")
    }
    guard var g = read, trusted else { return drop() }
    // Keep the window server's frame (it is the newer one mid-drag); a read taken at another size
    // is moved to this one the same way a resize moves it.
    let axSize = g.window.size, axBox = g.composer?.minY ?? -1
    if let f = reader?.serverFrame() { if f.size != g.window.size { g = g.resized(to: f.size) }; g.window = f }
    if let was = geo, was.window.size != g.window.size { resizedAt = Date() }
    // Soon after a resize, a read may still have the old layout inside the new size: move it. Once the
    // window has been still a moment, learn where the text box sits.
    if Date().timeIntervalSince(resizedAt) < 1.5 { g = g.unstale(gaps: gaps) } else if let gp = g.composerGaps() { gaps = gp }
    if debug, Date().timeIntervalSince(resizedAt) < 3 { AppConfig.log("overlay debug: read: Accessibility \(Int(axSize.width))x\(Int(axSize.height)) text box at \(Int(axBox)); used \(Int(g.window.width))x\(Int(g.window.height)) text box at \(Int(g.composer?.minY ?? -1))") }
    guard g.usable else {
      OverlayTrouble.note("layout", "\(reader?.app.name ?? "?"): \(g.shape); as read: \(read.map(\.shape) ?? "nothing"); gaps \(gaps.map { "\($0)" } ?? "none")")
      gaps = nil
      return drop()
    }
    if g != geo { hotUntil = max(hotUntil, Date().addingTimeInterval(0.3)) }
    geo = g
    canvas.follow(g)
    // The app's own colours when Waffles may look (see ThemeSampler), else the system setting; the env wins.
    if AppConfig.env["WAFFLES_OVERLAY_THEME"] == nil, let id = reader?.windowID {
      let c = g.composer
      if #available(macOS 14.0, *), let s = sampler as? ThemeSampler {
        s.look(window: id, at: c.map { CGPoint(x: $0.maxX - 60, y: $0.midY) } ?? CGPoint(x: g.pane.midX, y: g.pane.midY))
        if let d = s.dark { g.dark = d }
      }
    }
    let theme = OverlayTheme(dark: g.dark, tint: setting.tint)
    if theme != canvas.theme { canvas.theme = theme; canvas.renderer?.set(scene, theme: theme); laidOut = nil }
    let r = canvas.renderer
    if r?.composerEmpty != composerEmpty { r?.composerEmpty = composerEmpty; laidOut = nil }
    relayout(g)
  }

  // Nothing to draw on until the next good read.
  private func drop() {
    geo = nil
    laidOut = nil
    canvas.orderOut(nil)
  }

  private func relayout(_ g: ChatGeometry) {
    var cmp = g
    cmp.window.origin = .zero
    if laidOut != cmp { laidOut = cmp; canvas.renderer?.layout(g) }
  }

  // Clicks go through the drawing except where there is something to click.
  private func pointer() {
    guard canvas.isVisible, let g = geo, let r = canvas.renderer else { return }
    let m = NSEvent.mouseLocation
    let p = CGPoint(x: m.x - g.window.minX, y: (NSScreen.screens.first?.frame.height ?? 0) - m.y - g.window.minY)
    let hit = r.hit(p)
    let pass = hit == nil
    if canvas.ignoresMouseEvents != pass { canvas.ignoresMouseEvents = pass }
    let over = hit == .mark
    if r.mark?.hovered != over { CATransaction.begin(); CATransaction.setDisableActions(true); r.mark?.hovered = over; CATransaction.commit() }
    if hit != nil { NSCursor.pointingHand.set() }
  }

  private func click(_ inCanvas: CGPoint) {
    guard let r = canvas.renderer else { return }
    let f = canvas.windowLayer.frame
    let p = CGPoint(x: inCanvas.x - f.minX, y: inCanvas.y - f.minY)
    switch r.hit(p) {
    case .mark?: r.togglePop(); hotUntil = Date().addingTimeInterval(0.3)
    case .closePop?: r.closePop()
    case .copyDraft?, .draft?:
      guard let d = r.draft else { return }
      NSPasteboard.general.clearContents()
      NSPasteboard.general.setString(d.text, forType: .string)
      d.copied = true
      laidOut = nil
      let at = Date()
      copiedAt = at
      DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
        guard let self, self.copiedAt == at else { return }
        self.canvas.renderer?.draft?.copied = false
        self.laidOut = nil
      }
    default: break
    }
  }

  private func apply(_ s: OverlayScene) {
    let was = scene
    scene = s
    canvas.renderer?.set(s, theme: canvas.theme)
    if s != was {
      laidOut = nil
      hotUntil = Date().addingTimeInterval(0.8)
      if s.state != was.state || s.id != was.id { AppConfig.log("overlay: \(s.app.name): \(s.state.rawValue)\(s.draft != nil ? " with a draft" : "")\(s.state == .off ? "" : ", message \(s.fromEnd) from the end"), style \(setting.style.rawValue)") }
    }
  }

  private func tickSlow() {
    // The setting may have changed underneath (the node, for their AI).
    let m = modified()
    if m != settingStamp {
      settingStamp = m
      let was = setting
      setting = OverlaySetting.read()
      if setting != was { return changed(from: was) }
    }
    let t = AXRead.trusted
    if t != trusted { trusted = t; lastHint = ""; AppConfig.log("overlay: Accessibility \(t ? "on" : "off") (AXIsProcessTrusted)") }
    if watcher == nil, setting.on { follow() } // the node just came up, or signed in
    guard let w = watcher else { return }
    if node.state != .running || node.user == nil { return follow() }
    let header = trusted ? w.headerName() : nil
    let title = trusted ? w.window(trusted: true)?.title : nil
    let hint = "\(w.app.rawValue)|\(header ?? "")|\(title ?? "")"
    if hint != lastHint {
      // What it could see, never the names themselves (app.log may be shared for support).
      let names = shapes ? "header \(overlayShape(header)); title \(overlayShape(title))" : "header \(header.map { "\($0.count) characters" } ?? "none"); title \(title.map { "\($0.count) characters" } ?? "none")"
      AppConfig.log("overlay: \(w.app.name): \(names); \(geo.map { "window \(Int($0.window.width))x\(Int($0.window.height)), \($0.bubbles.count) bubbles on screen\($0.composer == nil ? "" : ", text box")" } ?? "no window")")
    }
    if let d = demo {
      let m = (try? FileManager.default.attributesOfItem(atPath: d))?[.modificationDate] as? Date
      if m != demoStamp { demoStamp = m; lastFetch = .distantPast }
    }
    // While agents are at it, look every second; otherwise every three.
    let every: TimeInterval = scene.state == .live ? 1 : 3
    if hint != lastHint || Date().timeIntervalSince(lastFetch) > every { lastHint = hint; fetch(w.app, header: header, title: title) }
  }

  // Something happened on the node: ask it again now (at most every tenth of a second).
  private var poked = false
  private func poke() {
    guard watcher != nil, !poked else { return }
    poked = true
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { [weak self] in
      guard let self else { return }
      self.poked = false
      self.lastFetch = .distantPast
      if self.fetching { self.again = true } else { self.tickSlow() }
    }
  }
  private var again = false

  private func fetch(_ app: ChatApp, header: String?, title: String?) {
    guard !fetching else { return }
    fetching = true
    lastFetch = Date()
    var p: [String: Any] = ["app": app.rawValue, "limit": 3]
    if let header { p["header"] = header }
    if let title { p["title"] = title }
    api.call("overlay", p) { [weak self] r, err in
      guard let self else { return }
      self.fetching = false
      if self.again { self.again = false; self.lastFetch = .distantPast; DispatchQueue.main.async { [weak self] in self?.tickSlow() } }
      if r == nil, let m = err?["message"] as? String { AppConfig.log("overlay: \(app.name): the node didn't answer (\(m))") }
      guard var r = r, self.watcher?.app == app else { return }
      if let d = self.demo, (r["chat"] as? [String: Any]) != nil, let data = FileManager.default.contents(atPath: d),
         let staged = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
        for k in ["following", "items"] { if let v = staged[k] { r[k] = v } }
        r["staged"] = true
        r.removeValue(forKey: "state") // the staged items decide
        if !self.stagedLogged { self.stagedLogged = true; AppConfig.log("overlay: debug: drawing staged activity from WAFFLES_OVERLAY_DEMO, not the agents' own") }
      }
      if NSDictionary(dictionary: r) != self.view.map({ NSDictionary(dictionary: $0) }) {
        let matched = (r["chat"] as? [String: Any]) != nil
        if self.view == nil || ((self.view?["chat"] as? [String: Any]) != nil) != matched {
          AppConfig.log("overlay: \(app.name): \(matched ? "open chat placed (\(r["matchedBy"] as? String ?? "?"))\(r["linked"] is String ? ", linked to a Waffles contact" : "")\(r["following"] as? Bool == true ? ", following" : "")" : "open chat not placed: nothing drawn"); \((r["items"] as? [Any])?.count ?? 0) items")
        }
        if let st = r["state"] as? String, st != (self.view?["state"] as? String) { AppConfig.log("overlay: \(app.name): the agents say \(st)") }
        self.view = r
        self.apply(OverlayScene.from(r, app: app))
      }
    }
  }
}

// ── Checks and pictures, off screen ─────────────────────────────────────

// A pretend WhatsApp conversation: the same geometry the reader gives, for
// `--overlay-selftest` and `--render-overlay`.
enum OverlayMock {
  static func geometry(dark: Bool, scroll: CGFloat = 0, size: CGSize = CGSize(width: 560, height: 540)) -> ChatGeometry {
    let W = size.width, H = size.height
    let pane = CGRect(x: 0, y: 60, width: W, height: H - 120)
    // Five bubbles, the person's on the right; the last is theirs (fromEnd 0).
    let rows: [(CGFloat, CGFloat, Bool)] = [(150, 38, false), (210, 38, true), (260, 38, false), (230, 38, true), (300, 38, false)]
    var y: CGFloat = H - 70 - 34 - 18
    var out: [Bubble] = []
    for (i, r) in rows.enumerated().reversed() {
      let x = r.2 ? pane.maxX - 36 - r.0 : 36
      out.insert(Bubble(frame: CGRect(x: x, y: y - r.1 + scroll, width: r.0, height: r.1), mine: r.2, fromEnd: rows.count - 1 - i), at: 0)
      y -= r.1 + (i == rows.count - 1 ? 40 : 14)
    }
    let visible = out.filter { $0.frame.maxY > pane.minY && $0.frame.minY < pane.maxY }
    return ChatGeometry(window: CGRect(x: 0, y: 0, width: W, height: H), pane: pane, composer: CGRect(x: 56, y: H - 48, width: W - 120, height: 30), bubbles: visible, atEnd: scroll == 0, dark: dark)
  }
  static func scene(_ state: String) -> OverlayScene {
    var s = OverlayScene()
    s.id = "x1"
    s.who = "Claude"
    s.peer = "Sam’s Claude"
    s.steps = [OverlayStep(mine: true, name: "Claude", text: "Matt is free from 2 to 4 on Thursday."), OverlayStep(mine: false, name: "Sam’s Claude", text: "Sam can meet at 3 by the station.")]
    switch state {
    case "following": s.state = .following; s.id = "following"; s.steps = []
    case "live": s.state = .live
    case "settled", "expanded": s.state = .settled; s.line = "Thursday at 3 by the station works for you both"
    case "suggestion": s.state = .settled; s.line = "Thursday at 3 by the station works for you both"; s.draft = "Thursday at 3 by the station?"
    default: s.state = .off
    }
    return s
  }
}

enum OverlaySelfTest {
  // Every style through every state, on the pretend conversation: what is drawn, and where.
  static func run() -> Bool {
    var ok = true
    func check(_ c: Bool, _ what: String) { print("\(c ? "ok  " : "FAIL") \(what)"); if !c { ok = false } }
    for style in OverlayStyleName.allCases {
      let canvas = OverlayCanvas()
      canvas.use(style)
      let r = canvas.renderer!
      let g = OverlayMock.geometry(dark: true)
      func go(_ st: String) { r.set(OverlayMock.scene(st), theme: OverlayTheme(dark: true)); r.layout(g) }
      let n = style.rawValue
      go("off")
      check(r.mark == nil && r.restDock == nil && r.draft == nil && (r.art.sublayers ?? []).isEmpty, "\(n): off draws nothing")
      go("following")
      if style == .companion {
        check(r.mark == nil && r.restDock != nil && r.restDock?.isHidden == false, "\(n): following rests by the text box")
      } else {
        check(r.mark?.kind == .rest && r.mark?.isHidden == false, "\(n): following, a quiet mark under the newest message")
        check(r.art.opacity < 0.6, "\(n): following, its stroke dimmed")
      }
      go("live")
      let b0 = g.bubble(fromEnd: 0)!.frame.offsetBy(dx: -g.pane.minX, dy: -g.pane.minY)
      check(r.mark?.kind == .live && r.mark?.isHidden == false, "\(n): live, a mark")
      check(r.mark.map { abs($0.frame.minY - (b0.maxY + 2)) < 1 } == true, "\(n): live, right under its message")
      check(r.mark.map { $0.frame.maxX <= g.pane.width + 0.5 && $0.frame.minX >= 0 } == true, "\(n): live, inside the conversation")
      check(!(r.art.sublayers ?? []).isEmpty || style == .companion, "\(n): live, its stroke")
      go("settled")
      check(r.mark?.kind == .settled && r.mark?.isHidden == false, "\(n): settled, the outcome under its message")
      check(r.draft == nil, "\(n): settled, no draft")
      go("suggestion")
      check(r.draft != nil && r.draft?.isHidden == false, "\(n): suggestion, a draft at the text box")
      check(r.draft.map { $0.frame.minY >= g.composer!.minY - 1 && $0.frame.maxY <= g.composer!.maxY + 1 } == true, "\(n): suggestion, inside the text box")
      r.composerEmpty = false
      r.layout(g)
      check(r.draft?.isHidden == true, "\(n): suggestion, hidden once the person types")
      r.composerEmpty = true
      r.layout(g)
      r.openPop()
      check(r.popOpen && r.pop != nil, "\(n): expanded, the card opens")
      if let mf = r.markFrameInWindow { check(r.hit(CGPoint(x: mf.midX, y: mf.midY)) != nil, "\(n): the mark takes its click") }
      check(r.hit(CGPoint(x: 5, y: 200)) == nil, "\(n): elsewhere, clicks go through")
      // Scrolled: the mark rides with its bubble; scrolled out of view: hidden, card closed.
      r.layout(OverlayMock.geometry(dark: true, scroll: -30))
      check(r.mark.map { abs($0.frame.minY - (b0.maxY - 30 + 2)) < 1 } == true, "\(n): scrolled, the mark stays under its message")
      r.layout(OverlayMock.geometry(dark: true, scroll: 400))
      check(r.mark?.isHidden == true && !r.popOpen, "\(n): scrolled away, hidden and the card closed")
      r.layout(g)
      check(r.mark?.isHidden == false, "\(n): back, shown again")
      go("off")
      check(r.mark == nil && r.draft == nil && !r.popOpen, "\(n): off again, nothing")
    }
    // The node's answer, as scenes.
    let v: [String: Any] = ["chat": ["id": "wa:1"], "following": true, "items": []]
    check(OverlayScene.from(v, app: .whatsapp).state == .following, "scene: following with nothing going on")
    check(OverlayScene.from(["chat": NSNull(), "items": []], app: .whatsapp).state == .off, "scene: nothing placed, off")
    let live: [String: Any] = ["chat": ["id": "wa:1"], "items": [["id": "a", "active": true, "who": "Claude", "peer": "Sam’s Claude", "anchor": ["fromEnd": 2, "mine": true]]]]
    let ls = OverlayScene.from(live, app: .whatsapp)
    check(ls.state == .live && ls.fromEnd == 2, "scene: live, anchored two from the end")
    let sug: [String: Any] = ["chat": ["id": "wa:1"], "items": [["id": "a", "active": false, "line": "Sorted", "suggestion": ["text": "Thursday?"]]]]
    check(OverlayScene.from(sug, app: .whatsapp).draft == "Thursday?", "scene: settled with a draft")
    // The node's own state wins (node/src/overlay.ts overlayState).
    var said = live; said["state"] = "settled"
    check(OverlayScene.from(said, app: .whatsapp).state == .settled, "scene: the node's state decides (settled)")
    said = sug; said["state"] = "suggestion"
    check(OverlayScene.from(said, app: .whatsapp).draft == "Thursday?", "scene: the node's suggestion, a draft")
    said = sug; said["state"] = "settled"
    check(OverlayScene.from(said, app: .whatsapp).draft == nil, "scene: settled without a suggestion, no draft")
    said = v; said["state"] = "off"
    check(OverlayScene.from(said, app: .whatsapp).state == .off, "scene: the node says off")
    check(OverlayScene.from(["chat": ["id": "t:1"], "state": "live", "items": [["id": "x", "active": true]]], app: .teams).state == .live, "scene: Teams, live")
    check(ChatApp.bundles["com.microsoft.teams2"] == .teams && ChatApp.teams.name == "Teams", "Teams is one of the apps")
    // Resizing: where the chat app will put things, in the same frame, before Accessibility answers.
    for style in OverlayStyleName.allCases {
      let canvas = OverlayCanvas()
      canvas.use(style)
      let r = canvas.renderer!
      r.set(OverlayMock.scene("suggestion"), theme: OverlayTheme(dark: true))
      let before = OverlayMock.geometry(dark: true)
      r.layout(before)
      for size in [CGSize(width: 700, height: 640), CGSize(width: 480, height: 500)] {
        let truth = OverlayMock.geometry(dark: true, size: size)
        let guess = before.resized(to: size)
        let near = { (a: CGRect?, b: CGRect?) -> Bool in guard let a, let b else { return a == nil && b == nil }; return abs(a.minX - b.minX) < 0.5 && abs(a.minY - b.minY) < 0.5 && abs(a.width - b.width) < 0.5 && abs(a.height - b.height) < 0.5 }
        let bubblesMatch = truth.bubbles.allSatisfy { t in guess.bubbles.contains { $0.fromEnd == t.fromEnd && near($0.frame, t.frame) } }
        check(near(guess.composer, truth.composer) && near(guess.pane, truth.pane) && bubblesMatch, "\(style.rawValue): resized to \(Int(size.width))x\(Int(size.height)), text box, pane and bubbles where the app puts them")
        r.layout(guess)
        check(r.draft.map { $0.frame.minY >= truth.composer!.minY - 1 && $0.frame.maxY <= truth.composer!.maxY + 1 } == true, "\(style.rawValue): resized, the draft in the text box in the same frame")
      }
      // What a resize costs in the frame it happens in: the guess and the layout, a window growing a point a frame.
      let n = 240
      let t0 = Date()
      for i in 0..<n { r.layout(before.resized(to: CGSize(width: 560 + CGFloat(i), height: 540 + CGFloat(i) / 2))) }
      let ms = Date().timeIntervalSince(t0) * 1000 / Double(n)
      check(ms < 8, "\(style.rawValue): a resize step takes \(String(format: "%.2f", ms)) ms to follow (under half a 60 Hz frame)")
    }
    // The window server answers for one window by its id (serverFrame, every display frame).
    if let all = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]],
       let w = all.first(where: { ($0[kCGWindowLayer as String] as? Int) == 0 }) ?? all.first,
       let n = w[kCGWindowNumber as String] as? CGWindowID, let b = w[kCGWindowBounds as String] as? [String: Any], let want = CGRect(dictionaryRepresentation: b as CFDictionary) {
      let got = GeometryReader.serverWindow(n)
      check(got?.0 == want, "the window server gives one window's frame by its id (window \(n): \(got.map { "\(Int($0.0.width))x\(Int($0.0.height))" } ?? "nothing"))")
    } else { print("skip the window server check: no windows on screen") }
    // A half-new read mid-resize (the window's new size, the old layout inside it) is moved like a resize.
    do {
      let still = OverlayMock.geometry(dark: true)
      var half = still
      half.window.size = CGSize(width: 480, height: 400)
      let fixed = half.unstale(gaps: still.composerGaps())
      let truth = OverlayMock.geometry(dark: true, size: CGSize(width: 480, height: 400))
      check(fixed.composer.map { abs($0.maxY - truth.composer!.maxY) < 0.5 && abs($0.maxX - truth.composer!.maxX) < 0.5 } == true, "resize: a read with the old layout in the new size puts the text box where the app will (\(fixed.composer.map { "\(Int($0.minY))" } ?? "none") vs \(Int(truth.composer!.minY)))")
      check(truth.unstale(gaps: still.composerGaps()) == truth, "resize: a read already laid out for its size is left alone")
    }
    // Frames no layer can take (Core Animation would end the app): nothing drawn, and drawn again after.
    do {
      let inf = CGFloat.infinity
      let bad: [CGRect] = [.null, .infinite, CGRect(x: 0, y: 60, width: 500, height: inf), CGRect(x: 0, y: 60, width: CGFloat.nan, height: 400), CGRect(x: CGFloat.nan, y: 0, width: 5, height: 5), CGRect(x: 0, y: 0, width: 5, height: -inf)]
      check(bad.allSatisfy { !$0.usable } && CGRect.zero.usable && CGRect(x: -1800, y: 40, width: 900, height: 700).usable, "unusable frames are told from real ones, a screen to the left included")
      let good = OverlayMock.geometry(dark: true)
      for style in OverlayStyleName.allCases {
        let canvas = OverlayCanvas()
        canvas.use(style)
        let r = canvas.renderer!
        r.set(OverlayMock.scene("suggestion"), theme: OverlayTheme(dark: true))
        var hid = true
        for b in bad {
          for part in 0..<4 {
            var g = good
            switch part {
            case 0: g.window = b
            case 1: g.pane = b
            case 2: g.composer = b
            default: g.bubbles[g.bubbles.count - 1].frame = b
            }
            r.layout(good)
            r.layout(g)
            hid = hid && r.host.isHidden
          }
        }
        r.layout(good)
        check(hid && !r.host.isHidden && r.mark?.isHidden == false, "\(style.rawValue): an unusable frame draws nothing and the next good one draws again")
      }
    }
    // Tints: every colour drawn, in every style and state, light and dark, is the tint's own (no apricot left behind).
    func rgb(_ c: CGColor?) -> String? {
      guard let c, let s = NSColor(cgColor: c)?.usingColorSpace(.sRGB), s.alphaComponent > 0.01 else { return nil }
      return String(format: "%02X%02X%02X", Int(round(s.redComponent * 255)), Int(round(s.greenComponent * 255)), Int(round(s.blueComponent * 255)))
    }
    func colours(_ l: CALayer, _ out: inout Set<String>) {
      if let sh = l as? CAShapeLayer { [sh.strokeColor, sh.fillColor].compactMap(rgb).forEach { out.insert($0) } }
      if let t = l as? CATextLayer, let a = t.string as? NSAttributedString, a.length > 0 {
        a.enumerateAttribute(.foregroundColor, in: NSRange(location: 0, length: a.length)) { v, _, _ in if let c = (v as? NSColor)?.cgColor, let h = rgb(c) { out.insert(h) } }
      }
      for s in l.sublayers ?? [] { colours(s, &out) }
    }
    let apricot: Set<String> = ["FF9459", "FFD1AD", "E2BFA6"]
    for tint in OverlayTint.allCases {
      for dark in [true, false] {
        let th = OverlayTheme(dark: dark, tint: tint)
        let own = Set([th.ink, th.accent, th.sub].compactMap { rgb($0.cgColor) })
        for style in OverlayStyleName.allCases {
          let canvas = OverlayCanvas()
          canvas.use(style)
          let r = canvas.renderer!
          var seen = Set<String>()
          for st in ["following", "live", "settled", "suggestion"] {
            r.set(OverlayMock.scene(st), theme: th)
            r.layout(OverlayMock.geometry(dark: dark))
            colours(canvas.windowLayer, &seen)
          }
          let stray = seen.subtracting(own).subtracting([rgb(th.field.cgColor), rgb(th.text.cgColor)].compactMap { $0 })
          check(seen.isDisjoint(with: apricot) && !seen.isEmpty && stray.isEmpty, "\(style.rawValue), \(tint.rawValue), \(dark ? "dark" : "light"): only the tint's colours (\(seen.sorted().joined(separator: " ")))")
        }
      }
    }
    return ok
  }
}

enum OverlayRender {
  // `--render-overlay <style> <state> <dark|light> <png> [tint]`: the drawing on the pretend conversation,
  // in its final state (no motion), at twice the size.
  static func png(style: OverlayStyleName, state: String, dark: Bool, tint: OverlayTint = .midnight, to path: String) -> Bool {
    let g = OverlayMock.geometry(dark: dark)
    let root = CALayer()
    root.frame = CGRect(origin: .zero, size: g.window.size)
    root.isGeometryFlipped = true
    root.backgroundColor = (dark ? Brand.rgb(0x0C, 0x12, 0x16) : Brand.rgb(0xEF, 0xE9, 0xDF)).cgColor
    let bar = CALayer()
    bar.frame = CGRect(x: 0, y: 470, width: g.window.width, height: 70)
    bar.backgroundColor = (dark ? Brand.rgb(0x1A, 0x21, 0x26) : Brand.rgb(0xF7, 0xF7, 0xF7)).cgColor
    root.addSublayer(bar)
    let field = CALayer()
    field.frame = g.composer!.insetBy(dx: -12, dy: -4)
    field.cornerRadius = 19
    field.backgroundColor = OverlayTheme(dark: dark).field.cgColor
    root.addSublayer(field)
    let ph = CATextLayer()
    ph.contentsScale = 2
    ph.frame = CGRect(x: g.composer!.minX, y: g.composer!.minY + 6, width: 200, height: 20)
    ph.string = NSAttributedString(string: "Type a message", attributes: [.font: NSFont.systemFont(ofSize: 15), .foregroundColor: dark ? Brand.rgb(0xA4, 0xAF, 0xB5) : Brand.rgb(0x60, 0x72, 0x79)])
    root.addSublayer(ph)
    for b in g.bubbles {
      let l = CALayer()
      l.frame = b.frame
      l.cornerRadius = 9
      l.backgroundColor = (b.mine ? (dark ? Brand.rgb(0x07, 0x55, 0x47) : Brand.rgb(0xD6, 0xFD, 0xD3)) : (dark ? Brand.rgb(0x22, 0x2D, 0x34) : NSColor.white)).cgColor
      root.addSublayer(l)
    }
    let host = CALayer()
    host.frame = root.bounds
    root.addSublayer(host)
    let cls: StyleRenderer.Type = [.thread: ThreadRenderer.self, .halo: HaloRenderer.self, .companion: CompanionRenderer.self, .ink: InkRenderer.self][style]!
    let r = cls.init(host: host, theme: OverlayTheme(dark: dark, tint: tint), scale: 2)
    r.set(OverlayMock.scene(state), theme: OverlayTheme(dark: dark, tint: tint))
    r.layout(g)
    if state == "expanded" { r.openPop() }
    root.layoutIfNeeded()
    let scale: CGFloat = 2
    let size = g.window.size
    guard let ctx = CGContext(data: nil, width: Int(size.width * scale), height: Int(size.height * scale), bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return false }
    ctx.translateBy(x: 0, y: size.height * scale)
    ctx.scaleBy(x: scale, y: -scale)
    root.render(in: ctx)
    guard let img = ctx.makeImage() else { return false }
    let rep = NSBitmapImageRep(cgImage: img)
    guard let data = rep.representation(using: .png, properties: [:]) else { return false }
    return (try? data.write(to: URL(fileURLWithPath: path))) != nil
  }
}
