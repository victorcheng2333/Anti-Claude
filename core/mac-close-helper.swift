import Cocoa
import ApplicationServices
import Foundation
import os

// Anti-Claude macOS Native Close Helper (.app)
// Architecture for zero drag interference & ~0.0% idle CPU:
// 1. CGEventTap runs on its own dedicated high-priority RunLoop thread—never
//    sharing the main RunLoop with timers or workspace notifications.
// 2. NO AXObserver and NO periodic AXUIElement polling (avoids waking Chromium's
//    expensive accessibility tree inside Electron during window drags/resizes).
// 3. Background queue tracks on-screen Antigravity window bounds via lightweight
//    WindowServer metadata (CGWindowListCopyWindowInfo) only.
// 4. leftMouseDown checks in-memory whether the click falls inside the tiny
//    top-left red-button corner (dx: 4..34, dy: 4..38) of an Antigravity window;
//    99.99% of clicks and all titlebar drags return in ~50ns with zero IPC.
//    AXUIElementCopyElementAtPosition is called ONLY when that tiny corner is clicked.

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

struct WindowCornerEntry {
  let pid: pid_t
  let windowBounds: CGRect
  let redButtonZone: CGRect
}

struct WindowSnapshot {
  var antigravityPids: Set<pid_t> = []
  // Ordered front-to-back (matching CGWindowListCopyWindowInfo z-order) for all normal-layer windows
  var frontToBackNormalWindows: [(pid: pid_t, bounds: CGRect)] = []
  var antigravityCorners: [WindowCornerEntry] = []
  var standardWindowCountByPid: [pid_t: Int] = [:]
  var frontmostPid: pid_t = 0
  var frontmostIsAntigravity: Bool = false
}

final class CloseHelperController: NSObject, NSApplicationDelegate {
  private let cfg: HelperArgs
  private var eventTap: CFMachPort?
  private var tapThread: Thread?
  private var tapRunLoop: CFRunLoop?
  private var pollTimer: Timer?
  private var lastTrusted: Bool? = nil
  private var lastTapActive: Bool? = nil
  private var lastReason: String? = nil
  private var swallowMouseUpUntil: TimeInterval = 0
  private var needPostClickBoundsRefresh: Bool = false
  private var lastHideAt: TimeInterval = 0
  private let systemWideElement = AXUIElementCreateSystemWide()
  private var sigTermSource: DispatchSourceSignal?
  private var sigIntSource: DispatchSourceSignal?

  private var snapshotLock = os_unfair_lock()
  private var snapshot = WindowSnapshot()

  private let refreshQueue = DispatchQueue(
    label: "com.antigravity.anti-claude.close-helper.window-sync",
    qos: .userInitiated
  )
  private var pendingRefreshItem: DispatchWorkItem?
  private var activeAntigravityPids = Set<pid_t>()
  private var currentFrontmostPid: pid_t = 0

  init(cfg: HelperArgs) {
    self.cfg = cfg
    super.init()
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    setupSignalHandlers()
    terminateDuplicateInstances()
    syncRunningAppsOnMain()
    observeWorkspaceApps()

    if cfg.promptOnStart && !AXIsProcessTrusted() {
      let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
      _ = AXIsProcessTrustedWithOptions(opts)
    }

    tick()
    scheduleWindowSnapshotRefresh(delay: 0)
    pollTimer = Timer.scheduledTimer(withTimeInterval: 1.5, repeats: true) { [weak self] _ in
      self?.tick()
    }
  }

  private func readSnapshot() -> WindowSnapshot {
    os_unfair_lock_lock(&snapshotLock)
    let copy = snapshot
    os_unfair_lock_unlock(&snapshotLock)
    return copy
  }

  private func writeSnapshot(_ next: WindowSnapshot) {
    os_unfair_lock_lock(&snapshotLock)
    snapshot = next
    os_unfair_lock_unlock(&snapshotLock)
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
    syncRunningAppsOnMain()
    ensureEventTapIfTrusted()
    if lastTrusted == true && !activeAntigravityPids.isEmpty {
      scheduleWindowSnapshotRefresh(delay: 0)
    }
  }

