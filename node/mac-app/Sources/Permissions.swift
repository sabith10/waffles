// May Waffles read WhatsApp's messages on this Mac?
//
// WhatsApp for Mac keeps them in its group container
// (~/Library/Group Containers/group.net.whatsapp.WhatsApp.shared). What macOS
// wants before another app reads that folder depends on the version:
//
//   macOS 12–14  nothing. Group containers are ordinary folders there.
//   macOS 15–26  group containers are protected. Each time a program that
//                reads one starts, macOS asks: "Waffles would like to access
//                data from other apps" (Don't Allow / Allow), and the answer
//                lasts only until that program quits (macOS 15 release notes:
//                "that consent applies only for the duration of that app
//                instance"). Full Disk Access is the lasting answer: with it
//                nothing is asked. (Checked in tccd's log on macOS 26.6: three
//                launches, three prompts; the request is made in the app's
//                name when its child, the node, does the reading.)
//   macOS 27+    nothing is asked: reading another team's container is
//                denied until the person allows it, once, under Privacy &
//                Security › Files & Folders (macOS 27 release notes). Full
//                Disk Access still works, but 27.3 makes it a frightening
//                walk, and Files & Folders is the narrower ask anyway.
//
// Rules that follow:
//   - The app never opens WhatsApp's files itself: only its node reads, so
//     there is one program to allow, not one per curious process (the `waffles`
//     command, Claude's `waffles mcp`, the CLI all go through the node: mac.ts).
//   - On 15–26, new installs hold WhatsApp reads until Full Disk Access is granted.
//   - Full Disk Access is looked for in a way that can't raise a prompt
//     (opening the privacy database, which only Full Disk Access allows; on
//     15–26 that attempt is also what puts Waffles in the Full Disk Access
//     list, switched off, so there is nothing to add by hand). macOS 27 no
//     longer lets apps open that database: there, the node's own status says
//     whether it can read.
//   - macOS 27 lists an app under Files & Folders only once it has tried to
//     read. So before opening that list, `tryReading` has the node's binary
//     try once; without that, first-run setup opened a list with no Waffles in it.

import AppKit

enum Permissions {
  static let major = ProcessInfo.processInfo.operatingSystemVersion.majorVersion
  static let whatsAppBundleId = "net.whatsapp.WhatsApp"

  enum Route { case none, fullDiskAccess, filesAndFolders }
  // What lasts on this macOS.
  static var route: Route { routeForPicture ?? (major >= 27 ? .filesAndFolders : major >= 15 ? .fullDiskAccess : .none) }
  // `--show-guide files` only: draw the macOS 27 walk-through on an older macOS.
  static var routeForPicture: Route?
  // macOS asks at every start of the reading program (15–26).
  static var asksEveryLaunch: Bool { route == .fullDiskAccess }

  // The pane to open. The `com.apple.preference.security` anchors work from
  // macOS 12 to 26; 27.3 opens only the top of Privacy & Security for
  // Privacy_AllFiles, which is why 27 gets Files & Folders.
  static var paneURL: URL {
    URL(string: route == .filesAndFolders
      ? "x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders"
      : "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles")!
  }

  // Is WhatsApp for Mac installed? Asks LaunchServices; reads none of its data.
  static var whatsAppInstalled: Bool { NSWorkspace.shared.urlForApplication(withBundleIdentifier: whatsAppBundleId) != nil }

  // Full Disk Access, without asking for anything: the privacy database can
  // be opened only with it, and macOS never prompts for it. nil: can't tell
  // (macOS 27 closed the database to apps).
  static func hasFullDiskAccess() -> Bool? {
    if major >= 27 { return nil }
    for path in [NSHomeDirectory() + "/Library/Application Support/com.apple.TCC/TCC.db", "/Library/Application Support/com.apple.TCC/TCC.db"] {
      let fd = open(path, O_RDONLY)
      if fd >= 0 { close(fd); return true }
      if errno == EPERM || errno == EACCES { return false }
    }
    return false
  }

  // What the person chose for this home: "fda" (Full Disk Access), "ask"
  // (the system question each time), or nil (not asked yet).
  static var choice: String? {
    get { UserDefaults.standard.string(forKey: "waAccess.\(AppConfig.homeId)") }
    set { UserDefaults.standard.set(newValue, forKey: "waAccess.\(AppConfig.homeId)") }
  }

