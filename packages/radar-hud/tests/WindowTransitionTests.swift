// Compile with StandaloneRadarPresentation.swift + CompanionController.swift in an isolated HOME.
// This process has no worker, system input, external source, sound or focus change.
import AppKit

@main @MainActor
struct WindowTransitionTests {
    static func check(_ value: Bool, _ label: String) {
        print(value ? "PASS" : "FAIL", label)
        if !value { exit(1) }
    }

    static func pump(_ seconds: TimeInterval) {
        RunLoop.main.run(until: Date().addingTimeInterval(seconds))
    }

    // Inspect private objects to interrupt only the native timer under test;
    // there is no production switch that disables animation or changes timing.
    static func field(_ object: Any, _ name: String) -> Any {
        Mirror(reflecting: object).children.first { $0.label == name }!.value
    }

    static func stall(_ driver: RadarWindowTransition) {
        (field(driver, "timer") as! Timer).invalidate()
    }

    static func main() {
        let app = NSApplication.shared
        _ = app.setActivationPolicy(.prohibited)
        let suite = "test.radar.hud." + UUID().uuidString
        let prefs = UserDefaults(suiteName: suite)!
        defer { prefs.removePersistentDomain(forName: suite) }
        @MainActor final class Inputs { var reduced = false; var clicks: [String] = []; var refreshed = false }
        let inputs = Inputs()
        let hud = StandaloneRadarPresentation(defaults: prefs,
            onInvoke: { _, _, _, _ in fatalError() }, onOpenSource: { source, reply in inputs.clicks.append(source); reply(["ok": false]) },
            onDiagnostics: {}, shouldReduceMotion: { inputs.reduced }, pointerLocation: { .zero }, allowsFocusChanges: false,
            fullScreen: { false }, playSound: { _ in })
        hud.start()
        defer { hud.stop() }
        hud.setOpenableSources(["dsh"])
        let one = Data(#"{"ok":true,"counts":{"running":1},"items":[{"kind":"session","id":"dsh:test","src":"dsh","ref":"synthetic","title":"Running","status":"running","actions":[]}]}"#.utf8)
        let empty = Data(#"{"ok":true,"counts":{"running":0},"items":[]}"#.utf8)
        let done = Data(#"{"ok":true,"counts":{"running":0,"doneUnread":1},"items":[{"kind":"session","id":"dsh:closed","src":"dsh","ref":"closed","title":"Fixture","status":"done","updatedAt":42,"finishedAt":42,"actions":[]}]}"#.utf8)
        let panel = field(hud, "tray") as! NSPanel
        let list = field(hud, "table") as! NSTableView
        let capsule = field(hud, "capsule") as! NSButton
        let anchor = panel.frame
        check(anchor.size == NSSize(width: 56, height: 56), "fresh installation defaults to the digital circle")
        let close = field(panel, "closeAction") as! () -> Void
        func shape() -> RadarWindowTransition { field(hud, "shapeTransition") as! RadarWindowTransition }
        func card(_ id: String) -> (NSPanel, RadarWindowTransition) {
            hud.receiveFeed(done)
            hud.receiveNotifications(Data(#"[{"id":"\#(id)","src":"dsh","title":"Fixture","body":"Session completed","target":{"id":"dsh:closed","status":"done","updatedAt":42}}]"#.utf8))
            let entry = (field(hud, "banners") as! [Any]).first!
            return (field(entry, "panel") as! NSPanel, field(entry, "fade") as! RadarWindowTransition)
        }
        func verifyRow(_ message: String, click: Bool = false) {
            let row = list.rect(ofRow: 0)
            let point = list.convert(NSPoint(x: row.midX, y: row.midY), to: nil)
            let root = panel.contentView!
            let hit = root.hitTest(root.convert(point, from: nil))
            let detail = field(hud, "detailSurface") as! NSView
            check(panel.isVisible && panel.frame.size == NSSize(width: 320, height: 100) && panel.canBecomeKey &&
                  hud.sessionsExpanded && !hud.animatingShape && detail.alphaValue == 1 && !list.isHiddenOrHasHiddenAncestor &&
                  capsule.isHiddenOrHasHiddenAncestor && hit === list, "\(message) frame=\(panel.frame) hit=\(hit === list)")
            if click {
                func event(_ type: NSEvent.EventType) -> NSEvent {
                    NSEvent.mouseEvent(with: type, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                       windowNumber: panel.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1)!
                }
                hit?.mouseDown(with: event(.leftMouseDown)); hit?.mouseUp(with: event(.leftMouseUp))
                check(inputs.clicks == ["dsh"], "single synthetic row click delivered once")
            }
        }
        func verifyClosed() {
            check(panel.frame == anchor && !panel.canBecomeKey && !hud.sessionsExpanded && !hud.animatingShape &&
                  !capsule.isHiddenOrHasHiddenAncestor && list.window == nil, "closed frame=\(panel.frame) capsule active")
        }
        func verifyCard(_ window: NSPanel) {
            let content = window.contentView!
            check(window.isVisible && window.alphaValue == 1 && !content.isHiddenOrHasHiddenAncestor &&
                  content.accessibilityLabel()?.contains("Fixture") == true && content.hitTest(NSPoint(x: 160, y: 44)) === content,
                  "visible card alpha=\(window.alphaValue) frame=\(window.frame), content hit")
        }

        hud.receiveFeed(one)
        hud.showSessions()
        let normal = shape()
        pump(0.08)
        check(hud.animatingShape && panel.frame.width > 56 && panel.frame.width < 320, "normal intermediate \(panel.frame)")
        pump(0.17)
        verifyRow("normal, before deadline")
        close(); normal.finish(); pump(0.24); verifyClosed()
        hud.showSessions()
        let stalled = shape(); stall(stalled)
        pump(0.21)
        check(hud.animatingShape && panel.frame.width >= 56 && panel.frame.width < 320, "missing callback reproduced at \(panel.frame)")
        pump(0.16)
        verifyRow("deadline recovery", click: true)
        close(); stalled.finish(); pump(0.05)
        hud.showSessions(); let expiredFallback = shape(); stall(expiredFallback)
        pump(0.04); close(); pump(0.04); hud.showSessions()
        pump(0.35); verifyRow("old fallback cannot close newer opening")
        close(); pump(0.25); verifyClosed()

        hud.receiveFeed(empty)
        let token = NotificationCenter.default.addObserver(forName: NSWindow.didResizeNotification, object: panel, queue: .main) { _ in
            MainActor.assumeIsolated {
                guard !inputs.refreshed else { return }
                inputs.refreshed = true
                hud.receiveFeed(one)
            }
        }
        hud.showSessions(); pump(0.25)
        NotificationCenter.default.removeObserver(token)
        check(inputs.refreshed, "feed refreshed synchronously inside resize")
        verifyRow("latest geometry after reentrant refresh")
        inputs.reduced = true; close(); verifyClosed()
        hud.showSessions(); verifyRow("reduced motion synchronous"); close()
        let (instant, _) = card("reduced"); verifyCard(instant); hud.receiveFeed(empty)
        inputs.reduced = false
        let (first, _) = card("normal"); pump(0.08)
        check(first.alphaValue > 0 && first.alphaValue < 1, "normal fade alpha=\(first.alphaValue)")
        pump(0.16); verifyCard(first); hud.receiveFeed(empty)
        let (old, oldFade) = card("old"); stall(oldFade); hud.receiveFeed(empty)
        let (replacement, fade) = card("replacement"); stall(fade); oldFade.finish(); pump(0.2)
        check(!old.isVisible && old.alphaValue == 0 && replacement.alphaValue == 0, "read removes old card, stale fade ignored")
        pump(0.16); verifyCard(replacement); hud.receiveFeed(empty); fade.finish()
        check(!replacement.isVisible && !old.isVisible, "late deadline cannot resurrect removed cards")
        hud.receiveFeed(one); hud.showSessions(); let disposed = shape(); hud.stop(); disposed.finish(); pump(0.35)
        check(!panel.isVisible && !hud.animatingShape && !hud.sessionsExpanded, "destroy while opening")
        var finishes = 0
        let single = RadarWindowTransition()
        single.run(animated: true) { t in if t == 1 { finishes += 1; single.finish() } }
        pump(0.36); single.finish()
        check(finishes == 1, "normal + recursive + deadline + late completion consumed once")
    }
}
