// The window: every chat in one place. It shows the node's own page (the
// same sidebar Claude shows, in its full layout: chat list beside the open
// chat) in a web view, under a transparent title bar so the page's two
// columns run to the top of the window like a Mac sidebar.

import AppKit
import WebKit

// What we add to the page so it sits well in a Mac window: room for the
// traffic lights and the title-bar strip (which drags the window), and no
// rubber-banding of the whole page.
private let shellCSS = """
html, body { overscroll-behavior: none; }
:root[data-shell="mac"] #waffles[data-layout="full"] .l-head { padding-top: 46px; }
:root[data-shell="mac"] #waffles[data-layout="full"] .chat { padding-top: 22px; }
:root[data-shell="mac"] #waffles:not([data-layout="full"]) { padding-top: 30px; }
:root[data-shell="mac"] .l-title, :root[data-shell="mac"] .ch { cursor: default; -webkit-user-select: none; }
"""

// Where the window can be grabbed. The page fills the window right up under
// the transparent title bar, so the web view gets every click there and the
// title bar never sees one to drag with. The page's headers (the chat list's
// and the open chat's) and a strip along the top are the window's title bar:
// this tells the window where they are, minus the buttons, fields and links in
// them, whenever the page lays out again (the way -webkit-app-region works in
// other shells). Only this window adds it: the same page in other hosts is
// untouched.
private let dragRegionsJS = """
(() => {
  const STRIP = \(Int(ShellWindow.dragStrip));
  const HEADS = '.l-head, .ch'; // under the year on WhatsApp (.wrapped), only the strip
  const LIVE = 'a[href], button, input, select, textarea, label, summary, [role=button], [role=switch], [role=tab], [role=menuitem], [contenteditable=""], [contenteditable=true], .menu:not([hidden]), .notice';
  const box = (r) => [r.left, r.top, r.width, r.height];
  const shown = (r) => r.width > 0 && r.height > 0;
  let queued = false, last = '';
  const send = () => {
    queued = false;
    const drag = (document.querySelector('.wrapped') ? [] : [...document.querySelectorAll(HEADS)]).map((e) => e.getBoundingClientRect()).filter(shown);
    const keep = [...document.querySelectorAll(LIVE)].filter((e) => e.closest(HEADS) || e.getBoundingClientRect().top < STRIP)
      .map((e) => e.getBoundingClientRect()).filter(shown);
    const msg = JSON.stringify({ drag: drag.map(box), keep: keep.map(box) });
    if (msg === last) return;
    last = msg;
    webkit.messageHandlers.dragRegions.postMessage(msg);
  };
  const soon = () => { if (!queued) { queued = true; requestAnimationFrame(send); } };
  new MutationObserver(soon).observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
  new ResizeObserver(soon).observe(document.documentElement);
  addEventListener('resize', soon);
  addEventListener('scroll', soon, true);
  soon();
})();
"""

// A window that may sit off every screen: how the build takes its pictures
// without putting anything in front of whoever is using the Mac.
final class ShellWindow: NSWindow {
  static let offscreen = AppConfig.args.contains("--snapshot") || AppConfig.args.contains("--snapshot-guide") || AppConfig.args.contains("--render-guide") || AppConfig.args.contains("--render-overlay-guide") || AppConfig.args.contains("--render-overlay") || AppConfig.args.contains("--overlay-selftest")
  // `--show-guide`: only the permission window, on screen (no node, no menu-bar item, no move to /Applications).
  static let guideOnly = AppConfig.args.contains("--show-guide")
  // How tall the always-draggable strip along the top is (the title bar's height).
  static let dragStrip: CGFloat = 28

  // Is this mouse-down on part of the window that moves it? (MainWindowController answers.)
  var grabsWindow: ((NSEvent) -> Bool)?

  // A press there moves the window, and a double-click does what the title bar's would.
  // Taken before the web view sees it, so the page never starts a selection there.
  override func sendEvent(_ event: NSEvent) {
    if event.type == .leftMouseDown, let grabsWindow, grabsWindow(event) {
      if event.clickCount == 2 { titleBarDoubleClick() } else if event.clickCount == 1 { performDrag(with: event) }
      return
    }
    super.sendEvent(event)
  }

