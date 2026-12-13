import AppKit
import Darwin
import Foundation

// MARK: - t54 nonblocking pipe writer
// t54:begin-writer

/// Sole owner of the private pipe's write side. Callers only enqueue immutable frames; every
/// write, readiness wait and close happens on `queue`, never on the main actor. FIFO order and a
/// per-frame byte cursor survive EAGAIN, short writes and EINTR.
final class PipeWriteOwner: @unchecked Sendable {
    struct Settlement: Sendable {
        let id: Int
        let bytesWritten: Int
    }

    enum Event: Sendable {
        case written(Int)
        case closed([Settlement])
    }

    private struct Frame {
        let id: Int
        let data: Data
        var offset: Int = 0
    }

    private let fd: Int32
    private let generation: Int
    private let notify: @Sendable (Int, Event) -> Void
    private let queue = DispatchQueue(label: "radar.worker.pipe-writer")
    private var frames: [Frame] = []
    private var source: DispatchSourceWrite?
    private var sourceSuspended = false
    private var closed = false

    init(fd: Int32, generation: Int, notify: @escaping @Sendable (Int, Event) -> Void) {
        self.fd = fd
        self.generation = generation
        self.notify = notify
        let flags = fcntl(fd, F_GETFL)
        if flags >= 0 { _ = fcntl(fd, F_SETFL, flags | O_NONBLOCK) }
    }

    func enqueue(id: Int, data: Data) {
        queue.async { [weak self] in
            guard let self else { return }
            guard !self.closed else {
                self.notify(self.generation, .closed([Settlement(id: id, bytesWritten: 0)]))
                return
            }
            self.frames.append(Frame(id: id, data: data))
            self.pump()
        }
    }

    func close() {
        queue.async { [weak self] in self?.closeLocked() }
    }

    private func closeLocked() {
        guard !closed else { return }
        closed = true
        let pending = frames
        frames.removeAll()
        cancelSource()
        Darwin.close(fd)
        let settlements = pending.map { Settlement(id: $0.id, bytesWritten: $0.offset) }
        notify(generation, .closed(settlements))
    }

    private func pump() {
        guard !closed else { return }
        while let first = frames.first {
            if first.offset >= first.data.count {
                frames.removeFirst()
                notify(generation, .written(first.id))
                continue
            }
            let remaining = first.data.count - first.offset
            let written: Int = first.data.withUnsafeBytes { raw in
                guard let base = raw.baseAddress else { return 0 }
                return Darwin.write(fd, base.advanced(by: first.offset), remaining)
            }
            if written > 0 {
                frames[0].offset += written
                continue
            }
            if written == 0 {
                waitForWritable()
                return
            }
            let code = errno
            if code == EINTR { continue }
            if code == EAGAIN || code == EWOULDBLOCK {
                waitForWritable()
                return
            }
            closeLocked()
            return
        }
        pauseSource()
    }

    private func waitForWritable() {
        if let source {
            if sourceSuspended {
                source.resume()
                sourceSuspended = false
            }
            return
        }
        let writable = DispatchSource.makeWriteSource(fileDescriptor: fd, queue: queue)
        writable.setEventHandler { [weak self] in self?.pump() }
        source = writable
        sourceSuspended = false
        writable.resume()
    }

    private func pauseSource() {
        guard let source, !sourceSuspended else { return }
        source.suspend()
        sourceSuspended = true
    }

    private func cancelSource() {
        guard let source else { return }
        if sourceSuspended {
            source.resume()
            sourceSuspended = false
        }
        source.cancel()
        self.source = nil
    }
}

// t54:end-writer

/// One process, two private pipes. The native app never searches PATH or DSH for a runtime.
@MainActor
final class RadarWorker {
    typealias Reply = ([String: Any]) -> Void
    var onPush: ((String, Data) -> Void)?
    var onExit: (() -> Void)?
    var onProtocolError: (() -> Void)?
    /// Test observability only. Production never sets this and it never changes the wire.
    var onSettle: ((Int, String) -> Void)?
    private var process: Process?
    private var stdinHandle: FileHandle?
    private var reader: FileHandle?
    private var transport: PipeWriteOwner?
    private var buffer = Data()
    private var pending: [Int: Reply] = [:]
    private var serial = 0
    private var generation = 0
    private var stopping = false
    private var exiting = false
    private var exitCompleted = false
    private var pendingExit = false
    private let ioQueue = DispatchQueue(label: "radar.worker.reader-drain")

