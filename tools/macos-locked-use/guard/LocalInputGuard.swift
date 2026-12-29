import AppKit
import CoreGraphics
import Darwin
import Foundation
import IOKit.hid

// LocalInputGuard.swift
// Defensive macOS guard for trusted remote Computer Use turns:
// - Read-only session status probe aligned with computer_status.macDesktop contract.
// - Physical HID input monitoring via IOHIDManager (ignores synthetic CGEvent / AX injections).
// - Immediate screen relock via login.framework SACLockScreenImmediate (with safe fallbacks).
// - Optional privacy curtain overlay across all displays.
// - Never unlocks macOS and never modifies authorizationdb.

private enum GuardMode: String {
    case status
    case monitor
    case lock
}

private struct GuardConfig {
    var mode: GuardMode = .status
    var ttlMs: Int = 60_000
    var dryRun: Bool = false
    var curtain: Bool = false
    var stdinEofRelock: Bool = false
    var confirmLock: Bool = false
}

private let kMinTtlMs = 1_000
private let kMaxTtlMs = 300_000
private let kLoginFrameworkPath = "/System/Library/PrivateFrameworks/login.framework/Versions/Current/login"
private let kCGSessionPath = "/System/Library/CoreServices/Menu Extras/User.menu/Contents/Resources/CGSession"

private func emitJsonLine(_ payload: [String: Any]) {
    var out = payload
    if out["ts"] == nil {
        out["ts"] = Int(Date().timeIntervalSince1970 * 1000.0)
    }
    guard JSONSerialization.isValidJSONObject(out),
          let data = try? JSONSerialization.data(withJSONObject: out, options: [.sortedKeys]),
          let text = String(data: data, encoding: .utf8) else {
        return
    }
    try? FileHandle.standardOutput.write(contentsOf: Data((text + "\n").utf8))
}

private func parseArgs(_ args: [String]) -> GuardConfig? {
    var cfg = GuardConfig()
    var idx = 1
    while idx < args.count {
        let arg = args[idx]
        switch arg {
        case "--mode":
            guard idx + 1 < args.count, let parsed = GuardMode(rawValue: args[idx + 1]) else {
                emitJsonLine(["type": "error", "code": "INVALID_ARGS", "message": "Invalid --mode value."])
                return nil
            }
            cfg.mode = parsed
            idx += 2
        case "--ttl-ms":
            guard idx + 1 < args.count,
                  let ms = Int(args[idx + 1]),
                  ms >= kMinTtlMs,
                  ms <= kMaxTtlMs else {
                emitJsonLine([
                    "type": "error",
                    "code": "INVALID_TTL",
                    "message": "ttl-ms must be between \(kMinTtlMs) and \(kMaxTtlMs).",
                ])
                return nil
            }
            cfg.ttlMs = ms
            idx += 2
        case "--dry-run":
            cfg.dryRun = true
            idx += 1
        case "--curtain":
            cfg.curtain = true
            idx += 1
        case "--stdin-eof-relock":
            cfg.stdinEofRelock = true
            idx += 1
        case "--confirm-lock":
            cfg.confirmLock = true
            idx += 1
        default:
            emitJsonLine(["type": "error", "code": "UNKNOWN_ARG", "message": "Unknown argument: \(arg)"])
            return nil
        }
    }
    return cfg
}

private func readMacDesktopStatus() -> [String: Any] {
    guard let dict = CGSessionCopyCurrentDictionary() as? [String: Any] else {
        return [
            "state": "unknown",
            "automaticUnlock": false,
            "screenLocked": NSNull(),
            "onConsole": NSNull(),
            "loginDone": NSNull(),
            "errorCode": NSNull(),
        ]
    }
    let screenLocked = (dict["CGSSessionScreenIsLocked"] as? Bool)
        ?? ((dict["CGSSessionScreenIsLocked"] as? NSNumber)?.boolValue)
    let onConsole = (dict["kCGSSessionOnConsoleKey"] as? Bool)
        ?? ((dict["kCGSSessionOnConsoleKey"] as? NSNumber)?.boolValue)
    let loginDone = (dict["kCGSessionLoginDoneKey"] as? Bool)
        ?? ((dict["kCGSessionLoginDoneKey"] as? NSNumber)?.boolValue)

    let state: String
    if screenLocked == true {
        state = "locked"
    } else if onConsole == false || loginDone == false {
        state = "inactive"
    } else if screenLocked == false || (onConsole == true && loginDone == true) {
        state = "unlocked"
    } else {
        state = "unknown"
    }

    let screenLockedVal: Any = screenLocked.map { $0 as Any } ?? NSNull()
    let onConsoleVal: Any = onConsole.map { $0 as Any } ?? NSNull()
    let loginDoneVal: Any = loginDone.map { $0 as Any } ?? NSNull()
    let errorCodeVal: Any = state == "locked" ? ("MAC_SCREEN_LOCKED" as Any) : (NSNull() as Any)

    return [
        "state": state,
        "automaticUnlock": false,
        "screenLocked": screenLockedVal,
        "onConsole": onConsoleVal,
        "loginDone": loginDoneVal,
        "errorCode": errorCodeVal,
    ]
}

