import AppKit

// The product worker owns projection, action capability, and notification identity.
// This file never opens a source, contacts DSH, or converts a row into a notification.
struct StandaloneRadarFeed: Decodable, Equatable {
    struct Counts: Decodable, Equatable {
        let running: Int
        let approvals: Int?
        let questions: Int?
        let failed: Int?
        let doneUnread: Int?
    }

    struct Item: Decodable, Equatable {
        let kind: String
        let id: String
        let src: String
        let ref: String
        let title: String
        let status: String
        let actions: [String]
        let startedAt: Double?
        let finishedAt: Double?

        var source: String {
            switch src {
            case "claude", "claude-code": return "Claude Code"
            case "claude-desktop": return "Claude Desktop"
            case "codex": return "Codex"
            case "workbuddy": return "WorkBuddy"
            case "dumate": return "DuMate"
            case "dsh": return "DSH"
            default: return src
            }
        }

        func statusText(connected: Bool) -> String {
            guard connected else { return "状态已过期" }
            switch status {
            case "running": return "进行中"
            case "needs-approval", "approval", "waiting-approval": return "等你批准"
            case "needs-answer", "question", "waiting-input": return "等你回答"
            case "done", "completed": return "已完成"
            case "failed": return "失败"
            case "cancelled", "canceled": return "已取消"
            case "stale": return "状态已过期"
            case "queued": return "排队中"
            case "starting": return "启动中"
            case "waiting": return "等待中"
            default: return "状态未知"
            }
        }

        func durationText(now: Date = Date(), connected: Bool) -> String {
            guard let start = startedAt, start.isFinite, start > 0 else { return "时长未知" }
            let end: Double
            if let finish = finishedAt, finish.isFinite {
                end = finish
            } else if connected && ["running", "waiting", "question", "approval", "needs-approval", "needs-answer", "waiting-approval", "waiting-input"].contains(status) {
                end = now.timeIntervalSince1970 * 1000
            } else {
                return "时长未知"
            }
            let elapsed = (end - start) / 1000
            guard elapsed >= 0, elapsed <= 315_576_000 else { return "时长未知" }
            let seconds = Int(elapsed)
            if seconds < 60 { return "\(seconds) 秒" }
            if seconds < 3600 { return "\(seconds / 60) 分 \(seconds % 60) 秒" }
            return "\(seconds / 3600) 小时 \((seconds / 60) % 60) 分"
        }

        func allows(_ action: String, connected: Bool) -> Bool {
            connected && status != "stale" && !src.isEmpty && !ref.isEmpty && actions.contains(action)
        }
    }

    let ok: Bool
    let counts: Counts
    let items: [Item]

    // Core v1 emits only roots as top-level session items. Never promote nested children.
    var roots: [Item] { items.filter { $0.kind == "session" && !$0.id.isEmpty && !$0.src.isEmpty } }

    var summary: String {
        let entries = [(counts.approvals ?? 0, "等批准"), (counts.questions ?? 0, "等回答"),
                       (counts.running, "进行中"), (counts.failed ?? 0, "失败"), (counts.doneUnread ?? 0, "已完成")]
        let present = entries.filter { $0.0 > 0 }.map { "\($0.0) \($0.1)" }
        return present.isEmpty ? "暂无任务" : present.joined(separator: " · ")
    }
}

struct StandaloneRadarNotice: Decodable, Equatable {
    let id: String
    let src: String
    let title: String
    let body: String
}

struct StandaloneRadarDisplayState {
    private(set) var feed: StandaloneRadarFeed?
    private(set) var connected = false
    /// Worker answered but no source is authorized yet: reachable, not broken.
    private(set) var idle = false
    private(set) var notices: [StandaloneRadarNotice] = []
    private var seenNoticeIDs: Set<String> = []
    private var noticeIDOrder: [String] = []

    var summary: String {
        guard connected, let feed else {
            if idle { return "未接入来源" }
            return feed == nil ? "状态暂不可用" : "已断开 · 状态已过期"
        }
        return feed.summary
    }

    var petCaption: String {
        guard connected, let counts = feed?.counts else { return idle ? "未接入" : (feed == nil ? "未连接" : "已断开") }
        if (counts.approvals ?? 0) > 0 || (counts.questions ?? 0) > 0 { return "等你处理" }
        if (counts.failed ?? 0) > 0 { return "有失败" }
        if counts.running > 0 { return "进行中" }
        if (counts.doneUnread ?? 0) > 0 { return "有完成" }
        return "暂无任务"
    }

