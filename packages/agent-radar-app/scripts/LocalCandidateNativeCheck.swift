import AppKit
import Darwin
import Foundation

@main @MainActor struct LocalCandidateNativeCheck {
    static let worker = RadarWorker()
    static var invalidFrames = 0
    static var noticeCount = 0

    static func require(_ value: @autoclosure () -> Bool, _ label: String) {
        guard value() else { FileHandle.standardError.write(Data("FAIL: \(label)\n".utf8)); exit(1) }
    }
    static func request(_ method: String, _ params: [String: Any] = [:]) async -> [String: Any] {
        let payload: Data = await withCheckedContinuation { c in
            worker.request(method, params) { reply in
                c.resume(returning: (try? JSONSerialization.data(withJSONObject: reply)) ?? Data())
            }
        }
        return (try? JSONSerialization.jsonObject(with: payload)) as? [String: Any] ?? [:]
    }
    static func wait(_ condition: @escaping @MainActor () -> Bool) async -> Bool {
        for _ in 0..<160 {
            if condition() { return true }
            try? await Task.sleep(for: .milliseconds(25))
        }
        return false
    }
    static func buttons(_ view: NSView?) -> [NSButton] {
        guard let view else { return [] }
        return [view as? NSButton].compactMap { $0 } + view.subviews.flatMap(buttons)
    }
    static func main() async throws {
        signal(SIGPIPE, SIG_IGN)
        let args = CommandLine.arguments
        guard args.count == 4, args[2].hasPrefix("/private/tmp/agent-radar-local."),
              args[3].hasPrefix("/private/tmp/agent-radar-local."), ProcessInfo.processInfo.environment["HOME"] == args[3] else { exit(2) }
        let resources = URL(fileURLWithPath: args[1], isDirectory: true)
        let support = URL(fileURLWithPath: args[2], isDirectory: true)
        let settings = URL(fileURLWithPath: args[3]).appendingPathComponent(".claude/settings.json")
        let app = NSApplication.shared
        require(app.setActivationPolicy(.accessory) && NSScreen.main != nil, "graphical session required")
        app.finishLaunching()
        let suite = "dev.agent-radar.local-check.\(UUID().uuidString)"
        guard let prefs = UserDefaults(suiteName: suite) else { exit(2) }
        prefs.set(true, forKey: "StandaloneRadar.pet.enabled")
        defer { prefs.removePersistentDomain(forName: suite) }
        let view = StandaloneRadarPresentation(defaults: prefs, onInvoke: { _, _, _ in }, onDiagnostics: {})
        view.start()
        defer { view.stop() }
        let tray = app.windows.first(where: { $0.accessibilityLabel() == "Agent Radar 悬浮入口" })
        let controls = buttons(tray?.contentView)
        guard let capsule = controls.first(where: { $0.title.hasPrefix("雷达") }),
              let pet = controls.first(where: { $0 !== capsule && !$0.isHidden }) else { exit(2) }
        worker.onProtocolError = { invalidFrames += 1 }
        worker.onPush = { event, data in
            if event == "feed" { view.receiveFeed(data) }
            if event == "notifications" { noticeCount += 1; view.receiveNotifications(data) }
        }
        try worker.start(resources: resources, support: support)
        let diagnostics = await request("discover")["result"] as? [[String: Any]] ?? []
        guard let cli = diagnostics.first(where: { $0["src"] as? String == "claude-code" }),
              let plan = cli["plan"] as? [String: Any], let planID = plan["planId"] as? String else {
            require(false, "isolated CLI preview"); return
        }
        let result = await request("connect", ["selections": [["src": "claude-code", "planId": planID, "allow": true]]])
        require((result["ok"] as? Bool) == true, "isolated CLI authorization")
        let session = UUID().uuidString.lowercased()
        let json = try JSONSerialization.jsonObject(with: Data(contentsOf: settings)) as? [String: Any]
        let hooks = json?["hooks"] as? [String: [[String: Any]]] ?? [:]
        func fire(_ event: String) throws {
            let command = (hooks[event] ?? []).compactMap { $0["hooks"] as? [[String: Any]] }.flatMap { $0 }
                .compactMap { $0["command"] as? String }.first { $0.contains("agent-radar:claude-code:v1") }
            guard let command else { require(false, "hook command expected"); return }
            require(command.contains(resources.appendingPathComponent("node/bin/node").path), "uses packaged Node absolute path")
            let input = Pipe(), child = Process()
            child.executableURL = URL(fileURLWithPath: "/bin/sh")
            child.arguments = ["-c", command]
            child.environment = ["HOME": args[3], "CLAUDE_CODE_ENTRYPOINT": "cli"]
            child.standardInput = input
            child.standardError = FileHandle.nullDevice
            child.standardOutput = FileHandle.nullDevice
            let event: [String: String] = ["hook_event_name": event, "session_id": session, "prompt_id": "native-local-fixture",
                "transcript_path": settings.deletingLastPathComponent().appendingPathComponent("projects/check/\(session).jsonl").path]
            try child.run()
            try input.fileHandleForReading.close()
            try input.fileHandleForWriting.write(contentsOf: JSONSerialization.data(withJSONObject: event))
            try input.fileHandleForWriting.close()
            child.waitUntilExit()
            require(child.terminationStatus == 0, "packaged hook exited cleanly")
        }
        try fire("UserPromptSubmit")
        let running = await wait { capsule.title.contains("1 进行中") && pet.title == "进行中" }
        require(running, "real worker push changed both appearances")
        try fire("Stop")
        let done = await wait { capsule.title.contains("已完成") && pet.title == "有完成" && noticeCount == 1 }
        require(done && invalidFrames == 0, "both appearances share completion and one reminder")
        _ = await request("revoke", ["src": "claude-code"])
        worker.stop()
        let stopped = await wait { !worker.isRunning }
        require(stopped, "native worker shutdown")
        require(!FileManager.default.fileExists(atPath: support.appendingPathComponent("claude-code.v1.sock").path), "private socket removed")
        print("PASS AppKit isolated native pipe: bundled Hook → native RadarWorker → capsule and pet running/completion + one reminder; cleans on exit")
    }
}