  // Had Full Disk Access, and it is gone: switched off, or an update changed who signs the app, which macOS
  // takes for another app.
  static func lostAccess(_ fullDiskAccess: Bool?) -> Bool { route == .fullDiskAccess && fullDiskAccess != true && choice == "fda" }

  // Hold the node's reads of other apps until the person has let it? Without Full Disk Access the first read makes
  // macOS ask, and the node waits inside that read, answering nobody and showing no chats, until somebody presses a
  // button. That may be next morning, so our own window asks instead. ("ask", saved by an early release: they chose macOS's question.)
  static func shouldHold(fullDiskAccess: Bool?) -> Bool {
    route == .fullDiskAccess && fullDiskAccess != true && choice != "ask" && whatsAppInstalled
  }

  // `<app> --probe`: one line of JSON. The app runs itself this way, as a
  // fresh child, so a switch flipped a moment ago is seen without relaunching.
  static func probeJSON() -> String {
    let fda = hasFullDiskAccess().map { "\($0)" } ?? "null"
    return "{\"fullDiskAccess\":\(fda),\"asksEveryLaunch\":\(asksEveryLaunch),\"macos\":\"\(ProcessInfo.processInfo.operatingSystemVersionString)\"}"
  }

  enum Access: String { case readable, denied, missing }

  // One attempt at WhatsApp's database by the node's binary, as our child, so
  // macOS counts it as Waffles.app (cli.ts, `whatsapp-access`). Only where an
  // attempt raises no prompt: macOS 27, not 15–26. nil: it couldn't be run.
  static func tryReading(_ done: @escaping (Access?) -> Void) {
    guard major >= 27 else { return DispatchQueue.main.async { done(nil) } }
    DispatchQueue.global(qos: .userInitiated).async {
      let p = Process()
      p.executableURL = URL(fileURLWithPath: AppConfig.nodeBinary)
      p.arguments = ["whatsapp-access"]
      var env = AppConfig.env
      env["WAFFLES_APP"] = Bundle.main.bundlePath
      p.environment = env
      let pipe = Pipe()
      p.standardOutput = pipe
      p.standardError = FileHandle.nullDevice
      p.standardInput = FileHandle.nullDevice
      var result: Access?
      if (try? p.run()) != nil {
        DispatchQueue.global().asyncAfter(deadline: .now() + 8) { if p.isRunning { p.terminate() } }
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        p.waitUntilExit()
        result = Access(rawValue: String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines))
      }
      AppConfig.log("tried WhatsApp's files before opening Files & Folders: \(result?.rawValue ?? "couldn't run")")
      DispatchQueue.main.async { done(result) }
    }
  }

  static func fullDiskAccessInChild(_ done: @escaping (Bool?) -> Void) {
    if major >= 27 { return DispatchQueue.main.async { done(nil) } }
    DispatchQueue.global(qos: .utility).async {
      var result: Bool? = false
      let p = Process()
      p.executableURL = Bundle.main.executableURL
      p.arguments = ["--probe"]
      let pipe = Pipe()
      p.standardOutput = pipe
      p.standardError = FileHandle.nullDevice
      if (try? p.run()) != nil {
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        p.waitUntilExit()
        if let j = try? JSONSerialization.jsonObject(with: data) as? [String: Any] { result = j["fullDiskAccess"] as? Bool }
      }
      DispatchQueue.main.async { done(result) }
    }
  }
}

// The app's icon, which can be dragged into the Full Disk Access list (macOS
// 15–26; 27.3 took drag-and-drop out of that list, and there the + button is the way).
final class DraggableAppIcon: NSImageView, NSDraggingSource {
  override init(frame: NSRect) {
    super.init(frame: frame)
    image = NSApp.applicationIconImage
    toolTip = "Drag Waffles into the Full Disk Access list"
  }
  required init?(coder: NSCoder) { fatalError() }
  override func mouseDown(with event: NSEvent) {
    let item = NSDraggingItem(pasteboardWriter: Bundle.main.bundleURL as NSURL)
    item.setDraggingFrame(bounds, contents: image)
    beginDraggingSession(with: [item], event: event, source: self)
  }
  func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation { .copy }
  override func resetCursorRects() { addCursorRect(bounds, cursor: .openHand) }
}