    @discardableResult mutating func receiveFeed(_ data: Data) -> Bool {
        guard let snapshot = try? JSONDecoder().decode(StandaloneRadarFeed.self, from: data), snapshot.ok else {
            let changed = connected || !idle
            setDisconnected()
            return changed
        }
        let changed = feed != snapshot || !connected || idle
        feed = snapshot
        connected = true
        idle = false
        return changed
    }

    /// No source authorized yet. The worker is healthy, so this is not an outage.
    @discardableResult mutating func setIdle() -> Bool {
        let changed = connected || feed != nil || !idle
        connected = false
        feed = nil
        idle = true
        return changed
    }

    mutating func setDisconnected() { connected = false; idle = false }

    // Transport replay guard only. Core is authoritative across cold starts and long epochs.
    mutating func receiveNotifications(_ data: Data) -> [StandaloneRadarNotice] {
        guard let batch = try? JSONDecoder().decode([StandaloneRadarNotice].self, from: data) else { return [] }
        var delivered: [StandaloneRadarNotice] = []
        for notice in batch where !notice.id.isEmpty && seenNoticeIDs.insert(notice.id).inserted {
            noticeIDOrder.append(notice.id)
            delivered.append(notice)
        }
        if noticeIDOrder.count > 2048 {
            let excess = noticeIDOrder.count - 2048
            for id in noticeIDOrder.prefix(excess) { seenNoticeIDs.remove(id) }
            noticeIDOrder.removeFirst(excess)
        }
        if !delivered.isEmpty {
            notices += delivered
            if notices.count > 30 { notices.removeFirst(notices.count - 30) }
        }
        return delivered
    }
}

/// Native system status menu, shared by both floating appearances. No event tap or hotkey.
@MainActor
final class StandaloneRadarStatusMenu: NSObject {
    static let keyboardHint = "键盘：用 macOS 的「将焦点移到状态菜单」（通常 Control–F8，部分键盘需 Fn），使用方向键选择 Radar → 打开雷达会话，按 Return。"
    private let item: NSStatusItem
    private let onSessions: () -> Void
    private let onDiagnostics: () -> Void
    private let onQuit: () -> Void

    init(onSessions: @escaping () -> Void, onDiagnostics: @escaping () -> Void, onQuit: @escaping () -> Void) {
        self.onSessions = onSessions
        self.onDiagnostics = onDiagnostics
        self.onQuit = onQuit
        item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        super.init()
        item.button?.title = "Radar"
        item.button?.setAccessibilityLabel("Radar")
        item.button?.toolTip = Self.keyboardHint
        let menu = NSMenu(title: "Radar")
        for (title, action) in [("打开雷达会话…", #selector(sessions)), ("接入诊断…", #selector(diagnostics)), ("退出 Radar", #selector(quit))] {
            let entry = NSMenuItem(title: title, action: action, keyEquivalent: "")
            entry.target = self
            menu.addItem(entry)
        }
        item.menu = menu
    }

    func stop() { NSStatusBar.system.removeStatusItem(item) }
    @objc private func sessions() { onSessions() }
    @objc private func diagnostics() { onDiagnostics() }
    @objc private func quit() { onQuit() }
}

/// Only the explicitly opened detail panel participates in keyboard navigation.
@MainActor
private final class StandaloneRadarDetailPanel: NSPanel {
    var focusOrder: (() -> [NSView])?

    override func sendEvent(_ event: NSEvent) {
        let modifiers = event.modifierFlags.intersection([.command, .control, .option, .shift])
        guard isKeyWindow, attachedSheet == nil, event.type == .keyDown else { super.sendEvent(event); return }
        if event.keyCode == 48, modifiers.isEmpty || modifiers == .shift,
           let candidates = focusOrder?(), !candidates.isEmpty {
            let step = modifiers == .shift ? -1 : 1
            let index = candidates.firstIndex { $0 === firstResponder }
            let start = index ?? (step == 1 ? candidates.count - 1 : 0)
            for offset in 1...candidates.count {
                let next = (start + step * offset + candidates.count) % candidates.count
                if makeFirstResponder(candidates[next]) { return }
            }
        } else if modifiers.isEmpty && event.keyCode == 53 {
            performClose(nil)
            return
        } else if modifiers.isEmpty && [UInt16(36), 49, 76].contains(event.keyCode),
                  let button = firstResponder as? NSButton,
                  focusOrder?().contains(where: { $0 === button }) == true, let action = button.action {
            if !event.isARepeat { NSApp.sendAction(action, to: button.target, from: button) }
            return
        }
        super.sendEvent(event)
    }
}

@MainActor
final class StandaloneRadarPresentation: NSObject, NSTableViewDataSource, NSTableViewDelegate, NSWindowDelegate {
    private let onInvoke: (String, String, String) -> Void
    private let onDiagnostics: () -> Void
    private let defaults: UserDefaults
    private var state = StandaloneRadarDisplayState()