  private func syncRunningAppsOnMain() {
    var nextPids: Set<pid_t> = []
    for app in NSWorkspace.shared.runningApplications {
      if let bid = app.bundleIdentifier, targetBundleIds.contains(bid) {
        nextPids.insert(app.processIdentifier)
      }
    }
    activeAntigravityPids = nextPids
    currentFrontmostPid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
  }

  private func observeWorkspaceApps() {
    let nc = NSWorkspace.shared.notificationCenter
    let names: [NSNotification.Name] = [
      NSWorkspace.didLaunchApplicationNotification,
      NSWorkspace.didTerminateApplicationNotification,
      NSWorkspace.didActivateApplicationNotification,
      NSWorkspace.didHideApplicationNotification,
      NSWorkspace.didUnhideApplicationNotification,
      NSWorkspace.activeSpaceDidChangeNotification
    ]
    for name in names {
      nc.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
        guard let self = self else { return }
        self.syncRunningAppsOnMain()
        self.scheduleWindowSnapshotRefresh(delay: 0.03)
      }
    }
  }

  private func scheduleWindowSnapshotRefresh(delay: TimeInterval) {
    let pids = activeAntigravityPids
    let frontPid = currentFrontmostPid
    pendingRefreshItem?.cancel()
    let item = DispatchWorkItem { [weak self] in
      guard let self = self else { return }
      let next = self.buildWindowServerSnapshot(antigravityPids: pids, frontPid: frontPid)
      self.writeSnapshot(next)
    }
    pendingRefreshItem = item
    if delay <= 0 {
      refreshQueue.async(execute: item)
    } else {
      refreshQueue.asyncAfter(deadline: .now() + delay, execute: item)
    }
  }

  // Pure WindowServer metadata read (zero AX IPC to Electron).
  private func buildWindowServerSnapshot(antigravityPids: Set<pid_t>, frontPid: pid_t) -> WindowSnapshot {
    var next = WindowSnapshot()
    next.antigravityPids = antigravityPids
    next.frontmostPid = frontPid
    next.frontmostIsAntigravity = antigravityPids.contains(frontPid)

    guard !antigravityPids.isEmpty else {
      return next
    }

    let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    guard let list = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
      return next
    }

    var counts: [pid_t: Int] = [:]
    for info in list {
      guard let layer = info[kCGWindowLayer as String] as? Int, layer == 0 else {
        continue
      }
      guard let boundsDict = info[kCGWindowBounds as String] as? [String: Any],
            let bounds = CGRect(dictionaryRepresentation: boundsDict as CFDictionary),
            bounds.width >= 80, bounds.height >= 80 else {
        continue
      }
      guard let ownerPidNum = info[kCGWindowOwnerPID as String] as? NSNumber else {
        continue
      }
      let pid = pid_t(ownerPidNum.int32Value)
      next.frontToBackNormalWindows.append((pid: pid, bounds: bounds))

      guard antigravityPids.contains(pid) else {
        continue
      }
      if bounds.width >= 240 && bounds.height >= 200 {
        counts[pid, default: 0] += 1
        // Tight zone around the macOS red close traffic-light button only (center ~20,20).
        // Yellow minimize is at ~40, green zoom at ~60, titlebar drag starts right of ~68.
        let redZone = CGRect(
          x: bounds.origin.x + 4,
          y: bounds.origin.y + 4,
          width: 28,
          height: 32
        )
        next.antigravityCorners.append(
          WindowCornerEntry(pid: pid, windowBounds: bounds, redButtonZone: redZone)
        )
      }
    }
    next.standardWindowCountByPid = counts
    return next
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
        return ctrl.handleEventOnTapThread(type: type, event: event)
      },
      userInfo: selfPtr
    ) else {
      reportStatus(trusted: true, tapActive: false, reason: "tap_create_failed")
      return
    }

    self.eventTap = tap
    let thread = Thread { [weak self] in
      guard let self = self, let tap = self.eventTap else { return }
      let rl = CFRunLoopGetCurrent()
      self.tapRunLoop = rl
      let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
      CFRunLoopAddSource(rl, source, .commonModes)
      CGEvent.tapEnable(tap: tap, enable: true)
      CFRunLoopRun()
    }
    thread.name = "com.antigravity.anti-claude.event-tap"
    thread.qualityOfService = .userInteractive
    self.tapThread = thread
    thread.start()

    reportStatus(trusted: true, tapActive: true)
  }

  private func teardownEventTap() {
    if let tap = eventTap {
      CFMachPortInvalidate(tap)
      eventTap = nil
    }
    if let rl = tapRunLoop {
      CFRunLoopStop(rl)
      tapRunLoop = nil
    }
    tapThread = nil
  }

  // Runs exclusively on the dedicated .userInteractive event-tap thread.
  private func handleEventOnTapThread(type: CGEventType, event: CGEvent) -> Unmanaged<CGEvent>? {
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
      if let tap = eventTap {
        CGEvent.tapEnable(tap: tap, enable: true)
      }
      return Unmanaged.passUnretained(event)
    }

    let now = ProcessInfo.processInfo.systemUptime

    if type == .leftMouseUp {
      if now < swallowMouseUpUntil {
        swallowMouseUpUntil = 0
        return nil
      }
      if needPostClickBoundsRefresh {
        needPostClickBoundsRefresh = false
        DispatchQueue.main.async { [weak self] in
          self?.scheduleWindowSnapshotRefresh(delay: 0.05)
        }
      }
      return Unmanaged.passUnretained(event)
    }

    if type == .leftMouseDown {
      let snap = readSnapshot()
      if snap.antigravityCorners.isEmpty {
        return Unmanaged.passUnretained(event)
      }
      let loc = event.location

      // Mark if click landed inside any Antigravity window so mouseUp refreshes moved bounds.
      for entry in snap.antigravityCorners {
        if entry.windowBounds.contains(loc) {
          needPostClickBoundsRefresh = true
          break
        }
      }

      // Fast path: check tiny 28x32 red-button zone only. Everything else returns in ~50ns.
      var hitCorner: WindowCornerEntry? = nil
      for entry in snap.antigravityCorners {
        if entry.redButtonZone.contains(loc) {
          hitCorner = entry
          break
        }
      }
      guard let candidate = hitCorner else {
        return Unmanaged.passUnretained(event)
      }

      // Check z-order from cached snapshot first (no IPC).
      for win in snap.frontToBackNormalWindows {
        if win.bounds.contains(loc) {
          if win.pid != candidate.pid {
            return Unmanaged.passUnretained(event)
          }
          break
        }
      }

      let winCount = snap.standardWindowCountByPid[candidate.pid] ?? 1
      if winCount > 1 {
        return Unmanaged.passUnretained(event)
      }

      // Confirmed click in the 28x32 red-button corner of the last Antigravity window:
      // perform single targeted AX verification that this exact pixel is AXCloseButton.
      if verifyExactCloseButton(at: loc, expectedPid: candidate.pid) {
        swallowMouseUpUntil = now + 1.5
        needPostClickBoundsRefresh = false
        triggerHide(pid: candidate.pid, trigger: "close_button")
        return nil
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
      let snap = readSnapshot()
      guard snap.frontmostIsAntigravity else {
        return Unmanaged.passUnretained(event)
      }
      let pid = snap.frontmostPid
      let winCount = snap.standardWindowCountByPid[pid] ?? 1
      if winCount <= 1 && verifyFocusedWindowIsStandard(for: pid) {
        triggerHide(pid: pid, trigger: "cmd_w")
        return nil
      }
      return Unmanaged.passUnretained(event)
    }

    return Unmanaged.passUnretained(event)
  }

  private func verifyExactCloseButton(at point: CGPoint, expectedPid: pid_t) -> Bool {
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
      return true
    }
    return false
  }

  private func verifyFocusedWindowIsStandard(for pid: pid_t) -> Bool {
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