// The window that walks someone through it.
final class PermissionController: NSObject, NSWindowDelegate {
  enum Need: Equatable {
    case none
    case choose // 15–26, first time: the node is waiting for the person to choose
    case blocked // macOS refused the read: WhatsApp can't be read at all right now
    case everyLaunch // it works, but macOS will ask again each time Waffles starts
  }

  private var window: NSWindow?
  private var titleLabel: NSTextField?
  private var bodyLabel: NSTextField?
  private var stepsStack: NSStackView?
  private var timer: Timer?
  private var activeObserver: NSObjectProtocol?
  private let onGranted: () -> Void
  private let onReturned: () -> Void
  private(set) var fullDiskAccess: Bool?
  private(set) var need: Need = .none
  var onChange: (() -> Void)?
  private var checking = false
  private var lastProblem: String?
  private var lastReading = false

  // On macOS 27, returning from Settings is the moment to try reading again.
  init(onGranted: @escaping () -> Void, onReturned: @escaping () -> Void) {
    self.onGranted = onGranted
    self.onReturned = onReturned
  }

  var isVisible: Bool { window?.isVisible ?? false }

  // `problem`: what the node says about WhatsApp, if anything.
  // `reading`: the node is reading WhatsApp.
  func update(problem: String?, reading: Bool, _ done: ((Need) -> Void)? = nil) {
    guard !checking else { return }
    checking = true
    lastProblem = problem
    lastReading = reading
    Permissions.fullDiskAccessInChild { [weak self] fda in
      guard let self else { return }
      self.checking = false
      let hadIt = self.fullDiskAccess
      self.fullDiskAccess = fda
      let was = self.need
      if fda == true { self.need = .none }
      else if problem == "wa_needs_access" { self.need = .choose }
      else if problem == "wa_db_unreadable" { self.need = .blocked }
      else if reading && Permissions.asksEveryLaunch { self.need = .everyLaunch }
      else { self.need = .none }
      if fda == true { Permissions.choice = "fda" }
      if hadIt == false && fda == true {
        // Just switched on: a fresh node reads without being asked.
        self.close()
        self.onGranted()
      }
      if was != self.need || hadIt != fda { self.onChange?() }
      self.fill()
      done?(self.need)
    }
  }