    private let capsule = NSButton(title: "雷达 · 状态暂不可用", target: nil, action: nil)
    private let pet = NSButton(title: "", target: nil, action: nil)
    private let summary = NSTextField(labelWithString: "")
    private let reminderSummary = NSTextField(wrappingLabelWithString: "")
    private let empty = NSTextField(labelWithString: "")
    private let table = NSTableView()
    private let rowScroll = NSScrollView()
    private let resume = NSButton(title: "返回会话", target: nil, action: nil)
    private let open = NSButton(title: "打开来源", target: nil, action: nil)
    private let capabilityHint = NSTextField(wrappingLabelWithString: "")
    private let actionFeedback = NSTextField(wrappingLabelWithString: "")
    private let diagnostics = NSButton(title: "连接与诊断…", target: nil, action: nil)
    private let customize = NSButton(title: "宠物外观…", target: nil, action: nil)
    private let history = NSButton(title: "提醒记录…", target: nil, action: nil)
    private var tray: NSPanel?
    private var detail: NSPanel?
    private var banner: NSPanel?
    private var bannerTimer: Timer?
    private var showingTray = false
    private var hasUnreadReminder = false
    private var displayObserver: NSObjectProtocol?
    private var appObserver: NSObjectProtocol?
    private var lastExternalApp: NSRunningApplication?
    private var returnApp: NSRunningApplication?
    private weak var returnWindow: NSWindow?
    private var durationTimer: Timer?
    private var restoringSelection = false
    private var presentedCount = 0

    private enum Pref {
        static let enabled = "StandaloneRadar.pet.enabled"
        static let name = "StandaloneRadar.pet.name"
        static let style = "StandaloneRadar.pet.style"
    }
    private var petEnabled: Bool { defaults.bool(forKey: Pref.enabled) }
    private var petName: String { defaults.string(forKey: Pref.name) ?? "小雷达" }
    private var petStyle: Int { min(2, max(0, defaults.integer(forKey: Pref.style))) }
    private var items: [StandaloneRadarFeed.Item] = []

    init(defaults: UserDefaults = .standard, onInvoke: @escaping (String, String, String) -> Void,
         onDiagnostics: @escaping () -> Void) {
        self.defaults = defaults
        self.onInvoke = onInvoke
        self.onDiagnostics = onDiagnostics
        super.init()
    }

