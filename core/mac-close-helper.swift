import Cocoa
import ApplicationServices
import Foundation

// Anti-Claude macOS Native Close Helper (.app)
// Launched via LaunchServices (`open -n -g -a AntiClaudeCloseHelper.app --args ...`)
// so macOS TCC attributes Accessibility / Device Control permissions directly to
// AntiClaudeCloseHelper.app rather than the parent node daemon.

private let targetBundleIds: Set<String> = [
  "com.google.antigravity",
  "com.google.antigravity.insiders"
]

private let kVK_ANSI_W: Int64 = 13

struct HelperArgs {
  var promptOnStart = false
  var parentPid: pid_t = 0
  var statusFile: String = ""
  var logFile: String = ""
}

private func parseArgs() -> HelperArgs {
  var cfg = HelperArgs()
  let argv = Array(CommandLine.arguments.dropFirst())
  var i = 0
  while i < argv.count {
    let a = argv[i]
    if a == "--prompt" {
      cfg.promptOnStart = true
    } else if a == "--parent-pid", i + 1 < argv.count {
      cfg.parentPid = pid_t(Int32(argv[i + 1]) ?? 0)
      i += 1
    } else if a == "--status-file", i + 1 < argv.count {
      cfg.statusFile = argv[i + 1]
      i += 1
    } else if a == "--log-file", i + 1 < argv.count {
      cfg.logFile = argv[i + 1]
      i += 1
    }
    i += 1
  }
  return cfg
}

final class CloseHelperController: NSObject, NSApplicationDelegate {
  private let cfg: HelperArgs
  private var antigravityPids: Set<pid_t> = []
  private var eventTap: CFMachPort?
  private var runLoopSource: CFRunLoopSource?
  private var pollTimer: Timer?
  private var lastTrusted: Bool? = nil
  private var lastTapActive: Bool? = nil
  private var lastReason: String? = nil
  private var swallowMouseUpUntil: TimeInterval = 0
  private var lastHideAt: TimeInterval = 0
  private let systemWideElement = AXUIElementCreateSystemWide()
  private var sigTermSource: DispatchSourceSignal?
  private var sigIntSource: DispatchSourceSignal?

  init(cfg: HelperArgs) {
    self.cfg = cfg
    super.init()
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    setupSignalHandlers()
    terminateDuplicateInstances()
    refreshAntigravityPids()
    observeWorkspaceApps()

    if cfg.promptOnStart && !AXIsProcessTrusted() {
      let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
      _ = AXIsProcessTrustedWithOptions(opts)
    }

    tick()
    pollTimer = Timer.scheduledTimer(withTimeInterval: 1.5, repeats: true) { [weak self] _ in
      self?.tick()
    }
  }

  private func setupSignalHandlers() {
    signal(SIGTERM, SIG_IGN)
    signal(SIGINT, SIG_IGN)

    let term = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
    term.setEventHandler { [weak self] in
      self?.shutdownAndExit()
    }
    term.resume()
    sigTermSource = term

    let intr = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
    intr.setEventHandler { [weak self] in
      self?.shutdownAndExit()
    }
    intr.resume()
    sigIntSource = intr
  }

  private func terminateDuplicateInstances() {
    let myPid = ProcessInfo.processInfo.processIdentifier
    guard let myBundleId = Bundle.main.bundleIdentifier else { return }
    for app in NSRunningApplication.runningApplications(withBundleIdentifier: myBundleId) {
      if app.processIdentifier != myPid {
        app.terminate()
      }
    }
  }

  private func isParentAlive() -> Bool {
    guard cfg.parentPid > 1 else { return true }
    if kill(cfg.parentPid, 0) == 0 {
      return true
    }
    return errno == EPERM
  }

  private func shutdownAndExit() {
    teardownEventTap()
    writeStatusFile(running: false, trusted: lastTrusted ?? false, tapActive: false, reason: "stopped")
    NSApp.terminate(nil)
    exit(0)
  }