  func show() {
    if window == nil { build() }
    fill()
    NSApp.activate(ignoringOtherApps: true)
    window?.center()
    window?.makeKeyAndOrderFront(nil)
    // While it is open: look again now and then (opening the privacy database
    // in a child, which never prompts), and whenever they come back to us.
    timer?.invalidate()
    if Permissions.route == .fullDiskAccess {
      timer = Timer.scheduledTimer(withTimeInterval: 2.5, repeats: true) { [weak self] _ in self?.recheck() }
    }
    if activeObserver == nil {
      activeObserver = NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
        guard let self, self.isVisible else { return }
        self.recheck()
        self.onReturned()
      }
    }
  }

  private func recheck() { if !ShellWindow.guideOnly { update(problem: lastProblem, reading: lastReading) } } // `--show-guide` keeps the route it was asked for

  func close() {
    timer?.invalidate()
    timer = nil
    window?.orderOut(nil)
  }

  func windowWillClose(_ notification: Notification) {
    timer?.invalidate()
    timer = nil
  }

  private func fill() {
    let ff = Permissions.route == .filesAndFolders
    switch need {
    case .everyLaunch:
      titleLabel?.stringValue = "Stop macOS asking every time"
      bodyLabel?.stringValue = "WhatsApp keeps your chats on this Mac. This version of macOS asks “Waffles would like to access data from other apps” each time Waffles starts, so after every restart your AI can't see your chats until you press Allow.\n\nSwitch Waffles on under Full Disk Access once and it stops asking. Waffles only reads WhatsApp: it never sends anything there."
    case .blocked where ff:
      titleLabel?.stringValue = "Let Waffles read WhatsApp"
      bodyLabel?.stringValue = "WhatsApp keeps your chats on this Mac, and macOS keeps them from other apps until you say so. Allow Waffles once, in Files & Folders, and it can read them from now on.\n\nWaffles only reads WhatsApp: it never sends anything there."
    case .blocked:
      titleLabel?.stringValue = "Let Waffles read WhatsApp"
      bodyLabel?.stringValue = "WhatsApp keeps your chats on this Mac, and macOS didn't let Waffles read them. Switch Waffles on under Full Disk Access and it can, without being asked again.\n\nWaffles only reads WhatsApp: it never sends anything there."
    case .choose where Permissions.lostAccess(fullDiskAccess):
      titleLabel?.stringValue = "Let Waffles read your chats again"
      bodyLabel?.stringValue = "macOS has switched off Waffles' Full Disk Access, which can happen after an update. The chats you already have are still here, but new messages from WhatsApp and your other apps won't come in until it's back on.\n\nYou should only need to do this once. Waffles only reads those apps: it never sends anything there."
    case .choose, .none:
      titleLabel?.stringValue = "One step to bring in WhatsApp"
      bodyLabel?.stringValue = "Waffles reads your WhatsApp chats from the WhatsApp app on this Mac, so your AI knows what's going on. Waffles only reads WhatsApp: it never sends anything there.\n\nThis version of macOS guards other apps' data: it asks before Waffles reads it, and asks again every time Waffles starts. Switch Waffles on under Full Disk Access once and it never asks."
    }
    if let t = titleLabel {
      let plain = t.stringValue
      t.attributedStringValue = Brand.display(plain, size: 29, emphasis: plain.hasSuffix("every time") ? "every time" : nil)
      t.setAccessibilityLabel(plain)
    }
    if let b = bodyLabel { b.attributedStringValue = Brand.prose(b.stringValue) }
    guard let stepsStack else { return }
    stepsStack.arrangedSubviews.forEach { $0.removeFromSuperview() }
    let steps = ff ? [
      "Press Open Privacy Settings. Files & Folders opens.",
      "Find Waffles in the list and switch on WhatsApp under it.",
      "Come back here. This window closes by itself once it works.",
    ] : [
      "Press Open Privacy Settings. The Full Disk Access list opens.",
      "Switch on Waffles. Not in the list? Drag the icon above into it.",
      "macOS may ask for your password, then offer to quit Waffles: let it. Waffles starts again by itself, and this window closes once it works.",
    ]
    for (i, s) in steps.enumerated() { stepsStack.addArrangedSubview(step(i + 1, s)) }
  }

  private func step(_ n: Int, _ text: String) -> NSView {
    let num = NSTextField(labelWithString: "\(n)")
    num.font = Brand.mono(13)
    num.textColor = Brand.ink
    num.setAccessibilityLabel("Step \(n)")
    num.widthAnchor.constraint(equalToConstant: 16).isActive = true
    let t = NSTextField(wrappingLabelWithString: "")
    t.attributedStringValue = Brand.prose(text, color: Brand.ink)
    t.preferredMaxLayoutWidth = 358
    t.isSelectable = false
    t.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    let row = NSStackView(views: [num, t])
    row.orientation = .horizontal
    row.alignment = .firstBaseline
    row.spacing = 10
    return row
  }

  private func build() {
    let w = ShellWindow(contentRect: NSRect(x: 0, y: 0, width: 480, height: 10), styleMask: [.titled, .closable, .fullSizeContentView], backing: .buffered, defer: false)
    w.titlebarAppearsTransparent = true
    w.titleVisibility = .hidden
    w.isReleasedWhenClosed = false
    w.delegate = self
    w.backgroundColor = Brand.paper

    // The icon is the thing to drag into the list (macOS 15–26).
    let icon: NSImageView = Permissions.route == .fullDiskAccess ? DraggableAppIcon(frame: NSRect(x: 0, y: 0, width: 64, height: 64)) : NSImageView(image: NSApp.applicationIconImage)
    icon.translatesAutoresizingMaskIntoConstraints = false
    icon.widthAnchor.constraint(equalToConstant: 64).isActive = true
    icon.heightAnchor.constraint(equalToConstant: 64).isActive = true

    let title = NSTextField(wrappingLabelWithString: "")
    title.preferredMaxLayoutWidth = 416
    title.isSelectable = false // a click would swap in the field editor and drop the Georgia styling
    titleLabel = title

    let body = NSTextField(wrappingLabelWithString: "")
    body.preferredMaxLayoutWidth = 416
    body.isSelectable = false
    bodyLabel = body

    // The steps, on warm paper with two sheets under it.
    let steps = NSStackView()
    steps.orientation = .vertical
    steps.alignment = .leading
    steps.spacing = 10
    steps.translatesAutoresizingMaskIntoConstraints = false
    stepsStack = steps
    let paper = StackedPanel(inset: NSEdgeInsets(top: 14, left: 16, bottom: 14, right: 16))
    paper.content.addSubview(steps)
    NSLayoutConstraint.activate([
      steps.topAnchor.constraint(equalTo: paper.content.topAnchor), steps.bottomAnchor.constraint(equalTo: paper.content.bottomAnchor),
      steps.leadingAnchor.constraint(equalTo: paper.content.leadingAnchor), steps.trailingAnchor.constraint(equalTo: paper.content.trailingAnchor),
    ])

    let open = PaperButton("Open Privacy Settings", target: self, action: #selector(openSettings), primary: true)
    open.keyEquivalent = "\r"
    let later = NSButton(title: "Not Now", target: self, action: #selector(notNow))
    later.controlSize = .large
    later.isBordered = false
    Brand.style(later, color: Brand.quiet)
    let buttons = NSStackView()
    buttons.orientation = .horizontal
    buttons.spacing = 9
    buttons.addView(later, in: .leading)
    buttons.addView(open, in: .trailing)
    buttons.translatesAutoresizingMaskIntoConstraints = false

    let stack = NSStackView(views: [icon, title, body, paper, buttons])
    stack.orientation = .vertical
    stack.alignment = .leading
    stack.spacing = 0
    stack.setCustomSpacing(14, after: icon)
    stack.setCustomSpacing(8, after: title)
    stack.setCustomSpacing(18, after: body)
    stack.setCustomSpacing(24 - StackedPanel.under, after: paper)
    stack.edgeInsets = NSEdgeInsets(top: 42, left: 32, bottom: 28, right: 32 - StackedPanel.under) // the sheets under the steps reach 8 pt into the right margin
    stack.translatesAutoresizingMaskIntoConstraints = false

    let content = NSView()
    content.addSubview(stack)
    NSLayoutConstraint.activate([
      stack.topAnchor.constraint(equalTo: content.topAnchor),
      stack.bottomAnchor.constraint(equalTo: content.bottomAnchor),
      stack.leadingAnchor.constraint(equalTo: content.leadingAnchor),
      stack.trailingAnchor.constraint(equalTo: content.trailingAnchor),
      content.widthAnchor.constraint(equalToConstant: 480),
      title.widthAnchor.constraint(equalToConstant: 416),
      body.widthAnchor.constraint(equalToConstant: 416),
      paper.widthAnchor.constraint(equalToConstant: 416 + StackedPanel.under),
      buttons.widthAnchor.constraint(equalToConstant: 416),
    ])
    w.contentView = content
    w.initialFirstResponder = open // Return and the focus ring start on the main action
    window = w
  }

  @objc private func openSettings() { NSWorkspace.shared.open(Permissions.paneURL) }
  @objc private func notNow() { window?.close() }

  // For the build's own pictures.
  func showForSnapshot(_ n: Need) {
    need = n
    if window == nil { build() }
    fill()
    window?.layoutIfNeeded()
    (window as? ShellWindow)?.parkOffscreen()
  }
  var windowNumber: Int { window?.windowNumber ?? 0 }

  // The walk-through as a picture, drawn without putting anything on screen.
  func renderPNG(_ n: Need, to path: String) -> Bool {
    need = n
    if window == nil { build() }
    fill()
    guard let view = window?.contentView else { return false }
    view.layoutSubtreeIfNeeded()
    view.setFrameSize(view.fittingSize)
    view.layoutSubtreeIfNeeded()
    guard let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return false }
    view.cacheDisplay(in: view.bounds, to: rep)
    guard let data = rep.representation(using: .png, properties: [:]) else { return false }
    return (try? data.write(to: URL(fileURLWithPath: path))) != nil
  }
}