    func start() {
        guard tray == nil else { return }
        buildTray()
        buildDetail()
        refresh()
        displayObserver = NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification,
                                                                 object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.layoutTray() }
        }
        let workspace = NSWorkspace.shared
        rememberExternal(workspace.frontmostApplication)
        appObserver = workspace.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification,
                                                               object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.rememberExternal(NSWorkspace.shared.frontmostApplication) }
        }
        showingTray = true
        tray?.orderFrontRegardless()
    }

    func stop() {
        if let displayObserver { NotificationCenter.default.removeObserver(displayObserver) }
        displayObserver = nil
        if let appObserver { NSWorkspace.shared.notificationCenter.removeObserver(appObserver) }
        appObserver = nil
        lastExternalApp = nil
        returnApp = nil
        returnWindow = nil
        durationTimer?.invalidate()
        durationTimer = nil
        dismissBanner()
        showingTray = false
        detail?.close()
        tray?.close()
        detail = nil
        tray = nil
        presentedCount = 0
        state = StandaloneRadarDisplayState()
        items = []
        hasUnreadReminder = false
        actionFeedback.isHidden = true
    }

    func receiveFeed(_ data: Data) {
        let selection = selectedItem
        guard state.receiveFeed(data) else { return }
        items = state.feed?.roots ?? []
        refresh(selection: selection)
    }

    func setDisconnected() {
        guard state.connected || state.idle else { return }
        state.setDisconnected()
        items = []
        refresh(selection: selectedItem)
    }

    /// No source authorized yet: the worker is healthy, so keep the entry point alive and say so.
    func setIdle() {
        guard state.setIdle() else { return }
        items = []
        refresh(selection: selectedItem)
    }

    func showSessions() { showDetail() }

    func showActionFailure(_ code: String) {
        let text: String
        switch code {
        case "NOT_AUTHORIZED", "PERMISSION_DENIED": text = "此来源未授权，请检查连接与诊断。"
        case "OFFLINE", "TIMEOUT": text = "来源暂时不可用，请重试。"
        case "UNSUPPORTED", "ACTION_UNAVAILABLE": text = "来源不再提供此动作。"
        default: text = "未能执行来源动作，请检查连接与诊断。"
        }
        actionFeedback.stringValue = text
        actionFeedback.isHidden = false
        if let detail {
            NSAccessibility.post(element: detail, notification: .announcementRequested,
                                 userInfo: [.announcement: text, .priority: NSAccessibilityPriorityLevel.high.rawValue])
        }
    }

    func receiveNotifications(_ data: Data) {
        let delivered = state.receiveNotifications(data)
        guard let latest = delivered.last else { return }
        hasUnreadReminder = true
        refreshReminder()
        refreshEntrypoints()
        let heading = delivered.count == 1 ? "新的任务提醒" : "\(delivered.count) 条新提醒"
        let announcement = "\(heading)，\(latest.title.prefix(120))"
        if showingTray { showBanner(heading: heading, latest: latest) }
        if let tray {
            NSAccessibility.post(element: tray, notification: .announcementRequested,
                                 userInfo: [.announcement: announcement, .priority: NSAccessibilityPriorityLevel.high.rawValue])
        }
    }

    private func showBanner(heading: String, latest: StandaloneRadarNotice) {
        guard let tray, let screen = tray.screen ?? NSScreen.main else { return }
        dismissBanner()
        let rect = screen.visibleFrame.insetBy(dx: 12, dy: 12)
        let width: CGFloat = min(330, rect.width)
        let height: CGFloat = 104
        let dropBelow = tray.frame.midY > rect.midY
        let bannerY = dropBelow ? max(rect.minY, tray.frame.minY - height - 8)
                                : max(rect.minY, min(tray.frame.maxY + 8, rect.maxY - height))
        let panel = NSPanel(contentRect: NSRect(x: max(rect.minX, min(tray.frame.maxX - width, rect.maxX - width)),
                                                 y: bannerY,
                                                 width: width, height: height),
                            styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.isReleasedWhenClosed = false
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.backgroundColor = .windowBackgroundColor
        panel.hasShadow = true
        panel.ignoresMouseEvents = true
        let title = NSTextField(labelWithString: heading)
        title.font = .systemFont(ofSize: 13, weight: .semibold)
        let body = NSTextField(wrappingLabelWithString: String(latest.title.prefix(120)) + " · " + String(latest.body.prefix(160)))
        body.maximumNumberOfLines = 3
        let labels = NSStackView(views: [title, body])
        labels.orientation = .vertical
        labels.alignment = .leading
        let content = NSView()
        content.setAccessibilityElement(false) // The tray announces the same notice once.
        content.addSubview(labels)
        labels.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            labels.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 14),
            labels.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -14),
            labels.centerYAnchor.constraint(equalTo: content.centerYAnchor),
            body.widthAnchor.constraint(equalTo: labels.widthAnchor)
        ])
        panel.contentView = content
        banner = panel
        panel.orderFrontRegardless()
        bannerTimer = Timer.scheduledTimer(withTimeInterval: 6, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated { self?.dismissBanner() }
        }
    }

    private func dismissBanner() {
        bannerTimer?.invalidate()
        bannerTimer = nil
        banner?.close()
        banner = nil
    }

    private func buildTray() {
        let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 240, height: 52),
                            styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.hidesOnDeactivate = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.isMovableByWindowBackground = true
        panel.isReleasedWhenClosed = false
        panel.setAccessibilityLabel("Agent Radar 悬浮入口")

        configure(capsule, #selector(showDetail))
        capsule.bezelStyle = .rounded
        capsule.font = .systemFont(ofSize: 13, weight: .semibold)
        capsule.lineBreakMode = .byTruncatingTail
        capsule.widthAnchor.constraint(equalToConstant: 240).isActive = true
        capsule.heightAnchor.constraint(equalToConstant: 44).isActive = true
        configure(pet, #selector(showDetail))
        pet.bezelStyle = .rounded
        pet.imagePosition = .imageLeft
        pet.font = .systemFont(ofSize: 11, weight: .medium)
        pet.widthAnchor.constraint(equalToConstant: 112).isActive = true
        pet.heightAnchor.constraint(equalToConstant: 44).isActive = true

        let stack = NSStackView(views: [pet, capsule])
        stack.spacing = 4
        stack.orientation = .horizontal
        let content = NSView()
        content.addSubview(stack)
        stack.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            stack.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -4),
            stack.centerYAnchor.constraint(equalTo: content.centerYAnchor)
        ])
        panel.contentView = content
        tray = panel
        layoutTray(reset: true)
    }

    private func layoutTray(reset: Bool = false) {
        guard let tray, let screen = tray.screen ?? NSScreen.main else { return }
        let region = screen.visibleFrame.insetBy(dx: 12, dy: 12)
        let width: CGFloat = petEnabled ? 364 : 248
        let x = reset ? region.maxX - width : tray.frame.maxX - width
        let y = reset ? region.maxY - 52 : tray.frame.minY
        tray.setFrame(NSRect(x: max(region.minX, min(x, region.maxX - width)),
                             y: max(region.minY, min(y, region.maxY - 52)), width: width, height: 52), display: true)
    }

    private func buildDetail() {
        let panel = StandaloneRadarDetailPanel(contentRect: NSRect(x: 0, y: 0, width: 460, height: 390),
                            styleMask: [.titled, .closable, .utilityWindow, .resizable], backing: .buffered, defer: false)
        panel.title = "Agent Radar · 会话"
        panel.minSize = NSSize(width: 410, height: 340)
        panel.isReleasedWhenClosed = false
        panel.delegate = self
        panel.hidesOnDeactivate = false
        panel.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]

        summary.font = .systemFont(ofSize: 14, weight: .semibold)
        reminderSummary.maximumNumberOfLines = 2
        empty.textColor = .secondaryLabelColor
        capabilityHint.maximumNumberOfLines = 2
        capabilityHint.textColor = .secondaryLabelColor
        let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("session"))
        column.resizingMask = .autoresizingMask
        table.addTableColumn(column)
        table.columnAutoresizingStyle = .uniformColumnAutoresizingStyle
        table.headerView = nil
        table.rowHeight = 49
        table.usesAlternatingRowBackgroundColors = true
        table.allowsEmptySelection = true
        table.setAccessibilityLabel("根会话列表")
        table.dataSource = self
        table.delegate = self
        rowScroll.documentView = table
        rowScroll.hasVerticalScroller = true
        rowScroll.autohidesScrollers = true
        rowScroll.borderType = .bezelBorder
        rowScroll.heightAnchor.constraint(greaterThanOrEqualToConstant: 100).isActive = true

        configure(resume, #selector(invokeResume))
        configure(open, #selector(invokeOpen))
        configure(diagnostics, #selector(showDiagnostics))
        configure(customize, #selector(showCustomization))
        configure(history, #selector(showHistory))
        let actions = NSStackView(views: [resume, open])
        let utilities = NSStackView(views: [diagnostics, customize, history])
        actionFeedback.maximumNumberOfLines = 2
        actionFeedback.isHidden = true
        let stack = NSStackView(views: [summary, reminderSummary, empty, rowScroll, actions, capabilityHint, actionFeedback, utilities])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 8
        let content = NSView()
        content.addSubview(stack)
        stack.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 16),
            stack.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -16),
            stack.topAnchor.constraint(equalTo: content.topAnchor, constant: 16),
            stack.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -16),
            summary.widthAnchor.constraint(lessThanOrEqualTo: stack.widthAnchor),
            rowScroll.widthAnchor.constraint(equalTo: stack.widthAnchor),
            reminderSummary.widthAnchor.constraint(lessThanOrEqualTo: stack.widthAnchor),
            capabilityHint.widthAnchor.constraint(lessThanOrEqualTo: stack.widthAnchor),
            actionFeedback.widthAnchor.constraint(lessThanOrEqualTo: stack.widthAnchor)
        ])
        panel.contentView = content
        panel.focusOrder = { [weak self] in
            guard let self else { return [] }
            return ([self.table] as [NSView]) +
                [self.resume, self.open, self.diagnostics, self.customize, self.history].filter { $0.isEnabled && !$0.isHiddenOrHasHiddenAncestor }
        }
        panel.autorecalculatesKeyViewLoop = false
        panel.initialFirstResponder = table
        table.nextKeyView = resume
        resume.nextKeyView = open
        open.nextKeyView = diagnostics
        diagnostics.nextKeyView = customize
        customize.nextKeyView = history
        history.nextKeyView = table
        detail = panel
    }

    private func configure(_ button: NSButton, _ action: Selector) {
        button.target = self
        button.action = action
        button.bezelStyle = .rounded
    }

    private var selectedItem: StandaloneRadarFeed.Item? {
        let row = table.selectedRow
        return items.indices.contains(row) ? items[row] : nil
    }

    private func refresh(selection: StandaloneRadarFeed.Item? = nil) {
        refreshEntrypoints()
        refreshReminder()
        summary.stringValue = state.summary
        if !state.connected && state.idle {
            empty.stringValue = "还没有接入任何来源。点「接入诊断…」→「发现并接入…」逐个授权。"
        } else {
            empty.stringValue = state.connected ? "暂无可显示的会话。" : "等待来源状态。可打开连接与诊断查看详情。"
        }
        empty.isHidden = !items.isEmpty
        restoringSelection = true
        table.reloadData()
        if let selection, let index = items.firstIndex(where: { $0.id == selection.id && $0.src == selection.src && $0.ref == selection.ref }) {
            table.selectRowIndexes(IndexSet(integer: index), byExtendingSelection: false)
        } else if presentedCount == 0 && !items.isEmpty {
            table.selectRowIndexes(IndexSet(integer: 0), byExtendingSelection: false)
        } else {
            table.deselectAll(nil)
        }
        restoringSelection = false
        presentedCount = items.count
        refreshActions()
    }

    private func refreshEntrypoints() {
        capsule.title = hasUnreadReminder ? "雷达 · 有提醒 · \(state.summary)" : "雷达 · \(state.summary)"
        capsule.toolTip = state.summary + "\n" + StandaloneRadarStatusMenu.keyboardHint
        capsule.setAccessibilityHelp(StandaloneRadarStatusMenu.keyboardHint)
        capsule.setAccessibilityLabel("雷达胶囊，\(state.summary)\(hasUnreadReminder ? "，有提醒" : "")")
        pet.isHidden = !petEnabled
        if petEnabled {
            let symbol = Self.PetIconKey(style: petStyle, waiting: state.petCaption == "等你处理", hasNotice: hasUnreadReminder)
            if petIconKey != symbol {
                petIconKey = symbol
                pet.image = Self.petImage(symbol)
            }
            pet.title = state.petCaption
            pet.toolTip = "\(petName) · \(state.summary)\n" + StandaloneRadarStatusMenu.keyboardHint
            pet.setAccessibilityHelp(StandaloneRadarStatusMenu.keyboardHint)
            pet.setAccessibilityLabel("\(petName)，雷达宠物，\(state.summary)\(hasUnreadReminder ? "，有提醒" : "")")
        }
    }

    private func refreshReminder() {
        if let latest = state.notices.last {
            let text = "最近提醒：\(latest.title) · \(latest.body)"
            reminderSummary.stringValue = String(text.prefix(240))
            reminderSummary.setAccessibilityLabel(reminderSummary.stringValue)
        } else {
            reminderSummary.stringValue = "本次运行还没有提醒"
            reminderSummary.setAccessibilityLabel(reminderSummary.stringValue)
        }
        history.isEnabled = !state.notices.isEmpty
    }

    private func refreshActions() {
        let item = selectedItem
        resume.isEnabled = item?.allows("resume", connected: state.connected) == true
        open.isEnabled = item?.allows("open", connected: state.connected) == true
        if item == nil {
            capabilityHint.stringValue = "选择会话可查看来源允许的动作。"
        } else if !state.connected || item?.status == "stale" {
            capabilityHint.stringValue = "状态已过期，暂不执行来源动作。"
        } else if !open.isEnabled && !resume.isEnabled {
            capabilityHint.stringValue = "此会话没有已验证的打开或恢复动作。"
        } else if item?.status == "needs-answer" || item?.status == "question" || item?.status == "waiting-input" ||
                    item?.status == "needs-approval" || item?.status == "approval" || item?.status == "waiting-approval" {
            capabilityHint.stringValue = "请回来源处理批准或回答。"
        } else {
            capabilityHint.stringValue = resume.isEnabled ? "返回会话定位到此会话；打开来源只启动应用。" : "仅打开来源；请在来源中选择会话。"
        }
    }

    private func rememberExternal(_ app: NSRunningApplication?) {
        if let app, app.processIdentifier != ProcessInfo.processInfo.processIdentifier, app.activationPolicy == .regular {
            lastExternalApp = app
        }
    }

    @objc private func showDetail() {
        guard let detail else { return }
        if !detail.isKeyWindow {
            let front = NSWorkspace.shared.frontmostApplication
            if NSApp.isActive, let key = NSApp.keyWindow, key !== detail {
                returnWindow = key
                returnApp = nil
            } else if !NSApp.isActive || returnApp == nil && returnWindow == nil {
                // Status menu tracking can transiently name a system accessory or this app as frontmost.
                rememberExternal(front)
                returnApp = lastExternalApp
                returnWindow = nil
            }
        }
        if !detail.isVisible, let screen = tray?.screen ?? NSScreen.main, let tray {
            let visible = screen.visibleFrame.insetBy(dx: 12, dy: 12)
            let frame = detail.frame
            // The capsule lives in the top strip, so the panel opens below it when it is in the upper half.
            let dropBelow = tray.frame.midY > visible.midY
            let y = dropBelow ? max(visible.minY, tray.frame.minY - frame.height - 8)
                              : max(visible.minY, min(tray.frame.maxY + 8, visible.maxY - frame.height))
            detail.setFrameOrigin(NSPoint(x: max(visible.minX, min(tray.frame.maxX - frame.width, visible.maxX - frame.width)),
                                         y: y))
        }
        if hasUnreadReminder {
            hasUnreadReminder = false
            dismissBanner()
            refreshEntrypoints()
        }
        let shouldSetInitialFocus = !detail.isKeyWindow
        NSApp.activate(ignoringOtherApps: true)
        detail.makeKeyAndOrderFront(nil)
        if shouldSetInitialFocus { detail.makeFirstResponder(items.isEmpty ? diagnostics : table) }
        if durationTimer == nil {
            durationTimer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
                MainActor.assumeIsolated { self?.refreshVisibleDurations() }
            }
        }
    }

    func windowWillClose(_ notification: Notification) {
        durationTimer?.invalidate()
        durationTimer = nil
        let previous = returnApp
        let sameApp = returnWindow
        returnApp = nil
        returnWindow = nil
        guard detail?.isKeyWindow == true, NSApp.isActive else { return }
        // Only restore when the user closed the focused panel, not after switching apps.
        DispatchQueue.main.async { [weak self, weak sameApp] in
            guard self?.detail?.isVisible == false, NSApp.isActive else { return }
            if let sameApp, sameApp.isVisible {
                sameApp.makeKeyAndOrderFront(nil)
            } else if NSApp.keyWindow == nil, let previous, !previous.isTerminated, !previous.isHidden {
                _ = previous.activate(options: [])
            }
        }
    }

    func numberOfRows(in tableView: NSTableView) -> Int { items.count }

    func tableViewSelectionDidChange(_ notification: Notification) {
        if !restoringSelection {
            actionFeedback.isHidden = true
            refreshActions()
        }
    }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        guard items.indices.contains(row) else { return nil }
        let identifier = NSUserInterfaceItemIdentifier("root-session")
        let cell = tableView.makeView(withIdentifier: identifier, owner: nil) as? SessionCell ?? SessionCell()
        cell.identifier = identifier
        cell.show(items[row], connected: state.connected)
        return cell
    }

    private func refreshVisibleDurations() {
        guard detail?.isVisible == true else { return }
        table.enumerateAvailableRowViews { rowView, index in
            guard self.items.indices.contains(index), let cell = rowView.view(atColumn: 0) as? SessionCell else { return }
            cell.show(self.items[index], connected: self.state.connected)
        }
    }

    @objc private func invokeResume() { invoke("resume") }
    @objc private func invokeOpen() { invoke("open") }
    private func invoke(_ action: String) {
        guard let item = selectedItem, item.allows(action, connected: state.connected) else { return }
        actionFeedback.isHidden = true
        onInvoke(item.src, action, item.ref)
    }
    @objc private func showDiagnostics() { onDiagnostics() }

    @objc private func showCustomization() {
        guard let detail, detail.attachedSheet == nil else { return }
        let enabled = NSButton(checkboxWithTitle: "在胶囊旁显示宠物", target: nil, action: nil)
        enabled.state = petEnabled ? .on : .off
        let name = NSTextField(string: petName)
        name.setAccessibilityLabel("宠物名字")
        let style = NSPopUpButton(frame: .zero, pullsDown: false)
        style.setAccessibilityLabel("宠物造型")
        style.addItems(withTitles: ["小狐", "圆耳", "长耳"])
        style.selectItem(at: petStyle)
        let inputs = NSStackView(views: [enabled, NSTextField(labelWithString: "名字"), name,
                                        NSTextField(labelWithString: "造型"), style])
        inputs.orientation = .vertical
        inputs.alignment = .leading
        inputs.spacing = 6
        let controls = NSView(frame: NSRect(x: 0, y: 0, width: 240, height: 136))
        controls.addSubview(inputs)
        inputs.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            inputs.leadingAnchor.constraint(equalTo: controls.leadingAnchor),
            inputs.trailingAnchor.constraint(equalTo: controls.trailingAnchor),
            inputs.topAnchor.constraint(equalTo: controls.topAnchor),
            name.widthAnchor.constraint(equalToConstant: 220)
        ])
        let alert = NSAlert()
        alert.messageText = "宠物外观"
        alert.informativeText = "宠物和胶囊打开同一份会话与提醒；关闭宠物不影响胶囊。"
        alert.addButton(withTitle: "保存")
        alert.addButton(withTitle: "取消")
        alert.accessoryView = controls
        alert.beginSheetModal(for: detail) { [weak self] response in
            guard let self, response == .alertFirstButtonReturn else { return }
            let clean = String(name.stringValue.trimmingCharacters(in: .whitespacesAndNewlines).prefix(24))
            self.defaults.set(clean.isEmpty ? "小雷达" : clean, forKey: Pref.name)
            self.defaults.set(enabled.state == .on, forKey: Pref.enabled)
            self.defaults.set(max(0, style.indexOfSelectedItem), forKey: Pref.style)
            self.refreshEntrypoints()
            self.layoutTray()
        }
    }

    @objc private func showHistory() {
        guard let detail, detail.attachedSheet == nil else { return }
        let alert = NSAlert()
        alert.messageText = "本次运行的最近提醒"
        alert.addButton(withTitle: "关闭")
        let scroll = NSScrollView(frame: NSRect(x: 0, y: 0, width: 360, height: 210))
        scroll.hasVerticalScroller = true
        scroll.borderType = .bezelBorder
        let text = NSTextView(frame: scroll.bounds)
        text.isEditable = false
        text.isRichText = false
        text.setAccessibilityLabel("提醒记录，最新在前")
        text.isVerticallyResizable = true
        text.autoresizingMask = [.width]
        text.textContainer?.widthTracksTextView = true
        text.textContainerInset = NSSize(width: 8, height: 8)
        text.font = .systemFont(ofSize: 13)
        text.string = state.notices.reversed().map {
            "\(String($0.title.prefix(120)))\n\(String($0.body.prefix(400)))"
        }.joined(separator: "\n\n")
        scroll.documentView = text
        alert.accessoryView = scroll
        alert.beginSheetModal(for: detail)
    }

    private struct PetIconKey: Equatable {
        let style: Int
        let waiting: Bool
        let hasNotice: Bool
    }
    private var petIconKey: PetIconKey?

    // Original AppKit paths. Static by design: no motion or global input hook.
    private static func petImage(_ key: PetIconKey) -> NSImage {
        let image = NSImage(size: NSSize(width: 26, height: 26), flipped: false) { rect in
            NSColor.labelColor.setStroke()
            NSColor.labelColor.setFill()
            let center = NSBezierPath(roundedRect: NSRect(x: 4, y: 4, width: 18, height: 14), xRadius: 6, yRadius: 6)
            center.lineWidth = 1.6
            center.stroke()
            for x in [CGFloat(6), 16] {
                let ear: NSBezierPath
                if key.style == 0 {
                    ear = NSBezierPath()
                    ear.move(to: NSPoint(x: x, y: 17))
                    ear.line(to: NSPoint(x: x + 1, y: 23))
                    ear.line(to: NSPoint(x: x + 5, y: 18))
                } else {
                    let h: CGFloat = key.style == 1 ? 5 : 8
                    ear = NSBezierPath(roundedRect: NSRect(x: x, y: 17, width: 4, height: h), xRadius: 2, yRadius: 2)
                }
                ear.lineWidth = 1.6
                ear.stroke()
            }
            for x in [CGFloat(8), 15] {
                NSBezierPath(ovalIn: NSRect(x: x, y: 10, width: 3, height: key.waiting ? 4 : 2)).fill()
            }
            if key.hasNotice {
                NSBezierPath(ovalIn: NSRect(x: 22, y: 20, width: 4, height: 4)).fill()
            }
            return rect.width > 0
        }
        image.isTemplate = true
        return image
    }

    private final class SessionCell: NSTableCellView {
        private let title = NSTextField(labelWithString: "")
        private let subtitle = NSTextField(labelWithString: "")

        override init(frame: NSRect = .zero) {
            super.init(frame: frame)
            title.lineBreakMode = .byTruncatingTail
            subtitle.lineBreakMode = .byTruncatingTail
            subtitle.textColor = .secondaryLabelColor
            title.font = .systemFont(ofSize: 13, weight: .medium)
            subtitle.font = .systemFont(ofSize: 11)
            title.setAccessibilityElement(false)
            subtitle.setAccessibilityElement(false)
            setAccessibilityElement(true)
            setAccessibilityRole(.cell)
            let labels = NSStackView(views: [title, subtitle])
            labels.orientation = .vertical
            labels.alignment = .leading
            labels.spacing = 3
            addSubview(labels)
            labels.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([
                labels.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 8),
                labels.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -8),
                labels.centerYAnchor.constraint(equalTo: centerYAnchor),
                title.widthAnchor.constraint(lessThanOrEqualTo: labels.widthAnchor),
                subtitle.widthAnchor.constraint(lessThanOrEqualTo: labels.widthAnchor)
            ])
        }
        required init?(coder: NSCoder) { nil }

        func show(_ item: StandaloneRadarFeed.Item, connected: Bool) {
            let heading = item.title.isEmpty ? "无标题" : item.title
            let status = item.statusText(connected: connected)
            let duration = item.durationText(connected: connected)
            title.stringValue = heading
            subtitle.stringValue = "\(item.source) · \(status) · \(duration)"
            setAccessibilityLabel("\(item.source) · \(heading) · \(status) · \(duration)")
        }
    }
}
