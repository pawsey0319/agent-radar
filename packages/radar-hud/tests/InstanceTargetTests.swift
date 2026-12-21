// Strict Swift 6 AppKit program. Compile with StandaloneRadarPresentation.swift and
// CompanionController.swift and run under isolated HOME/CFFIXED_USER_HOME/TMPDIR.
import AppKit

@main @MainActor
struct InstanceTargetTests {
    typealias Row = StandaloneRadarFeed.Item
    typealias JSON = [String: Any]
    static var failures = 0
    static func check(_ ok: Bool, _ label: String) {
        if !ok { failures += 1 }
        print(ok ? "PASS" : "FAIL", label)
    }
    static func field(_ object: Any, _ name: String) -> Any {
        Mirror(reflecting: object).children.first { $0.label == name }!.value
    }
    static func main() throws {
        let app = NSApplication.shared
        _ = app.setActivationPolicy(.prohibited)
        let suite = "test.radar.instances." + UUID().uuidString
        let prefs = UserDefaults(suiteName: suite)!
        defer { prefs.removePersistentDomain(forName: suite) }
        var attempts: [String] = []
        var frozen: [StandaloneRadarActionTarget] = []
        let hud = StandaloneRadarPresentation(defaults: prefs,
            onInvoke: { _, _, _, reply in attempts.append("unsafe fallback"); reply(["ok": false]) },
            onInvokeTarget: { src, action, ref, target, reply in
                attempts.append("\(src):\(action):\(ref)"); frozen.append(target)
                reply(["ok": false, "code": "ACTION_UNAVAILABLE"])
            },
            onOpenSource: { src, reply in attempts.append("app:\(src)"); reply(["ok": false]) }, onDiagnostics: {},
            shouldReduceMotion: { true }, pointerLocation: { .zero }, allowsFocusChanges: false, fullScreen: { false }, playSound: { _ in })
        hud.start(); defer { hud.stop() }
        hud.setOpenableSources(["codex"])
        let list = field(hud, "table") as! NSTableView
        let back = field(hud, "back") as! NSButton
        let resume = field(hud, "resume") as! NSButton
        let open = field(hud, "open") as! NSButton
        let meta = field(hud, "inspectedMeta") as! NSTextField
        let feedback = field(hud, "actionFeedback") as! NSTextField
        let tray = field(hud, "tray") as! NSPanel
        func inspected() -> Row? { field(hud, "inspectedItem") as? Row }
        func leave() { if inspected() != nil { back.performClick(nil) } }
        func unread() -> Set<StandaloneRadarCompletion> { field(hud, "lastVisibleCompletions") as! Set<StandaloneRadarCompletion> }
        func make(_ instance: String?, _ turn: String = "same-turn", id: String? = nil) -> JSON {
            var row: JSON = ["kind":"session", "id":id ?? "codex:@\(instance ?? "legacy")", "src":"codex", "ref":"shared", "title":"同名任务", "status":"done", "finishedAt":42, "updatedAt":42,
                             "actions":["resume","open"], "progress":["done":1, "total":2, "current":"instance-\(instance ?? "legacy")"] as JSON]
            if let instance { row["instanceId"] = instance; row["turnKey"] = turn }
            return row
        }
        @discardableResult func feed(_ rows: [JSON]) throws -> [Row] {
            let data = try JSONSerialization.data(withJSONObject: ["ok":true,"counts":["running":0, "doneUnread":rows.count],"items":rows] as JSON)
            hud.receiveFeed(data)
            tray.contentView?.layoutSubtreeIfNeeded()
            return try JSONDecoder().decode(StandaloneRadarFeed.self, from: data).items
        }
        func click(_ index: Int, option: Bool = false, during: () throws -> Void = {}) rethrows {
            let rect = list.rect(ofRow: index)
            let point = list.convert(NSPoint(x: rect.midX, y: rect.midY), to: nil)
            let surface = tray.contentView!
            check(surface.hitTest(surface.convert(point, from: nil)) === list, "row \(index) native hit target")
            func event(_ type: NSEvent.EventType) -> NSEvent {
                NSEvent.mouseEvent(with: type, location: point, modifierFlags: option ? [.option] : [], timestamp: ProcessInfo.processInfo.systemUptime,
                                   windowNumber: tray.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1)!
            }
            list.mouseDown(with: event(.leftMouseDown)); try during(); list.mouseUp(with: event(.leftMouseUp))
        }
        func notices(_ rows: [Row]) throws {
            let notices = rows.map { row in
                let identity = ["id":row.id, "instanceId":row.instanceId!, "turnKey":row.turnKey!] as JSON
                var target = identity; target["status"] = row.status; target["updatedAt"] = row.updatedAt
                var completion = identity; completion["src"] = row.src; completion["finishedAt"] = row.finishedAt
                return ["id":"notice-" + row.instanceId!, "src":row.src,"title":row.title,"body":"Session completed","target":target,"completion":completion] as JSON
            }
            hud.receiveNotifications(try JSONSerialization.data(withJSONObject: notices))
        }
        func cards() -> [NSView] { (field(hud, "banners") as! [Any]).map { field($0, "card") as! NSView } }
        func contextMenu(_ index: Int) -> NSMenu {
            let rect = list.rect(ofRow: index)
            let point = list.convert(NSPoint(x: rect.midX, y: rect.midY), to: nil)
            let event = NSEvent.mouseEvent(with: .rightMouseDown, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                           windowNumber: tray.windowNumber, context: nil, eventNumber: 2, clickCount: 1, pressure: 1)!
            let menu = list.menu(for: event)!
            hud.menuNeedsUpdate(menu)
            return menu
        }
        let i = make("I"), j = make("J")
        try feed([make(nil)])
        hud.showSessions(); tray.contentView?.layoutSubtreeIfNeeded()
        try click(0)
        check(attempts == ["codex:resume:shared"], "unique legacy row still navigates once")
        let legacy = frozen.first?.expected ?? [:]
        check(legacy["id"] as? String == "codex:@legacy" && legacy["instanceId"] is NSNull && legacy["turnKey"] is NSNull && JSONSerialization.isValidJSONObject(legacy), "legacy identity serializes explicit nulls")
        attempts.removeAll(); frozen.removeAll()
        let both = try feed([i, j]); try notices(both)
        check(unread().count == 2 && cards().count == 2, "two same-turn results and notices")
        try click(0, option: true)
        check(inspected() == both[0] && meta.stringValue.contains("instance-I"), "Option-click opens local I")
        check(!feedback.isHidden && feedback.stringValue.contains("详情") && resume.isHidden && open.isHidden, "ambiguity explained; no action buttons")
        leave()
        try click(1) { try feed([j, i]) }
        check(inspected() == both[1] && meta.stringValue.contains("instance-J"), "reorder after mouse-down opens exact local J")
        try feed([i, j]); check(inspected() == both[1], "detail refresh follows J")
        leave(); check(list.selectedRow == 1, "back tracks J after reorder")
        check(unread().count == 2 && cards().count == 2 && attempts.isEmpty, "local opens do not acknowledge or navigate")
        let menu = contextMenu(1)
        try feed([j, i]); hud.menuNeedsUpdate(menu)
        check(menu.items.map(\.title) == ["会话详情"], "context menu suppressed external actions")
        menu.performActionForItem(at: 0)
        check(inspected() == both[1] && attempts.isEmpty, "right click on J survives reorder before menu update")
        leave(); try feed([i, j])
        let originals = cards()
        if originals.count == 2 {
            _ = originals[1].accessibilityPerformPress()
            check(inspected() == both[1] && attempts.isEmpty && unread().count == 2, "card J bound to local J, no clear")
            leave()
        }
        try click(0) { try feed([j]) }
        check(inspected() == nil && attempts.isEmpty, "stale I cannot navigate to surviving J")
        if originals.count == 2 {
            _ = originals[0].accessibilityPerformPress()
            check(inspected() == nil && attempts.isEmpty, "withdrawn card cannot activate surviving J")
            _ = originals[1].accessibilityPerformPress()
            check(inspected() == both[1] && attempts.isEmpty && unread().count == 1, "surviving formerly ambiguous J card never escalates to navigation")
            leave()
        }
        // If the window contracts under the pointer, cancellation is also safe.
        // Holding the list height fixed below verifies the local detail path.
        try feed([i, j]); try click(0) { try feed([i]) }
        check((inspected() == nil || inspected() == both[0]) && attempts.isEmpty,
              "shrinking list after peer disappears never navigates")
        leave()
        var unrelated = make("K"); unrelated["ref"] = "K"
        try feed([i, j]); try click(0) { try feed([i, unrelated]) }
        check(inspected() == both[0] && attempts.isEmpty, "ambiguous press stays local after peer disappears")
        leave()
        try feed([i, j]); try click(0) { try feed([make("I", "new-turn")]) }
        check(inspected() == nil && attempts.isEmpty, "new turn rejects old press")
        try feed([make("I", id: "shared-id"), make("J", id: "shared-id")])
        try click(0) { try feed([make("J", id: "shared-id")]) }
        check(inspected() == nil && attempts.isEmpty, "same row ID still rejects changed instance")
        try feed([i, i]); hud.activateTarget(both[0], inspectOnly: true)
        check(inspected() == nil && attempts.isEmpty, "duplicate full identity fails closed")
        try feed([])
        try feed([i, unrelated]); try click(0) { try feed([unrelated, i]) }
        let bound = frozen.first?.expected ?? [:]
        check(attempts == ["codex:resume:shared"] && frozen.first == StandaloneRadarActionTarget(both[0]) &&
              bound["id"] as? String == "codex:@I" && bound["instanceId"] as? String == "I" && bound["turnKey"] as? String == "same-turn" &&
              JSONSerialization.isValidJSONObject(bound), "unique reordered instance passes frozen identity; no retry on rejection")
        attempts.removeAll(); frozen.removeAll()
        let staleMenu = contextMenu(1)
        try feed([unrelated, j]); staleMenu.performActionForItem(at: 1)
        check(inspected() == nil && attempts.isEmpty, "stale context-menu jump rejected after I replaced by J")
        try click(1, option: true); resume.performClick(nil); open.performClick(nil)
        check(attempts == ["codex:resume:shared", "codex:open:shared"] && frozen == Array(repeating: StandaloneRadarActionTarget(both[1]), count: 2), "detail buttons always use checked identity")
        attempts.removeAll(); frozen.removeAll(); leave()
        try click(1) { try feed([unrelated]); try feed([unrelated, j]) }
        check(inspected() == nil && attempts.isEmpty, "withdrawn press cannot reactivate even after reappearance")
        try notices(feed([unrelated]))
        _ = cards().first?.accessibilityPerformPress()
        check(attempts == ["codex:resume:K"] && frozen.first?.instanceId == "K" && unread().count == 1, "unique alert uses checked identity; failed jump leaves unread")
        print("failures=\(failures)")
        if failures > 0 { exit(1) }
    }
}