  // Put the window back where it was left. AppKit restores the size but
  // re-centres a window last left on another display onto the main one (seen
  // on macOS 26 with a portrait display beside the built-in one), so place it
  // ourselves while its title bar still lands on a display that is connected.
  func restoreFrame(saved: String?) {
    let n = (saved ?? "").split(separator: " ").compactMap { Double($0) }
    guard n.count >= 4 else { return }
    let f = NSRect(x: n[0], y: n[1], width: max(n[2], minSize.width), height: max(n[3], minSize.height))
    let titleBar = NSRect(x: f.minX, y: f.maxY - Self.dragStrip, width: f.width, height: Self.dragStrip)
    guard NSScreen.screens.contains(where: { $0.visibleFrame.intersection(titleBar).width >= 80 }) else { return }
    setFrame(f, display: false)
  }

  // System Settings › Desktop & Dock › "Double-click a window's title bar to".
  private func titleBarDoubleClick() {
    let g = UserDefaults.standard
    switch g.string(forKey: "AppleActionOnDoubleClick") {
    case "None": return
    case "Minimize": performMiniaturize(nil)
    case nil where g.bool(forKey: "AppleMiniaturizeOnDoubleClick"): performMiniaturize(nil)
    default: performZoom(nil) // "Maximize" (the default) and "Fill"
    }
  }

  override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect {
    Self.offscreen ? frameRect : super.constrainFrameRect(frameRect, to: screen)
  }
  func parkOffscreen() {
    // One pixel of it stays on a screen corner: the window server only draws windows that touch a screen.
    let f = NSScreen.main?.frame ?? .zero
    setFrameOrigin(NSPoint(x: f.maxX - 1, y: f.minY - frame.height + 1))
    orderFrontRegardless()
  }
}