  private func tick() {
    if !isParentAlive() {
      shutdownAndExit()
      return
    }
    ensureEventTapIfTrusted()
  }

  private func observeWorkspaceApps() {
    let nc = NSWorkspace.shared.notificationCenter
    nc.addObserver(
      forName: NSWorkspace.didLaunchApplicationNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      self?.refreshAntigravityPids()
    }
    nc.addObserver(
      forName: NSWorkspace.didTerminateApplicationNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      self?.refreshAntigravityPids()
    }
  }

  private func refreshAntigravityPids() {
    var next: Set<pid_t> = []
    for app in NSWorkspace.shared.runningApplications {
      if let bid = app.bundleIdentifier, targetBundleIds.contains(bid) {
        next.insert(app.processIdentifier)
      }
    }
    antigravityPids = next
  }

  private func appendLog(_ line: String) {
    guard !cfg.logFile.isEmpty else { return }
    let msg = "[Anti-Claude CloseHelper] \(line)\n"
    guard let data = msg.data(using: .utf8) else { return }
    let url = URL(fileURLWithPath: cfg.logFile)
    if FileManager.default.fileExists(atPath: cfg.logFile),
       let fh = try? FileHandle(forWritingTo: url) {
      defer { try? fh.close() }
      _ = try? fh.seekToEnd()
      try? fh.write(contentsOf: data)
    } else {
      try? data.write(to: url, options: .atomic)
    }
  }

  private func writeStatusFile(running: Bool, trusted: Bool, tapActive: Bool, reason: String? = nil) {
    guard !cfg.statusFile.isEmpty else { return }
    var payload: [String: Any] = [
      "running": running,
      "trusted": trusted,
      "tapActive": tapActive,
      "pid": ProcessInfo.processInfo.processIdentifier,
      "parentPid": cfg.parentPid,
      "updatedAt": Int(Date().timeIntervalSince1970 * 1000)
    ]
    if let reason = reason, !reason.isEmpty {
      payload["reason"] = reason
    }
    guard let data = try? JSONSerialization.data(withJSONObject: payload, options: []) else {
      return
    }
    let url = URL(fileURLWithPath: cfg.statusFile)
    try? data.write(to: url, options: .atomic)
  }

  private func reportStatus(trusted: Bool, tapActive: Bool, reason: String? = nil) {
    let changed = (lastTrusted != trusted) || (lastTapActive != tapActive) || (lastReason != reason)
    lastTrusted = trusted
    lastTapActive = tapActive
    lastReason = reason
    writeStatusFile(running: true, trusted: trusted, tapActive: tapActive, reason: reason)
    if changed {
      let extra = reason.map { " reason=\($0)" } ?? ""
      appendLog("status: trusted=\(trusted) tapActive=\(tapActive)\(extra)")
    }
  }

  private func ensureEventTapIfTrusted() {
    let trusted = AXIsProcessTrusted()
    if !trusted {
      teardownEventTap()
      reportStatus(trusted: false, tapActive: false)
      return
    }

    if let tap = eventTap {
      if !CGEvent.tapIsEnabled(tap: tap) {
        CGEvent.tapEnable(tap: tap, enable: true)
      }
      reportStatus(trusted: true, tapActive: CGEvent.tapIsEnabled(tap: tap))
      return
    }

    let mask: CGEventMask =
      (1 << CGEventType.leftMouseDown.rawValue) |
      (1 << CGEventType.leftMouseUp.rawValue) |
      (1 << CGEventType.keyDown.rawValue)

    let selfPtr = Unmanaged.passUnretained(self).toOpaque()
    guard let tap = CGEvent.tapCreate(
      tap: .cgSessionEventTap,
      place: .headInsertEventTap,
      options: .defaultTap,
      eventsOfInterest: mask,
      callback: { _, type, event, userInfo in
        guard let userInfo = userInfo else {
          return Unmanaged.passUnretained(event)
        }
        let ctrl = Unmanaged<CloseHelperController>.fromOpaque(userInfo).takeUnretainedValue()
        return ctrl.handleEvent(type: type, event: event)
      },
      userInfo: selfPtr
    ) else {
      reportStatus(trusted: true, tapActive: false, reason: "tap_create_failed")
      return
    }

    let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
    CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
    CGEvent.tapEnable(tap: tap, enable: true)
    self.eventTap = tap
    self.runLoopSource = source
    reportStatus(trusted: true, tapActive: true)
  }