    func start(resources: URL, support: URL) throws {
        generation += 1
        let gen = generation
        let task = Process()
        let stdin = Pipe(), stdout = Pipe()
        task.executableURL = resources.appendingPathComponent("node/bin/node")
        task.arguments = [resources.appendingPathComponent("runtime/worker.js").path, "--app-support", support.path]
        task.standardInput = stdin
        task.standardOutput = stdout
        task.standardError = FileHandle.nullDevice
        // Do not propagate NODE_OPTIONS/NODE_PATH or injected configuration from another host.
        let system = ProcessInfo.processInfo.environment
        task.environment = system.filter { ["HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR"].contains($0.key) }
        task.terminationHandler = { [weak self] _ in
            DispatchQueue.main.async {
                MainActor.assumeIsolated { self?.processTerminated(gen) }
            }
        }
        try task.run()
        // The child owns stdin's reader and stdout's writer. Close the local copies so EOF/EPIPE work.
        try? stdin.fileHandleForReading.close()
        try? stdout.fileHandleForWriting.close()
        // A duplicate lets the writer own its fd without FileHandle's deinit closing it twice.
        let writeFD = dup(stdin.fileHandleForWriting.fileDescriptor)
        guard writeFD >= 0 else {
            task.terminate()
            throw CocoaError(.fileNoSuchFile)
        }
        process = task
        stdinHandle = stdin.fileHandleForWriting
        reader = stdout.fileHandleForReading
        buffer = Data()
        exiting = false
        exitCompleted = false
        pendingExit = false
        stopping = false
        transport = PipeWriteOwner(fd: writeFD, generation: gen) { [weak self] eventGen, event in
            DispatchQueue.main.async {
                MainActor.assumeIsolated { self?.handleWriteEvent(eventGen, event) }
            }
        }
        // A single producer on this pipe (readability handler) preserves byte order on the main queue.
        stdout.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            let eof = data.isEmpty
            if eof { handle.readabilityHandler = nil }
            DispatchQueue.main.async {
                MainActor.assumeIsolated { self?.consume(data, eof: eof, generation: gen) }
            }
        }
    }

    func request(_ method: String, _ params: [String: Any] = [:], reply: @escaping Reply = { _ in }) {
        serial += 1
        let id = serial
        pending[id] = reply
        guard let transport else {
            finish(id: id, message: ["ok": false, "code": "OFFLINE"], outcome: "NOT_SENT")
            return
        }
        do {
            let message: [String: Any] = ["id": id, "method": method, "params": params]
            var bytes = try JSONSerialization.data(withJSONObject: message)
            bytes.append(0x0A)
            transport.enqueue(id: id, data: bytes)
        } catch {
            finish(id: id, message: ["ok": false, "code": "OFFLINE"], outcome: "NOT_SENT")
        }
    }

    private func handleWriteEvent(_ gen: Int, _ event: PipeWriteOwner.Event) {
        guard gen == generation else { return }
        switch event {
        case .written(let id):
            guard pending[id] != nil else { return }
            // The 25 s reply clock starts when the whole frame reached the kernel, as before.
            DispatchQueue.main.asyncAfter(deadline: .now() + 25) { [weak self] in
                MainActor.assumeIsolated {
                    guard let self, self.generation == gen, self.pending[id] != nil else { return }
                    self.finish(id: id, message: ["ok": false, "code": "TIMEOUT"], outcome: "TIMEOUT")
                }
            }
        case .closed(let settlements):
            transport = nil
            for settlement in settlements {
                finish(id: settlement.id,
                       message: ["ok": false, "code": "OFFLINE"],
                       outcome: settlement.bytesWritten == 0 ? "NOT_SENT" : "OUTCOME_UNKNOWN")
            }
            if pendingExit { completeExit() }
        }
    }

    private func processTerminated(_ gen: Int) {
        guard gen == generation, !exiting else { return }
        exiting = true
        pendingExit = true
        let handle = reader
        handle?.readabilityHandler = nil
        guard let handle else { completeExit(); return }
        let fd = handle.fileDescriptor
        ioQueue.async { [weak self] in
            let tail = RadarWorker.drain(fd)
            DispatchQueue.main.async {
                MainActor.assumeIsolated { self?.finishExit(gen, tail: tail) }
            }
        }
    }

    /// Drain stdout after termination so an already-delivered final line cannot be stolen by the
    /// termination callback. Bounded waits: a process that has exited closes its write end.
    private nonisolated static func drain(_ fd: Int32) -> Data {
        var data = Data()
        var scratch = [UInt8](repeating: 0, count: 65_536)
        while true {
            var descriptor = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
            let ready = poll(&descriptor, 1, 500)
            if ready == 0 { break }
            if ready < 0 {
                if errno == EINTR { continue }
                break
            }
            let count = scratch.withUnsafeMutableBytes { raw -> Int in
                guard let base = raw.baseAddress else { return 0 }
                return Darwin.read(fd, base, raw.count)
            }
            if count > 0 {
                data.append(scratch, count: count)
                continue
            }
            if count == 0 { break }
            if errno == EINTR { continue }
            break
        }
        return data
    }

    private func finishExit(_ gen: Int, tail: Data) {
        guard gen == generation, exiting, !exitCompleted else { return }
        if !tail.isEmpty { consume(tail, eof: true, generation: gen) }
        reader?.readabilityHandler = nil
        try? reader?.close()
        reader = nil
        if let transport {
            transport.close()
        } else {
            completeExit()
        }
    }

    private func completeExit() {
        guard !exitCompleted else { return }
        exitCompleted = true
        transport = nil
        try? stdinHandle?.close()
        stdinHandle = nil
        try? reader?.close()
        reader = nil
        process = nil
        let callbacks = pending
        pending.removeAll()
        for (id, callback) in callbacks {
            onSettle?(id, "OUTCOME_UNKNOWN")
            callback(["ok": false, "code": "OFFLINE"])
        }
        onExit?()
    }

    private func consume(_ data: Data, eof: Bool = false, generation gen: Int) {
        guard gen == generation else { return }
        if !data.isEmpty { buffer.append(data) }
        while let end = buffer.firstIndex(of: 0x0A) {
            let line = Data(buffer[..<end])
            buffer.removeSubrange(...end)
            deliver(line)
        }
        if eof && !buffer.isEmpty {
            let tail = buffer
            buffer.removeAll()
            if tail.count > 2_097_152 {
                onProtocolError?()
            } else if let message = (try? JSONSerialization.jsonObject(with: tail)) as? [String: Any] {
                deliver(message)
            }
            // An incomplete/invalid tail is not a reply; keep the prior silent-drop policy.
        }
        if buffer.count > 2_097_152 {
            buffer.removeAll()
            onProtocolError?()
            if process?.isRunning == true { process?.terminate() }
        }
    }

    private func deliver(_ line: Data) {
        guard line.count <= 2_097_152,
              let message = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any] else {
            onProtocolError?()
            return
        }
        deliver(message)
    }

    private func deliver(_ message: [String: Any]) {
        if let id = message["id"] as? Int {
            finish(id: id, message: message, outcome: "REPLIED")
        } else if let event = message["event"] as? String, let value = message["data"],
                  let payload = try? JSONSerialization.data(withJSONObject: value) {
            onPush?(event, payload)
        }
    }

    private func finish(id: Int, message: [String: Any], outcome: String) {
        guard let callback = pending.removeValue(forKey: id) else { return }
        onSettle?(id, outcome)
        callback(message)
    }

    func stop() {
        guard !stopping else { return }
        stopping = true
        // Bind both deferred signals to the generation and Process object that stop() was called
        // for. A timer left over from an earlier generation must never act on a later process.
        let gen = generation
        let target = process
        request("stop")
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self, weak target] in
            guard let self, self.generation == gen, let target,
                  self.process === target, target.isRunning else { return }
            target.terminate()
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self, weak target] in
            guard let self, self.generation == gen, let target,
                  self.process === target, target.isRunning else { return }
            kill(target.processIdentifier, SIGKILL)
        }
    }
    var isRunning: Bool { process?.isRunning == true }
}