final class MainWindowController: NSObject, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
  let window: NSWindow
  private let web: WKWebView
  // The page's drag regions and the controls inside them, in the web view's (flipped) coordinates.
  private var dragRects: [NSRect] = []
  private var keepRects: [NSRect] = []
  private let cover = CoverView()
  private let note = NoteBar()
  private var webToBottom: NSLayoutConstraint!
  private var webToNote: NSLayoutConstraint!
  private var updating = false
  var noteShown: Bool { !note.isHidden }
  private var loadedBase: String?
  private var failed = false
  var onVisibility: ((Bool) -> Void)?
  var onResume: (() -> Void)?
  // The page's update button and settings (ui/src/desktop.js): what it asked for, {op, id, on}.
  var onDesktop: (([String: Any]) -> Void)?
  private var desktopSent = ""
  private var pageReady = false
  private var yearWaiting = false

  override init() {
    let w = ShellWindow(contentRect: NSRect(x: 0, y: 0, width: 1080, height: 720),
                     styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
    w.title = "Waffles"
    w.titleVisibility = .hidden
    w.titlebarAppearsTransparent = true
    w.isReleasedWhenClosed = false
    w.minSize = NSSize(width: 400, height: 500) // under 500 the page draws its small card, without the header and its settings
    w.backgroundColor = Brand.paper
    w.tabbingMode = .disallowed
    w.center()
    if !ShellWindow.offscreen {
      let name = "waffles.main.\(AppConfig.homeId)"
      w.setFrameAutosaveName(name) // saves every move and resize, and restores the size
      w.restoreFrame(saved: UserDefaults.standard.string(forKey: "NSWindow Frame \(name)"))
    }

    let conf = WKWebViewConfiguration()
    conf.websiteDataStore = .nonPersistent() // the page keeps nothing; the node has it all
    let js = "document.documentElement.dataset.shell='mac';var s=document.createElement('style');s.textContent=\(jsString(shellCSS));document.head.appendChild(s);"
    conf.userContentController.addUserScript(WKUserScript(source: js, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
    conf.userContentController.addUserScript(WKUserScript(source: dragRegionsJS, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
    web = WKWebView(frame: .zero, configuration: conf)
    web.setValue(false, forKey: "drawsBackground") // no white flash before the page paints
    web.allowsBackForwardNavigationGestures = false
    window = w
    super.init()

    web.navigationDelegate = self
    web.uiDelegate = self
    w.delegate = self
    conf.userContentController.add(WeakScriptHandler(self), name: "dragRegions")
    conf.userContentController.add(WeakScriptHandler(self), name: "desktop")
    w.grabsWindow = { [weak self] e in self?.grabsWindow(e) ?? false }
    // The page, the cover over it, and under both the update note when there is one.
    let root = NSView()
    for v in [web, cover, note] as [NSView] {
      v.translatesAutoresizingMaskIntoConstraints = false
      root.addSubview(v)
    }
    webToBottom = web.bottomAnchor.constraint(equalTo: root.bottomAnchor)
    webToNote = web.bottomAnchor.constraint(equalTo: note.topAnchor)
    NSLayoutConstraint.activate([
      web.topAnchor.constraint(equalTo: root.topAnchor), webToBottom,
      web.leadingAnchor.constraint(equalTo: root.leadingAnchor), web.trailingAnchor.constraint(equalTo: root.trailingAnchor),
      cover.topAnchor.constraint(equalTo: web.topAnchor), cover.bottomAnchor.constraint(equalTo: web.bottomAnchor),
      cover.leadingAnchor.constraint(equalTo: web.leadingAnchor), cover.trailingAnchor.constraint(equalTo: web.trailingAnchor),
      note.bottomAnchor.constraint(equalTo: root.bottomAnchor),
      note.leadingAnchor.constraint(equalTo: root.leadingAnchor), note.trailingAnchor.constraint(equalTo: root.trailingAnchor),
    ])
    note.isHidden = true
    w.contentView = root
    cover.button.target = self
    cover.button.action = #selector(resumePressed)
  }

  @objc private func resumePressed() { onResume?() }

  // ── Moving the window ───────────────────────────────────────────────────

  func userContentController(_ c: WKUserContentController, didReceive message: WKScriptMessage) {
    // Only the node's own page may press the app's buttons, never a frame inside it.
    if message.name == "desktop" {
      guard message.frameInfo.isMainFrame, isOurs(message.frameInfo.request.url), let m = message.body as? [String: Any] else { return }
      if m["op"] as? String == "hello" { // a fresh page has nothing yet
        desktopSent = ""
        pageReady = true
        if yearWaiting { playYear() }
      }
      onDesktop?(m)
      return
    }
    guard message.name == "dragRegions", let s = message.body as? String, let d = s.data(using: .utf8),
          let j = try? JSONSerialization.jsonObject(with: d) as? [String: [[Double]]] else { return }
    let rects = { (k: String) in (j[k] ?? []).compactMap { $0.count == 4 ? NSRect(x: $0[0], y: $0[1], width: $0[2], height: $0[3]) : nil } }
    dragRects = rects("drag")
    keepRects = rects("keep")
  }

  // On the page: the top strip or a header, and not one of the controls in them.
  // Anywhere native (the traffic lights, the cover's button, the update note) keeps its own clicks.
  private func grabsWindow(_ e: NSEvent) -> Bool {
    guard let frame = window.contentView?.superview, let hit = frame.hitTest(frame.convert(e.locationInWindow, from: nil)) else { return false }
    let p = web.convert(e.locationInWindow, from: nil) // flipped: y from the top, as the page measures
    let inStrip = p.y >= 0 && p.y < ShellWindow.dragStrip
    if !cover.isHidden {
      return inStrip && (hit === cover || (hit.isDescendant(of: cover) && !(hit is NSControl)))
    }
    guard hit === web || hit.isDescendant(of: web) else { return false }
    let z = web.pageZoom
    let css = NSPoint(x: p.x / z, y: p.y / z)
    if keepRects.contains(where: { $0.contains(css) }) { return false }
    return inStrip || dragRects.contains(where: { $0.contains(css) })
  }

  // ── Updates ─────────────────────────────────────────────────────────────

  // "Updated to Waffles 0.3.0", what changed, Got It. Once (UpdateNote).
  func showNote(_ n: UpdateNote.Note, onDismiss: @escaping () -> Void) {
    note.onDismiss = { [weak self] in self?.hideNote(); onDismiss() }
    note.show(n)
    webToBottom.isActive = false
    webToNote.isActive = true
  }

  func hideNote() {
    note.isHidden = true
    webToNote.isActive = false
    webToBottom.isActive = true
  }

  // The moment before an update swaps the app: say so instead of going blank.
  func showUpdating(_ version: String, renamed: Bool) {
    updating = true
    cover.show("Updating Waffles…", detail: renamed ? "Installing \(version). The app's name changes; your chats and permissions stay." : "Installing Waffles \(version). Back in a few seconds.", button: nil)
  }

  func endUpdating() {
    guard updating else { return }
    updating = false
    loadedBase = nil
  }

  func show() {
    if ShellWindow.offscreen { return (window as! ShellWindow).parkOffscreen() }
    NSApp.setActivationPolicy(.regular)
    NSApp.activate(ignoringOtherApps: true)
    window.makeKeyAndOrderFront(nil)
    onVisibility?(true)
  }

  var isVisible: Bool { window.isVisible }

  // Closing the window leaves Waffles running in the menu bar.
  func windowWillClose(_ notification: Notification) {
    NSApp.setActivationPolicy(.accessory)
    // After the close: until then the window still counts as visible, and a waiting update would not install.
    DispatchQueue.main.async { [weak self] in self?.onVisibility?(false) }
  }

  // Follow the node: load its page when it is up, cover the window when it isn't.
  func update(node: NodeSupervisor) {
    if updating { return } // "Updating Waffles…" stays until the app starts again
    switch node.state {
    case .running:
      guard let base = node.baseURL else { return }
      if loadedBase != base || failed {
        loadedBase = base
        failed = false
        var req = URLRequest(url: URL(string: base + "/")!)
        req.cachePolicy = .reloadIgnoringLocalCacheData
        // The node serves its page, with the panel key for the person's own
        // actions, only to a caller holding the local token (node/src/api.ts).
        req.setValue(node.api.token, forHTTPHeaderField: "x-waffles-token")
        pageReady = false
        web.load(req)
      }
      cover.isHidden = true
    case .starting:
      // Keep showing a page that is already up (the node may only be busy).
      if loadedBase == nil || failed { cover.show("Starting Waffles…", detail: "Your chats will be here in a moment.", button: nil) }
    case .paused:
      loadedBase = nil
      cover.show("Waffles is paused", detail: "Nothing is being read while it's paused. Your AI can't see new messages until you resume.", button: "Resume")
    case .missing:
      loadedBase = nil
      cover.show("Waffles is incomplete", detail: "Part of the app is missing. Install it again from waffles.to.", button: nil)
    }
  }

  func reload() {
    failed = true
    loadedBase = nil
  }

  // ── Web view ────────────────────────────────────────────────────────────
  private func isOurs(_ url: URL?) -> Bool {
    guard let url, let base = loadedBase, let b = URL(string: base) else { return false }
    return url.host == b.host && url.port == b.port
  }

  // Links to anywhere else (sign-in, invites, links in messages) open in the browser.
  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    let url = action.request.url
    if isOurs(url) || url?.scheme == "about" || url?.scheme == "blob" || url?.scheme == "data" { return decisionHandler(.allow) }
    if let url, ["http", "https", "mailto"].contains(url.scheme ?? ""), action.navigationType == .linkActivated || action.targetFrame == nil { NSWorkspace.shared.open(url) }
    decisionHandler(.cancel)
  }

  // window.open(…)
  func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
    if let url = action.request.url, ["http", "https", "mailto"].contains(url.scheme ?? "") { NSWorkspace.shared.open(url) }
    return nil
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { failed = true }
  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { failed = true }

  // confirm() and alert() from the page, as sheets.
  func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
    let a = NSAlert()
    a.messageText = message
    a.beginSheetModal(for: window) { _ in completionHandler() }
  }
  func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
    let a = NSAlert()
    a.messageText = message
    a.addButton(withTitle: "OK")
    a.addButton(withTitle: "Cancel")
    a.beginSheetModal(for: window) { r in completionHandler(r == .alertFirstButtonReturn) }
  }
  // Attaching a file.
  func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
    let p = NSOpenPanel()
    p.allowsMultipleSelection = parameters.allowsMultipleSelection
    p.beginSheetModal(for: window) { r in completionHandler(r == .OK ? p.urls : nil) }
  }

  // For the build's own screenshots (`--snapshot`).
  func loadForSnapshot(_ url: URL) {
    loadedBase = "\(url.scheme ?? "file")://\(url.host ?? "")" + (url.port.map { ":\($0)" } ?? "")
    cover.isHidden = true
    if url.isFileURL { web.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent()) } else { web.load(URLRequest(url: url)) }
  }
  // Tell the page what its update button and settings should show, when that changed.
  func showDesktop(_ state: [String: Any]) {
    guard let d = try? JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]), let json = String(data: d, encoding: .utf8), json != desktopSent else { return }
    desktopSent = json
    web.evaluateJavaScript("window.wafflesDesktop && window.wafflesDesktop(\(json)); 0", completionHandler: nil)
  }

  // The year on WhatsApp (ui/src/wrapped.js): now, or as soon as the page is up.
  func playYear() {
    yearWaiting = !pageReady
    if pageReady { evaluate("window.wafflesWrapped && window.wafflesWrapped(); 0") }
  }

  func evaluate(_ js: String) { web.evaluateJavaScript(js, completionHandler: nil) }
}