@discardableResult
private func triggerImmediateLock(dryRun: Bool) -> (ok: Bool, method: String) {
    if dryRun {
        return (true, "dry_run")
    }
    if let handle = dlopen(kLoginFrameworkPath, RTLD_LAZY) {
        defer { dlclose(handle) }
        if let sym = dlsym(handle, "SACLockScreenImmediate") {
            typealias LockFn = @convention(c) () -> Void
            let fn = unsafeBitCast(sym, to: LockFn.self)
            fn()
            return (true, "SACLockScreenImmediate")
        }
    }
    if FileManager.default.isExecutableFile(atPath: kCGSessionPath) {
        let task = Process()
        task.executableURL = URL(fileURLWithPath: kCGSessionPath)
        task.arguments = ["-suspend"]
        if (try? task.run()) != nil {
            task.waitUntilExit()
            if task.terminationStatus == 0 {
                return (true, "CGSession -suspend")
            }
        }
    }
    let pmset = Process()
    pmset.executableURL = URL(fileURLWithPath: "/usr/bin/pmset")
    pmset.arguments = ["displaysleepnow"]
    if (try? pmset.run()) != nil {
        pmset.waitUntilExit()
        if pmset.terminationStatus == 0 {
            return (true, "pmset displaysleepnow")
        }
    }
    return (false, "none")
}

private final class CurtainOverlayController {
    private var windows: [NSWindow] = []

    func show() {
        for screen in NSScreen.screens {
            let win = NSWindow(
                contentRect: screen.frame,
                styleMask: [.borderless],
                backing: .buffered,
                defer: false,
                screen: screen
            )
            win.level = .screenSaver
            win.backgroundColor = NSColor(calibratedWhite: 0.05, alpha: 0.96)
            win.isOpaque = true
            win.ignoresMouseEvents = true
            win.sharingType = .none
            win.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]

            let label = NSTextField(labelWithString: "LocalMCP Guarded Session Active - Press Any Key or Move Pointer to Relock Immediately")
            label.textColor = NSColor(calibratedRed: 0.87, green: 0.69, blue: 0.33, alpha: 1.0)
            label.font = NSFont.monospacedSystemFont(ofSize: 16, weight: .medium)
            label.alignment = .center
            label.sizeToFit()
            label.frame = NSRect(
                x: (screen.frame.width - label.frame.width) / 2.0,
                y: (screen.frame.height - label.frame.height) / 2.0,
                width: label.frame.width,
                height: label.frame.height
            )
            win.contentView?.addSubview(label)
            win.orderFrontRegardless()
            windows.append(win)
        }
    }

    func hide() {
        for win in windows {
            win.orderOut(nil)
            win.close()
        }
        windows.removeAll()
    }
}

private final class PhysicalInputMonitor {
    private let config: GuardConfig
    private let lockQueue = DispatchQueue(label: "dev.localmcp.input-guard.state")
    private var triggered = false
    private var hidManager: IOHIDManager?
    private var curtainController: CurtainOverlayController?

    init(config: GuardConfig) {
        self.config = config
    }

    func start() -> Int32 {
        let access = IOHIDCheckAccess(kIOHIDRequestTypeListenEvent)
        if access != kIOHIDAccessTypeGranted {
            emitJsonLine([
                "type": "error",
                "code": "INPUT_MONITORING_DENIED",
                "message": "macOS Input Monitoring permission is required for physical HID detection. Grant access in System Settings > Privacy & Security > Input Monitoring.",
            ])
            return 2
        }

        if config.curtain {
            _ = NSApplication.shared
            NSApp.setActivationPolicy(.accessory)
            let curtain = CurtainOverlayController()
            curtain.show()
            self.curtainController = curtain
        }

        let manager = IOHIDManagerCreate(kCFAllocatorDefault, IOOptionBits(kIOHIDOptionsTypeNone))
        let matches: [[String: Any]] = [
            [kIOHIDDeviceUsagePageKey as String: kHIDPage_GenericDesktop, kIOHIDDeviceUsageKey as String: kHIDUsage_GD_Keyboard],
            [kIOHIDDeviceUsagePageKey as String: kHIDPage_GenericDesktop, kIOHIDDeviceUsageKey as String: kHIDUsage_GD_Keypad],
            [kIOHIDDeviceUsagePageKey as String: kHIDPage_GenericDesktop, kIOHIDDeviceUsageKey as String: kHIDUsage_GD_Mouse],
            [kIOHIDDeviceUsagePageKey as String: kHIDPage_GenericDesktop, kIOHIDDeviceUsageKey as String: kHIDUsage_GD_Pointer],
            [kIOHIDDeviceUsagePageKey as String: kHIDPage_Digitizer, kIOHIDDeviceUsageKey as String: kHIDUsage_Dig_TouchPad],
        ]
        IOHIDManagerSetDeviceMatchingMultiple(manager, matches as CFArray)

        let context = Unmanaged.passUnretained(self).toOpaque()
        IOHIDManagerRegisterInputValueCallback(
            manager,
            { context, _, _, value in
                guard let context = context else { return }
                let monitor = Unmanaged<PhysicalInputMonitor>.fromOpaque(context).takeUnretainedValue()
                monitor.handleHidValue(value)
            },
            context
        )
        IOHIDManagerScheduleWithRunLoop(manager, CFRunLoopGetMain(), CFRunLoopMode.defaultMode.rawValue)
        let openResult = IOHIDManagerOpen(manager, IOOptionBits(kIOHIDOptionsTypeNone))
        if openResult != kIOReturnSuccess {
            curtainController?.hide()
            emitJsonLine([
                "type": "error",
                "code": "IOHID_OPEN_FAILED",
                "message": "IOHIDManagerOpen failed with IOReturn=\(openResult).",
            ])
            return 3
        }
        self.hidManager = manager

        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(config.ttlMs)) { [weak self] in
            self?.relockAndExit(reason: "ttl_expired", deviceKind: nil)
        }