@MainActor
final class RadarApplication: NSObject, NSApplicationDelegate {
    private let worker = RadarWorker()
    private var presentation: StandaloneRadarPresentation?
    private var status: StandaloneRadarStatusMenu?
    private var diagnostics: [[String: Any]] = []
    private var terminating = false
    private var startedWorker = false
    private var backendProblem: String?
    private var actionInProgress = false
    private var previewQueue: [[String: Any]] = []
    private var selections: [[String: Any]] = []
    private var diagnosticsWindow: NSWindow?
    private var diagnosticsText: NSTextView?
    private var discoverButton: NSButton?
    private var revokeButton: NSButton?

    func applicationDidFinishLaunching(_ notification: Notification) {
        status = StandaloneRadarStatusMenu(onSessions: { [weak self] in self?.presentation?.showSessions() },
                                           onDiagnostics: { [weak self] in self?.showDiagnostics() },
                                           onQuit: { NSApp.terminate(nil) })
        let hud = StandaloneRadarPresentation(onInvoke: { [weak self] src, action, ref in
            self?.worker.request("invoke", ["src": src, "action": action, "ref": ref]) { response in
                if response["ok"] as? Bool != true { self?.presentation?.showActionFailure(self?.code(response) ?? "OFFLINE") }
            }
        }, onDiagnostics: { [weak self] in self?.showDiagnostics() })
        presentation = hud
        hud.start()
        worker.onPush = { [weak self] event, data in
            guard let self else { return }
            switch event {
            case "feed":
                let feed = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
                if feed?["ok"] as? Bool == true {
                    self.backendProblem = nil
                    self.presentation?.receiveFeed(data)
                } else if feed?["code"] as? String == "NO_CONNECTED_SOURCE" {
                    // Healthy worker with nothing authorized yet: this is a first-run state, not an outage.
                    self.backendProblem = nil
                    self.presentation?.setIdle()
                } else {
                    self.backendProblem = feed?["code"] as? String ?? "OFFLINE"
                    self.presentation?.setDisconnected()
                }
                self.refreshDiagnostics()
            case "diagnostics":
                self.diagnostics = (try? JSONSerialization.jsonObject(with: data)) as? [[String: Any]] ?? []
                self.refreshDiagnostics()
            case "notifications": self.presentation?.receiveNotifications(data)
            default: break
            }
        }
        worker.onProtocolError = { [weak self] in self?.offline("INVALID_MESSAGE") }
        worker.onExit = { [weak self] in
            guard let self else { return }
            if self.terminating { NSApp.reply(toApplicationShouldTerminate: true) }
            else { self.offline("OFFLINE") }
        }
        do {
            guard let resources = Bundle.main.resourceURL, let id = Bundle.main.bundleIdentifier,
                  let parent = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            else { throw CocoaError(.fileNoSuchFile) }
            try worker.start(resources: resources, support: parent.appendingPathComponent(id, isDirectory: true))
            startedWorker = true
        } catch { offline("WORKER_UNAVAILABLE") }
    }
    private func offline(_ reason: String) {
        backendProblem = reason
        presentation?.setDisconnected()
        refreshDiagnostics()
    }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard !terminating else { return .terminateLater }
        status?.stop()
        status = nil
        presentation?.stop()
        guard worker.isRunning else { return .terminateNow }
        terminating = true
        worker.stop()
        return .terminateLater
    }

    @objc private func showDiagnostics() {
        if diagnosticsWindow == nil {
            let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 610, height: 420),
                                  styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
            window.title = "Radar · 接入诊断"
            window.isReleasedWhenClosed = false
            let text = NSTextView()
            text.isEditable = false
            text.font = .monospacedSystemFont(ofSize: 13, weight: .regular)
            text.setAccessibilityLabel("各来源接入状态")
            let scroll = NSScrollView()
            scroll.hasVerticalScroller = true
            scroll.documentView = text
            text.autoresizingMask = [.width]
            text.isVerticallyResizable = true
            let discover = NSButton(title: "发现并接入…", target: self, action: #selector(discoverAccess))
            let revoke = NSButton(title: "管理撤销…", target: self, action: #selector(revokeAccess))
            let toolbar = NSStackView(views: [discover, revoke])
            toolbar.orientation = .horizontal
            let stack = NSStackView(views: [scroll, toolbar])
            stack.orientation = .vertical
            stack.alignment = .leading
            stack.edgeInsets = NSEdgeInsets(top: 12, left: 12, bottom: 12, right: 12)
            stack.spacing = 10
            stack.frame = window.contentView?.bounds ?? .zero
            stack.autoresizingMask = [.width, .height]
            window.contentView?.addSubview(stack)
            scroll.widthAnchor.constraint(equalTo: stack.widthAnchor, constant: -24).isActive = true
            diagnosticsWindow = window; diagnosticsText = text; discoverButton = discover; revokeButton = revoke
            window.center()
        }
        refreshDiagnostics()
        NSApp.activate(ignoringOtherApps: true)
        diagnosticsWindow?.makeKeyAndOrderFront(nil)
    }
    private func refreshDiagnostics() {
        let labels = ["not-installed": "未安装", "not-running": "已安装未运行", "detected": "只探测",
                      "permission-denied": "权限不足", "connected": "已连接", "unsupported": "不支持"]
        let rows = diagnostics.map { row -> String in
            let detail = row["reason"] as? String ?? ""
            let state = row["state"] as? String ?? ""
            let pending = row["revokePending"] as? Bool == true ? " · 待撤销或检查" : ""
            return "\(row["label"] as? String ?? "—")：\(labels[state] ?? state)\(detail.isEmpty ? "" : " · \(detail)")\(pending)"
        }
        diagnosticsText?.string = ([backendProblem.map { "任务投影不可用：\($0)" } ?? "接入状态不是任务运行状态。"] + rows).joined(separator: "\n\n")
        discoverButton?.isEnabled = startedWorker && worker.isRunning && !actionInProgress
        revokeButton?.isEnabled = startedWorker && worker.isRunning && !actionInProgress && diagnostics.contains { auth($0) }
    }
    private func code(_ response: [String: Any]) -> String { response["code"] as? String ?? "OFFLINE" }
    private func auth(_ row: [String: Any]) -> Bool { row["authorized"] as? Bool == true || row["revokePending"] as? Bool == true }
    private func feedback(message: String, detail: String) {
        guard let window = diagnosticsWindow, window.isVisible, window.attachedSheet == nil else { NSSound.beep(); return }
        let alert = NSAlert(); alert.messageText = message; alert.informativeText = detail
        alert.addButton(withTitle: "好"); alert.beginSheetModal(for: window)
    }
    private func endAction() { previewQueue = []; selections = []; actionInProgress = false; refreshDiagnostics() }
    @objc private func discoverAccess() {
        guard !actionInProgress else { return }
        actionInProgress = true; refreshDiagnostics()
        worker.request("discover") { [weak self] response in
            guard let self else { return }
            guard let rows = response["result"] as? [[String: Any]] else {
                self.endAction(); self.feedback(message: "发现失败", detail: self.code(response)); return
            }
            self.diagnostics = rows
            self.previewQueue = rows.filter { $0["state"] as? String != "connected" && $0["plan"] != nil && $0["revokePending"] as? Bool != true }
            guard !self.previewQueue.isEmpty else {
                self.endAction(); self.feedback(message: "没有待授权的来源", detail: "请查看逐来源诊断。" ); return
            }
            self.previewNext()
        }
    }
    private func previewNext() {
        guard let window = diagnosticsWindow, window.isVisible else { endAction(); return }
        guard !previewQueue.isEmpty else {
            let consent = selections
            guard !consent.isEmpty else { endAction(); return }
            worker.request("connect", ["selections": consent]) { [weak self] response in
                guard let self else { return }
                if let rows = response["result"] as? [[String: Any]] { self.diagnostics = rows }
                else { self.feedback(message: "接入请求失败", detail: self.code(response)) }
                self.endAction()
            }
            return
        }
        let row = previewQueue.removeFirst()
        guard let src = row["src"] as? String, let plan = row["plan"] as? [String: Any],
              let id = plan["planId"] as? String else { previewNext(); return }
        let alert = NSAlert()
        alert.messageText = "是否接入 \(row["label"] as? String ?? src)？"
        alert.informativeText = "仅授权下方所列来源和本次预览；不登录或接管账户。"
        alert.addButton(withTitle: "跳过")
        alert.addButton(withTitle: "授权此来源")
        alert.addButton(withTitle: "取消全部")
        let scroll = NSScrollView(frame: NSRect(x: 0, y: 0, width: 500, height: 160))
        let text = NSTextView(frame: scroll.bounds)
        text.isEditable = false
        text.isVerticallyResizable = true
        text.autoresizingMask = [.width]
        text.font = .monospacedSystemFont(ofSize: 12, weight: .regular)
        scroll.hasVerticalScroller = true
        scroll.documentView = text
        let writes = (plan["writes"] as? [[String: Any]] ?? []).map {
            "\($0["path"] as? String ?? "")\n\($0["marker"] as? String ?? "")\n\($0["diff"] as? String ?? "")"
        }
        func block(_ label: String, _ lines: [String]) -> String { "\(label)\n\(lines.isEmpty ? "无" : lines.joined(separator: "\n"))" }
        text.string = [block("只读", plan["reads"] as? [String] ?? []), block("配置变更", writes),
                       block("系统权限", plan["dialogs"] as? [String] ?? []), block("风险", plan["risks"] as? [String] ?? [])].joined(separator: "\n\n")
        alert.accessoryView = scroll
        alert.beginSheetModal(for: window) { [weak self] response in
            guard let self else { return }
            if response == .alertThirdButtonReturn { self.endAction(); return }
            if response == .alertSecondButtonReturn { self.selections.append(["src": src, "planId": id, "allow": true]) }
            DispatchQueue.main.async { self.previewNext() }
        }
    }
    @objc private func revokeAccess() {
        guard !actionInProgress, let window = diagnosticsWindow else { return }
        let available = diagnostics.filter { auth($0) }
        let popup = NSPopUpButton(frame: NSRect(x: 0, y: 0, width: 240, height: 28))
        for row in available { popup.addItem(withTitle: row["label"] as? String ?? "—") }
        let alert = NSAlert()
        alert.messageText = "撤销哪个来源的接入？"
        alert.informativeText = "仅解绑该来源，移除 Radar 自有贡献；不会删除原配置或退出账户。"
        alert.addButton(withTitle: "保留")
        alert.addButton(withTitle: "撤销所选来源")
        alert.accessoryView = popup
        guard !available.isEmpty else { return }
        actionInProgress = true; refreshDiagnostics()
        alert.beginSheetModal(for: window) { [weak self] response in
            guard let self else { return }
            guard response == .alertSecondButtonReturn, available.indices.contains(popup.indexOfSelectedItem),
                  let src = available[popup.indexOfSelectedItem]["src"] as? String else { self.endAction(); return }
            self.worker.request("revoke", ["src": src]) { reply in
                if reply["ok"] as? Bool != true { self.feedback(message: "撤销请求失败", detail: self.code(reply)) }
                self.endAction()
            }
        }
    }
}

@main struct AgentRadarMain {
    @MainActor static func main() {
        signal(SIGPIPE, SIG_IGN)
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let delegate = RadarApplication()
        app.delegate = delegate
        withExtendedLifetime(delegate) { app.run() }
    }
}
