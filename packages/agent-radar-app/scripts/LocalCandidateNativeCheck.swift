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
    static func label(_ view: NSView?, containing text: String) -> Bool {
        guard let view else { return false }
        if let label = view as? NSTextField, !label.isHiddenOrHasHiddenAncestor, label.stringValue.contains(text) { return true }
        return view.subviews.contains { label($0, containing: text) }
    }
    static func table(_ view: NSView?) -> NSTableView? {
        guard let view else { return nil }
        return (view as? NSTableView) ?? view.subviews.lazy.compactMap { table($0) }.first
    }
    static func snapshot(_ view: NSView, named name: String, support: URL) throws {
        view.layoutSubtreeIfNeeded()
        guard let bitmap = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { throw CocoaError(.fileWriteUnknown) }
        view.cacheDisplay(in: view.bounds, to: bitmap)
        guard let png = bitmap.representation(using: .png, properties: [:]) else { throw CocoaError(.fileWriteUnknown) }
        try png.write(to: support.deletingLastPathComponent().appendingPathComponent(name))
    }
    static func main() {
        signal(SIGPIPE, SIG_IGN)
        let app = NSApplication.shared
        require(app.setActivationPolicy(.accessory) && NSScreen.main != nil, "graphical session required")
        Task { @MainActor in
            do { try await runChecks(); exit(0) }
            catch { FileHandle.standardError.write(Data("FAIL AppKit: \(error)\n".utf8)); exit(1) }
        }
        app.run()
        require(false, "AppKit stopped before checks completed")
    }

    static func runChecks() async throws {
        let args = CommandLine.arguments
        guard args.count == 4, args[2].hasPrefix("/private/tmp/agent-radar-local."),
              args[3].hasPrefix("/private/tmp/agent-radar-local."), ProcessInfo.processInfo.environment["HOME"] == args[3] else { exit(2) }
        let resources = URL(fileURLWithPath: args[1], isDirectory: true)
        let support = URL(fileURLWithPath: args[2], isDirectory: true)
        let settings = URL(fileURLWithPath: args[3]).appendingPathComponent(".claude/settings.json")
        let app = NSApplication.shared
        let suite = "dev.agent-radar.local-check.\(UUID().uuidString)"
        guard let prefs = UserDefaults(suiteName: suite) else { exit(2) }
        prefs.set(true, forKey: "StandaloneRadar.pet.enabled")
        guard let primary = NSScreen.screens.first else { exit(2) }
        let savedAnchor = args[2].hasSuffix("/support-top")
        let preferenceKey = "StandaloneRadar.preferences.v1"
        var old = try JSONSerialization.jsonObject(with: JSONEncoder().encode(RadarPreferences())) as! [String: Any]
        old["appearance"] = savedAnchor ? "character" : "cat"
        old["alwaysShowCount"] = false
        old["interactions"] = true
        old["horizontal"] = true
        old["sounds"] = false
        let oldBytes = try JSONSerialization.data(withJSONObject: old)
        prefs.set(oldBytes, forKey: preferenceKey)
        if savedAnchor {
            // Keep the anchor clear of the left edge in the downward fixture.
            prefs.set([Double(primary.visibleFrame.minX + 64), Double(primary.visibleFrame.maxY - 104)], forKey: "StandaloneRadar.circleOrigin.v1")
        }
        defer { prefs.removePersistentDomain(forName: suite) }
        var sourceRequests: [String] = []
        var navigation: [String] = []
        var settleNavigation: StandaloneRadarPresentation.Reply?
        var replyToOpen: StandaloneRadarPresentation.Reply?
        var reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        var fixturePointer = NSPoint(x: primary.visibleFrame.minX, y: primary.visibleFrame.minY)
        var updateRequests: [URL] = []
        let view = StandaloneRadarPresentation(defaults: prefs,
            onInvoke: { src, action, ref, reply in
                require(src == "codex" && action == "resume", "app-only actions never send a row ref")
                navigation.append(ref); settleNavigation = reply
            },
            onOpenSource: { src, reply in sourceRequests.append(src); replyToOpen = reply }, onDiagnostics: {},
            shouldReduceMotion: { reduceMotion }, pointerLocation: { fixturePointer }, allowsFocusChanges: false,
            updateVersion: "0.16.1", sendUpdateRequest: { request in
                let url = request.url!
                updateRequests.append(url)
                if url == RadarUpdateCheck.endpoint {
                    return (Data(), HTTPURLResponse(url: url, statusCode: 403, httpVersion: nil,
                                                   headerFields: ["X-RateLimit-Remaining": "0"])!)
                }
                require(url == RadarUpdateCheck.latestPage && request.httpMethod == "HEAD", "fallback target and method")
                let tag = savedAnchor ? "v0.16.2" : "v0.16.1"
                return (Data(), HTTPURLResponse(url: url, statusCode: 302, httpVersion: nil,
                                                headerFields: ["Location": "/pawsey0319/agent-radar/releases/tag/\(tag)"])!)
            })
        let mixed = StandaloneRadarCapsule(counts: .init(running: 3, approvals: 2, questions: 1, failed: 1, doneUnread: 2),
                                           idle: false, offline: false, hasCompletion: true)
        require(mixed.digit == "3" && mixed.tone == .question && mixed.badges == [.approval, .failed, .done], "mixed states retain running count and all badges")
        let large = StandaloneRadarCapsule(counts: .init(running: 100, approvals: 0, questions: 0, failed: 0, doneUnread: 3),
                                           idle: false, offline: false, hasCompletion: false)
        require(large.digit == "99+" && large.tone == .running, "count display capped; snapshot completion is not a new reminder")
        require(StandaloneRadarCapsule(counts: nil, idle: false, offline: true, hasCompletion: false).digit != "0", "offline cannot show a false zero")
        view.start()
        defer { view.stop() }
        let tray = app.windows.first(where: { $0.accessibilityLabel() == "Agent Radar 悬浮入口" })
        let controls = buttons(tray?.contentView)
        guard let capsule = controls.first(where: { $0.accessibilityLabel()?.hasPrefix("雷达胶囊") == true }) else {
            require(false, "missing tray or capsule"); return
        }
        require(tray?.isOpaque == false && capsule.frame.size == NSSize(width: 104, height: 44) &&
                !view.preferences.sounds && prefs.data(forKey: preferenceKey) == oldBytes &&
                capsule.subviews.allSatisfy { $0.identifier?.rawValue != "radar.companion" },
                "legacy cat or character launches as a digital capsule, retaining shape and other settings")
        view.showSettings()
        guard let settingsPanel = app.windows.first(where: { $0.title == "Agent Radar 设置" }),
              let settingsView = settingsPanel.contentView else { require(false, "missing settings"); return }
        let settingsButtons = buttons(settingsView)
        require(Set(settingsButtons.map(\.title)) == Set(["胶囊动效", "声音", "右上角提醒", "专注时段", "隐藏提醒标题", "横向胶囊", "完成", "失败", "待答", "待批", "取消", "连接管理…", "检查更新", "下载更新"]),
                "settings expose only digital capsule, notifications, and connections")
        require(settingsButtons.first { $0.title == "下载更新" }?.isEnabled == false, "download remains disabled before checking")
        let checkUpdate = settingsButtons.first { $0.title == "检查更新" }
        let updateAction = settingsButtons.first { $0.title == "下载更新" }
        checkUpdate?.performClick(nil)
        require(checkUpdate?.isEnabled == false, "in-flight check is disabled")
        checkUpdate?.performClick(nil)
        let updateSettled = await wait { checkUpdate?.isEnabled == true }
        require(updateSettled && updateRequests == [RadarUpdateCheck.endpoint, RadarUpdateCheck.latestPage],
                "settings click checks both endpoints exactly once")
        if savedAnchor {
            require(label(settingsView, containing: "发现新版本 v0.16.2") &&
                    updateAction?.title == "查看发布页" && updateAction?.isEnabled == true, "fallback offers a release page, not a download")
        } else {
            require(label(settingsView, containing: "已是最新正式版") && updateAction?.isEnabled == false,
                    "fallback confirms current version and leaves download disabled")
        }
        print("PASS native settings button handles GitHub rate limiting")
        let horizontal = settingsButtons.first { $0.title == "横向胶囊" }
        require(horizontal?.state == .on, "previous horizontal preference retained")
        horizontal?.performClick(nil)
        require(!view.preferences.horizontal && capsule.frame.size == NSSize(width: 56, height: 56), "settings switch to 56pt circle")
        try snapshot(settingsView, named: "digital-settings.png", support: support)
        guard let menu = capsule.menu else { exit(2) }
        require(menu.items.filter { !$0.isSeparatorItem }.map(\.title) == ["刷新", "置顶开/关", "隐藏 5 分钟", "完成未看全部置为已读", "退出"], "legacy five commands only")
        let connectionPanel = RadarApplication.ConnectionPanel()
        let connections: [[String: Any]] = [
            ["src":"dsh", "state":"connected", "authorized":true, "completionAvailable":true, "completionEnabled":false],
            ["src":"codex", "state":"detected", "authorized":true, "reason":"NOT_AUTHORIZED", "plan":["risks":["Codex read-only polling: fixture"]]], ["src":"claude-code", "state":"connected", "authorized":true],
            ["src":"claude-desktop", "state":"not-running", "reason":"NOT_AUTHORIZED"],
            ["src":"workbuddy", "state":"detected", "reason":"VERSION_CHANGED", "authorized":true],
            ["src":"dumate", "state":"connected", "authorized":true]]
        connectionPanel.render(rows: connections, online: true, busy: false)
        var previewed = false
        connectionPanel.onAction = { if case .completion = $0 { previewed = true } }
        buttons(connectionPanel).first { $0.identifier?.rawValue == "completion.dsh" }?.performClick(nil)
        require(previewed && label(connectionPanel, containing: "需重新确认"), "connection actions and version changes")
        require(label(connectionPanel, containing: "仅运行 · 无完成提醒") && label(connectionPanel, containing: "可用只读模式") &&
                buttons(connectionPanel).contains { $0.title == "只读连接" && !$0.isHidden && $0.isEnabled }, "capability boundaries and Codex opt-in are visible")
        let offscreen = NSPanel(contentRect: connectionPanel.bounds, styleMask: [.borderless], backing: .buffered, defer: false)
        offscreen.appearance = NSAppearance(named: .darkAqua)
        offscreen.contentView = connectionPanel
        try snapshot(connectionPanel, named: "connections.png", support: support)
        var unsupported = connections
        unsupported[0] = ["src":"dsh", "state":"unsupported", "reason":"UNSUPPORTED"]
        connectionPanel.render(rows: unsupported, online: true, busy: false)
        func hasCoverageText(_ view: NSView) -> Bool {
            if let field = view as? NSTextField, field.stringValue == "未接入 · 不计入任务数",
               field.toolTip?.contains("当前没有可用的只读任务通道") == true && field.accessibilityLabel() == field.toolTip { return true }
            return view.subviews.contains { hasCoverageText($0) }
        }
        require(hasCoverageText(connectionPanel), "DSH unsupported description and accessibility help")
        try snapshot(connectionPanel, named: "connections-unsupported.png", support: support)
        require(!RadarApplication.disconnectedWithoutSources([connections[0]]),
                "no-source feed can arrive before the last DSH diagnostics are updated")
        for reason in ["OFFLINE", "TIMEOUT", "UNSUPPORTED"] {
            let row: [String: Any] = ["src":"dsh", "state":reason == "UNSUPPORTED" ? "unsupported" : "detected",
                                      "reason":reason, "authorized":true]
            let state = RadarApplication.hudSourceState(row, state: row["state"] as! String)
            require(state == "unsupported" && !RadarApplication.disconnectedWithoutSources([row]),
                    "optional DSH \(reason) is a coverage gap, not a global outage")
            connectionPanel.render(rows: [row], online: true, busy: false)
            require(hasCoverageText(connectionPanel), "connection panel describes DSH \(reason) as unavailable")
            view.setSourceStates(["dsh":state])
            view.setIdle()
            let text = capsule.accessibilityLabel() ?? ""
            require(text.contains("未含 DSH") && !text.contains("已断开") && !text.contains("正在运行 0"),
                    "DSH-only gap displays partial coverage without suggesting zero or an outage")
        }
        let codexOffline: [String: Any] = ["src":"codex", "state":"detected", "reason":"OFFLINE", "authorized":true]
        require(RadarApplication.disconnectedWithoutSources([unsupported[0], codexOffline]) &&
                RadarApplication.hudSourceState(codexOffline, state: "detected") == "interrupted",
                "loss of a previously authorized non-DSH source still reports an outage")
        view.setDisconnected()
        require(capsule.accessibilityLabel()?.contains("已断开") == true, "a worker failure still reports a global outage")
        view.setSourceStates([:])
        func choose(_ label: String) {
            let index = menu.indexOfItem(withTitle: label)
            require(index >= 0, "missing HUD menu item: \(label)")
            menu.performActionForItem(at: index)
        }
        var refreshes = 0
        view.onRefresh = { refreshes += 1 }
        require(tray?.hasShadow == true && tray?.level == .screenSaver && menu.item(withTitle: "退出") != nil, "legacy shadow, top level and exit")
        choose("刷新")
        choose("置顶开/关")
        require(refreshes == 1 && tray?.level == .normal, "refresh action and ordinary window level")
        choose("置顶开/关")
        require(tray?.level == .screenSaver, "topmost restored")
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
        let running = await wait { capsule.accessibilityLabel()?.contains("正在运行 1") == true }
        require(running, "packaged worker push updates the digital capsule")
        reduceMotion = false
        try fire("Stop")
        let done = await wait { capsule.accessibilityLabel()?.contains("正在运行 0") == true &&
            capsule.accessibilityLabel()?.contains("新完成") == true && noticeCount == 1 }
        require(done && invalidFrames == 0, "digital capsule and one reminder (\(capsule.accessibilityLabel() ?? "nil"), notifications=\(noticeCount), invalid=\(invalidFrames))")
        func cards() -> [NSWindow] {
            app.windows.filter { $0.isVisible && $0.accessibilityLabel()?.hasPrefix("Agent Radar · ") == true && $0.level == .statusBar }
                .sorted { $0.frame.maxY > $1.frame.maxY }
        }
        guard let firstCard = cards().first else { require(false, "missing native completion window"); return }
        require(firstCard.frame.size == NSSize(width: 320, height: 88) && firstCard.frame.maxX == primary.visibleFrame.maxX - 18 && firstCard.frame.maxY == primary.visibleFrame.maxY - 12 && !firstCard.isKeyWindow && !firstCard.ignoresMouseEvents, "native upper-right interactive completion")
        let visiblePulse = await wait { view.isPulsing && firstCard.isVisible && firstCard.alphaValue >= 0.99 }
        require(visiblePulse, "same hook delivers both a native window and a visible compact pulse (alpha=\(firstCard.alphaValue), visible=\(firstCard.isVisible), pulsing=\(view.isPulsing))")
        try await Task.sleep(for: .milliseconds(340))
        try snapshot(capsule, named: "completion-pulse.png", support: support)
        view.expireBanners(at: Date().addingTimeInterval(8))
        require(cards().count == 1, "completion survives the old six-second cutoff")
        choose("完成未看全部置为已读")
        require(cards().isEmpty && !view.isPulsing, "mark-read removes completion card and pulse")
        require(capsule.accessibilityLabel()?.contains("新完成") == false && capsule.accessibilityLabel()?.contains("1 已完成") == true && noticeCount == 1,
                "explicit seen clears the badge, not the row, and never replays a notice")
        _ = await request("revoke", ["src": "claude-code"])
        worker.stop()
        let stopped = await wait { !worker.isRunning }
        require(stopped, "native worker shutdown")
        require(!FileManager.default.fileExists(atPath: support.appendingPathComponent("claude-code.v1.sock").path), "private socket removed")
        let trace = resources.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("selection.json")
        if FileManager.default.fileExists(atPath: trace.path) {
            let frames = try JSONSerialization.jsonObject(with: Data(contentsOf: trace)) as! [String: Any]
            let notices = frames["events"] as! [[String: Any]]
            view.receiveFeed(try JSONSerialization.data(withJSONObject: frames["before"]!))
            view.receiveNotifications(try JSONSerialization.data(withJSONObject: notices))
            let visible = cards()
            require(visible.count == 3 && notices.count == 4, "worker trace: three visible, fourth queued")
            view.receiveFeed(try JSONSerialization.data(withJSONObject: frames["afterQueue"]!))
            require(cards() == visible, "worker trace: removing queued fourth retains first three")
            view.receiveFeed(try JSONSerialization.data(withJSONObject: frames["afterVisible"]!))
            require(cards() == Array(visible.dropFirst()) && capsule.accessibilityLabel()?.contains("2 已完成") == true, "worker trace: remove visible A only, B and C remain, no promotion of viewed fourth")
            view.setIdle()
            print("PASS Worker trace: only the matching same-title queued and visible results removed")
        }
        view.setOpenableSources(["dsh"])
        let queueFeed = Data(#"{"ok":true,"counts":{"running":0,"doneUnread":3},"items":[{"kind":"session","id":"dsh:one","src":"dsh","ref":"one","title":"校对发布清单","status":"done","updatedAt":20,"finishedAt":20,"actions":[]},{"kind":"session","id":"dsh:two","src":"dsh","ref":"two","title":"复核本周任务进度","status":"done","updatedAt":30,"finishedAt":30,"actions":[]},{"kind":"session","id":"dsh:question","src":"dsh","ref":"question","title":"需要选择目录","status":"needs-answer","updatedAt":40,"actions":[]},{"kind":"session","id":"dsh:four","src":"dsh","ref":"four","title":"检查多会话运行状态与提醒","status":"done","updatedAt":50,"finishedAt":50,"actions":[]}] }"#.utf8)
        view.receiveFeed(queueFeed)
        choose("隐藏 5 分钟")
        require(tray?.isVisible == false, "snooze hides the tray")
        let sample = Data(#"[{"id":"test-1","src":"dsh","title":"校对发布清单","body":"Session completed","completion":{"src":"dsh","id":"dsh:one","finishedAt":20}},{"id":"test-2","src":"dsh","title":"复核本周任务进度","body":"Session completed","completion":{"src":"dsh","id":"dsh:two","finishedAt":30}},{"id":"test-3","src":"dsh","title":"需要选择目录","body":"Waiting for input","target":{"id":"dsh:question","status":"needs-answer","updatedAt":40}},{"id":"test-4","src":"dsh","title":"检查多会话运行状态与提醒","body":"Session completed","completion":{"src":"dsh","id":"dsh:four","finishedAt":50}}]"#.utf8)
        view.receiveNotifications(sample); view.receiveNotifications(sample)
        func milestone(_ step: String, line: Int = #line) throws {
            let file = support.deletingLastPathComponent().appendingPathComponent("last-step.txt")
            try "\(line): \(step)\n".write(to: file, atomically: true, encoding: .utf8)
        }
        try milestone("banner queue and result differentiation")
        let stack = cards()
        require(stack.count == 3 && stack[0].frame.minY - stack[1].frame.minY == 96 && stack[1].frame.minY - stack[2].frame.minY == 96, "three visible, fourth queued")
        let opaque = await wait { stack.allSatisfy { $0.isVisible && $0.alphaValue >= 0.99 && $0.contentView?.isHiddenOrHasHiddenAncestor == false } }
        require(opaque, "three queued windows visibly rendered, alpha=\(stack.map(\.alphaValue))")
        FileHandle.standardError.write(Data("PASS visible cards, alpha=\(stack.map(\.alphaValue))\n".utf8))
        func cardContains(_ w: NSWindow, _ text: String) -> Bool { w.contentView?.accessibilityLabel()?.contains(text) == true }
        require(cardContains(stack[0], "需要选择目录") && cardContains(stack[1], "校对发布清单") && cardContains(stack[2], "复核本周任务进度"), "waiting first then FIFO; first completion is retained")
        try snapshot(stack[1].contentView!, named: "completion.png", support: support)
        _ = stack[2].contentView?.accessibilityPerformPress()
        require(sourceRequests == ["dsh"], "banner click requests a single app open")
        replyToOpen?(["ok": true, "result": ["status": "opened-app", "src": "dsh"]])
        sourceRequests.removeAll(); replyToOpen = nil
        require(cards() == stack, "click does not clear a completion without a receipt")
        var afterRead = try JSONSerialization.jsonObject(with: queueFeed) as! [String: Any]
        afterRead["items"] = (afterRead["items"] as! [[String: Any]]).filter { $0["id"] as? String != "dsh:two" }
        afterRead["counts"] = ["running": 0, "doneUnread": 2]
        view.receiveFeed(try JSONSerialization.data(withJSONObject: afterRead))
        require(cards().count == 3 && cards().first === stack[0] && cards()[1] === stack[1] && cardContains(cards()[2], "检查多会话运行状态与提醒"), "confirmed read promotes fourth; queue stays bounded and deduped")
        let promoted = cards()[2]
        let promotedVisible = await wait { promoted.isVisible && promoted.alphaValue >= 0.99 }
        require(promotedVisible && !stack[2].isVisible, "read removes original card and replacement becomes fully visible")
        let nowCards = Date()
        view.expireBanners(at: nowCards.addingTimeInterval(31))
        require(cards().count == 1 && cards()[0] === stack[0], "question stays after completion expires")
        view.expireBanners(at: nowCards.addingTimeInterval(61))
        require(cards().isEmpty, "question expires at sixty seconds")
        var burst: [[String: Any]] = []
        var successive: [[String: Any]] = []
        var activeRows: [[String: Any]] = []
        for i in 0..<5 {
            let number = String(i)
            let status: String = i == 4 ? "failed" : "done"
            let caption: String = i == 4 ? "同步项目清单" : "完成任务 " + number
            let first: [String: Any] = ["id": "codex:" + number, "status": status, "updatedAt": 70]
            let second: [String: Any] = ["id": "dsh:" + number, "status": status, "updatedAt": 80]
            let codexNotice: [String: Any] = ["id": "burst-" + number, "src": "codex", "title": caption, "body": "fixture", "target": first]
            let title = "分批任务 " + number
            let dshNotice: [String: Any] = ["id": "later-" + number, "src": "dsh", "title": title, "body": "fixture", "target": second]
            var row = second
            row["kind"] = "session"
            row["src"] = "dsh"
            row["ref"] = number
            row["title"] = title
            row["finishedAt"] = 80
            row["actions"] = [String]()
            burst.append(codexNotice)
            successive.append(dshNotice)
            activeRows.append(row)
            var cliRow = first
            cliRow["kind"] = "session"
            cliRow["src"] = "codex"
            cliRow["ref"] = number
            cliRow["title"] = caption
            cliRow["finishedAt"] = 70
            cliRow["actions"] = [String]()
            activeRows.append(cliRow)
        }
        let batch = try JSONSerialization.data(withJSONObject: burst)
        view.receiveFeed(try JSONSerialization.data(withJSONObject: ["ok":true,"counts":["running":0,"failed":1],"items":activeRows] as [String:Any]))
        view.receiveNotifications(batch); view.receiveNotifications(batch)
        require(cards().count == 3 && cardContains(cards()[0], "执行失败") && cardContains(cards()[0], "同步项目清单"), "failure is prominent and first")
        try snapshot(cards()[0].contentView!, named: "failure.png", support: support)
        let startCards = Date()
        view.expireBanners(at: startCards.addingTimeInterval(31))
        require(cards().count == 3 && cardContains(cards()[0], "执行失败") && cardContains(cards()[1], "完成任务 2") && cardContains(cards()[2], "完成任务 3"), "newly visible cards get their own time")
        view.expireBanners(at: startCards.addingTimeInterval(60.5))
        require(cards().count == 2 && cards().allSatisfy { !cardContains($0,"执行失败") }, "failure stays sixty seconds; promoted completions remain")
        view.expireBanners(at: startCards.addingTimeInterval(62))
        require(cards().isEmpty, "all five delivered once")
        view.receiveFeed(try JSONSerialization.data(withJSONObject: ["ok":true,"counts":["running":0,"failed":1],"items":activeRows] as [String:Any]))
        view.receiveNotifications(try JSONSerialization.data(withJSONObject: Array(successive.prefix(3))))
        let originalThree = cards()
        view.receiveNotifications(try JSONSerialization.data(withJSONObject: Array(successive.suffix(2))))
        require(originalThree.count == 3 && cards() == originalThree, "multiple batches keep the original three")
        let handoff = Date().addingTimeInterval(31)
        view.expireBanners(at: handoff)
        require(cards().count == 2 && cardContains(cards()[0], "执行失败") && cardContains(cards()[1], "分批任务 3"), "queued failures come first when space opens")
        view.setDisconnected()
        require(cards().isEmpty, "disconnect removes promoted cards")
        view.receiveFeed(try JSONSerialization.data(withJSONObject: ["ok":true,"counts":["running":0,"failed":1],"items":activeRows] as [String:Any]))
        let teardown = successive.enumerated().map { i, row in var copy = row; copy["id"] = "teardown-" + String(i); return copy }
        view.receiveNotifications(try JSONSerialization.data(withJSONObject: teardown))
        require(cards().count == 3, "disconnect test has visible and queued cards")
        view.setIdle()
        view.expireBanners(at: Date().addingTimeInterval(90))
        require(cards().isEmpty, "disconnect removes waiting and visible notifications together")
        for index in 0...1 {
            view.receiveFeed(Data(#"{"ok":true,"counts":{"running":0,"doneUnread":1},"items":[{"kind":"session","id":"dsh:closed","src":"dsh","ref":"closed","title":"即将断开","status":"done","updatedAt":42,"finishedAt":42,"actions":[]}]}"#.utf8))
            view.receiveNotifications(Data(#"[{"id":"disconnect-\#(index)","src":"dsh","title":"即将断开","body":"Session completed","target":{"id":"dsh:closed","status":"done","updatedAt":42}}]"#.utf8))
            require(cards().count == 1, "active DSH completion before disconnect")
            if index == 0 { view.setDisconnected() } else { view.setIdle() }
            require(cards().isEmpty, "no targeted banner after loss of last source or revocation")
        }
        view.receiveFeed(Data(#"{"ok":true,"counts":{"running":1},"items":[{"kind":"session","id":"dsh:fixture","src":"dsh","ref":"not-sent","title":"Fixture row","status":"running","actions":[]}]}"#.utf8))
        let traceStart = ProcessInfo.processInfo.systemUptime
        var intermediateWidths = Set<CGFloat>()
        let traceMorph: @MainActor (String) -> Void = { event in
            guard let window = tray else { return }
            let width = window.frame.width
            if event == "resize", width > 56, width < 320, view.animatingShape {
                intermediateWidths.insert(width)
            }
            let elapsed = Int((ProcessInfo.processInfo.systemUptime - traceStart) * 1000)
            let line = "\(elapsed)ms \(event) main=\(Thread.isMainThread) id=\(window.windowNumber) frame=\(window.frame) visible=\(window.isVisible) expanded=\(view.sessionsExpanded) animating=\(view.animatingShape)\n"
            FileHandle.standardError.write(Data(line.utf8))
        }
        let observer = NotificationCenter.default.addObserver(forName: NSWindow.didResizeNotification, object: tray, queue: .main) { _ in
            MainActor.assumeIsolated { traceMorph("resize") }
        }
        let heartbeat = Timer(timeInterval: 0.5, repeats: true) { _ in
            MainActor.assumeIsolated { traceMorph("timer") }
        }
        RunLoop.main.add(heartbeat, forMode: .common)
        traceMorph("request")
        view.showSessions()
        traceMorph("returned")
        try milestone("wait for expanded list")
        guard let detail = tray, let surface = detail.contentView, let list = table(surface) else {
            require(false, "restored panel missing tray, content or task table"); return
        }
        let ready = await wait { view.sessionsExpanded && !view.animatingShape && detail.frame.width == 320 }
        traceMorph(ready ? "completed" : "timeout")
        heartbeat.invalidate()
        require(intermediateWidths.count >= 2, "normal motion must expose multiple intermediate widths before settling")
        require(list.numberOfRows == 1 && !list.isHiddenOrHasHiddenAncestor, "restored task list is visible and populated")
        surface.layoutSubtreeIfNeeded()
        // The isolated runner cannot acquire a real keyboard seat; exercise the shared row action.
        require(ready && detail.isVisible && detail.canBecomeKey && detail.makeFirstResponder(list), "status menu restores the same snoozed window and focus target (ready=\(ready), visible=\(detail.isVisible), keyable=\(detail.canBecomeKey), frame=\(detail.frame), expanded=\(view.sessionsExpanded), animating=\(view.animatingShape), tableHidden=\(list.isHiddenOrHasHiddenAncestor))")
        require(surface.subviews.contains { $0.menu === menu && !$0.isHidden } && list.menu != nil && list.menu !== menu,
                "expanded backdrop exposes HUD menu, table keeps session actions")
        list.selectRowIndexes(IndexSet(integer: 0), byExtendingSelection: false)
        require(!buttons(surface).contains(where: { $0.title.contains("提醒记录") }), "history entry removed")
        func clickTask(_ index: Int, clicks: Int = 1, modifiers: NSEvent.ModifierFlags = [], between: () throws -> Void = {}) rethrows {
            let rect = list.rect(ofRow: index)
            let click = list.convert(NSPoint(x: rect.midX, y: rect.midY), to: nil)
            let hit = surface.hitTest(surface.convert(click, from: nil))
            require(hit === list, "the native row, not a title or the background, owns the click")
            func event(_ kind: NSEvent.EventType) -> NSEvent {
                NSEvent.mouseEvent(with: kind, location: click, modifierFlags: modifiers, timestamp: ProcessInfo.processInfo.systemUptime,
                    windowNumber: detail.windowNumber, context: nil, eventNumber: 1, clickCount: clicks, pressure: 1)!
            }
            hit?.mouseDown(with: event(.leftMouseDown))
            try between()
            hit?.mouseUp(with: event(.leftMouseUp))
        }
        try milestone("option-click inspects; plain click opens directly")
        try clickTask(0, modifiers: .option)
        require(sourceRequests.isEmpty && list.isHiddenOrHasHiddenAncestor, "Option-click inspects without opening a source")
        buttons(surface).first { $0.title == "‹ 返回列表" }?.performClick(nil)
        surface.layoutSubtreeIfNeeded()
        try clickTask(0)
        require(sourceRequests == ["dsh"] && !list.isHiddenOrHasHiddenAncestor, "first click opens source without intermediate detail")
        try clickTask(0, clicks: 2)
        require(sourceRequests == ["dsh"] && view.sessionsExpanded && !label(surface, containing: "正在请求"), "double-click sends one request")
        let windowsBefore = Set(app.windows.filter(\.isVisible).map(\.windowNumber))
        try milestone("app-only reply")
        intermediateWidths.removeAll()
        replyToOpen?(["ok": true, "result": ["status": "opened-app", "src": "dsh"]])
        try milestone("reply returned; waiting for compact frame")
        let appOpened = await wait { !view.sessionsExpanded && !capsule.isHiddenOrHasHiddenAncestor && detail.frame.width == 56 }
        traceMorph("collapsed after open")
        require(intermediateWidths.count >= 2, "normal collapse must have intermediate frames")
        intermediateWidths.removeAll()
        try milestone("compact frame wait returned")
        require(appOpened && Set(app.windows.filter(\.isVisible).map(\.windowNumber)) == windowsBefore,
                "app-only receipt collapses the same window without creating a success box")

        func panelFeed(_ states: [(String, String, Double?)]) throws -> Data {
            let rows: [[String: Any]] = states.map { title, state, finish in
                var row: [String: Any] = ["kind": "session", "id": "dsh:\(title)", "src": "dsh", "ref": title,
                                           "title": title, "status": state, "actions": []]
                if let finish { row["finishedAt"] = finish }
                return row
            }
            let tally = Dictionary(grouping: states, by: { $0.1 }).mapValues { $0.count }
            let counts: [String: Int] = ["running": tally["running", default: 0], "questions": tally["needs-answer", default: 0],
                "approvals": tally["needs-approval", default: 0], "failed": tally["failed", default: 0], "doneUnread": tally["done", default: 0]]
            let payload: [String: Any] = ["ok": true, "counts": counts, "items": rows]
            return try JSONSerialization.data(withJSONObject: payload)
        }
        let now = Date().timeIntervalSince1970 * 1000
        let active: [(String, String, Double?)] = [("DSH 统一 Agent 调度平台设计", "running", nil), ("学习助手双端体验与模型调度优化", "running", nil)]
        try milestone("verify source states")
        let baseline = try panelFeed(active)
        view.setIdle()
        require(capsule.accessibilityLabel()?.contains("正在运行 0") == false, "not connected cannot show confirmed zero")
        view.setSourceStates(["dsh":"unsupported", "dumate":"connected"])
        view.receiveFeed(try panelFeed([]))
        require(capsule.accessibilityLabel()?.contains("运行数待确认") == true && capsule.accessibilityLabel()?.contains("未含 DSH") == true, "unsupported DSH cannot report global zero")
        try snapshot(capsule, named: "dsh-unavailable.png", support: support)
        let partial = Data(String(decoding: baseline, as: UTF8.self).replacingOccurrences(of: "dsh", with: "dumate").utf8)
        view.receiveFeed(partial)
        require(capsule.accessibilityLabel()?.contains("正在运行 2") == true && capsule.accessibilityLabel()?.contains("未含 DSH") == true, "unsupported DSH preserves other verified roots")
        try snapshot(capsule, named: "dsh-partial.png", support: support)
        view.setSourceStates(["dsh":"interrupted", "dumate":"connected"])
        view.receiveFeed(try panelFeed([]))
        require(capsule.accessibilityLabel()?.contains("运行数待确认") == true, "other online sources cannot turn a loss of activity evidence into zero")
        view.receiveFeed(baseline)
        require(capsule.accessibilityLabel()?.contains("正在运行 2") == true, "known tasks remain visible during partial reconnect")
        view.setSourceStates(["workbuddy":"connected"])
        view.setSourceCoverageReasons(["workbuddy":"WORKBUDDY_CAPACITY"])
        view.receiveFeed(try panelFeed([]))
        require(capsule.accessibilityLabel()?.contains("运行数待确认") == true &&
                capsule.accessibilityLabel()?.contains("部分覆盖 · WorkBuddy") == true &&
                capsule.accessibilityLabel()?.contains("正在运行 0") == false,
                "zero-row WorkBuddy capacity snapshots are not reported as idle")
        let workbuddyPartial = Data(String(decoding: baseline, as: UTF8.self).replacingOccurrences(of: "dsh", with: "workbuddy").utf8)
        view.receiveFeed(workbuddyPartial)
        require(capsule.accessibilityLabel()?.contains("正在运行 2") == true &&
                capsule.accessibilityLabel()?.contains("部分覆盖 · WorkBuddy") == true,
                "positive WorkBuddy counts remain numeric and visibly partial")
        view.setSourceCoverageReasons([:])
        require(capsule.accessibilityLabel()?.contains("正在运行 2") == true &&
                capsule.accessibilityLabel()?.contains("部分覆盖") == false,
                "same rows become complete when only source coverage changes")
        view.setSourceCoverageReasons(["workbuddy":"WORKBUDDY_CAPACITY"])
        require(capsule.accessibilityLabel()?.contains("部分覆盖 · WorkBuddy") == true,
                "same rows become partial again without a synthetic row")
        view.setSourceStates(["dsh":"connected", "dumate":"connected"])
        view.setSourceCoverageReasons([:])
        view.receiveFeed(try panelFeed([]))
        require(capsule.accessibilityLabel()?.contains("正在运行 0") == true, "verified empty snapshot is not artificially held")
        try snapshot(capsule, named: "verified-idle.png", support: support)
        print("PASS coverage: no source, DSH unsupported empty/partial, interrupted, connected idle")
        view.receiveFeed(baseline)
        view.setSourceStates(["dsh": "connected", "codex": "detected", "claude-code": "connected", "claude-desktop": "not-installed"])
        let anchor = detail.convertToScreen(capsule.convert(capsule.bounds, to: nil))
        let expectedX = savedAnchor ? primary.visibleFrame.minX + 64 : primary.visibleFrame.maxX - 80
        let expectedY = savedAnchor ? primary.visibleFrame.maxY - 104 : primary.visibleFrame.minY + 24
        require(anchor.minX == expectedX && anchor.minY == expectedY, "saved top-left or fresh legacy bottom-right anchor")
        let windowNumber = detail.windowNumber
        try snapshot(capsule, named: "legacy-standalone-capsule.png", support: support)
        let pointer = NSPoint(x: anchor.midX, y: anchor.midY)
        fixturePointer = pointer
        // Deliver window-local events to the production AppKit responders. Never post global input.
        func mouse(_ target: NSView, _ type: NSEvent.EventType, clicks: Int = 1) {
            guard let event = NSEvent.mouseEvent(with: type, location: detail.convertPoint(fromScreen: fixturePointer),
                modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: windowNumber,
                context: nil, eventNumber: 1, clickCount: clicks, pressure: 1) else { exit(2) }
            if type == .leftMouseDown { target.mouseDown(with: event) }
            else if type == .leftMouseDragged { target.mouseDragged(with: event) }
            else { target.mouseUp(with: event) }
        }
        mouse(capsule, .leftMouseDown)
        fixturePointer.x += 3
        mouse(capsule, .leftMouseDragged)
        mouse(capsule, .leftMouseUp)
        require(!view.sessionsExpanded && !detail.canBecomeKey && detail.frame == anchor && sourceRequests == ["dsh"],
                "sub-threshold mouse click must not activate Radar or open a source")
        let directionX: CGFloat = savedAnchor ? 1 : -1
        fixturePointer = pointer
        mouse(capsule, .leftMouseDown)
        fixturePointer.x += directionX * 4
        mouse(capsule, .leftMouseDragged)
        require(detail.frame.minX == anchor.minX + directionX * 4, "drag starts at 4pt")
        view.receiveFeed(baseline)
        require(detail.frame.minX == anchor.minX + directionX * 4, "feed must not fight an in-progress drag")
        mouse(capsule, .leftMouseUp)
        require((prefs.array(forKey: "StandaloneRadar.circleOrigin.v1") as? [Double])?.first == Double(detail.frame.minX), "drag commits round anchor")
        mouse(capsule, .leftMouseDown)
        fixturePointer = pointer
        mouse(capsule, .leftMouseDragged)
        mouse(capsule, .leftMouseUp)
        require(detail.frame == anchor && !view.sessionsExpanded, "return drag is not a click")
        try await Task.sleep(for: .seconds(NSEvent.doubleClickInterval + 0.05))
        view.setOpenableSources([])
        mouse(capsule, .leftMouseDown, clicks: 2)
        require(sourceRequests == ["dsh"], "unavailable DSH cannot be opened by double click")
        view.setOpenableSources(["dsh"])
        mouse(capsule, .leftMouseDown, clicks: 2)
        mouse(capsule, .leftMouseDown, clicks: 2)
        require(sourceRequests == ["dsh", "dsh"] && !view.sessionsExpanded, "one verified DSH app-only request per pending double-click")
        replyToOpen?(["ok": true, "result": ["status": "opened-app", "src": "dsh"]])
        let requestsAfterDoubleClick = sourceRequests
        let activeBefore = NSWorkspace.shared.frontmostApplication?.processIdentifier
        capsule.updateTrackingAreas()
        require(capsule.trackingAreas.contains { $0.options.contains(.activeAlways) && $0.options.contains(.mouseEnteredAndExited) },
                "capsule has an active background hover tracking area")
        view.previewFromPointer(pointer)
        require(view.sessionsExpanded && capsule.isHiddenOrHasHiddenAncestor, "enter swaps the circle out immediately")
        let expanded = await wait { !view.animatingShape && detail.frame.width == 320 && !label(surface, containing: "数据源") }
        traceMorph("reopened after hover")
        require(intermediateWidths.count >= 2, "normal hover re-entry must have intermediate frames")
        NotificationCenter.default.removeObserver(observer)
        require(expanded && detail.isVisible && !detail.isKeyWindow && !detail.styleMask.contains(.titled) && !detail.isOpaque,
                "hover morphs the dark borderless window without key focus")
        require(NSWorkspace.shared.frontmostApplication?.processIdentifier == activeBefore, "hover does not activate Radar")
        require(detail.frame.intersects(anchor) && detail.windowNumber == windowNumber && capsule.isHiddenOrHasHiddenAncestor,
                "the one original window now hosts the panel; there is no second circle")
        require(!label(surface, containing: "数据源") && !buttons(surface).contains { $0.title == "+2" } && list.numberOfRows == 2, "no source strip or toggle")
        surface.layoutSubtreeIfNeeded()
        require(detail.frame.height == 142, "no reserved source space")
        try snapshot(surface, named: "legacy-standalone-panel.png", support: support)
        let inside = NSPoint(x: detail.frame.midX, y: detail.frame.midY)
        let outside = NSPoint(x: detail.frame.minX - 30, y: detail.frame.minY - 30)
        guard let backdrop = surface.subviews.first(where: { $0.menu === menu && !$0.isHidden }) else { exit(2) }
        let blank = NSPoint(x: 6, y: detail.frame.height / 2)
        require(surface.hitTest(blank) === backdrop, "background receives drag without consuming table hits")
        require(surface.hitTest(list.convert(NSPoint(x: 24, y: 16), to: surface)) !== backdrop,
                "background never intercepts a row")
        let originalPanel = detail.frame
        mouse(backdrop, .leftMouseDown)
        fixturePointer.x += directionX * 18
        mouse(backdrop, .leftMouseDragged)
        mouse(backdrop, .leftMouseUp)
        require(detail.frame.minX == originalPanel.minX + directionX * 18, "expanded drag moves panel and anchor together: \(originalPanel) -> \(detail.frame), anchor \(String(describing: prefs.array(forKey: "StandaloneRadar.circleOrigin.v1")))")
        mouse(backdrop, .leftMouseDown)
        fixturePointer = pointer
        mouse(backdrop, .leftMouseDragged)
        mouse(backdrop, .leftMouseUp)
        require(detail.frame == originalPanel, "expanded return drag preserves position")
        let clickTime = ProcessInfo.processInfo.systemUptime
        view.updatePointer(inside, at: clickTime)
        view.updatePointer(outside, at: clickTime + 0.79)
        require(view.sessionsExpanded, "interaction grace protects a displaced pointer for 800ms")
        let time = ProcessInfo.processInfo.systemUptime + 2
        view.updatePointer(outside, at: time)
        view.updatePointer(inside, at: time + 0.3)
        require(view.sessionsExpanded && capsule.isHiddenOrHasHiddenAncestor, "entering panel cancels hover collapse")
        view.menuWillOpen(menu)
        view.updatePointer(outside, at: time + 0.4)
        view.updatePointer(outside, at: time + 0.9)
        require(view.sessionsExpanded, "context menu remains reachable outside the HUD frame")
        view.menuDidClose(menu)
        view.updatePointer(outside, at: time + 1)
        view.updatePointer(outside, at: time + 1.3)
        require(view.sessionsExpanded, "under 400 ms outside must not collapse the summary")
        fixturePointer = outside
        view.updatePointer(outside, at: time + 1.45)
        let collapsed = await wait { !view.sessionsExpanded && !capsule.isHiddenOrHasHiddenAncestor && detail.frame == anchor }
        require(collapsed && detail.windowNumber == windowNumber, "leaving restores the circle at its exact original anchor")

        let waiting: [(String, String, Double?)] = [("需要授权", "needs-approval", nil), ("等待用户回答", "needs-answer", nil)]
        let doneRow: (String, String, Double?) = ("已完成的任务", "done", now - 30_000)
        let failedRow: (String, String, Double?) = ("失败的任务", "failed", now - 30_000)
        let region = primary.visibleFrame.insetBy(dx: 12, dy: 12)
        let longQuestion = "用原始会话标题辨别待答任务" + String(repeating: "及后续背景", count: 30) + "。不应出现在首句"
        let question = try panelFeed(active + waiting + [failedRow, (longQuestion, "needs-answer", nil)])
        func compact(_ text: String, file: String, equalWidth: CGFloat? = nil) throws -> NSRect {
            let rect = detail.convertToScreen(capsule.convert(capsule.bounds, to: nil))
            require(rect.height == 44 && (178...234).contains(rect.width) && (equalWidth == nil || rect.width == equalWidth) &&
                    rect.midY == anchor.midY && region.contains(rect) && !view.sessionsExpanded && detail.windowNumber == windowNumber,
                    "44pt pill with measured width, bounded geometry and fixed circle center")
            require(capsule.accessibilityLabel()?.contains(text) == true && capsule.accessibilityLabel()?.contains("正在运行 2") == true,
                    "winning status title and unchanged running roots: \(text)")
            require(capsule.subviews.allSatisfy { $0.layer?.animation(forKey: "radar.breath") == nil }, "pill is not animated")
            try snapshot(capsule, named: file, support: support)
            return rect
        }
        view.receiveFeed(question)
        let firstPill = try compact("等回答(2)：等待用户回答", file: "legacy-standalone-question.png")
        require(capsule.menu === menu, "wide capsule preserves the same menu")
        require(savedAnchor ? firstPill.minX == anchor.minX : firstPill.maxX == anchor.maxX,
                "left half grows right; right half grows left from the circle")
        let longest = try panelFeed(active + [(longQuestion, "needs-answer", nil), waiting[0], failedRow])
        view.receiveFeed(longest)
        let wide = try compact("等回答：用原始会话标题", file: "legacy-standalone-long-question.png", equalWidth: 234)
        require(capsule.accessibilityLabel()?.contains("不应出现在首句") == false, "title uses real first sentence only")
        // Pure constrained display checks wide capsule clamping at a screen edge.
        let narrow = NSRect(x: -240, y: 20, width: 240, height: 160)
        let clamped = StandaloneRadarCompactLayout(origin: NSPoint(x: -135, y: 40), region: narrow, pillWidth: 180)
        require(narrow.contains(clamped.frame) && clamped.frame.size == NSSize(width: 180, height: 44) &&
                clamped.frame.midY == 68 && clamped.circleOrigin.x == -135, "wide pill stays within screen and retains its anchor")

        view.previewFromPointer(NSPoint(x: wide.minX + 1, y: wide.maxY - 1))
        require(!view.sessionsExpanded, "transparent pill corner is not a hover target")
        fixturePointer = NSPoint(x: savedAnchor ? wide.maxX - 8 : wide.minX + 8, y: wide.midY)
        view.previewFromPointer(fixturePointer)
        require(view.sessionsExpanded && capsule.isHiddenOrHasHiddenAncestor, "wide endcap opens the same non-key preview")
        let wideExpanded = await wait { !view.animatingShape && detail.frame.width == 320 && !detail.isKeyWindow }
        require(wideExpanded && detail.frame.intersects(anchor) && detail.windowNumber == windowNumber, "panel is placed by the circle rather than the pill midpoint")
        view.receiveFeed(try panelFeed(active + [waiting[0], failedRow]))
        fixturePointer = outside
        view.updatePointer(outside, at: time + 4)
        view.updatePointer(outside, at: time + 4.5)
        let approval = await wait { !view.sessionsExpanded && !capsule.isHiddenOrHasHiddenAncestor && detail.frame.height == 44 }
        require(approval, "pending state change in preview collapses to the newest pill")
        _ = try compact("要批准：需要授权", file: "legacy-standalone-approval.png")
        view.receiveFeed(try panelFeed(active + [failedRow]))
        _ = try compact("失败：失败的任务", file: "legacy-standalone-failed.png")
        view.receiveFeed(try panelFeed(active + [("Agent session", "needs-answer", nil), ("无标题", "needs-answer", nil), waiting[0]]))
        require(capsule.accessibilityLabel()?.contains("等回答") == true && capsule.accessibilityLabel()?.contains("Agent session") == false &&
                 capsule.accessibilityLabel()?.contains("无标题") == false && capsule.accessibilityLabel()?.contains("需要授权") == false,
                 "missing trusted title never substitutes a different status or placeholder")

        reduceMotion = false
        view.receiveFeed(baseline)
        require(detail.frame == anchor && detail.alphaValue == 1, "normal circle restores the exact anchor and full active opacity")
        guard let dot = capsule.subviews.first(where: { $0.frame.size == NSSize(width: 8, height: 8) }), let layer = dot.layer else { exit(2) }
        let dotOnScreen = detail.convertToScreen(dot.convert(dot.bounds, to: nil))
        require(dotOnScreen.midX == anchor.midX && dotOnScreen.maxY == anchor.maxY - 6, "legacy centered dot below the top inset")
        let breath = layer.animation(forKey: "radar.breath") as? CABasicAnimation
        require(breath?.duration == 0.7 && breath?.autoreverses == true && breath?.toValue as? Double == 0.45,
                "legacy 1.4s compositor-only breath on the 8pt dot")
        let phase = breath?.beginTime
        require((phase ?? 0) > 0, "position in compositor time is observable")
        view.receiveFeed(try panelFeed(active + [("已看任务", "done", now)]))
        require((layer.animation(forKey: "radar.breath") as? CABasicAnimation)?.beginTime == phase && detail.frame == anchor,
                "routine feed changes preserve the circle and breath")
        reduceMotion = true
        NSWorkspace.shared.notificationCenter.post(name: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification, object: NSWorkspace.shared)
        require(layer.animation(forKey: "radar.breath") == nil && layer.opacity == 1, "live Reduce Motion change stops the animation without hiding the dot")
        view.receiveFeed(try panelFeed([]))
        require(detail.frame == anchor && detail.alphaValue == 0.72, "idle circle dims to legacy 72 percent opacity")
        try snapshot(capsule, named: "legacy-standalone-idle.png", support: support)
        fixturePointer = pointer
        view.previewFromPointer(pointer)
        require(view.sessionsExpanded && detail.frame.width == 320 && detail.alphaValue == 1, "reduced motion opens a full-opacity panel immediately")
        view.updatePointer(pointer, at: time + 6.75)
        fixturePointer = outside
        view.updatePointer(outside, at: time + 7)
        require(!view.sessionsExpanded && detail.frame == anchor && detail.alphaValue == 0.72, "first 250ms inside-to-outside observation closes to the dim circle")
        fixturePointer = pointer
        view.previewFromPointer(pointer)
        view.setOpenableSources([])
        view.receiveFeed(try panelFeed([failedRow]))
        list.selectRowIndexes(IndexSet(integer: 0), byExtendingSelection: false)
        view.activateSelectedRow()
        fixturePointer = outside
        view.updatePointer(outside, at: time + 8)
        view.updatePointer(outside, at: time + 9.19)
        require(view.sessionsExpanded, "failure card allows 1.2 seconds outside")
        view.updatePointer(outside, at: time + 9.21)
        require(!view.sessionsExpanded, "failure card closes when grace expires")
        reduceMotion = false
        view.receiveFeed(baseline)
        fixturePointer = pointer
        view.previewFromPointer(pointer)
        let firstOpen = await wait { !view.animatingShape && detail.frame.width == 320 && !label(surface, containing: "数据源") }
        require(firstOpen, "animated preview starts")
        view.updatePointer(pointer, at: time + 10)
        fixturePointer = outside
        view.updatePointer(outside, at: time + 10.25)
        require(!view.sessionsExpanded, "animated exit begins")
        fixturePointer = pointer
        let returned = await wait { view.sessionsExpanded && !view.animatingShape && detail.frame.width == 320 && capsule.isHiddenOrHasHiddenAncestor }
        require(returned && !detail.canBecomeKey, "re-entry during collapse restores hover without keyboard focus")
        fixturePointer = outside
        let settled = await wait { !view.sessionsExpanded && detail.frame == anchor && !capsule.isHiddenOrHasHiddenAncestor }
        require(settled, "real timer also closes preview if no exit callback arrives")
        let safety = Data(#"{"ok":true,"counts":{"running":0,"approvals":1,"doneUnread":1},"items":[{"kind":"approval","id":"workbuddy:w","src":"workbuddy","ref":"w","title":"WorkBuddy 等待批准","status":"needs-approval","updatedAt":52,"actions":[]},{"kind":"session","id":"dsh:final","src":"dsh","ref":"final","title":"核对发布清单","status":"done","updatedAt":53,"finishedAt":53,"actions":[]}]}"#.utf8)
        let finished = Data(#"[{"id":"done-under-hover","src":"dsh","title":"核对发布清单","body":"Session completed","completion":{"src":"dsh","id":"dsh:final","finishedAt":53},"target":{"id":"dsh:final","status":"done","updatedAt":53}}]"#.utf8)
        fixturePointer = pointer
        view.previewFromPointer(pointer)
        let previewReady = await wait { view.sessionsExpanded && !view.animatingShape }
        require(previewReady, "passive preview before a new notification")
        view.receiveFeed(safety)
        view.receiveNotifications(finished)
        require(list.numberOfRows == 2 && cards().count == 1 && !view.isPulsing, "separate pending row, immediate banner and no invisible animation")
        fixturePointer = outside
        let deferredPulse = await wait { !view.sessionsExpanded && view.isPulsing && detail.frame.height == 44 }
        require(deferredPulse && capsule.accessibilityLabel()?.contains("要批准：WorkBuddy") == true && capsule.accessibilityLabel()?.contains("正在运行 0") == true,
                "deferred pulse preserves the WorkBuddy pill without inventing a running task")
        try await Task.sleep(for: .milliseconds(340))
        try snapshot(capsule, named: "workbuddy-with-pulse.png", support: support)
        let finishedPulse = await wait { !view.isPulsing }
        view.receiveNotifications(finished)
        require(finishedPulse && !view.isPulsing && cards().count == 1, "bounded pulse; repeated notice cannot replay")
        choose("完成未看全部置为已读")
        require(cards().isEmpty, "completion acknowledgement leaves the safety request alone")
        reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        view.receiveFeed(baseline)

        view.showSessions()
        let reopened = await wait { view.sessionsExpanded && !view.animatingShape && detail.frame.width == 320 }
        require(reopened, "active list opens after hover collapse")
        func checkSourceBand(_ clear: NSButton) {
            surface.layoutSubtreeIfNeeded()
            guard let band = clear.superview else { exit(2) }
            let controls = band.subviews.filter { !$0.isHidden && ($0 is NSTextField || $0 is NSButton) }
            for (index, control) in controls.enumerated() {
                require(band.bounds.contains(control.frame) && !control.frame.isEmpty, "band contains all visible controls")
                for other in controls.dropFirst(index + 1) {
                    require(!control.frame.intersects(other.frame), "source/clear/stats do not overlap: \(control.frame) \(other.frame)")
                }
            }
            for button in [clear] {
                let center = button.convert(NSPoint(x: button.bounds.midX, y: button.bounds.midY), to: surface)
                let hit = surface.hitTest(center)
                require(hit === button, "\(button.title) reachable, not intercepted by draggable background: hit=\(String(describing: hit)) at=\(center) frame=\(button.frame) band=\(band.frame) surface=\(surface.bounds) bandHit=\(String(describing: band.hitTest(center)))")
            }
        }
        for (terminal, title) in [([doneRow], "清除已完成"), ([failedRow], "清除失败"),
                                   ([(doneRow.0, "done", now), (failedRow.0, "failed", now)], "清除已结束")] {
            for extra in [[], [waiting[0]], waiting] {
                view.receiveFeed(try panelFeed(active + extra + terminal))
                guard let clear = buttons(surface).first(where: { !$0.isHiddenOrHasHiddenAncestor && $0.title == title }) else { exit(2) }
                checkSourceBand(clear)
            }
            let feed = try panelFeed(active + waiting + terminal)
            view.receiveFeed(feed)
            let button = buttons(surface).first { !$0.isHiddenOrHasHiddenAncestor && $0.title == title }
            require(button != nil && list.numberOfRows == active.count + waiting.count + terminal.count, title)
            if title == "清除已结束" {
                let expandedToSix = await wait { detail.frame.height == 358 }
                require(expandedToSix, "terminal snapshot shows all six rows")
                surface.layoutSubtreeIfNeeded()
                require(button?.frame.size == NSSize(width: 78, height: 18) && label(surface, containing: "等你回答 1") &&
                        label(surface, containing: "需批准 1") && label(surface, containing: "失败 1"), "legacy pill and three priority statistics")
                try snapshot(surface, named: "legacy-standalone-terminal.png", support: support)
            }
            button?.performClick(nil)
            view.receiveFeed(Data(#"{"ok":true,"counts":{"running":0},"items":[]}"#.utf8))
            view.receiveFeed(feed)
            require(list.numberOfRows == 4 && capsule.accessibilityLabel()?.contains("正在运行 2") == true &&
                    !buttons(surface).contains { !$0.isHiddenOrHasHiddenAncestor && $0.title.hasPrefix("清除") },
                    "clear applies only to exact terminal rows after replay")
        }
        let more = (0..<7).map { ("运行任务 \($0)", "running", nil as Double?) }
        view.receiveFeed(try panelFeed(more))
        let overflowReady = await wait { !view.animatingShape && detail.frame.height == 334 }
        surface.layoutSubtreeIfNeeded()
        require(overflowReady && label(surface, containing: "1–6/7 · 滚轮翻页"),
                "legacy six-row height and overflow footer (height=\(detail.frame.height), offset=\(String(describing: list.enclosingScrollView?.contentView.bounds.minY)), visible=\(list.rows(in: list.visibleRect)))")
        guard let scroll = list.enclosingScrollView,
              let wheel = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 1, wheel1: -1, wheel2: 0, wheel3: 0),
              let event = NSEvent(cgEvent: wheel) else { exit(2) }
        scroll.scrollWheel(with: event)
        require(scroll.contentView.bounds.minY == 42 && label(surface, containing: "2–7/7 · 滚轮翻页"), "one wheel notch advances one whole 42pt row")
        view.receiveFeed(try panelFeed([]))
        require(detail.frame.height == 90 && label(surface, containing: "暂无任务"), "legacy 32pt empty row in the 90pt panel")

        // Compare a real projected child shape with a root that has no reported children.
        let failedChild = Data(#"{"ok":true,"counts":{"running":0,"failed":1},"items":[{"kind":"session","id":"dsh:test","src":"dsh","ref":"test","title":"故障现场任务","status":"failed","actions":[],"children":[{"title":"已报告的子任务","status":"done"},{"title":"待报告结果","status":"running"}]}]}"#.utf8)
        view.setOpenableSources(["dsh"])
        view.receiveFeed(failedChild)
        list.selectRowIndexes(IndexSet(integer: 0), byExtendingSelection: false)
        surface.layoutSubtreeIfNeeded()
        try clickTask(0, modifiers: .option)
        require(label(surface, containing: "任务结果") && label(surface, containing: "故障现场任务") &&
                label(surface, containing: "子任务 1/2") && label(surface, containing: "已报告的子任务") &&
                sourceRequests == requestsAfterDoubleClick, "failed row opens its dark detail and only displays projected child progress")
        buttons(surface).first { $0.title == "‹ 返回列表" }?.performClick(nil)
        require(!label(surface, containing: "子任务 1/2") && !list.isHiddenOrHasHiddenAncestor, "detail back restores list in the same window")
        func pushRows(_ rows: [[String: Any]]) throws -> [StandaloneRadarFeed.Item] {
            let counts = ["running": rows.filter { $0["status"] as? String == "running" }.count]
            let payload: [String: Any] = ["ok": true, "counts": counts, "items": rows]
            let data = try JSONSerialization.data(withJSONObject: payload)
            view.receiveFeed(data)
            return try JSONDecoder().decode(StandaloneRadarFeed.self, from: data).displayRows
        }
        let steps = (1...4).map { ["title": $0 == 4 ? "核对结果" : "步骤\($0)", "status": $0 == 4 ? "running" : "done"] }
        var progress: [String: Any] = ["kind": "session", "id": "dumate:four", "src": "dumate", "ref": "four",
            "title": "整理调研资料", "status": "running", "updatedAt": now, "actions": [], "children": steps]
        _ = try pushRows([progress])
        let progressVisible = await wait {
            surface.layoutSubtreeIfNeeded()
            return label(surface, containing: "DuMate · 进行中 · 已完成 3/4 · 当前：核对结果")
        }
        require(progressVisible, "the task subtitle shows the completed count and current step")
        try snapshot(surface, named: "progress-row.png", support: support)
        progress["status"] = "needs-answer"
        _ = try pushRows([progress])
        let progressNotice: [[String: Any]] = [["id": "four-step-prompt", "src": "dumate", "title": "整理调研资料",
            "body": "Waiting for input", "target": ["id": "dumate:four", "status": "needs-answer", "updatedAt": now] as [String: Any]]]
        view.receiveNotifications(try JSONSerialization.data(withJSONObject: progressNotice))
        guard let progressCard = cards().first?.contentView else { require(false, "missing four-step prompt"); return }
        require(progressCard.accessibilityLabel()?.contains("已完成 3/4 · 当前：核对结果") == true, "notification matches the progress row")
        try snapshot(progressCard, named: "progress-notice.png", support: support)
        view.expireBanners(at: Date().addingTimeInterval(61))
        let team: [String: Any] = ["kind": "session", "id": "dsh:team", "src": "dsh", "ref": "team",
            "title": "整理本周项目进展", "status": "running", "runningBy": "team", "updatedAt": now, "actions": []]
        let teamRow = try pushRows([team])[0]
        var stale = team; stale["status"] = "stale"
        _ = try pushRows([stale]); require(list.numberOfRows == 0, "expired snapshot is not a task row")
        _ = try pushRows([team])
        view.activateTarget(teamRow, inspectOnly: true)
        require(label(surface, containing: "团队执行中") && label(surface, containing: "最近观测") &&
                !label(surface, containing: "时长未知") && !label(surface, containing: "子任务 0/"), "only attested activity and observation time")
        try snapshot(surface, named: "dsh-team-detail.png", support: support)
        buttons(surface).first { $0.title == "‹ 返回列表" }?.performClick(nil)
        let canceled: [String: Any] = ["kind": "session", "id": "dumate:c", "src": "dumate", "ref": "c",
            "title": "整理调研资料", "status": "canceled", "finishedAt": now, "actions": [],
            "children": [["title": "汇总访谈", "status": "done"], ["title": "合并文档", "status": "canceled"]]]
        let canceledRow = try pushRows([team, canceled])[1]
        view.activateTarget(canceledRow)
        require(label(surface, containing: "任务结果") && label(surface, containing: "已取消 · 结束于") &&
                label(surface, containing: "子任务 1/2") && !label(surface, containing: "正在进行"), "canceled is a result, not running or completed")
        try snapshot(surface, named: "child-result-detail.png", support: support)
        buttons(surface).first { $0.title == "‹ 返回列表" }?.performClick(nil)
        require(list.selectedRow == 1, "back selects the inspected root")

        let a = "aaaaaaaa-1111-4222-8333-111111111111", b = "bbbbbbbb-1111-4222-8333-222222222222"
        func thread(_ id: String, _ time: Double, resume: Bool = true) -> [String: Any] {
            ["kind": "session", "id": "codex:" + id, "src": "codex", "ref": id, "title": "同名会话",
             "status": "running", "updatedAt": time, "actions": resume ? ["open", "resume"] : ["open"]]
        }
        let first = try pushRows([thread(a, now), thread(b, now - 1)])
        list.selectRowIndexes(IndexSet(integer: 0), byExtendingSelection: false)
        _ = try pushRows([thread(b, now + 1), thread(a, now)])
        require(list.selectedRow == 1, "selection follows identity rather than the title or index")
        view.activateSelectedRow()
        require(navigation == [a], "return routes to the selected thread after reorder")
        settleNavigation?(["ok": false, "code": "ACTION_UNAVAILABLE"])
        surface.layoutSubtreeIfNeeded()
        try clickTask(0) { _ = try pushRows([thread(a, now + 2), thread(b, now + 1)]) }
        try clickTask(0, clicks: 2)
        require(navigation == [a, b] && list.selectedRow == 1, "mouse-down target survives a second reorder")
        settleNavigation?(["ok": false, "code": "ACTION_UNAVAILABLE"])
        _ = try pushRows([thread(b, now, resume: false)])
        view.activateTarget(first[1]); view.activateTarget(first[0])
        _ = try pushRows([thread(a, now), thread(a, now + 2)])
        view.activateTarget(first[0])
        require(navigation == [a, b] && sourceRequests == requestsAfterDoubleClick, "no stale, ambiguous, or vanished target and no fallback launch")
        view.stop()
        let restarted = StandaloneRadarPresentation(defaults: prefs, onInvoke: { _, _, _, _ in }, onOpenSource: { _, _ in },
                                                    onDiagnostics: {}, allowsFocusChanges: false)
        restarted.start()
        defer { restarted.stop() }
        restarted.receiveFeed(try panelFeed(active + [doneRow, failedRow, (doneRow.0, "done", now + 1000)]))
        restarted.showSessions()
        let newDetail = app.windows.first { $0 !== detail && $0.accessibilityLabel() == "Agent Radar 悬浮入口" && $0.isVisible }
        require(table(newDetail?.contentView)?.numberOfRows == 3, "restart preserves exact dismissals; newer terminal remains visible")
        let direction = savedAnchor ? "downward" : "upward"
        FileHandle.standardOutput.write(Data("PASS AppKit \(direction) morph, hover re-entry, click/drag, 44pt pill priorities and anchors, breath/reduced motion, scroll, statistics, child details, cancellation, DSH activity, identical titles/reorder, clear replay, mock action dedup, one bundled hook reminder\n".utf8))
    }
}