        if config.stdinEofRelock {
            DispatchQueue.global(qos: .utility).async { [weak self] in
                var buf = [UInt8](repeating: 0, count: 64)
                while true {
                    let count = read(STDIN_FILENO, &buf, buf.count)
                    if count <= 0 {
                        DispatchQueue.main.async {
                            self?.relockAndExit(reason: "parent_exit", deviceKind: nil)
                        }
                        break
                    }
                }
            }
        }

        emitJsonLine([
            "type": "ready",
            "ttlMs": config.ttlMs,
            "dryRun": config.dryRun,
            "curtain": config.curtain,
            "automaticUnlock": false,
        ])

        CFRunLoopRun()
        return 0
    }

    private func handleHidValue(_ value: IOHIDValue) {
        let element = IOHIDValueGetElement(value)
        let usagePage = Int(IOHIDElementGetUsagePage(element))
        let usage = Int(IOHIDElementGetUsage(element))
        let intVal = IOHIDValueGetIntegerValue(value)

        // Ignore zero-delta idle/release noise where appropriate while catching real key/button/axis motion.
        if intVal == 0 {
            return
        }

        let deviceKind: String
        if usagePage == kHIDPage_KeyboardOrKeypad {
            deviceKind = "keyboard"
        } else if usagePage == kHIDPage_Button {
            deviceKind = "pointer"
        } else if usagePage == kHIDPage_GenericDesktop && (usage == kHIDUsage_GD_Wheel || usage == kHIDUsage_GD_Z) {
            deviceKind = "scroll"
        } else if usagePage == kHIDPage_GenericDesktop || usagePage == kHIDPage_Digitizer {
            deviceKind = "pointer"
        } else {
            return
        }

        relockAndExit(reason: "local_physical_input", deviceKind: deviceKind)
    }

    private func relockAndExit(reason: String, deviceKind: String?) {
        var shouldProceed = false
        lockQueue.sync {
            if !triggered {
                triggered = true
                shouldProceed = true
            }
        }
        guard shouldProceed else { return }

        if let deviceKind = deviceKind {
            emitJsonLine([
                "type": "local_input",
                "deviceKind": deviceKind,
                "synthetic": false,
                "dryRun": config.dryRun,
            ])
        }

        if let manager = hidManager {
            IOHIDManagerClose(manager, IOOptionBits(kIOHIDOptionsTypeNone))
            hidManager = nil
        }
        curtainController?.hide()

        let lockRes = triggerImmediateLock(dryRun: config.dryRun)
        emitJsonLine([
            "type": "relocked",
            "reason": reason,
            "ok": lockRes.ok,
            "method": lockRes.method,
            "dryRun": config.dryRun,
        ])
        CFRunLoopStop(CFRunLoopGetMain())
    }
}

guard let config = parseArgs(CommandLine.arguments) else {
    exit(1)
}

switch config.mode {
case .status:
    let macDesktop = readMacDesktopStatus()
    emitJsonLine([
        "type": "status",
        "ok": true,
        "macDesktop": macDesktop,
    ])
    exit(0)

case .lock:
    let effectiveDryRun = config.dryRun || !config.confirmLock
    let res = triggerImmediateLock(dryRun: effectiveDryRun)
    emitJsonLine([
        "type": "relocked",
        "reason": "manual_lock",
        "ok": res.ok,
        "method": res.method,
        "dryRun": effectiveDryRun,
        "confirmed": config.confirmLock,
    ])
    exit(res.ok ? 0 : 4)

case .monitor:
    let monitor = PhysicalInputMonitor(config: config)
    let code = monitor.start()
    exit(code)
}