// The content controller keeps its handlers; this keeps it from keeping the window's controller.
private final class WeakScriptHandler: NSObject, WKScriptMessageHandler {
  weak var target: WKScriptMessageHandler?
  init(_ t: WKScriptMessageHandler) { target = t }
  func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) { target?.userContentController(c, didReceive: m) }
}

private func jsString(_ s: String) -> String {
  let d = try! JSONSerialization.data(withJSONObject: [s])
  let a = String(data: d, encoding: .utf8)!
  return String(a.dropFirst().dropLast())
}

// What the window shows while there is no page: the wordmark, a heading
// (Georgia, its last words in italic oxblood), a line, maybe a button.
final class CoverView: NSView {
  private let title = NSTextField(labelWithString: "")
  private let detail = NSTextField(wrappingLabelWithString: "")
  let button = PaperButton("", target: nil, action: nil, primary: true)

  override init(frame: NSRect) {
    super.init(frame: frame)
    wantsLayer = true
    // The soft wordmark (Resources/Wordmark.png, from shared/brand.js); the name in Helvetica Neue if it's missing.
    let mark: NSView
    if let wm = Bundle.main.image(forResource: "Wordmark") {
      let w: CGFloat = 148, h = (148 * wm.size.height / max(wm.size.width, 1)).rounded()
      wm.size = NSSize(width: w, height: h)
      let v = NSImageView(image: wm)
      v.imageScaling = .scaleProportionallyUpOrDown
      v.translatesAutoresizingMaskIntoConstraints = false
      v.widthAnchor.constraint(equalToConstant: w).isActive = true
      v.heightAnchor.constraint(equalToConstant: h).isActive = true
      v.setAccessibilityLabel("Waffles")
      mark = v
    } else {
      let t = NSTextField(labelWithString: "waffles")
      t.font = Brand.text(30, .bold)
      t.textColor = Brand.ink
      mark = t
    }
    title.alignment = .center
    title.setAccessibilityRole(.staticText)
    detail.alignment = .center
    detail.isSelectable = false
    detail.preferredMaxLayoutWidth = 340
    detail.widthAnchor.constraint(lessThanOrEqualToConstant: 340).isActive = true
    button.keyEquivalent = "\r"
    let stack = NSStackView(views: [mark, title, detail, button])
    stack.orientation = .vertical
    stack.alignment = .centerX
    stack.spacing = 8
    stack.setCustomSpacing(30, after: mark)
    stack.setCustomSpacing(18, after: detail)
    stack.translatesAutoresizingMaskIntoConstraints = false
    addSubview(stack)
    NSLayoutConstraint.activate([
      stack.centerXAnchor.constraint(equalTo: centerXAnchor),
      stack.centerYAnchor.constraint(equalTo: centerYAnchor),
    ])
  }
  required init?(coder: NSCoder) { fatalError() }

  override func updateLayer() { layer?.backgroundColor = Brand.paper.cgColor }
  override var wantsUpdateLayer: Bool { true }

  func show(_ t: String, detail d: String, button b: String?) {
    title.attributedStringValue = Brand.display(t, size: 29, align: .center)
    title.setAccessibilityLabel(t)
    detail.attributedStringValue = Brand.prose(d, align: .center)
    button.isHidden = b == nil
    if let b {
      button.title = b
      Brand.style(button, primary: true)
    }
    isHidden = false
  }
}