  private func teardownEventTap() {
    if let source = runLoopSource {
      CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes)
      runLoopSource = nil
    }
    if let tap = eventTap {
      CFMachPortInvalidate(tap)
      eventTap = nil
    }
  }

  private func handleEvent(type: CGEventType, event: CGEvent) -> Unmanaged<CGEvent>? {
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
      if let tap = eventTap {
        CGEvent.tapEnable(tap: tap, enable: true)
      }
      return Unmanaged.passUnretained(event)
    }

    if antigravityPids.isEmpty {
      return Unmanaged.passUnretained(event)
    }

    let now = ProcessInfo.processInfo.systemUptime

    if type == .leftMouseUp {
      if now < swallowMouseUpUntil {
        swallowMouseUpUntil = 0
        return nil
      }
      return Unmanaged.passUnretained(event)
    }

    if type == .leftMouseDown {
      let loc = event.location
      guard let hitPid = findTopmostAntigravityWindowHotspot(at: loc) else {
        return Unmanaged.passUnretained(event)
      }
      if isCloseButtonAt(point: loc, expectedPid: hitPid) {
        let winCount = countStandardWindows(for: hitPid)
        if winCount <= 1 {
          swallowMouseUpUntil = now + 1.5
          triggerHide(pid: hitPid, trigger: "close_button")
          return nil
        }
      }
      return Unmanaged.passUnretained(event)
    }

    if type == .keyDown {
      let keyCode = event.getIntegerValueField(.keyboardEventKeycode)
      guard keyCode == kVK_ANSI_W else {
        return Unmanaged.passUnretained(event)
      }
      let flags = event.flags
      let relevantMask: CGEventFlags = [.maskCommand, .maskControl, .maskAlternate, .maskShift]
      guard flags.intersection(relevantMask) == .maskCommand else {
        return Unmanaged.passUnretained(event)
      }
      guard let frontApp = NSWorkspace.shared.frontmostApplication,
            antigravityPids.contains(frontApp.processIdentifier) else {
        return Unmanaged.passUnretained(event)
      }
      let pid = frontApp.processIdentifier
      if !isFocusedWindowStandard(for: pid) {
        return Unmanaged.passUnretained(event)
      }
      let winCount = countStandardWindows(for: pid)
      if winCount <= 1 {
        triggerHide(pid: pid, trigger: "cmd_w")
        return nil
      }
      return Unmanaged.passUnretained(event)
    }

    return Unmanaged.passUnretained(event)
  }

  private func findTopmostAntigravityWindowHotspot(at point: CGPoint) -> pid_t? {
    let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    guard let list = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
      return nil
    }
    for info in list {
      guard let layer = info[kCGWindowLayer as String] as? Int, layer == 0 else {
        continue
      }
      guard let boundsDict = info[kCGWindowBounds as String] as? [String: Any],
            let bounds = CGRect(dictionaryRepresentation: boundsDict as CFDictionary) else {
        continue
      }
      if !bounds.contains(point) {
        continue
      }
      guard let ownerPidNum = info[kCGWindowOwnerPID as String] as? NSNumber else {
        return nil
      }
      let pid = pid_t(ownerPidNum.int32Value)
      guard antigravityPids.contains(pid) else {
        return nil
      }
      let dx = point.x - bounds.origin.x
      let dy = point.y - bounds.origin.y
      if dx >= 0 && dx <= 96 && dy >= 0 && dy <= 52 {
        return pid
      }
      return nil
    }
    return nil
  }

  private func isCloseButtonAt(point: CGPoint, expectedPid: pid_t) -> Bool {
    var element: AXUIElement?
    let err = AXUIElementCopyElementAtPosition(systemWideElement, Float(point.x), Float(point.y), &element)
    guard err == .success, let el = element else {
      return false
    }
    var elPid: pid_t = 0
    if AXUIElementGetPid(el, &elPid) != .success || elPid != expectedPid {
      return false
    }
    var subroleRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(el, kAXSubroleAttribute as CFString, &subroleRef) == .success,
       let subrole = subroleRef as? String,
       subrole == (kAXCloseButtonSubrole as String) {
      var winRef: CFTypeRef?
      if AXUIElementCopyAttributeValue(el, kAXWindowAttribute as CFString, &winRef) == .success,
         let winObj = winRef,
         CFGetTypeID(winObj) == AXUIElementGetTypeID() {
        let winEl = winObj as! AXUIElement
        var winSubroleRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(winEl, kAXSubroleAttribute as CFString, &winSubroleRef) == .success,
           let winSubrole = winSubroleRef as? String,
           winSubrole != (kAXStandardWindowSubrole as String) {
          return false
        }
      }
      return true
    }
    return false
  }

  private func isFocusedWindowStandard(for pid: pid_t) -> Bool {
    let appEl = AXUIElementCreateApplication(pid)
    var focusedRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute as CFString, &focusedRef) == .success,
          let winObj = focusedRef,
          CFGetTypeID(winObj) == AXUIElementGetTypeID() else {
      return true
    }
    let winEl = winObj as! AXUIElement
    var subroleRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(winEl, kAXSubroleAttribute as CFString, &subroleRef) == .success,
       let subrole = subroleRef as? String {
      return subrole == (kAXStandardWindowSubrole as String)
    }
    return true
  }

  private func countStandardWindows(for pid: pid_t) -> Int {
    let appEl = AXUIElementCreateApplication(pid)
    var winsRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &winsRef) == .success,
          let wins = winsRef as? [AXUIElement] else {
      return 1
    }
    var count = 0
    for win in wins {
      var roleRef: CFTypeRef?
      var subroleRef: CFTypeRef?
      let roleOk = AXUIElementCopyAttributeValue(win, kAXRoleAttribute as CFString, &roleRef) == .success &&
        (roleRef as? String) == (kAXWindowRole as String)
      if !roleOk { continue }

      let subroleOk = AXUIElementCopyAttributeValue(win, kAXSubroleAttribute as CFString, &subroleRef) == .success &&
        (subroleRef as? String) == (kAXStandardWindowSubrole as String)
      if !subroleOk { continue }

      var sizeRef: CFTypeRef?
      if AXUIElementCopyAttributeValue(win, kAXSizeAttribute as CFString, &sizeRef) == .success,
         let val = sizeRef,
         CFGetTypeID(val) == AXValueGetTypeID() {
        var sz = CGSize.zero
        if AXValueGetValue(val as! AXValue, .cgSize, &sz), (sz.width < 200 || sz.height < 200) {
          continue
        }
      }
      count += 1
    }
    return max(1, count)
  }

  private func triggerHide(pid: pid_t, trigger: String) {
    let now = ProcessInfo.processInfo.systemUptime
    if now - lastHideAt < 0.2 {
      return
    }
    lastHideAt = now
    DispatchQueue.main.async {
      guard let app = NSRunningApplication(processIdentifier: pid) else {
        return
      }
      let hidden = app.hide()
      self.appendLog("hid Antigravity (pid=\(pid), trigger=\(trigger), hidden=\(hidden))")
    }
  }
}

let helperArgs = parseArgs()
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = CloseHelperController(cfg: helperArgs)
app.delegate = delegate
app.run()
