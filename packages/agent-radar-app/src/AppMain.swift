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
    private var feedUnavailable = false
    private var noConnectedSource = false
    private var actionInProgress = false
    private var refreshPending = false
    private var previewQueue: [Preview] = []
    private var selections: [Preview] = []
    private var connectionWindow: NSWindow?
    private var panel: ConnectionPanel?

    func applicationDidFinishLaunching(_ notification: Notification) {
        let files = FileManager.default
        guard let parent = files.urls(for: .applicationSupportDirectory, in: .userDomainMask).first,
              let id = Bundle.main.bundleIdentifier else { NSApp.terminate(nil); return }
        let support = parent.appendingPathComponent(id, isDirectory: true)
        // The local providers require a private root. Do not let a photo preview
        // create the shared parent using the process's default permissions.
        do {
            try files.createDirectory(at: support, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            let attrs = try files.attributesOfItem(atPath: support.path)
            guard attrs[.type] as? FileAttributeType == .typeDirectory,
                  attrs[.ownerAccountID] as? UInt32 == getuid(),
                  let mode = attrs[.posixPermissions] as? Int, mode & 0o077 == 0 else { throw CocoaError(.fileWriteNoPermission) }
        } catch {
            let alert = NSAlert()
            alert.messageText = "无法使用 Radar 的专用存储目录"
            alert.informativeText = "请确认应用支持目录由当前用户独占后重试。未更改来源权限或现有文件。"
            alert.runModal(); NSApp.terminate(nil); return
        }
        status = StandaloneRadarStatusMenu(onSessions: { [weak self] in self?.presentation?.showSessions() },
                                           onDiagnostics: { [weak self] in self?.presentation?.showSettings() },
                                           onQuit: { NSApp.terminate(nil) })
        let hud = StandaloneRadarPresentation(onInvokeTarget: { [weak self] src, action, ref, target, reply in
            guard let self else { reply(["ok": false, "code": "OFFLINE"]); return }
            self.worker.request("invoke", ["src": src, "action": action, "ref": ref, "expected": target.expected]) { response in
                if src == "dsh", action == "resume", response["ok"] as? Bool == true {
                    guard let result = response["result"] as? [String: Any], result["selected"] as? Bool == true,
                          let pid = result["pid"] as? Int32, let app = NSRunningApplication(processIdentifier: pid),
                          app.bundleIdentifier == "com.deepseek.dsh", app.isActive || app.activate(options: []) else {
                        reply(["ok": false, "code": "OUTCOME_UNKNOWN"]); return
                    }
                }
                reply(response)
            }
        }, onOpenSource: { [weak self] src, reply in
            guard let self else { reply(["ok": false, "code": "OFFLINE"]); return }
            self.worker.request("openSource", ["src": src], reply: reply)
        }, onDiagnostics: { [weak self] in self?.showConnections() })
        hud.onRefresh = { [weak self] in self?.refreshConnections() }
        presentation = hud
        hud.start()
        worker.onPush = { [weak self] event, data in
            guard let self else { return }
            switch event {
            case "feed":
                let feed = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
                self.noConnectedSource = feed?["code"] as? String == "NO_CONNECTED_SOURCE"
                if feed?["ok"] as? Bool == true {
                    self.feedUnavailable = false
                    self.presentation?.receiveFeed(data)
                } else if self.noConnectedSource {
                    // A healthy worker may have no task sources, including when only optional DSH drops.
                    self.feedUnavailable = false
                } else {
                    self.feedUnavailable = true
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
        worker.onProtocolError = { [weak self] in self?.offline() }
        worker.onExit = { [weak self] in
            guard let self else { return }
            if self.terminating { NSApp.reply(toApplicationShouldTerminate: true) }
            else { self.offline() }
        }
        do {
            guard let resources = Bundle.main.resourceURL else { throw CocoaError(.fileNoSuchFile) }
            try worker.start(resources: resources, support: support)
        } catch { offline() }
    }
    private func offline() {
        noConnectedSource = false
        feedUnavailable = true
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

    private struct Source {
        let src: String
        let name: String
        let row: [String: Any]
        var state: String? { row["state"] as? String }
        var reason: String? { row["reason"] as? String }
        var authorized: Bool { row["authorized"] as? Bool == true }
        var pending: Bool { row["revokePending"] as? Bool == true }
        var connected: Bool { state == "connected" && !pending }
        var polling: Bool {
            guard src == "codex", let plan = row["plan"] as? [String: Any], let risks = plan["risks"] as? [String] else { return false }
            return risks.first?.hasPrefix("Codex read-only polling:") == true
        }
        var needsTitles: Bool { connected && authorized && row["titlesEnabled"] as? Bool == false }
        var canConnect: Bool {
            if needsTitles { return true }
            guard !pending, state == "detected" || state == "not-running" else { return false }
            // Revoke clears the cached plan. A new click always discovers a fresh plan.
            return reason == "NOT_AUTHORIZED" || reason == "VERSION_CHANGED" || reason == "CONFIG_DRIFT" ||
                reason == "PLAN_EXPIRED" || (reason == nil && row["plan"] != nil)
        }
        var canNavigate: Bool { src == "dsh" && connected && authorized && row["navigationEnabled"] as? Bool == false }
        var canEnableCompletion: Bool {
            src == "dsh" && connected && authorized && row["completionAvailable"] as? Bool == true &&
                row["completionEnabled"] as? Bool == false
        }
        var status: String {
            if pending { return "待完成撤销" }
            if needsTitles { return src == "workbuddy" ? "已连接 · 仅待批准" : "已连接 · 未开会话名" }
            if connected {
                if src == "dsh" { return row["completionEnabled"] as? Bool == true ? "已连接 · 完成提醒已开" : "仅运行 · 无完成提醒" }
                if src == "workbuddy" { return row["titlesEnabled"] as? Bool == true ? "已授权 · 活动与待批" : "已连接 · 仅待批准" }
                if polling { return "已连接 · 只读轮询" }
                return row["running"] as? Bool == false ? "已连接 · 未运行" : "已连接"
            }
            if state == nil || reason == "NOT_CHECKED" { return "检查中…" }
            if state == "not-installed" { return "未安装" }
            if state == "permission-denied" { return "不可用 · 权限不足" }
            if RadarApplication.isDSHFeedUnavailable(row) {
                return "DSH 当前没有可用的只读任务通道；可在 DSH 查看任务，之后重新检测"
            }
            if state == "unsupported" { return "不可用 · 暂不支持" }
            if canConnect {
                if polling { return "可用只读模式" }
                if authorized || reason == "VERSION_CHANGED" || reason == "CONFIG_DRIFT" { return "需重新确认" }
                return state == "not-running" ? "未连接 · 未运行" : "未连接"
            }
            switch reason {
            case "OFFLINE": return "暂时离线"
            case "TIMEOUT": return "检查超时"
            case "STORAGE_ERROR": return "授权记录不可用"
            case "CONFLICT": return "不可用 · 配置冲突"
            default: return "暂不可用"
            }
        }
        static func list(_ rows: [[String: Any]]) -> [Source] {
            [("claude-code", "Claude Code"), ("codex", "Codex"), ("claude-desktop", "Claude Desktop"),
             ("workbuddy", "WorkBuddy"), ("dumate", "DuMate"), ("dsh", "DSH（可选）")].map { src, name in
                Source(src: src, name: name, row: rows.first { $0["src"] as? String == src } ?? [:])
            }
        }
    }

    /// The same view can render fixture diagnostics offscreen, without a worker or a key window.
    final class ConnectionPanel: NSView {
        enum Action { case refresh, discover, connect(String), revoke(String), completion, navigation }
        private let navigation = NSButton()
        var onAction: ((Action) -> Void)?
        private struct Controls {
            let status: NSTextField
            let connect: NSButton
            let revoke: NSButton
            let completion: NSButton?
        }
        private var controls: [Controls] = []
        private let summary = NSTextField(labelWithString: "")
        private let refresh = NSButton()
        private let discover = NSButton()

        init() {
            super.init(frame: NSRect(x: 0, y: 0, width: 496, height: 346))
            appearance = NSAppearance(named: .darkAqua)
            wantsLayer = true
            layer?.backgroundColor = NSColor(calibratedWhite: 0.115, alpha: 1).cgColor
            for (index, source) in Source.list([]).enumerated() {
                let y = bounds.height - 26 - CGFloat(index) * 42
                let name = NSTextField(labelWithString: source.name)
                name.frame = NSRect(x: 18, y: y - 9, width: 122, height: 18)
                name.font = .systemFont(ofSize: 13, weight: .medium)
                addSubview(name)
                let state = NSTextField(labelWithString: "")
                state.frame = NSRect(x: 144, y: y - 9, width: 146, height: 18)
                state.font = .systemFont(ofSize: 12)
                addSubview(state)
                let connect = NSButton(), revoke = NSButton()
                let completion = source.src == "dsh" ? NSButton() : nil
                if let completion {
                    add(completion, "开启完成提醒", "completion.dsh", x: 290, y: y, width: 112)
                }
                add(connect, "连接", "connect.\(source.src)", x: 402, y: y, width: 82)
                add(revoke, "断开", "revoke.\(source.src)", x: 402, y: y, width: 82)
                controls.append(Controls(status: state, connect: connect, revoke: revoke, completion: completion))
                let line = NSBox()
                line.boxType = .separator
                line.frame = NSRect(x: 16, y: y - 22, width: bounds.width - 32, height: 2)
                addSubview(line)
            }
            add(navigation, "开启会话定位与进度", "navigation.dsh", x: 284, y: 60, width: 200)
            summary.frame = NSRect(x: 18, y: 17, width: 260, height: 18)
            summary.font = .systemFont(ofSize: 12)
            summary.textColor = .secondaryLabelColor
            addSubview(summary)
            add(refresh, "刷新", "refresh", x: 302, y: 26, width: 66)
            add(discover, "发现并连接…", "discover", x: 372, y: 26, width: 112)
        }
        required init?(coder: NSCoder) { fatalError("init(coder:) unavailable") }

        private func add(_ button: NSButton, _ title: String, _ id: String, x: CGFloat, y: CGFloat, width: CGFloat) {
            button.title = title
            button.identifier = NSUserInterfaceItemIdentifier(id)
            button.bezelStyle = .rounded
            button.font = .systemFont(ofSize: 12)
            button.frame = NSRect(x: x, y: y - 15, width: width, height: 30)
            button.target = self
            button.action = #selector(chose(_:))
            addSubview(button)
        }

        @objc private func chose(_ button: NSButton) {
            guard button.isEnabled, !button.isHidden else { return }
            if button === refresh { onAction?(.refresh); return }
            if button === navigation { onAction?(.navigation); return }
            if button === discover { onAction?(.discover); return }
            for (source, row) in zip(Source.list([]), controls) {
                if button === row.connect { onAction?(.connect(source.src)); return }
                if button === row.revoke { onAction?(.revoke(source.src)); return }
                if button === row.completion { onAction?(.completion); return }
            }
        }

        func render(rows: [[String: Any]], online: Bool, busy: Bool, feedUnavailable: Bool = false) {
            let sources = Source.list(rows)
            let enabled = online && !busy
            let dsh = sources.first { $0.src == "dsh" }
            navigation.isHidden = !online || dsh?.row["navigationEnabled"] == nil
            navigation.isEnabled = enabled && dsh?.canNavigate == true
            navigation.title = dsh?.row["navigationEnabled"] as? Bool == true ? "定位与进度已授权" : "开启会话定位与进度"
            for (source, row) in zip(sources, controls) {
                let revoke = source.authorized || source.pending
                let noDSHFeed = online && !source.pending && RadarApplication.isDSHFeedUnavailable(source.row)
                row.status.stringValue = noDSHFeed ? "未接入 · 不计入任务数" : (online ? source.status : "不可用")
                row.status.toolTip = noDSHFeed ? source.status : nil
                row.status.setAccessibilityLabel(noDSHFeed ? source.status : row.status.stringValue)
                row.status.textColor = !online || source.pending || source.canEnableCompletion ? .systemOrange :
                    source.connected ? .systemGreen : source.authorized ? .systemOrange : .secondaryLabelColor
                row.connect.isHidden = !online || !source.canConnect
                row.connect.isEnabled = enabled && source.canConnect
                row.connect.title = source.needsTitles ? (source.src == "workbuddy" ? "识别任务" : "开启会话名") : source.polling ? "只读连接" : (source.authorized ? "重新确认" : "连接")
                row.connect.frame = source.authorized ? NSRect(x: 303, y: row.connect.frame.minY, width: 90, height: 30) :
                    row.revoke.frame
                row.revoke.isHidden = !online || !revoke
                row.revoke.isEnabled = enabled && revoke
                row.revoke.title = source.pending ? "重试撤销" : "断开"
                row.completion?.isHidden = !online || !source.canEnableCompletion
                row.completion?.isEnabled = enabled && source.canEnableCompletion
                for button in [row.connect, row.revoke, row.completion].compactMap({ $0 }) {
                    button.setAccessibilityLabel("\(source.name) · \(button.title)")
                }
            }
            refresh.isEnabled = enabled
            discover.isEnabled = enabled
            summary.stringValue = !online ? "连接服务不可用，请重新打开 Radar" : busy ? "正在处理…" :
                feedUnavailable ? "任务暂不可用，请刷新" : "已连接 \(sources.filter(\.connected).count) / \(sources.count)"
        }
    }

    private func showConnections() {
        if connectionWindow == nil {
            let panel = ConnectionPanel()
            let window = NSWindow(contentRect: panel.bounds, styleMask: [.titled, .closable], backing: .buffered, defer: false)
            window.title = "Agent 连接"
            window.appearance = panel.appearance
            window.isReleasedWhenClosed = false
            window.contentView = panel
            panel.onAction = { [weak self] action in
                guard let self else { return }
                switch action {
                case .refresh: self.refreshConnections()
                case .discover: self.discoverAccess(only: nil)
                case .connect(let src): self.discoverAccess(only: src)
                case .revoke(let src): self.revokeAccess(src)
                case .completion: self.previewCompletion()
                case .navigation: self.previewNavigation()
                }
            }
            self.panel = panel
            connectionWindow = window
            window.center()
        }
        refreshDiagnostics()
        NSApp.activate(ignoringOtherApps: true)
        connectionWindow?.makeKeyAndOrderFront(nil)
    }
    nonisolated static func isDSHFeedUnavailable(_ row: [String: Any]) -> Bool {
        guard row["src"] as? String == "dsh", let state = row["state"] as? String, state != "connected" else { return false }
        return state == "unsupported" || ["OFFLINE", "TIMEOUT"].contains(row["reason"] as? String ?? "")
    }

    nonisolated static func disconnectedWithoutSources(_ rows: [[String: Any]]) -> Bool {
        // The feed can report the unlink before diagnostics report why. Don't
        // turn a previous DSH grant (even with its last state still connected) into a global outage.
        rows.contains { row in
            row["authorized"] as? Bool == true && row["src"] as? String != "dsh"
        }
    }

    nonisolated static func hudSourceState(_ row: [String: Any], state: String) -> String {
        if isDSHFeedUnavailable(row) { return "unsupported" }
        let interrupted = row["authorized"] as? Bool == true && ["OFFLINE", "TIMEOUT"].contains(row["reason"] as? String ?? "")
        return interrupted ? "interrupted" : state
    }

    private func refreshDiagnostics() {
        panel?.render(rows: diagnostics, online: worker.isRunning, busy: actionInProgress, feedUnavailable: feedUnavailable)
        var sourceStates: [String: String] = [:]
        var sourceCoverageReasons: [String: String] = [:]
        if worker.isRunning {
            for row in diagnostics {
                if let src = row["src"] as? String, let state = row["state"] as? String {
                    if let coverage = row["coverage"] as? [String: Any],
                       coverage["completeness"] as? String == "partial" {
                        sourceStates[src] = "partial"
                        sourceCoverageReasons[src] = coverage["reason"] as? String ?? "UNKNOWN"
                        continue
                    }
                    sourceStates[src] = Self.hudSourceState(row, state: state)
                }
            }
        }
        presentation?.setSourceCoverageReasons(sourceCoverageReasons)
        presentation?.setSourceStates(sourceStates)
        if noConnectedSource {
            if Self.disconnectedWithoutSources(diagnostics) { presentation?.setDisconnected() }
            else { presentation?.setIdle() }
        }
        let sources = worker.isRunning ? diagnostics.filter { $0["canOpenSource"] as? Bool == true } : []
        presentation?.setOpenableSources(Set(sources.compactMap { $0["src"] as? String }))
    }

    private func beginAction() -> Bool {
        guard worker.isRunning, !terminating, !actionInProgress else { return false }
        actionInProgress = true
        refreshDiagnostics()
        return true
    }
    private func endAction(_ message: String? = nil, detail: String = "请刷新后检查连接状态。") {
        previewQueue = []
        selections = []
        actionInProgress = false
        refreshDiagnostics()
        if refreshPending {
            refreshPending = false
            refreshConnections()
        }
        guard let message, !terminating, let window = connectionWindow, window.isVisible, window.attachedSheet == nil else { return }
        let alert = NSAlert()
        alert.window.appearance = window.appearance
        alert.messageText = message
        alert.informativeText = detail
        alert.addButton(withTitle: "好")
        alert.beginSheetModal(for: window)
    }

    // A HUD refresh may reuse existing grants, but never shows or accepts a preview. Do not
    // supersede a plan while its sheet is up; coalesce such refreshes until the action settles.
    private func refreshConnections() {
        if actionInProgress { refreshPending = true; return }
        guard beginAction() else { return }
        worker.request("discover") { [weak self] response in
            guard let self else { return }
            if response["ok"] as? Bool == true, let rows = response["result"] as? [[String: Any]] {
                self.diagnostics = rows
            }
            guard !self.terminating, self.worker.isRunning else { self.endAction(); return }
            self.worker.request("feed") { [weak self] reply in
                guard let self else { return }
                defer { self.endAction() }
                guard !self.terminating, reply["ok"] as? Bool == true,
                      let data = reply["result"] as? [String: Any],
                      let encoded = try? JSONSerialization.data(withJSONObject: data) else { self.offline(); return }
                self.worker.onPush?("feed", encoded)
            }
        }
    }

    private struct Preview {
        let source: Source
        let id: String
        let scope: String
        let completion: Bool
        let navigation: Bool

        init?(_ source: Source, plan: Any?, completion: Bool = false, navigation: Bool = false) {
            guard let plan = plan as? [String: Any], let id = plan["planId"] as? String, !id.isEmpty,
                  let reads = plan["reads"] as? [String], let writes = plan["writes"] as? [[String: Any]],
                  let dialogs = plan["dialogs"] as? [String], let risks = plan["risks"] as? [String],
                  !completion || (source.canEnableCompletion && !reads.isEmpty && writes.isEmpty && dialogs.isEmpty),
                  !navigation || (source.canNavigate && !reads.isEmpty && writes.isEmpty && dialogs.isEmpty)
            else { return nil }
            var changes: [String] = []
            for write in writes {
                guard let path = write["path"] as? String, !path.isEmpty, let marker = write["marker"] as? String,
                      let diff = write["diff"] as? String else { return nil }
                changes.append("\(path)\n标记：\(marker)\n\(diff)")
            }
            func block(_ label: String, _ lines: [String]) -> String { "\(label)\n\(lines.isEmpty ? "无" : lines.joined(separator: "\n"))" }
            self.source = source
            self.id = id
            self.completion = completion
            self.navigation = navigation
            scope = [block("读取", reads), block("写入与配置变更", changes), block("系统权限", dialogs),
                     block("风险", risks)].joined(separator: "\n\n")
        }
    }

    private func discoverAccess(only src: String?) {
        guard beginAction() else { return }
        if let src, let source = Source.list(diagnostics).first(where: { $0.src == src && $0.needsTitles }) {
            worker.request("titlePreview", ["src": src]) { [weak self] response in
                guard let self else { return }
                guard response["ok"] as? Bool == true, let preview = Preview(source, plan: response["result"]) else {
                    self.endAction("无法预览会话名权限"); return
                }
                self.previewQueue = [preview]; self.previewNext()
            }
            return
        }
        worker.request("discover") { [weak self] response in
            guard let self else { return }
            guard response["ok"] as? Bool == true, let rows = response["result"] as? [[String: Any]] else {
                self.endAction("未能检查连接"); return
            }
            self.diagnostics = rows
            for source in Source.list(rows) where (src == nil || src == source.src) && source.canConnect && !source.needsTitles {
                guard let preview = Preview(source, plan: source.row["plan"]) else {
                    self.endAction("\(source.name) 的授权范围不完整"); return
                }
                self.previewQueue.append(preview)
            }
            guard !self.previewQueue.isEmpty else {
                self.endAction("没有待确认的连接", detail: "已重新检查，请查看各来源的最新状态。"); return
            }
            self.previewNext()
        }
    }

    private func previewNavigation() {
        guard let source = Source.list(diagnostics).first(where: \.canNavigate), beginAction() else { return }
        worker.request("dshNavigationPreview") { [weak self] response in
            guard let self else { return }
            guard response["ok"] as? Bool == true, let preview = Preview(source, plan: response["result"], navigation: true) else {
                self.endAction("无法预览 DSH 定位权限"); return
            }
            self.previewQueue = [preview]; self.previewNext()
        }
    }
    private func previewCompletion() {
        guard Source.list(diagnostics).contains(where: \.canEnableCompletion), beginAction() else { return }
        worker.request("dshCompletionPreview") { [weak self] response in
            guard let self else { return }
            guard response["ok"] as? Bool == true,
                  let source = Source.list(self.diagnostics).first(where: \.canEnableCompletion),
                  let preview = Preview(source, plan: response["result"], completion: true) else {
                self.endAction("无法预览 DSH 完成提醒权限"); return
            }
            self.previewQueue = [preview]
            self.previewNext()
        }
    }

    private func previewNext() {
        guard !terminating, worker.isRunning, let window = connectionWindow, window.isVisible,
              window.attachedSheet == nil else { endAction(); return }
        guard !previewQueue.isEmpty else { connectSelected(); return }
        let multiple = previewQueue.count + selections.count > 1
        let preview = previewQueue.removeFirst()
        let alert = NSAlert()
        alert.window.appearance = window.appearance
        let workBuddyActivity = preview.source.src == "workbuddy" && preview.source.needsTitles
        alert.messageText = workBuddyActivity ? "识别 WorkBuddy 运行任务与会话名？" : preview.source.needsTitles ? "开启 \(preview.source.name) 会话名？" : preview.completion ? "开启 DSH 完成提醒？" : "连接 \(preview.source.name)？"
        alert.informativeText = preview.source.needsTitles ? "仅读取下列范围内的会话名。取消保留状态连接；断开即撤销。" : preview.completion ? "读取同一宿主的完成记录，用于右上角弹窗和胶囊闪烁。取消后仍可看运行数，断开 DSH 会一并撤销。" :
            preview.source.polling ? "其他工具已接管通知。只读检查配置和最近 30 天目录中今昨有更新的任务记录，最多 128 个文件。不修改通知命令。断开即停读，旧通知配置需手动恢复后才能清理。" :
            "仅授权下列范围，不登录或接管账户。" + (multiple ? "全部预览结束后统一连接，取消全部则不作更改。" : "")
        if workBuddyActivity { alert.informativeText = "读取本地活动状态和会话名，不读对话。取消后仍保留待批提醒。" }
        if preview.navigation {
            alert.messageText = "开启 DSH 会话定位与进度？"
            alert.informativeText = "需安装独立连接器。读取团队任务进度，点击任务时切换到对应会话。取消不影响现有连接；断开 DSH 即撤销。"
        }
        alert.addButton(withTitle: multiple ? "跳过" : "取消")
        alert.addButton(withTitle: preview.completion ? "同意并开启" : "授权连接")
        if multiple { alert.addButton(withTitle: "取消全部").keyEquivalent = "\u{1b}" }
        let scroll = NSScrollView(frame: NSRect(x: 0, y: 0, width: 420, height: 214))
        scroll.hasVerticalScroller = true
        let text = NSTextView(frame: NSRect(origin: .zero, size: scroll.contentSize))
        text.isEditable = false
        text.isVerticallyResizable = true
        text.isHorizontallyResizable = false
        text.maxSize = NSSize(width: scroll.contentSize.width, height: CGFloat.greatestFiniteMagnitude)
        text.textContainer?.widthTracksTextView = true
        text.autoresizingMask = [.width]
        text.textContainerInset = NSSize(width: 6, height: 8)
        text.font = .monospacedSystemFont(ofSize: 12, weight: .regular)
        text.setAccessibilityLabel("授权范围")
        scroll.documentView = text
        text.string = preview.scope
        text.sizeToFit()
        text.scrollToBeginningOfDocument(nil)
        alert.accessoryView = scroll
        alert.beginSheetModal(for: window) { [weak self] response in
            guard let self else { return }
            if response == .alertSecondButtonReturn { self.selections.append(preview) }
            else if !multiple || response != .alertFirstButtonReturn { self.endAction(); return }
            DispatchQueue.main.async { self.previewNext() }
        }
    }

    private func connectSelected() {
        guard !selections.isEmpty else { endAction(); return }
        if selections.contains(where: \.completion), !Source.list(diagnostics).contains(where: \.canEnableCompletion) {
            endAction("DSH 连接状态已变化"); return
        }
        let consent: [[String: Any]] = selections.map { ["src": $0.source.src, "planId": $0.id, "allow": true] }
        worker.request("connect", ["selections": consent]) { [weak self] response in
            guard let self else { return }
            guard response["ok"] as? Bool == true, let rows = response["result"] as? [[String: Any]] else {
                self.endAction("未能确认连接结果"); return
            }
            self.diagnostics = rows
            let sources = Source.list(rows)
            let failed = self.selections.filter { preview in
                !sources.contains { $0.src == preview.source.src && $0.connected &&
                    (!preview.navigation || $0.row["navigationEnabled"] as? Bool == true) &&
                    (!preview.source.needsTitles || $0.row["titlesEnabled"] as? Bool == true) &&
                    (!preview.completion || $0.row["completionEnabled"] as? Bool == true) }
            }
            if failed.first?.completion == true { self.endAction("未能开启 DSH 完成提醒") }
            else if !failed.isEmpty { self.endAction("未连接：" + failed.map(\.source.name).joined(separator: "、")) }
            else { self.endAction() }
        }
    }

    private func revokeAccess(_ src: String) {
        guard let window = connectionWindow, window.attachedSheet == nil,
              let source = Source.list(diagnostics).first(where: { $0.src == src && ($0.authorized || $0.pending) }),
              beginAction() else { return }
        let alert = NSAlert()
        alert.window.appearance = window.appearance
        alert.messageText = source.pending ? "重试撤销 \(source.name)？" : "断开 \(source.name)？"
        alert.informativeText = "仅移除 Radar 对该来源的更改，不会删除原配置或退出账户。" +
            (src == "dsh" && source.row["completionEnabled"] as? Bool == true ? "完成提醒的读取授权也将撤销。" : "")
        alert.addButton(withTitle: "取消")
        alert.addButton(withTitle: source.pending ? "重试撤销" : "断开")
        alert.beginSheetModal(for: window) { [weak self] response in
            guard let self else { return }
            guard response == .alertSecondButtonReturn, !self.terminating else { self.endAction(); return }
            self.worker.request("revoke", ["src": src]) { [weak self] reply in
                guard let self else { return }
                guard reply["ok"] as? Bool == true, let row = reply["result"] as? [String: Any],
                      row["src"] as? String == src else { self.endAction("未能确认断开结果"); return }
                if let i = self.diagnostics.firstIndex(where: { $0["src"] as? String == src }) { self.diagnostics[i] = row }
                let remains = row["authorized"] as? Bool == true || row["revokePending"] as? Bool == true
                self.endAction(remains ? "\(source.name) 仍有授权待撤销" : nil)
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
