import AppKit

enum RadarUpdateCheck {
    struct Release: Decodable {
        struct Asset: Decodable {
            let name: String
            let browser_download_url: String
        }
        let tag_name: String
        let body: String?
        let draft: Bool
        let prerelease: Bool
        let assets: [Asset]
    }
    struct Result {
        let message: String
        var download: URL? = nil
        var releasePage: URL? = nil
    }
    static let endpoint = URL(string: "https://api.github.com/repos/pawsey0319/agent-radar/releases/latest")!
    static let latestPage = URL(string: "https://github.com/pawsey0319/agent-radar/releases/latest")!
    private static let releaseTagPrefix = "/pawsey0319/agent-radar/releases/tag/"

    private final class NoRedirect: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }

    static func request(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.urlCredentialStorage = nil
        configuration.timeoutIntervalForResource = 15
        let session = URLSession(configuration: configuration, delegate: NoRedirect(), delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        return (data, http)
    }

    static func version(_ raw: String) -> [Int]? {
        let value = raw.hasPrefix("v") ? String(raw.dropFirst()) : raw
        let parts = value.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 3 else { return nil }
        var numbers: [Int] = []
        for part in parts {
            guard !part.isEmpty, part.count <= 9, part.utf8.allSatisfy({ $0 >= 48 && $0 <= 57 }),
                  let number = Int(part) else { return nil }
            numbers.append(number)
        }
        return numbers
    }

    static func evaluate(data: Data, current: String, architecture: String) throws -> Result {
        guard data.count <= 1_000_000, let installed = version(current) else { throw URLError(.cannotParseResponse) }
        let release = try JSONDecoder().decode(Release.self, from: data)
        guard !release.draft, !release.prerelease, let latest = version(release.tag_name) else { throw URLError(.cannotParseResponse) }
        guard installed.lexicographicallyPrecedes(latest) else {
            return Result(message: "当前版本 \(current)，已是最新正式版。", download: nil)
        }
        let tag = release.tag_name
        let compatible = release.assets.compactMap { asset -> URL? in
            let name = asset.name.lowercased()
            guard (name.hasSuffix(".zip") || name.hasSuffix(".dmg")),
                  name.contains("mac") || name.contains("darwin"),
                  name.contains(architecture.lowercased()) || name.contains("universal"),
                  !name.contains(".."), !name.contains("/"), !name.contains("\\"),
                  let url = URL(string: asset.browser_download_url), url.scheme == "https",
                  url.host == "github.com", url.user == nil, url.password == nil, url.port == nil,
                  url.query == nil, url.fragment == nil,
                  url.path == "/pawsey0319/agent-radar/releases/download/\(tag)/\(asset.name)" else { return nil }
            return url
        }
        let notes = String(String.UnicodeScalarView((release.body ?? "").unicodeScalars.filter { !CharacterSet.controlCharacters.contains($0) }).prefix(220))
        let detail = notes.isEmpty ? "" : "\n更新说明：\(notes)"
        if compatible.count == 1 {
            return Result(message: "发现新版本 \(tag)（当前 \(current)）。\(detail)", download: compatible[0])
        }
        return Result(message: "发现新版本 \(tag)（当前 \(current)），暂无可确定的兼容安装包。\(detail)", download: nil)
    }

    static func response(data: Data, status: Int, current: String, architecture: String) throws -> Result {
        if status == 404 { return Result(message: "暂无可用正式版本，或发布信息暂时无法访问。", download: nil) }
        guard status == 200 else { throw URLError(.badServerResponse) }
        return try evaluate(data: data, current: current, architecture: architecture)
    }

    @MainActor static func check(current: String, architecture: String,
                                 send: @MainActor (URLRequest) async throws -> (Data, HTTPURLResponse) = request) async throws -> Result {
        guard let installed = version(current) else { throw URLError(.cannotParseResponse) }
        var api = URLRequest(url: endpoint, timeoutInterval: 15)
        api.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
        let (data, http) = try await send(api)
        guard http.url == endpoint else { throw URLError(.badServerResponse) }
        let limited = http.statusCode == 429 || (http.statusCode == 403 &&
            (http.value(forHTTPHeaderField: "X-RateLimit-Remaining") == "0" || http.value(forHTTPHeaderField: "Retry-After") != nil))
        guard limited else { return try response(data: data, status: http.statusCode, current: current, architecture: architecture) }

        let unavailable = Result(message: "GitHub API 请求已达上限，发布页也未能确认版本。请稍后重试，或打开发布页查看。",
                                 releasePage: latestPage)
        do {
            var page = URLRequest(url: latestPage, timeoutInterval: 15)
            page.httpMethod = "HEAD"
            let (_, redirect) = try await send(page)
            guard redirect.url == latestPage, [301, 302, 303, 307, 308].contains(redirect.statusCode),
                  let location = redirect.value(forHTTPHeaderField: "Location"),
                  let target = URL(string: location, relativeTo: latestPage)?.absoluteURL,
                  let parts = URLComponents(url: target, resolvingAgainstBaseURL: false), parts.scheme == "https",
                  parts.host == "github.com", parts.user == nil, parts.password == nil, parts.port == nil,
                  parts.query == nil, parts.fragment == nil, parts.percentEncodedPath.hasPrefix(releaseTagPrefix) else { return unavailable }
            let tag = String(parts.percentEncodedPath.dropFirst(releaseTagPrefix.count))
            guard tag.hasPrefix("v"), let latest = version(tag) else { return unavailable }
            guard installed.lexicographicallyPrecedes(latest) else {
                return Result(message: "当前版本 \(current)，已是最新正式版（由 GitHub 发布页确认）。")
            }
            return Result(message: "发现新版本 \(tag)（当前 \(current)）。GitHub API 暂时限流，请到发布页查看安装包。", releasePage: target)
        } catch is CancellationError { throw CancellationError() }
        catch { return unavailable }
    }
}

private func sourceName(_ src: String, _ client: String?) -> String {
    switch src {
    case "claude", "claude-code": return "Claude Code CLI"
    case "claude-desktop": return "Claude Desktop"
    case "codex": return client == "desktop" ? "Codex Desktop" : (client == "cli" ? "Codex CLI" : "Codex")
    case "workbuddy": return "WorkBuddy"
    case "dumate": return "DuMate"
    case "dsh": return "DeepSeek Harness"
    default: return src
    }
}

private func sessionTitle(_ title: String) -> String {
    let clean = title.trimmingCharacters(in: .whitespacesAndNewlines)
    return clean.isEmpty || clean == "Agent session" ? "无标题" : clean
}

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
        let updatedAt: Double?
        let runningBy: String?
        let turnKey: String?
        let instanceId: String?
        let client: String?
        struct Progress: Decodable, Equatable {
            let done: Int
            let total: Int
            let current: String?
        }
        let progress: Progress?
        let children: [Child]?

        struct Child: Decodable, Equatable {
            let title: String
            let status: String
        }

        var panelPriority: Int {
            switch status {
            case "needs-answer": 0
            case "needs-approval": 1
            case "failed": 2
            case "running": 3
            case "done": 5
            default: 4
            }
        }

        var source: String { sourceName(src, client) }
        var caption: String { sessionTitle(title) }

        func matches(_ other: Self) -> Bool {
            src == other.src && id == other.id && instanceId == other.instanceId && ref == other.ref && turnKey == other.turnKey &&
                (!result || (status == other.status && finishedAt == other.finishedAt))
        }

        func statusText(connected: Bool) -> String {
            connected ? Self.statusText(status) : "状态已过期"
        }

        static func statusText(_ status: String) -> String {
            switch status {
            case "running": return "进行中"
            case "needs-approval", "approval", "waiting-approval": return "等你批准"
            case "needs-answer", "question", "waiting-input": return "等你回答"
            case "done", "completed": return "已完成"
            case "failed": return "失败"
            case "cancelled", "canceled": return "已取消"
            case "stale": return "状态已过期"
            case "unknown": return "状态待确认"
            case "queued": return "排队中"
            case "starting": return "启动中"
            case "waiting": return "等待中"
            default: return "状态未知"
            }
        }

        func summary(connected: Bool) -> String {
            var fields = [source, statusText(connected: connected)]
            if connected && status != "stale" {
                if let progress {
                    fields.append((result ? "最近观测 " : "已完成 ") + "\(progress.done)/\(progress.total)")
                    if let current = progress.current { fields.append((result ? "当时：" : "当前：") + current) }
                } else if let rows = children, !rows.isEmpty {
                    let done = rows.filter { ["done", "completed"].contains($0.status) }.count
                    fields.append("已完成 \(done)/\(rows.count)")
                    if !result, let current = rows.first(where: { $0.status == "running" && !$0.title.isEmpty && $0.title != "Agent session" }) { fields.append("当前：" + current.title) }
                } else if let activity { fields.append(activity) }
                else if durationText(connected: true) != "时长未知" { fields.append(durationText(connected: true)) }
            }
            return fields.joined(separator: " · ")
        }

        var activity: String? {
            guard src == "dsh", status == "running" else { return nil }
            switch runningBy {
            case "turn": return "会话处理中"
            case "team": return "团队执行中"
            case "job": return "后台任务运行中"
            case "children": return "子任务运行中"
            default: return nil
            }
        }

        var result: Bool { ["done", "completed", "failed", "canceled", "cancelled"].contains(status) }

        func detailText(connected: Bool) -> String {
            var fields = [statusText(connected: connected)]
            if connected, let activity { fields.append(activity) }
            if connected, let progress {
                fields.append((result ? "最近观测 " : "已完成 ") + "\(progress.done)/\(progress.total)")
                if let current = progress.current { fields.append(current) }
            }
            let duration = durationText(connected: connected)
            if duration != "时长未知" { fields.append(duration) }
            if let value = finishedAt ?? updatedAt, value.isFinite, value > 0, value < 253_402_300_800_000 {
                let date = Date(timeIntervalSince1970: value / 1000)
                let format = Calendar.current.isDateInToday(date) ? "HH:mm:ss" : "MM-dd HH:mm:ss"
                let clock = DateFormatter()
                clock.locale = Locale(identifier: "en_US_POSIX")
                clock.dateFormat = format
                fields.append((result && finishedAt != nil ? "结束于 " : "最近观测 ") + clock.string(from: date))
            }
            return fields.joined(separator: " · ")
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
            // DSH's read-only feed has no authoritative session start timestamp.
            guard src != "dsh" else { return "时长未知" }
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

    // Safety requests have their own row. They are never counted as running roots.
    var displayRows: [Item] { items.filter {
        !$0.id.isEmpty && !$0.src.isEmpty && ($0.kind == "session" ||
            ($0.kind == "approval" && $0.src == "workbuddy" && $0.status == "needs-approval" && $0.actions.isEmpty))
    } }

    var summary: String {
        let entries = [(counts.approvals ?? 0, "等批准"), (counts.questions ?? 0, "等回答"),
                       (counts.running, "进行中"), (counts.failed ?? 0, "失败"), (counts.doneUnread ?? 0, "已完成")]
        let present = entries.filter { $0.0 > 0 }.map { "\($0.0) \($0.1)" }
        return present.isEmpty ? "暂无任务" : present.joined(separator: " · ")
    }
}

struct StandaloneRadarCompletion: Codable, Equatable, Hashable {
    let src: String
    let id: String
    let finishedAt: Double
    let turnKey: String?
    let instanceId: String?

    init?(item: StandaloneRadarFeed.Item) {
        guard item.status == "done", let finishedAt = item.finishedAt else { return nil }
        self.src = item.src
        self.id = item.id
        self.finishedAt = finishedAt
        self.turnKey = item.turnKey
        self.instanceId = item.instanceId
    }
}

struct StandaloneRadarActionTarget: Equatable, Sendable {
    let id: String
    let instanceId: String?
    let turnKey: String?

    init(_ item: StandaloneRadarFeed.Item) {
        id = item.id
        instanceId = item.instanceId
        turnKey = item.turnKey
    }

    // Missing is not a wildcard. The worker must check both nullable fields.
    var expected: [String: Any] {
        ["id": id, "instanceId": instanceId as Any? ?? NSNull(), "turnKey": turnKey as Any? ?? NSNull()]
    }
}

struct StandaloneRadarNotice: Decodable, Equatable {
    struct Target: Decodable, Equatable {
        let id: String
        let status: String
        let updatedAt: Double
        let turnKey: String?
        let instanceId: String?
    }
    let id: String
    let src: String
    let title: String
    let body: String
    let completion: StandaloneRadarCompletion?
    let target: Target?
    let client: String?

    var heading: String {
        switch target?.status {
        case "needs-answer": return "等你回答"
        case "needs-approval": return "需批准"
        case "failed": return "任务失败"
        case "canceled": return "任务已取消"
        default:
            guard completion != nil else { return "任务提醒" }
            if src == "dsh" { return "会话完成" }
            let source = ["claude-code": "Claude Code", "claude-desktop": "Claude Desktop", "dumate": "DuMate", "workbuddy": "WorkBuddy", "codex": "Codex"][src] ?? src
            return source + " 任务完成"
        }
    }
    var priority: Int {
        switch target?.status {
        case "failed": return 0
        case "needs-answer", "needs-approval": return 1
        default: return 2
        }
    }
    var lifetime: TimeInterval { target?.status == "failed" || target?.status == "needs-answer" ? 60 : (target != nil || completion != nil ? 30 : 6) }
    var resultLabel: String {
        switch target?.status {
        case "failed": return "执行失败"
        case "done": return "已完成"
        case "canceled": return "已取消"
        default: return completion == nil ? heading : "已完成"
        }
    }
    var sourceLabel: String { sourceName(src, client) }
    var caption: String { sessionTitle(title) }
}

/// Product identity is independent of navigation capability. Never infer a CLI from
/// a missing desktop target or recover a path from a task title.
@MainActor private enum RadarSourceIcon {
    private static var cache: [String: NSImage] = [:]
    static func image(_ src: String, client: String?, status: String) -> NSImage {
        let key = sourceName(src, client) + ":" + status
        if let cached = cache[key] { return cached }
        let identity: (bundle: String?, glyph: String, tint: NSColor)
        switch src {
        case "claude-code", "claude": identity = (nil, "terminal.fill", .systemOrange)
        case "claude-desktop": identity = ("com.anthropic.claudefordesktop", "sun.max.fill", .systemOrange)
        case "codex" where client == "cli": identity = (nil, "chevron.left.forwardslash.chevron.right", .systemCyan)
        case "codex": identity = (client == "desktop" ? "com.openai.codex" : nil, "hexagon", .systemIndigo)
        case "dsh": identity = ("com.deepseek.dsh", "waveform.path.ecg", .systemBlue)
        case "dumate": identity = ("com.baidu.qianfan.desktop", "circle.hexagongrid.fill", .systemTeal)
        case "workbuddy": identity = ("com.tencent.workbuddy.mac", "square.stack.3d.up.fill", .systemBlue)
        default: identity = (nil, "square.dashed", .systemGray)
        }
        let result = NSImage(size: NSSize(width: 32, height: 32))
        result.lockFocus()
        func symbol(_ name: String, _ color: NSColor, _ rect: NSRect) {
            NSImage(systemSymbolName: name, accessibilityDescription: nil)?
                .withSymbolConfiguration(.init(paletteColors: [color]))?.draw(in: rect)
        }
        let bounds = NSRect(x: 0, y: 3, width: 29, height: 29)
        if let bundle = identity.bundle, let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle),
           url.isFileURL, url.pathExtension == "app" {
            NSWorkspace.shared.icon(forFile: url.path).draw(in: bounds)
        } else {
            identity.tint.withAlphaComponent(0.22).setFill()
            NSBezierPath(roundedRect: bounds, xRadius: 7, yRadius: 7).fill()
            symbol(identity.glyph, identity.tint, bounds.insetBy(dx: 5, dy: 6))
        }
        let badge: (String, NSColor)
        switch status {
        case "needs-approval": badge = ("hand.raised.fill", .systemOrange)
        case "needs-answer": badge = ("questionmark", .systemYellow)
        case "failed": badge = ("exclamationmark", .systemRed)
        case "done": badge = ("checkmark", .systemMint)
        case "running": badge = ("play.fill", .systemCyan)
        default: badge = ("minus", .lightGray)
        }
        let dot = NSRect(x: 18, y: 0, width: 14, height: 14)
        NSColor(white: 0.07, alpha: 1).setFill(); NSBezierPath(ovalIn: dot).fill()
        badge.1.setFill(); NSBezierPath(ovalIn: dot.insetBy(dx: 1, dy: 1)).fill()
        symbol(badge.0, .black, dot.insetBy(dx: 3, dy: 3))
        result.unlockFocus()
        cache[key] = result
        return result
    }
}

@MainActor private final class RadarNoticeView: NSView {
    let notice: StandaloneRadarNotice
    var onClick: (() -> Void)?
    var folded = 0 { didSet { needsDisplay = true } }
    let summary: String
    var actionLabel: String { didSet { updateLabel(); needsDisplay = true } }
    var redact = false { didSet { updateLabel(); needsDisplay = true } }
    var caption: String { redact ? "已隐藏会话名" : notice.caption }
    init(_ notice: StandaloneRadarNotice, summary: String, action: String) {
        self.summary = summary
        self.actionLabel = action
        self.notice = notice
        super.init(frame: NSRect(x: 0, y: 0, width: 320, height: 88))
        setAccessibilityElement(true)
        setAccessibilityRole(.button)
        updateLabel()
    }
    private func updateLabel() {
        setAccessibilityLabel([notice.sourceLabel, notice.resultLabel, caption, redact ? "" : summary, actionLabel].filter { !$0.isEmpty }.joined(separator: "，"))
        toolTip = [caption, actionLabel].joined(separator: " · ")
    }
    required init?(coder: NSCoder) { nil }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) { if event.clickCount == 1 { onClick?() } }
    override func accessibilityPerformPress() -> Bool { onClick?(); return true }
    override func draw(_ dirtyRect: NSRect) {
        let accent: NSColor
        switch notice.target?.status {
        case "needs-approval": accent = .systemOrange
        case "needs-answer": accent = .systemYellow
        case "failed": accent = .systemRed
        case "canceled": accent = .lightGray
        default: accent = .systemMint
        }
        let path = NSBezierPath(roundedRect: bounds.insetBy(dx: 1, dy: 1), xRadius: 14, yRadius: 14)
        NSColor(calibratedWhite: 0.105, alpha: 0.99).setFill(); path.fill()
        accent.withAlphaComponent(notice.priority == 0 ? 0.095 : 0.045).setFill(); path.fill()
        accent.withAlphaComponent(0.55).setStroke(); path.lineWidth = 1; path.stroke()
        accent.setFill()
        NSBezierPath(roundedRect: NSRect(x: 9, y: 15, width: 3, height: 58), xRadius: 1.5, yRadius: 1.5).fill()
        let config = NSImage.SymbolConfiguration(paletteColors: [accent])
        RadarSourceIcon.image(notice.src, client: notice.client, status: notice.target?.status ?? "done")
            .draw(in: NSRect(x: 18, y: 54, width: 27, height: 27))
        func text(_ value: String, _ rect: NSRect, _ font: NSFont, _ color: NSColor, right: Bool = false) {
            let style = NSMutableParagraphStyle(); style.lineBreakMode = .byTruncatingTail
            style.alignment = right ? .right : .left
            (value as NSString).draw(in: rect, withAttributes: [.font: font, .foregroundColor: color, .paragraphStyle: style])
        }
        text(notice.resultLabel, NSRect(x: 50, y: 58, width: 96, height: 19), .systemFont(ofSize: 13, weight: .bold), accent)
        let suffix = folded > 0 ? "  ·  +" + String(folded) : ""
        text(notice.sourceLabel + suffix, NSRect(x: 149, y: 59, width: 154, height: 17), .systemFont(ofSize: 11, weight: .medium), .lightGray, right: true)
        text(caption, NSRect(x: 22, y: 31, width: 281, height: 23), .systemFont(ofSize: 15, weight: .semibold), .white)
        let detail = redact ? "" : summary.components(separatedBy: " · ").dropFirst(2).joined(separator: " · ")
        text([actionLabel, detail].filter { !$0.isEmpty }.joined(separator: " · "), NSRect(x: 22, y: 10, width: 260, height: 17), .systemFont(ofSize: 11), NSColor(calibratedWhite: 0.82, alpha: 1))
        NSImage(systemSymbolName: "arrow.up.right", accessibilityDescription: nil)?.withSymbolConfiguration(config)?
            .draw(in: NSRect(x: 289, y: 12, width: 13, height: 13))
    }
}

struct StandaloneRadarCapsule: Equatable {
    enum Tone: Hashable { case starting, unavailable, disconnected, idle, running, done, failed, approval, question }
    let digit: String
    let partial: Bool
    let tone: Tone
    let badges: [Tone]
    let pill: String?

    init(counts: StandaloneRadarFeed.Counts?, idle: Bool, offline: Bool, hasCompletion: Bool, items: [StandaloneRadarFeed.Item] = [], incomplete: Bool = false) {
        partial = incomplete && counts != nil && !offline
        guard let counts, !offline else {
            digit = offline ? "—" : (idle ? "+" : "…")
            tone = offline ? .disconnected : (idle ? .unavailable : .starting)
            badges = []
            pill = nil
            return
        }
        digit = incomplete && counts.running == 0 ? "—" : (counts.running > 99 ? "99+" : String(max(0, counts.running)))
        let states: [(Tone, Bool)] = [(.question, (counts.questions ?? 0) > 0), (.approval, (counts.approvals ?? 0) > 0),
                                     (.failed, (counts.failed ?? 0) > 0), (.done, hasCompletion)]
        let active = states.filter { $0.1 }.map { $0.0 }
        tone = active.first ?? (counts.running > 0 ? .running : (incomplete ? .disconnected : .idle))
        badges = Array(active.dropFirst())
        let status: String, prefix: String
        switch tone {
        case .question:
            status = "needs-answer"
            let n = counts.questions ?? 0
            prefix = n > 1 ? "等回答(\(n))" : "等回答"
        case .approval: status = "needs-approval"; prefix = "要批准"
        case .failed: status = "failed"; prefix = "失败"
        default: pill = nil; return
        }
        // Only use projected titles of the winning status, never request bodies or another task's title.
        let title = items.lazy.filter { $0.status == status }.compactMap { item -> String? in
            let title = item.title.split(whereSeparator: \.isWhitespace).joined(separator: " ")
            switch (item.src, title) {
            case (_, ""), (_, "Agent session"), ("dsh", "无标题"), ("dsh", "DSH 进行中的会话"),
                 ("claude-code", "Claude Code"):
                return nil
            case ("workbuddy", "WorkBuddy 等待批准"): return "WorkBuddy"
            default: return title
            }
        }.first
        let first = title.map { value -> String in
            let head = value.prefix { !"。！？!?；;".contains($0) }
            return String((head.isEmpty ? value[...] : head).prefix(80))
        }
        pill = first.map { prefix + "：" + $0 } ?? prefix
    }
}

struct StandaloneRadarCompactLayout {
    static let circle: CGFloat = 56
    static let pillHeight: CGFloat = 44
    static let pillInset: CGFloat = 12
    static let pillDot: CGFloat = 8
    static let pillGap: CGFloat = 8
    static let pillGlyph: CGFloat = 18
    static let pillChrome = 2 * (pillInset + pillGap) + pillDot + pillGlyph
    let frame: NSRect
    let capsuleSize: NSSize
    let circleOrigin: NSPoint

    init(origin: NSPoint, region: NSRect, pillWidth: CGFloat?, horizontal: Bool = false) {
        let width = min(pillWidth ?? (horizontal ? 104 : Self.circle), region.width)
        let height = pillWidth == nil && !horizontal ? Self.circle : Self.pillHeight
        let x = max(region.minX, min(origin.x, region.maxX - Self.circle))
        let y = max(region.minY, min(origin.y, region.maxY - Self.circle))
        circleOrigin = NSPoint(x: x, y: y)
        capsuleSize = NSSize(width: width, height: height)
        let rightward = x, leftward = x + Self.circle - width
        let preferLeft = x + Self.circle / 2 >= region.midX
        let preferred = preferLeft ? leftward : rightward
        let alternative = preferLeft ? rightward : leftward
        func fits(_ leading: CGFloat) -> Bool { leading >= region.minX && leading + width <= region.maxX }
        let leading = fits(preferred) ? preferred : fits(alternative) ? alternative : preferred
        frame = NSRect(x: max(region.minX, min(leading, region.maxX - width)),
                       y: max(region.minY, min(y + (Self.circle - height) / 2, region.maxY - height)),
                       width: width, height: height)
    }
}

private struct StandaloneRadarDismissal: Codable, Hashable {
    let src: String
    let id: String
    let status: String
    let finishedAt: Double
    let turnKey: String?
    let instanceId: String?

    init?(_ item: StandaloneRadarFeed.Item) {
        guard ["done", "failed"].contains(item.status), let finish = item.finishedAt, finish.isFinite, finish > 0 else { return nil }
        src = item.src; id = item.id; status = item.status; finishedAt = finish; turnKey = item.turnKey; instanceId = item.instanceId
    }
}

private struct StandaloneRadarCompletionBook: Codable {
    struct Entry: Codable { let key: StandaloneRadarCompletion; var seen: Bool }
    var entries: [Entry] = []

    mutating func add(_ key: StandaloneRadarCompletion) {
        guard !entries.contains(where: { $0.key == key }) else { return }
        entries.append(Entry(key: key, seen: false))
        if entries.count > 512 { entries.removeFirst(entries.count - 512) }
    }

    mutating func see(_ keys: Set<StandaloneRadarCompletion>) -> Bool {
        var changed = false
        for index in entries.indices where !entries[index].seen && keys.contains(entries[index].key) {
            entries[index].seen = true
            changed = true
        }
        return changed
    }
}

struct StandaloneRadarDisplayState {
    private(set) var feed: StandaloneRadarFeed?
    private(set) var connected = false
    /// Worker answered but no source is delivering tasks: reachable, not broken.
    private(set) var idle = false
    private(set) var offline = false
    private var seenNoticeIDs: Set<String> = []
    private var noticeIDOrder: [String] = []

    var summary: String {
        guard connected, let feed else {
            if idle { return "未接入来源" }
            return offline ? "已断开 · 状态已过期" : "正在读取状态"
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
        offline = false
        return changed
    }

    /// No source is delivering tasks, but the worker is healthy.
    @discardableResult mutating func setIdle() -> Bool {
        let changed = connected || feed != nil || !idle
        connected = false
        feed = nil
        idle = true
        offline = false
        return changed
    }

    mutating func setDisconnected() { connected = false; idle = false; offline = true }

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
        return delivered
    }
}

/// Per-install settings. Keeping these separate from the delivery ledger means a
/// muted batch can never be replayed by a later preference change.
struct RadarPreferences: Codable, Equatable {
    var horizontal = false
    var intensity = 2
    var popups = true
    var sounds = true
    var categories: Set<String> = ["done", "failed", "needs-answer", "needs-approval", "canceled"]
    var focus = false
    var startMinute = 22 * 60
    var endMinute = 8 * 60
    var hideNoticeTitles = false

    func isQuiet(at date: Date) -> Bool {
        guard focus else { return false }
        let now = Calendar.current.dateComponents([.hour, .minute], from: date)
        let minute = (now.hour ?? 0) * 60 + (now.minute ?? 0)
        return startMinute < endMinute ? (startMinute..<endMinute).contains(minute) :
            minute >= startMinute || minute < endMinute
    }
    func permits(_ notice: StandaloneRadarNotice) -> Bool {
        categories.contains(notice.target?.status ?? "done")
    }
}

/// Native system status menu, shared by all floating appearances. No event tap or hotkey.
@MainActor
final class StandaloneRadarStatusMenu: NSObject, NSMenuDelegate {
    static let keyboardHint = "键盘：用 macOS 的「将焦点移到状态菜单」（通常 Control–F8，部分键盘需 Fn），使用方向键选择 Radar → 打开雷达会话，按 Return。"
    private let item: NSStatusItem
    private let onSessions: () -> Void
    private let onDiagnostics: () -> Void
    private let onQuit: () -> Void
    init(onSessions: @escaping () -> Void, onDiagnostics: @escaping () -> Void,
         onQuit: @escaping () -> Void) {
        self.onSessions = onSessions
        self.onDiagnostics = onDiagnostics
        self.onQuit = onQuit
        item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        super.init()
        item.button?.title = "Radar"
        item.button?.setAccessibilityLabel("Radar")
        item.button?.toolTip = Self.keyboardHint
        let menu = NSMenu(title: "Radar")
        menu.delegate = self
        for (title, action) in [("打开雷达会话…", #selector(sessions)), ("设置与连接…", #selector(diagnostics)), ("退出 Radar", #selector(quit))] {
            let entry = NSMenuItem(title: title, action: action, keyEquivalent: "")
            entry.target = self
            menu.addItem(entry)
        }
        menu.insertItem(.separator(), at: 2)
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
    var rowAction: (() -> Void)?
    var closeAction: (() -> Void)?
    var keyboardEnabled = false
    override var canBecomeKey: Bool { keyboardEnabled }
    override var canBecomeMain: Bool { false }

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
            closeAction?()
            return
        } else if modifiers.isEmpty && [UInt16(36), 76].contains(event.keyCode), firstResponder is NSTableView {
            if !event.isARepeat { rowAction?() }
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
private final class StandaloneRadarBreathDot: NSView {
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

@MainActor
private final class StandaloneRadarCapsuleButton: NSButton {
    var model = StandaloneRadarCapsule(counts: nil, idle: false, offline: false, hasCompletion: false) {
        didSet { if oldValue != model { needsDisplay = true; syncMotion() } }
    }
    var reduceMotion = false
    var compactVisible = false
    var horizontal = false { didSet { if oldValue != horizontal { needsDisplay = true } } }
    override func hitTest(_ point: NSPoint) -> NSView? { super.hitTest(point) == nil ? nil : self }
    private let dot = StandaloneRadarBreathDot(frame: .zero)
    private let coverage = NSTextField(labelWithString: "部分")
    private static let breathKey = "radar.breath"
    private static let pillFont = NSFont.systemFont(ofSize: 12.5, weight: .medium)
    private static func pillTextWidth(_ title: String) -> CGFloat {
        title.size(withAttributes: [.font: pillFont]).width
    }
    var pillWidth: CGFloat? {
        model.pill.map { text in
            StandaloneRadarCompactLayout.pillChrome + min(168, max(112, ceil(Self.pillTextWidth(text))))
        }
    }

    private static func pillDisplayText(_ title: String, width: CGFloat) -> String {
        if pillTextWidth(title) <= width { return title }
        guard pillTextWidth("…") <= width else { return "" }
        // Measure whole graphemes just like the reference, never cut a composed character.
        var low = 0, high = title.count
        while low < high {
            let mid = (low + high + 1) / 2
            if pillTextWidth(String(title.prefix(mid)) + "…") <= width { low = mid }
            else { high = mid - 1 }
        }
        return String(title.prefix(low)) + "…"
    }
    var onPointer: ((NSEvent) -> Void)?
    var onHover: (() -> Void)?
    var onExit: (() -> Void)?
    private var tracking: NSTrackingArea?

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let tracking { removeTrackingArea(tracking) }
        let area = NSTrackingArea(rect: .zero, options: [.activeAlways, .mouseEnteredAndExited, .mouseMoved, .inVisibleRect], owner: self)
        addTrackingArea(area)
        tracking = area
    }
    override func mouseEntered(with event: NSEvent) { onHover?() }
    override func mouseMoved(with event: NSEvent) { onHover?() }
    override func mouseExited(with event: NSEvent) { onExit?() }
    private var pulseTask: Task<Void, Never>?
    private var pulseTick = 0

    func syncMotion() {
        if dot.superview == nil {
            dot.wantsLayer = true
            dot.setAccessibilityElement(false)
            dot.layer?.cornerRadius = 4
            addSubview(dot)
        }
        // Keep the known count numeric. Qualify partial coverage on the compact
        // surface itself, not just in the tooltip or the expanded task list.
        if coverage.superview == nil {
            coverage.font = .systemFont(ofSize: 9, weight: .semibold)
            coverage.textColor = .systemYellow
            coverage.alignment = .center
            coverage.setAccessibilityElement(false)
            coverage.wantsLayer = true
            coverage.layer?.backgroundColor = NSColor(white: 0.07, alpha: 0.95).cgColor
            coverage.layer?.cornerRadius = 5
            addSubview(coverage)
        }
        coverage.isHidden = !model.partial || model.pill != nil
        let sideLabel = horizontal
        coverage.frame = NSRect(x: sideLabel ? 7 : bounds.midX - 12,
                                y: isFlipped ? (sideLabel ? 10 : 4) : bounds.maxY - (sideLabel ? 23 : 17),
                                width: 24, height: 13)
        let isCircle = !horizontal && model.pill == nil && !model.partial
        dot.isHidden = !isCircle
        let top = isFlipped ? bounds.minY + 6 : bounds.maxY - 14
        dot.frame = NSRect(x: bounds.midX - 4, y: top, width: 8, height: 8)
        let color: NSColor
        switch model.tone {
        case .running, .idle, .done: color = .systemGreen
        case .disconnected: color = .systemOrange
        default: color = .systemGray
        }
        guard let layer = dot.layer else { return }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        layer.backgroundColor = color.cgColor
        if compactVisible && isCircle && !reduceMotion && [.running, .idle, .done].contains(model.tone) {
            if layer.animation(forKey: Self.breathKey) == nil {
                let breath = CABasicAnimation(keyPath: "opacity")
                breath.fromValue = 1.0
                breath.toValue = 0.45
                breath.duration = 0.7
                breath.beginTime = layer.convertTime(CACurrentMediaTime(), from: nil)
                breath.autoreverses = true
                breath.repeatCount = .infinity
                breath.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
                layer.add(breath, forKey: Self.breathKey)
            }
        } else {
            layer.removeAnimation(forKey: Self.breathKey)
            layer.opacity = 1
        }
        CATransaction.commit()
        if reduceMotion || !compactVisible || !(model.tone == .done || model.badges.contains(.done)) {
            pulseTask?.cancel()
            if pulseTick != 0 { pulseTick = 0; needsDisplay = true }
        }
    }

    override func layout() { super.layout(); syncMotion() }

    func pulse() {
        guard !reduceMotion, compactVisible else { return }
        pulseTask?.cancel()
        pulseTask = Task { @MainActor [weak self] in
            for tick in 1...32 {
                guard !Task.isCancelled, self != nil else { return }
                self?.pulseTick = tick
                self?.needsDisplay = true
                try? await Task.sleep(for: .milliseconds(50))
            }
            guard !Task.isCancelled else { return }
            self?.pulseTick = 0
            self?.needsDisplay = true
        }
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    // Keep the NSButton action for accessibility. A physical click is not an AX press.
    override func mouseDown(with event: NSEvent) { onPointer?(event) }
    override func mouseDragged(with event: NSEvent) { onPointer?(event) }
    override func mouseUp(with event: NSEvent) { onPointer?(event) }

    private static func mark(_ tone: StandaloneRadarCapsule.Tone) -> (NSColor, String) {
        switch tone {
        case .question: return (NSColor(calibratedRed: 1, green: 0.839, blue: 0.039, alpha: 1), "?")
        case .approval: return (NSColor(calibratedRed: 1, green: 0.478, blue: 0.102, alpha: 1), "✓")
        case .failed: return (NSColor(calibratedRed: 1, green: 0.271, blue: 0.227, alpha: 1), "×")
        case .done: return (NSColor(srgbRed: 0.43, green: 0.93, blue: 0.58, alpha: 1), "✓")
        case .running, .idle: return (NSColor(calibratedWhite: 1, alpha: 0.22), "")
        default: return (NSColor(white: 0.76, alpha: 1), "")
        }
    }

    private func drawPill(_ title: String, highContrast: Bool) {
        typealias Layout = StandaloneRadarCompactLayout
        let (accent, glyph) = Self.mark(model.tone)
        let radius = Layout.pillHeight / 2
        let shape = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: radius, yRadius: radius)
        NSColor(calibratedWhite: 0.08, alpha: highContrast ? 1 : 0.92).setFill()
        shape.fill()
        accent.withAlphaComponent(highContrast ? 1 : 0.40).setStroke()
        shape.lineWidth = highContrast ? 2 : 1
        shape.stroke()
        accent.setFill()
        NSBezierPath(ovalIn: NSRect(x: Layout.pillInset, y: bounds.midY - Layout.pillDot / 2,
                                    width: Layout.pillDot, height: Layout.pillDot)).fill()
        let text = NSMutableParagraphStyle()
        text.lineBreakMode = .byTruncatingTail
        let iconX = bounds.maxX - Layout.pillInset - Layout.pillGlyph
        let textX = Layout.pillInset + Layout.pillDot + Layout.pillGap
        let textWidth = max(0, bounds.width - Layout.pillChrome)
        let attributes: [NSAttributedString.Key: Any] = [.font: Self.pillFont,
            .foregroundColor: NSColor(calibratedRed: 0.949, green: 0.949, blue: 0.969, alpha: 1), .paragraphStyle: text]
        if textWidth > 0 {
            (Self.pillDisplayText(title, width: textWidth) as NSString)
                .draw(in: NSRect(x: textX, y: bounds.midY - 8, width: textWidth, height: 16), withAttributes: attributes)
        }
        let icon = NSMutableParagraphStyle()
        icon.alignment = .center
        if iconX >= textX {
            (glyph as NSString).draw(in: NSRect(x: iconX, y: bounds.midY - 9, width: Layout.pillGlyph, height: 18), withAttributes: [
                .font: NSFont.systemFont(ofSize: 16, weight: .semibold), .foregroundColor: accent, .paragraphStyle: icon])
        }
    }

    var pulsing: Bool { pulseTick != 0 }
    private func drawPulse() {
        guard pulsing else { return }
        let intensity = CGFloat(pow(sin(Double(pulseTick) * .pi / 16), 2))
        let inset: CGFloat = 7 - 3 * intensity
        let rect = bounds.insetBy(dx: inset, dy: inset)
        let halo = NSBezierPath(roundedRect: rect, xRadius: rect.height / 2, yRadius: rect.height / 2)
        let tint = Self.mark(.done).0
        tint.withAlphaComponent(0.23 * intensity).setFill(); halo.fill()
        tint.withAlphaComponent(0.95 * intensity).setStroke(); halo.lineWidth = 2.5; halo.stroke()
    }
    override func draw(_ dirtyRect: NSRect) {
        let highContrast = NSWorkspace.shared.accessibilityDisplayShouldIncreaseContrast
        if let title = model.pill {
            let decorated = model.partial ? "部分 \(model.digit) · \(title)" : title
            drawPill(decorated, highContrast: highContrast); drawPulse()
            if model.badges.contains(.done) {
                Self.mark(.done).0.setFill()
                NSBezierPath(ovalIn: NSRect(x: bounds.maxX - 11, y: bounds.midY - 3, width: 6, height: 6)).fill()
            }
            return
        }
        let disc = bounds.insetBy(dx: 0.5, dy: 0.5), down: CGFloat = isFlipped ? 1 : -1
        let center = NSPoint(x: disc.midX, y: disc.midY + down)
        let (color, symbol) = Self.mark(model.tone)
        NSColor(calibratedRed: 0.110, green: 0.110, blue: 0.118, alpha: highContrast ? 1 : 0.92).setFill()
        let shape = NSBezierPath(roundedRect: disc, xRadius: disc.height / 2, yRadius: disc.height / 2)
        shape.fill()
        color.setStroke()
        let ring = NSBezierPath()
        if horizontal {
            ring.append(shape)
        } else if model.tone == .question {
            ring.appendArc(withCenter: NSPoint(x: disc.midX, y: disc.midY), radius: disc.width / 2 - 1.5, startAngle: 300, endAngle: 600)
        } else {
            ring.appendOval(in: [.running, .idle].contains(model.tone) ? disc : disc.insetBy(dx: 1.5, dy: 1.5))
        }
        ring.lineWidth = highContrast ? 2.3 : ([.running, .idle].contains(model.tone) ? 1 : ([.failed, .done].contains(model.tone) ? 3 : 1.6))
        if model.tone == .disconnected { ring.setLineDash([3, 3], count: 2, phase: 0) }
        ring.stroke()
        if model.tone == .approval {
            let inner = NSBezierPath(ovalIn: disc.insetBy(dx: 4.5, dy: 4.5))
            inner.lineWidth = 1
            inner.stroke()
        }
        drawPulse()
        func text(_ value: String, at point: NSPoint, size: CGFloat, color: NSColor) {
            let attrs: [NSAttributedString.Key: Any] = [.foregroundColor: color,
                .font: NSFont.monospacedDigitSystemFont(ofSize: size, weight: .bold)]
            let measured = value.size(withAttributes: attrs)
            value.draw(at: NSPoint(x: point.x - measured.width / 2, y: point.y - measured.height / 2), withAttributes: attrs)
        }
        text(model.digit, at: center, size: model.digit.count >= 3 ? 17 : 24, color: .white)
        if !symbol.isEmpty {
            text(symbol, at: horizontal ? NSPoint(x: center.x + 29, y: center.y) : NSPoint(x: center.x, y: center.y + 17 * down), size: 10, color: color)
        }
        for (index, badge) in model.badges.enumerated() {
            let point = NSPoint(x: center.x + CGFloat(index - (model.badges.count - 1) / 2) * 11, y: center.y + 18 * down)
            let (badgeColor, mark) = Self.mark(badge)
            NSColor(white: 0.07, alpha: 1).setFill()
            NSBezierPath(ovalIn: NSRect(x: point.x - 5.5, y: point.y - 5.5, width: 11, height: 11)).fill()
            text(mark, at: point, size: 10, color: badgeColor)
        }
    }
}

@MainActor
private final class StandaloneRadarPanelSurface: NSView {
    var onPointer: ((NSEvent) -> Void)?
    var onBoundary: (() -> Void)?
    private var tracking: NSTrackingArea?
    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let tracking { removeTrackingArea(tracking) }
        let area = NSTrackingArea(rect: .zero, options: [.activeAlways, .mouseEnteredAndExited, .inVisibleRect], owner: self)
        addTrackingArea(area)
        tracking = area
    }
    override func mouseEntered(with event: NSEvent) { onBoundary?() }
    override func mouseExited(with event: NSEvent) { onBoundary?() }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? {
        guard let hit = super.hitTest(point) else { return nil }
        var node: NSView? = hit
        while let view = node, view !== self {
            if view is NSButton || view is NSScrollView || view is NSTableView { return hit }
            node = view.superview
        }
        return self
    }
    override func mouseDown(with event: NSEvent) { onPointer?(event) }
    override func mouseDragged(with event: NSEvent) { onPointer?(event) }
    override func mouseUp(with event: NSEvent) { onPointer?(event) }
    override func draw(_ dirtyRect: NSRect) {
        let outline = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: 18, yRadius: 18)
        NSColor(calibratedWhite: 0.08, alpha: 0.90).setFill()
        outline.fill()
        NSColor(calibratedWhite: 1, alpha: 0.16).setStroke()
        outline.stroke()
    }
}

@MainActor
private final class StandaloneRadarPanelButton: NSButton {
    var legacyPill = false
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func draw(_ dirtyRect: NSRect) {
        guard legacyPill else { super.draw(dirtyRect); return }
        let outline = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: bounds.height / 2, yRadius: bounds.height / 2)
        NSColor(calibratedWhite: 1, alpha: isHighlighted ? 0.20 : 0.10).setFill()
        outline.fill()
        NSColor(calibratedWhite: 1, alpha: 0.16).setStroke()
        outline.stroke()
        let attrs: [NSAttributedString.Key: Any] = [.font: font ?? NSFont.systemFont(ofSize: 10),
            .foregroundColor: NSColor(calibratedWhite: 1, alpha: isEnabled ? 0.78 : 0.40)]
        let text = title as NSString
        let size = text.size(withAttributes: attrs)
        text.draw(at: NSPoint(x: (bounds.width - size.width) / 2, y: (bounds.height - size.height) / 2), withAttributes: attrs)
    }
}

@MainActor
private final class StandaloneRadarStatsBand: NSView {
    var layOut: ((NSRect) -> Void)?
    override func layout() { super.layout(); layOut?(bounds) }
}

@MainActor
private final class StandaloneRadarRowScroll: NSScrollView {
    var onWheel: ((CGFloat) -> Void)?
    override func scrollWheel(with event: NSEvent) { onWheel?(event.deltaY) }
}

@MainActor
private final class StandaloneRadarPanelTable: NSTableView {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    var capture: ((Int) -> StandaloneRadarFeed.Item?)?
    var activate: ((StandaloneRadarFeed.Item, Bool) -> Void)?
    private(set) var menuTarget: StandaloneRadarFeed.Item?
    override func menu(for event: NSEvent) -> NSMenu? {
        menuTarget = capture?(row(at: convert(event.locationInWindow, from: nil)))
        return menuTarget == nil ? nil : menu
    }
    private var pressed: (StandaloneRadarFeed.Item, NSPoint, Bool)?
    func invalidateWithdrawnTargets(_ stillPresent: (StandaloneRadarFeed.Item) -> Bool) {
        if let pressed, !stillPresent(pressed.0) { self.pressed = nil }
        if let menuTarget, !stillPresent(menuTarget) { self.menuTarget = nil }
    }
    override func hitTest(_ point: NSPoint) -> NSView? {
        // Cells contain only display labels. Route the whole row to the table,
        // including the first click inside a non-key hover preview.
        super.hitTest(point) == nil ? nil : self
    }
    override func mouseDown(with event: NSEvent) {
        pressed = nil
        guard event.clickCount == 1, let item = capture?(row(at: convert(event.locationInWindow, from: nil))) else { return }
        pressed = (item, event.locationInWindow, event.modifierFlags.contains(.option))
    }
    override func mouseDragged(with event: NSEvent) {
        if let (_, point, _) = pressed, hypot(event.locationInWindow.x - point.x, event.locationInWindow.y - point.y) >= 4 { pressed = nil }
    }
    override func mouseUp(with event: NSEvent) {
        defer { pressed = nil }
        guard let (item, point, inspect) = pressed, !isHiddenOrHasHiddenAncestor,
              hypot(event.locationInWindow.x - point.x, event.locationInWindow.y - point.y) < 4,
              visibleRect.contains(convert(event.locationInWindow, from: nil)) else { return }
        activate?(item, inspect)
    }
}

@MainActor
private final class StandaloneRadarPanelRow: NSTableRowView {
    override func drawSelection(in dirtyRect: NSRect) {
        guard isEmphasized else { return }
        NSColor(calibratedWhite: 1, alpha: 0.09).setFill()
        NSBezierPath(roundedRect: bounds.insetBy(dx: 0, dy: 2), xRadius: 5, yRadius: 5).fill()
    }
}

// AppKit's NSWindow animator can stall without changing the frame/alpha or
// calling completion. Own every write (including reversal) instead of leaving
// an uncancellable animation behind when the independent deadline wins.
@MainActor
final class RadarWindowTransition {
    private var timer: Timer?
    private var update: ((CGFloat) -> Void)?
    private var generation: UUID?

    func run(animated: Bool, update: @escaping (CGFloat) -> Void) {
        guard animated else { update(1); return }
        cancel()
        let generation = UUID()
        self.generation = generation
        self.update = update
        let start = ProcessInfo.processInfo.systemUptime
        let timer = Timer(timeInterval: 1.0 / 60, repeats: true) { [weak self] timer in
            guard let self else { timer.invalidate(); return }
            MainActor.assumeIsolated {
                guard self.generation == generation else { return }
                let t = (ProcessInfo.processInfo.systemUptime - start) / 0.18
                if t >= 1 { self.finish() }
                else { self.update?(t * t * (3 - 2 * t)) }
            }
        }
        self.timer = timer
        RunLoop.main.add(timer, forMode: .common)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.30) { [weak self] in
            guard let self, self.generation == generation else { return }
            self.finish()
        }
    }

    func finish() {
        let final = update
        cancel() // Consume before AppKit can synchronously re-enter via resize notifications.
        final?(1)
    }

    func cancel() {
        timer?.invalidate()
        timer = nil
        update = nil
        generation = nil
    }
}

@MainActor
final class StandaloneRadarPresentation: NSObject, NSTableViewDataSource, NSTableViewDelegate, NSMenuDelegate {
    typealias Reply = ([String: Any]) -> Void
    private let onInvoke: (String, String, String, @escaping Reply) -> Void
    private let onInvokeTarget: ((String, String, String, StandaloneRadarActionTarget, @escaping Reply) -> Void)?
    private let onOpenSource: (String, @escaping Reply) -> Void
    private let onDiagnostics: () -> Void
    private let defaults: UserDefaults
    private let systemMotion: () -> Bool
    private let fullScreen: () -> Bool
    private let playSound: (String) -> Void
    private(set) var preferences: RadarPreferences
    private var quietTimer: Timer?
    private var lastQuiet = false
    private var quiet: Bool { preferences.isQuiet(at: Date()) || fullScreen() }
    private func shouldReduceMotion() -> Bool { systemMotion() || preferences.intensity == 0 || quiet }
    private let pointerLocation: () -> NSPoint
    private let allowsFocusChanges: Bool
    private var state = StandaloneRadarDisplayState()

    private let capsule = StandaloneRadarCapsuleButton(frame: .zero)
    private let summary = NSTextField(labelWithString: "")
    private let empty = NSTextField(wrappingLabelWithString: "")
    private let table = StandaloneRadarPanelTable()
    private let clearEnded = StandaloneRadarPanelButton(title: "", target: nil, action: nil)
    private var tableHeight: NSLayoutConstraint?
    private var panelStack: NSStackView?
    private let statsBand = StandaloneRadarStatsBand()
    private lazy var statsHeight = statsBand.heightAnchor.constraint(equalToConstant: 0)
    private let statsLabels = (0..<3).map { _ in NSTextField(labelWithString: "") }
    private var bandAtTop: NSLayoutConstraint?
    private var bandAtBottom: NSLayoutConstraint?
    private var bodyAfterBand: NSLayoutConstraint?
    private var bodyStartsTop: NSLayoutConstraint?
    private var growLeft = true
    private var growUp = false
    private let inspectedTitle = NSTextField(wrappingLabelWithString: "")
    private let inspectedMeta = NSTextField(wrappingLabelWithString: "")
    private let inspectedHeader = NSTextField(labelWithString: "")
    private let inspectedSource = NSTextField(labelWithString: "")
    private let inspectedChildren = NSTextField(wrappingLabelWithString: "")
    private let back = StandaloneRadarPanelButton(title: "‹ 返回列表", target: nil, action: nil)
    private var itemCard: NSStackView?
    private var taskHeaderView: NSStackView?
    private var inspectedItem: StandaloneRadarFeed.Item?
    private let rangeLabel = NSTextField(labelWithString: "")
    private var tracksPointer = false
    private var sourceStates: [String: String] = [:]
    private var dismissed: Set<StandaloneRadarDismissal> = []
    private var preview = false
    private var hoverTimer: Timer?
    private var exitTimer: Timer?
    private var hoverWasInside = false
    private var dragStart: (point: NSPoint, frame: NSPoint, anchor: NSPoint)?
    private var dragMoved = false
    private var pointerOutsideSince: TimeInterval?
    private var hoverSuppressed = false
    private let rowMenu = NSMenu()
    private let rowScroll = StandaloneRadarRowScroll()
    private let resume = StandaloneRadarPanelButton(title: "返回会话", target: nil, action: nil)
    private let open = StandaloneRadarPanelButton(title: "仅打开应用", target: nil, action: nil)
    private let actionFeedback = NSTextField(wrappingLabelWithString: "")
    private var tray: StandaloneRadarDetailPanel?
    private var compactView: NSView?
    private var detailSurface: StandaloneRadarPanelSurface?
    private var compactFrame = NSRect(x: 0, y: 0, width: 56, height: 56)
    private var circleOrigin = NSPoint.zero
    private var capsuleWidth: NSLayoutConstraint?
    private var capsuleHeight: NSLayoutConstraint?
    private(set) var sessionsExpanded = false
    private(set) var animatingShape = false
    private var shapeTransition: RadarWindowTransition?
    private var lastPanelInteraction: TimeInterval?
    private var completionBook = StandaloneRadarCompletionBook()
    private var openableSources: Set<String> = []
    private var pendingAction: UUID?
    private var lastRowGestureAt: TimeInterval = -.infinity
    private var detailGeneration = UUID()
    private var listScrollObserver: NSObjectProtocol?
    private var suppressRestore = false
    private var lastVisibleCompletions: Set<StandaloneRadarCompletion> = []
    private var pendingPulses: Set<StandaloneRadarCompletion> = []
    var isPulsing: Bool { capsule.pulsing }
    private var detail: StandaloneRadarDetailPanel? { tray }
    @MainActor private struct Banner {
        let panel: NSPanel
        let card: RadarNoticeView
        let fade = RadarWindowTransition()
        var deadline: Date?
        var remainingLifetime: TimeInterval
    }
    private var banners: [Banner] = []
    private var bannerQueue: [StandaloneRadarNotice] = []
    private var lastChime = -TimeInterval.infinity
    private var lastChimePriority = Int.max
    private var bannerTimer: Timer?
    private var showingTray = false
    private var snoozeTimer: Timer?
    private var hudMenuTracking = false
    var onRefresh: (() -> Void)?
    private var displayObserver: NSObjectProtocol?
    private var motionObserver: NSObjectProtocol?
    private var appObserver: NSObjectProtocol?
    private var lastExternalApp: NSRunningApplication?
    private var returnApp: NSRunningApplication?
    private weak var returnWindow: NSWindow?
    private var durationTimer: Timer?
    private var restoringSelection = false
    private var presentedCount = 0
    private var settingsWindow: NSWindow?
    private var settingsRoot: NSView?
    private var updateStatus: NSTextField?
    private var updateButton: NSButton?
    private var updateDownloadButton: NSButton?
    private var updateDownloadURL: URL?
    private var updateTask: Task<Void, Never>?
    private let updateVersion: String?
    private let sendUpdateRequest: @MainActor (URLRequest) async throws -> (Data, HTTPURLResponse)

    private enum Pref {
        static let settings = "StandaloneRadar.preferences.v1"
        static let completions = "StandaloneRadar.completions.v1"
        static let dismissed = "StandaloneRadar.dismissedTerminals.v1"
        static let anchor = "StandaloneRadar.circleOrigin.v1"
    }
    private var items: [StandaloneRadarFeed.Item] = []
    private struct Route: Hashable {
        let src: String, ref: String
        init(_ item: StandaloneRadarFeed.Item) { src = item.src; ref = item.ref }
    }
    private var ambiguousRoutes = Set<Route>()
    private let ambiguousMessage = "多个实例共用会话标识，仅可查看本地详情。"

    init(defaults: UserDefaults = .standard,
         onInvoke: @escaping (String, String, String, @escaping Reply) -> Void = { _, _, _, reply in reply(["ok": false, "code": "ACTION_UNAVAILABLE"]) },
         onInvokeTarget: ((String, String, String, StandaloneRadarActionTarget, @escaping Reply) -> Void)? = nil,
         onOpenSource: @escaping (String, @escaping Reply) -> Void,
         onDiagnostics: @escaping () -> Void = {},
         shouldReduceMotion: @escaping () -> Bool = { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion },
         pointerLocation: @escaping () -> NSPoint = { NSEvent.mouseLocation }, allowsFocusChanges: Bool = true,
         fullScreen: @escaping () -> Bool = { NSApp.currentSystemPresentationOptions.contains(.fullScreen) },
         playSound: @escaping (String) -> Void = { NSSound(named: NSSound.Name($0))?.play() },
         updateVersion: String? = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String,
         sendUpdateRequest: @escaping @MainActor (URLRequest) async throws -> (Data, HTTPURLResponse) = RadarUpdateCheck.request) {
        self.defaults = defaults
        self.playSound = playSound
        self.fullScreen = fullScreen
        self.updateVersion = updateVersion
        self.sendUpdateRequest = sendUpdateRequest
        if let data = defaults.data(forKey: Pref.settings), let saved = try? JSONDecoder().decode(RadarPreferences.self, from: data) {
            preferences = saved
        } else {
            preferences = RadarPreferences()
        }
        self.onInvoke = onInvoke
        self.onInvokeTarget = onInvokeTarget
        self.onOpenSource = onOpenSource
        self.onDiagnostics = onDiagnostics
        self.systemMotion = shouldReduceMotion
        self.pointerLocation = pointerLocation
        self.allowsFocusChanges = allowsFocusChanges
        if let data = defaults.data(forKey: Pref.completions), data.count <= 2_097_152,
           let loaded = try? JSONDecoder().decode(StandaloneRadarCompletionBook.self, from: data), loaded.entries.count <= 512 {
            completionBook = loaded
        }
        if let data = defaults.data(forKey: Pref.dismissed), data.count <= 4_194_304,
           let loaded = try? JSONDecoder().decode(Set<StandaloneRadarDismissal>.self, from: data), loaded.count <= 12_288 {
            dismissed = loaded
        }
        super.init()
    }

    func start() {
        guard tray == nil else { return }
        buildTray()
        buildDetail()
        refresh()
        displayObserver = NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification,
                                                                  object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.layoutTray(); self?.placeDetail() }
        }
        let workspace = NSWorkspace.shared
        rememberExternal(workspace.frontmostApplication)
        appObserver = workspace.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification,
                                                               object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.rememberExternal(NSWorkspace.shared.frontmostApplication)
                self?.checkQuiet()
            }
        }
        motionObserver = workspace.notificationCenter.addObserver(forName: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification,
                                                                  object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.syncCompactAppearance() }
        }
        showingTray = true
        syncCompactAppearance()
        tray?.orderFrontRegardless()
        lastQuiet = quiet
        let timer = Timer(timeInterval: 2, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.checkQuiet() }
        }
        timer.tolerance = 0.5
        quietTimer = timer
        RunLoop.main.add(timer, forMode: .common)
    }

    func stop() {
        updateTask?.cancel()
        quietTimer?.invalidate(); quietTimer = nil
        snoozeTimer?.invalidate()
        snoozeTimer = nil
        hudMenuTracking = false
        if let displayObserver { NotificationCenter.default.removeObserver(displayObserver) }
        displayObserver = nil
        if let appObserver { NSWorkspace.shared.notificationCenter.removeObserver(appObserver) }
        appObserver = nil
        if let motionObserver { NSWorkspace.shared.notificationCenter.removeObserver(motionObserver) }
        motionObserver = nil
        if let listScrollObserver { NotificationCenter.default.removeObserver(listScrollObserver) }
        listScrollObserver = nil
        pendingAction = nil
        lastExternalApp = nil
        returnApp = nil
        returnWindow = nil
        durationTimer?.invalidate()
        durationTimer = nil
        endPointerWatch()
        dragStart = nil
        dragMoved = false
        preview = false
        hoverSuppressed = false
        removeBanners { _ in true }
        showingTray = false
        syncCompactAppearance()
        shapeTransition?.cancel()
        shapeTransition = nil
        sessionsExpanded = false
        animatingShape = false
        tray?.close()
        tray = nil
        compactView = nil
        detailSurface = nil
        presentedCount = 0
        state = StandaloneRadarDisplayState()
        items = []
        ambiguousRoutes.removeAll()
        openableSources = []
        actionFeedback.isHidden = true
    }

    func receiveFeed(_ data: Data) {
        let selection = selectedItem
        guard state.receiveFeed(data) else { return }
        updateVisibleItems()
        refresh(selection: selection)
    }

    private func updateVisibleItems() {
        items = state.connected ? (state.feed?.displayRows ?? []).filter { item in
            item.status != "stale" && (StandaloneRadarDismissal(item).map { !dismissed.contains($0) } ?? true)
        }.enumerated().sorted { lhs, rhs in
            let a = lhs.element, b = rhs.element
            if a.panelPriority != b.panelPriority { return a.panelPriority < b.panelPriority }
            if a.updatedAt != b.updatedAt { return (a.updatedAt ?? 0) > (b.updatedAt ?? 0) }
            return lhs.offset < rhs.offset
        }.map(\.element) : []
        // A ref is a route, not an identity. Count all projected rows (including
        // locally dismissed results), and never upgrade a surviving ambiguous
        // route to a jump just because another instance disappeared.
        var present = Set<Route>()
        if state.connected, let feed = state.feed {
            for row in feed.items {
                let route = Route(row)
                if !present.insert(route).inserted { ambiguousRoutes.insert(route) }
            }
        }
        ambiguousRoutes.formIntersection(present)
        table.invalidateWithdrawnTargets { self.indexOfTarget($0) != nil }
        // Only the worker's authoritative projection drops a viewed result.
        // Never infer successful viewing from hover, a click, or an app launch.
        removeBanners { self.bannerItem($0) == nil }
        for entry in banners {
            if let row = bannerItem(entry.card.notice) { entry.card.actionLabel = rowActionLabel(row) }
        }
        let remaining = Set(items.compactMap(StandaloneRadarCompletion.init))
        pendingPulses.formIntersection(remaining)
        if state.connected && completionBook.see(lastVisibleCompletions.subtracting(remaining)) { persistCompletions() }
    }

    func setSourceStates(_ states: [String: String]) {
        guard sourceStates != states else { return }
        sourceStates = states
        refreshEntrypoints()
        placeDetail()
    }

    private var missingDSH: Bool { sourceStates["dsh"] == "unsupported" }

    private var coverageMessage: String {
        var messages: [String] = []
        if missingDSH { messages.append("未含 DSH") }
        for src in sourceCoverageReasons.keys.sorted() {
            let reason = sourceCoverageReasons[src]
            let detail = reason == "RESOURCE_LIMIT" ? "本地事件容量已满，后续提交可能未覆盖" : "部分事件未覆盖（\(reason ?? "原因待确认")）"
            messages.append("\(sourceName(src, nil))：\(detail)")
        }
        return messages.isEmpty ? "部分来源状态待确认" : "部分覆盖 · " + messages.joined(separator: "；")
    }

    private var uncertainCount: Bool {
        missingDSH || !sourceCoverageReasons.isEmpty || sourceStates.values.contains("partial") || sourceStates.values.contains("interrupted") ||
            state.feed?.items.contains { ["stale", "unknown"].contains($0.status) } == true
    }

    private var visibleCounts: StandaloneRadarFeed.Counts? {
        guard state.connected, let raw = state.feed?.counts else { return nil }
        return .init(running: raw.running, approvals: raw.approvals, questions: raw.questions,
                     failed: items.filter { $0.status == "failed" }.count,
                     doneUnread: items.filter { $0.status == "done" }.count)
    }

    private var sourceCoverageReasons: [String: String] = [:]

    func setSourceCoverageReasons(_ reasons: [String: String]) {
        guard sourceCoverageReasons != reasons else { return }
        sourceCoverageReasons = reasons
        refreshEntrypoints()
    }

    @objc private func clearVisibleTerminals() {
        guard state.connected else { return }
        notePanelInteraction()
        let targets = Set(items.compactMap(StandaloneRadarDismissal.init))
        guard !targets.isEmpty else { return }
        let now = Date().timeIntervalSince1970 * 1000
        let keep = dismissed.subtracting(targets).filter { now - $0.finishedAt < 86_460_000 }
            .sorted { $0.finishedAt > $1.finishedAt }
        // Six sources × at most 2,048 rows each. Current targets take priority over historical keys.
        dismissed = targets.union(keep.prefix(max(0, 12_288 - targets.count)))
        if let data = try? JSONEncoder().encode(dismissed), data.count <= 4_194_304 { defaults.set(data, forKey: Pref.dismissed) }
        let selection = selectedItem
        if completionBook.see(Set(items.compactMap(StandaloneRadarCompletion.init))) { persistCompletions() }
        updateVisibleItems()
        refresh(selection: selection)
    }

    private func refreshStats(_ counts: StandaloneRadarFeed.Counts?) {
        let candidates: [(Int, String, NSColor)] = [((counts?.questions ?? 0), "等你回答", .systemYellow),
            ((counts?.approvals ?? 0), "需批准", .systemRed), ((counts?.failed ?? 0), "失败", .systemRed),
            (lastVisibleCompletions.count, "已完成", NSColor(calibratedWhite: 0.78, alpha: 0.75))]
        let visible = candidates.filter { $0.0 > 0 }
        for (index, label) in statsLabels.enumerated() {
            label.isHidden = !visible.indices.contains(index)
            guard visible.indices.contains(index) else { continue }
            let (count, text, color) = visible[index]
            label.stringValue = "\(text) \(count)" + (text == "已完成" ? " · 未读" : "")
            label.textColor = color
        }
        statsBand.needsLayout = true
    }

    private func layoutStats(in bounds: NSRect) {
        let visible = statsLabels.filter { !$0.isHidden }
        for (index, label) in visible.enumerated() {
            label.frame = NSRect(x: 12 + CGFloat(index % 2) * 106, y: bounds.midY - 8 + (visible.count > 2 ? (index < 2 ? 9 : -9) : 0), width: 104, height: 16)
        }
        clearEnded.frame = NSRect(x: bounds.maxX - 90, y: bounds.midY - 9, width: 78, height: 18)
    }

    func setDisconnected() {
        guard !state.offline else { return }
        state.setDisconnected()
        updateVisibleItems()
        refresh(selection: selectedItem)
    }

    /// No source is delivering tasks; keep the entry point available while the worker is healthy.
    func setIdle() {
        guard state.setIdle() else { return }
        updateVisibleItems()
        refresh(selection: selectedItem)
    }

    func showSessions() {
        restoreSnoozedTray()
        showDetail()
    }

    @objc private func refreshNow() { onRefresh?() }

    @objc private func toggleTopmost() {
        guard let tray else { return }
        tray.level = tray.level == .normal ? .screenSaver : .normal
        tray.orderFrontRegardless()
        tray.invalidateShadow()
    }

    @objc private func markCompletedSeen() {
        removeBanners { $0.completion != nil }
        pendingPulses.removeAll()
        if completionBook.see(Set(items.compactMap(StandaloneRadarCompletion.init))) {
            persistCompletions()
            refreshEntrypoints()
        }
    }

    @objc private func snoozeTray() {
        guard let tray else { return }
        closeDetail()
        showingTray = false
        syncCompactAppearance()
        tray.orderOut(nil)
        snoozeTimer?.invalidate()
        let timer = Timer(timeInterval: 300, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated { self?.restoreSnoozedTray() }
        }
        snoozeTimer = timer
        RunLoop.main.add(timer, forMode: .common)
    }

    private func restoreSnoozedTray() {
        guard snoozeTimer != nil, let tray else { return }
        snoozeTimer?.invalidate()
        snoozeTimer = nil
        showingTray = true
        syncCompactAppearance()
        tray.orderFrontRegardless()
    }

    @objc private func quitRadar() { NSApp.terminate(nil) }

    func setOpenableSources(_ sources: Set<String>) {
        guard openableSources != sources else { return }
        openableSources = sources
        refresh(selection: selectedItem)
    }

    func apply(_ next: RadarPreferences) {
        preferences = next
        if let data = try? JSONEncoder().encode(preferences) { defaults.set(data, forKey: Pref.settings) }
        for item in banners { item.card.redact = preferences.hideNoticeTitles }
        removeBanners { !next.popups || self.quiet || !next.permits($0) }
        lastQuiet = quiet
        refreshEntrypoints()
    }

    private func checkQuiet() {
        let muted = quiet
        guard muted != lastQuiet else { return }
        lastQuiet = muted
        if muted { removeBanners { _ in true } }
        syncCompactAppearance()
    }

    @objc func showSettings() {
        if settingsWindow == nil {
            let root = NSView(frame: NSRect(x: 0, y: 0, width: 600, height: 330))
            let window = NSWindow(contentRect: root.bounds, styleMask: [.titled, .closable], backing: .buffered, defer: false)
            window.title = "Agent Radar 设置"
            window.isReleasedWhenClosed = false
            window.contentView = root
            settingsWindow = window; settingsRoot = root
            func label(_ title: String, _ frame: NSRect) {
                let field = NSTextField(labelWithString: title); field.frame = frame; root.addSubview(field)
            }
            label("数字胶囊与提醒", NSRect(x: 24, y: 278, width: 250, height: 24))
            for (i, title) in ["胶囊动效", "声音", "右上角提醒", "专注时段", "隐藏提醒标题", "横向胶囊"].enumerated() {
                let button = NSButton(checkboxWithTitle: title, target: self, action: #selector(toggleSetting(_:)))
                button.tag = i; button.frame = NSRect(x: 28 + (i % 3) * 180, y: 235 - (i / 3) * 34, width: 170, height: 24)
                button.identifier = NSUserInterfaceItemIdentifier("setting.\(i)"); root.addSubview(button)
            }
            label("提醒类型", NSRect(x: 24, y: 155, width: 200, height: 24))
            let categoryNames = [("完成", "done"), ("失败", "failed"), ("待答", "needs-answer"), ("待批", "needs-approval"), ("取消", "canceled")]
            for (i, pair) in categoryNames.enumerated() {
                let button = NSButton(checkboxWithTitle: pair.0, target: self, action: #selector(toggleCategory(_:)))
                button.frame = NSRect(x: 28 + i * 104, y: 118, width: 100, height: 24)
                button.identifier = NSUserInterfaceItemIdentifier("category.\(pair.1)"); root.addSubview(button)
            }
            let connection = NSButton(title: "连接管理…", target: self, action: #selector(openConnections))
            connection.frame = NSRect(x: 438, y: 274, width: 138, height: 32); root.addSubview(connection)
            let current = updateVersion ?? "未知"
            let status = NSTextField(wrappingLabelWithString: "当前版本 \(current)。检查更新时将连接 GitHub。")
            status.frame = NSRect(x: 28, y: 16, width: 360, height: 90)
            status.identifier = NSUserInterfaceItemIdentifier("update.status")
            root.addSubview(status); updateStatus = status
            let check = NSButton(title: "检查更新", target: self, action: #selector(checkForUpdates))
            check.frame = NSRect(x: 426, y: 70, width: 150, height: 30)
            check.identifier = NSUserInterfaceItemIdentifier("update.check")
            root.addSubview(check); updateButton = check
            let download = NSButton(title: "下载更新", target: self, action: #selector(downloadUpdate))
            download.frame = NSRect(x: 426, y: 30, width: 150, height: 30)
            download.identifier = NSUserInterfaceItemIdentifier("update.download")
            download.isEnabled = false
            root.addSubview(download); updateDownloadButton = download
        }
        refreshSettingsControls()
        if allowsFocusChanges { NSApp.activate(ignoringOtherApps: true); settingsWindow?.makeKeyAndOrderFront(nil) }
    }
    @objc private func checkForUpdates() {
        guard updateTask == nil else { return }
        guard let current = updateVersion,
              RadarUpdateCheck.version(current) != nil else {
            updateStatus?.stringValue = "无法读取当前版本，暂时不能检查更新。"
            return
        }
        updateDownloadURL = nil; updateDownloadButton?.isEnabled = false; updateDownloadButton?.title = "下载更新"
        updateButton?.isEnabled = false; updateStatus?.stringValue = "正在检查更新…"
        updateTask = Task { @MainActor [weak self, sendUpdateRequest] in
            defer { self?.updateTask = nil; self?.updateButton?.isEnabled = true }
            do {
                #if arch(arm64)
                let architecture = "arm64"
                #elseif arch(x86_64)
                let architecture = "x86_64"
                #else
                let architecture = "unsupported"
                #endif
                let result = try await RadarUpdateCheck.check(current: current, architecture: architecture, send: sendUpdateRequest)
                try Task.checkCancellation()
                let link = result.download ?? result.releasePage
                self?.updateStatus?.stringValue = result.message
                self?.updateDownloadURL = link
                self?.updateDownloadButton?.title = result.releasePage != nil ? "查看发布页" : "下载更新"
                self?.updateDownloadButton?.isEnabled = link != nil
            } catch where Task.isCancelled {
                return
            } catch {
                self?.updateStatus?.stringValue = "暂时无法读取 GitHub 发布信息，请稍后重试。"
            }
        }
    }
    @objc private func downloadUpdate() {
        guard let url = updateDownloadURL else { return }
        if !NSWorkspace.shared.open(url) { updateStatus?.stringValue = "无法打开 GitHub 链接，请检查默认浏览器。" }
    }
    @objc private func openConnections() { onDiagnostics() }
    private func refreshSettingsControls() {
        guard let root = settingsRoot else { return }
        for view in root.subviews {
            guard let control = view as? NSButton, let id = control.identifier?.rawValue else { continue }
            if id == "setting.0" { control.state = preferences.intensity != 0 ? .on : .off }
            else if id == "setting.1" { control.state = preferences.sounds ? .on : .off }
            else if id == "setting.2" { control.state = preferences.popups ? .on : .off }
            else if id == "setting.3" { control.state = preferences.focus ? .on : .off }
            else if id == "setting.4" { control.state = preferences.hideNoticeTitles ? .on : .off }
            else if id == "setting.5" { control.state = preferences.horizontal ? .on : .off }
            else if id.hasPrefix("category.") { control.state = preferences.categories.contains(String(id.dropFirst("category.".count))) ? .on : .off }
        }
    }
    @objc private func toggleSetting(_ sender: NSButton) {
        var next = preferences
        switch sender.tag { case 0: next.intensity = sender.state == .on ? 2 : 0
        case 1: next.sounds = sender.state == .on
        case 2: next.popups = sender.state == .on
        case 3: next.focus = sender.state == .on
        case 4: next.hideNoticeTitles = sender.state == .on
        case 5: next.horizontal = sender.state == .on
        default: break }
        apply(next); refreshSettingsControls()
    }
    @objc private func toggleCategory(_ sender: NSButton) {
        guard let id = sender.identifier?.rawValue.split(separator: ".").last.map(String.init) else { return }
        var next = preferences
        if sender.state == .on { next.categories.insert(id) } else { next.categories.remove(id) }
        apply(next)
    }

    func showActionFailure(_ code: String) {
        let text: String
        switch code {
        case "NOT_AUTHORIZED", "PERMISSION_DENIED": text = "此来源未授权，请检查连接与诊断。"
        case "NOT_SENT": text = "未送达；请检查来源连接。"
        case "OFFLINE", "STOPPED", "TIMEOUT", "OUTCOME_UNKNOWN": text = "未收到确定回执；请先检查来源是否已打开。"
        case "NOT_INSTALLED": text = "没有找到与此来源匹配的应用。"
        case "LAUNCH_FAILED": text = "macOS 未能打开此应用。"
        case "UNSUPPORTED", "ACTION_UNAVAILABLE": text = "来源不再提供此动作。"
        default: text = "未能执行来源动作，请检查连接与诊断。"
        }
        actionFeedback.stringValue = text
        actionFeedback.isHidden = false
        placeDetail()
        if let detail {
            NSAccessibility.post(element: detail, notification: .announcementRequested,
                                 userInfo: [.announcement: text, .priority: NSAccessibilityPriorityLevel.high.rawValue])
        }
    }

    func receiveNotifications(_ data: Data) {
        let delivered = state.receiveNotifications(data).filter { bannerItem($0) != nil }
        guard !delivered.isEmpty else { return }
        let newKeys = delivered.compactMap { $0.completion }
        for key in newKeys where !completionBook.entries.contains(where: { $0.key == key }) {
            completionBook.add(key)
            if showingTray && !shouldReduceMotion() { pendingPulses.insert(key) }
        }
        if !newKeys.isEmpty { persistCompletions() }
        refreshEntrypoints()
        guard !quiet else { return }
        let allowed = delivered.filter(preferences.permits)
        guard let latest = allowed.min(by: { $0.priority < $1.priority }) else { return }
        let uptime = ProcessInfo.processInfo.systemUptime
        if preferences.sounds && (uptime - lastChime > 0.8 || latest.priority < lastChimePriority) {
            lastChime = uptime; lastChimePriority = latest.priority
            playSound(latest.priority == 0 ? "Basso" : "Glass")
        }
        guard preferences.popups else { return }
        let heading = allowed.count == 1 ? "新的任务提醒" : "\(allowed.count) 条新提醒"
        let announcement = "\(heading)，\(latest.sourceLabel)，\(latest.resultLabel)" + (preferences.hideNoticeTitles ? "" : "，\(latest.caption.prefix(120))")
        // Never truncate a batch at the display limit. Equal priorities stay FIFO.
        bannerQueue.append(contentsOf: allowed)
        bannerQueue.sort { $0.priority < $1.priority }
        fillBannerSlots(at: Date())
        if let tray {
            NSAccessibility.post(element: tray, notification: .announcementRequested,
                                 userInfo: [.announcement: announcement, .priority: NSAccessibilityPriorityLevel.high.rawValue])
        }
    }

    private func bannerItem(_ notice: StandaloneRadarNotice) -> StandaloneRadarFeed.Item? {
        guard state.connected else { return nil }
        let matches = items.filter { row in
            guard row.src == notice.src else { return false }
            if let key = notice.completion, StandaloneRadarCompletion(item: row) != key { return false }
            guard let target = notice.target else { return notice.completion != nil }
            return row.id == target.id && row.turnKey == target.turnKey && row.instanceId == target.instanceId && row.status == target.status && row.updatedAt == target.updatedAt
        }
        return matches.count == 1 ? matches.first : nil
    }

    private func fillBannerSlots(at date: Date) {
        guard tray != nil else { return }
        while banners.count < 3 && !bannerQueue.isEmpty {
            showBanner(bannerQueue.removeFirst(), at: date)
        }
        layoutBanners(at: date)
    }

    private func showBanner(_ notice: StandaloneRadarNotice, at date: Date) {
        guard tray != nil else { return }
        let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 320, height: 88),
                            styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.isReleasedWhenClosed = false
        panel.level = .statusBar
        panel.hidesOnDeactivate = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        panel.backgroundColor = .clear
        panel.isOpaque = false
        panel.appearance = NSAppearance(named: .darkAqua)
        panel.hasShadow = true
        panel.setAccessibilityLabel("Agent Radar · " + notice.heading)
        let target = bannerItem(notice)
        let card = RadarNoticeView(notice, summary: target?.summary(connected: true) ?? "", action: target.map(rowActionLabel) ?? "查看详情")
        card.redact = preferences.hideNoticeTitles
        card.onClick = { [weak self, weak card] in
            guard let self, let card, let target, self.pendingAction == nil,
                  self.banners.contains(where: { $0.card === card }),
                  let row = self.bannerItem(notice), target.matches(row) else { return }
            self.lastRowGestureAt = ProcessInfo.processInfo.systemUptime
            if self.localOnly(row) || (!row.allows("resume", connected: self.state.connected) && !self.canOpen(row)) {
                self.showSessions()
                self.inspect(row)
            } else { self.activate(target) }
        }
        panel.contentView = card
        let animated = !shouldReduceMotion()
        panel.alphaValue = animated ? 0 : 1
        let slot = banners.firstIndex { $0.card.notice.priority > notice.priority } ?? banners.endIndex
        let entry = Banner(panel: panel, card: card, deadline: nil, remainingLifetime: notice.lifetime)
        banners.insert(entry, at: slot)
        entry.fade.run(animated: animated) { [weak self, weak panel, weak card] progress in
            guard let self, let panel, let card, panel.contentView === card,
                  self.banners.contains(where: { $0.panel === panel && $0.card === card }) else { return }
            panel.alphaValue = progress
        }
        layoutBanners(at: date)
        if bannerTimer == nil {
            let timer = Timer(timeInterval: 0.5, repeats: true) { [weak self] _ in
                MainActor.assumeIsolated { self?.expireBanners(at: Date()) }
            }
            bannerTimer = timer
            RunLoop.main.add(timer, forMode: .common)
        }
    }

    func expireBanners(at date: Date) {
        let expired = Set(banners.filter { entry in entry.deadline.map { $0 <= date } ?? false }.map { $0.card.notice.id })
        if !expired.isEmpty { removeBanners(at: date) { expired.contains($0.id) } }
    }

    private func removeBanners(at date: Date = Date(), where discard: (StandaloneRadarNotice) -> Bool) {
        bannerQueue.removeAll(where: discard)
        let removed = banners.filter { discard($0.card.notice) }
        guard !removed.isEmpty else { layoutBanners(at: date); return }
        banners.removeAll { entry in removed.contains { $0.panel === entry.panel } }
        for item in removed { item.fade.cancel(); item.panel.close() }
        fillBannerSlots(at: date)
        if banners.isEmpty { bannerTimer?.invalidate(); bannerTimer = nil }
        else { layoutBanners(at: date) }
    }

    private func layoutBanners(at date: Date = Date()) {
        guard !banners.isEmpty else { return }
        let point = pointerLocation()
        guard let screen = NSScreen.screens.first(where: { $0.frame.contains(point) }) ?? tray?.screen ?? NSScreen.main else { return }
        let rect = screen.visibleFrame
        let x = rect.maxX - 338, lowest = rect.minY + 8
        var top = rect.maxY - 4
        if let tray, tray.isVisible,
           tray.frame.intersects(NSRect(x: x - 6, y: top - CGFloat(banners.count) * 96, width: 332, height: CGFloat(banners.count) * 96)),
           tray.frame.minY - 104 >= lowest { top = min(top, tray.frame.minY - 8) }
        let fit = max(1, Int((top - lowest) / 96))
        for (i, entry) in banners.enumerated() {
            guard i < fit else {
                if let deadline = entry.deadline {
                    banners[i].remainingLifetime = max(0, deadline.timeIntervalSince(date))
                    banners[i].deadline = nil
                }
                entry.panel.orderOut(nil)
                continue
            }
            if entry.deadline == nil { banners[i].deadline = date.addingTimeInterval(entry.remainingLifetime) }
            entry.card.folded = i == min(fit, banners.count) - 1 ? bannerQueue.count + max(0, banners.count - fit) : 0
            entry.panel.setFrameOrigin(NSPoint(x: x, y: max(lowest, top - CGFloat(i + 1) * 96)))
            if !entry.panel.isVisible { entry.panel.orderFrontRegardless() }
        }
    }

    private func buildTray() {
        let panel = StandaloneRadarDetailPanel(contentRect: compactFrame,
                            styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.level = .screenSaver
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        panel.hidesOnDeactivate = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.isMovableByWindowBackground = false
        panel.isReleasedWhenClosed = false
        panel.setAccessibilityLabel("Agent Radar 悬浮入口")
        panel.appearance = NSAppearance(named: .darkAqua)
        panel.closeAction = { [weak self] in self?.closeDetail() }

        configure(capsule, #selector(toggleDetail))
        capsule.isBordered = false
        capsule.setAccessibilityRole(.button)
        capsule.onPointer = { [weak self] in self?.backgroundPointer($0) }
        capsule.onHover = { [weak self] in
            guard let self else { return }
            self.previewFromPointer(self.pointerLocation())
        }
        capsule.onExit = { [weak self] in
            guard let self, !self.animatingShape, !self.sessionsExpanded else { return }
            self.hoverSuppressed = false
        }
        panel.acceptsMouseMovedEvents = true
        let width = capsule.widthAnchor.constraint(equalToConstant: 56)
        let height = capsule.heightAnchor.constraint(equalToConstant: 56)
        NSLayoutConstraint.activate([width, height])
        capsuleWidth = width; capsuleHeight = height
        let menu = NSMenu()
        menu.delegate = self
        for (title, selector) in [("刷新", #selector(refreshNow)), ("置顶开/关", #selector(toggleTopmost)),
                                  ("隐藏 5 分钟", #selector(snoozeTray)), ("完成未看全部置为已读", #selector(markCompletedSeen)),
                                  ("退出", #selector(quitRadar))] {
            if selector == #selector(quitRadar) { menu.addItem(.separator()) }
            let item = NSMenuItem(title: title, action: selector, keyEquivalent: "")
            item.target = self
            menu.addItem(item)
        }
        capsule.menu = menu
        let content = NSView()
        capsule.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(capsule)
        NSLayoutConstraint.activate([
            capsule.centerXAnchor.constraint(equalTo: content.centerXAnchor),
            capsule.centerYAnchor.constraint(equalTo: content.centerYAnchor)
        ])
        let container = NSView(frame: NSRect(origin: .zero, size: compactFrame.size))
        content.frame = container.bounds
        content.autoresizingMask = [.width, .height]
        container.addSubview(content)
        panel.contentView = container
        compactView = content
        tray = panel
        layoutTray(reset: true)
    }

    private func layoutTray(reset: Bool = false) {
        guard !dragMoved, let tray, let primary = NSScreen.screens.first ?? NSScreen.main else { return }
        if reset {
            if let saved = defaults.array(forKey: Pref.anchor) as? [Double], saved.count == 2, saved.allSatisfy(\.isFinite),
               NSScreen.screens.contains(where: { $0.frame.contains(NSPoint(x: saved[0] + 28, y: saved[1] + 28)) }) {
                circleOrigin = NSPoint(x: saved[0], y: saved[1])
            } else { circleOrigin = NSPoint(x: primary.visibleFrame.maxX - 80, y: primary.visibleFrame.minY + 24) }
        }
        let center = NSPoint(x: circleOrigin.x + 28, y: circleOrigin.y + 28)
        let screen = NSScreen.screens.first(where: { $0.frame.contains(center) }) ?? primary
        let geometry = StandaloneRadarCompactLayout(origin: circleOrigin, region: screen.visibleFrame.insetBy(dx: 12, dy: 12),
                                                      pillWidth: capsule.pillWidth, horizontal: preferences.horizontal)
        circleOrigin = geometry.circleOrigin
        compactFrame = geometry.frame
        capsuleWidth?.constant = geometry.capsuleSize.width
        capsuleHeight?.constant = geometry.capsuleSize.height
        if !sessionsExpanded && !animatingShape && tray.frame != compactFrame {
            tray.setFrame(compactFrame, display: true)
            tray.invalidateShadow()
        }
        compactView?.layoutSubtreeIfNeeded()
    }

    private func saveTrayPosition() {
        layoutTray()
        if sessionsExpanded { placeDetail() }
        defaults.set([Double(circleOrigin.x), Double(circleOrigin.y)], forKey: Pref.anchor)
    }

    private func buildDetail() {
        guard let panel = tray, let container = panel.contentView else { return }

        summary.font = .systemFont(ofSize: 10.5, weight: .medium)
        summary.textColor = NSColor(calibratedWhite: 1, alpha: 0.52)
        summary.alignment = .right
        summary.setContentCompressionResistancePriority(.required, for: .horizontal)
        summary.setContentHuggingPriority(.required, for: .horizontal)
        let heading = NSTextField(labelWithString: "任务")
        heading.font = .systemFont(ofSize: 12, weight: .semibold)
        heading.textColor = NSColor(calibratedWhite: 1, alpha: 0.90)
        heading.setContentCompressionResistancePriority(.required, for: .horizontal)
        configurePanelButton(clearEnded, #selector(clearVisibleTerminals))
        clearEnded.isHidden = true
        clearEnded.legacyPill = true
        for label in statsLabels {
            label.font = .systemFont(ofSize: 11, weight: .medium)
            label.isHidden = true
            statsBand.addSubview(label)
        }
        statsBand.addSubview(clearEnded)
        statsBand.layOut = { [weak self] bounds in self?.layoutStats(in: bounds) }
        let headerSpacer = NSView()
        let taskHeader = NSStackView(views: [heading, headerSpacer, summary])
        taskHeaderView = taskHeader
        taskHeader.spacing = 7
        taskHeader.alignment = .centerY
        let divider = NSView()
        divider.wantsLayer = true
        divider.layer?.backgroundColor = NSColor(calibratedWhite: 1, alpha: 0.08).cgColor
        taskHeader.addSubview(divider)
        divider.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            taskHeader.heightAnchor.constraint(equalToConstant: 34),
            divider.leadingAnchor.constraint(equalTo: taskHeader.leadingAnchor),
            divider.trailingAnchor.constraint(equalTo: taskHeader.trailingAnchor),
            divider.bottomAnchor.constraint(equalTo: taskHeader.bottomAnchor, constant: -4),
            divider.heightAnchor.constraint(equalToConstant: 1)
        ])
        summary.lineBreakMode = .byTruncatingTail
        empty.maximumNumberOfLines = 1
        empty.font = .systemFont(ofSize: 11)
        empty.textColor = NSColor(calibratedWhite: 1, alpha: 0.40)
        empty.heightAnchor.constraint(equalToConstant: 32).isActive = true
        let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("session"))
        column.resizingMask = .autoresizingMask
        table.addTableColumn(column)
        table.columnAutoresizingStyle = .uniformColumnAutoresizingStyle
        table.headerView = nil
        table.rowHeight = 42
        table.target = self
        table.capture = { [weak self] index in
            guard let self, self.items.indices.contains(index) else { return nil }
            return self.items[index]
        }
        table.activate = { [weak self] item, inspect in
            self?.lastRowGestureAt = ProcessInfo.processInfo.systemUptime
            self?.activateTarget(item, inspectOnly: inspect)
        }
        rowMenu.delegate = self
        table.menu = rowMenu
        panel.rowAction = { [weak self] in self?.activateSelectedRow() }
        table.usesAlternatingRowBackgroundColors = false
        table.backgroundColor = .clear
        table.intercellSpacing = .zero
        table.style = .plain
        table.allowsEmptySelection = true
        table.setAccessibilityLabel("根会话列表")
        table.dataSource = self
        table.delegate = self
        rowScroll.documentView = table
        rowScroll.hasVerticalScroller = false
        rowScroll.onWheel = { [weak self] delta in self?.scrollPanelRows(by: delta) }
        rowScroll.borderType = .noBorder
        rowScroll.drawsBackground = false
        rowScroll.contentView.drawsBackground = false
        let height = rowScroll.heightAnchor.constraint(equalToConstant: 42)
        height.isActive = true
        tableHeight = height
        rowScroll.contentView.postsBoundsChangedNotifications = true
        listScrollObserver = NotificationCenter.default.addObserver(forName: NSView.boundsDidChangeNotification,
            object: rowScroll.contentView, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.refreshScrollRange()
            }
        }

        configurePanelButton(resume, #selector(invokeResume))
        configurePanelButton(open, #selector(invokeOpen))
        configurePanelButton(back, #selector(closeItemCard))
        let cardButtons = NSStackView(views: [back, NSView(), resume, open])
        cardButtons.spacing = 7
        inspectedHeader.font = .systemFont(ofSize: 12, weight: .semibold)
        inspectedHeader.textColor = NSColor(calibratedWhite: 1, alpha: 0.90)
        inspectedSource.font = .systemFont(ofSize: 9, weight: .medium)
        inspectedSource.textColor = NSColor(calibratedWhite: 1, alpha: 0.50)
        inspectedSource.setContentHuggingPriority(.required, for: .horizontal)
        let cardHeader = NSStackView(views: [inspectedHeader, NSView(), inspectedSource])
        inspectedTitle.font = .systemFont(ofSize: 12.5, weight: .medium)
        inspectedTitle.maximumNumberOfLines = 2
        inspectedMeta.font = .systemFont(ofSize: 9.5)
        inspectedMeta.maximumNumberOfLines = 2
        inspectedMeta.textColor = NSColor(calibratedWhite: 1, alpha: 0.46)
        inspectedChildren.font = .systemFont(ofSize: 10)
        inspectedChildren.maximumNumberOfLines = 7
        inspectedChildren.textColor = NSColor(calibratedWhite: 1, alpha: 0.68)
        let card = NSStackView(views: [cardHeader, inspectedTitle, inspectedMeta, inspectedChildren, cardButtons])
        card.orientation = .vertical
        card.alignment = .leading
        card.spacing = 9
        card.isHidden = true
        itemCard = card
        rangeLabel.font = .systemFont(ofSize: 10)
        rangeLabel.textColor = NSColor(calibratedWhite: 1, alpha: 0.42)
        rangeLabel.isHidden = true
        actionFeedback.font = .systemFont(ofSize: 10)
        actionFeedback.maximumNumberOfLines = 2
        actionFeedback.isHidden = true
        rangeLabel.heightAnchor.constraint(equalToConstant: 24).isActive = true
        let stack = NSStackView(views: [taskHeader, empty, rowScroll, rangeLabel, card, actionFeedback])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 0
        let content = StandaloneRadarPanelSurface()
        content.menu = capsule.menu
        statsBand.menu = capsule.menu
        content.addSubview(statsBand)
        content.addSubview(stack)
        statsBand.translatesAutoresizingMaskIntoConstraints = false
        stack.translatesAutoresizingMaskIntoConstraints = false
        let top = statsBand.topAnchor.constraint(equalTo: content.topAnchor)
        let bottom = statsBand.bottomAnchor.constraint(equalTo: content.bottomAnchor)
        let afterBand = stack.topAnchor.constraint(equalTo: statsBand.bottomAnchor)
        let startsTop = stack.topAnchor.constraint(equalTo: content.topAnchor, constant: 12)
        bandAtTop = top; bandAtBottom = bottom; bodyAfterBand = afterBand; bodyStartsTop = startsTop
        NSLayoutConstraint.activate([
            top, afterBand,
            statsBand.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            statsBand.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            statsHeight,
            stack.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 12),
            stack.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -12),
            taskHeader.widthAnchor.constraint(equalTo: stack.widthAnchor),
            rowScroll.widthAnchor.constraint(equalTo: stack.widthAnchor),
            empty.widthAnchor.constraint(lessThanOrEqualTo: stack.widthAnchor),
            card.widthAnchor.constraint(equalTo: stack.widthAnchor),
            inspectedTitle.widthAnchor.constraint(lessThanOrEqualTo: card.widthAnchor),
            inspectedMeta.widthAnchor.constraint(lessThanOrEqualTo: card.widthAnchor),
            inspectedChildren.widthAnchor.constraint(lessThanOrEqualTo: card.widthAnchor),
            cardHeader.widthAnchor.constraint(equalTo: card.widthAnchor),
            cardButtons.widthAnchor.constraint(equalTo: card.widthAnchor),
            actionFeedback.widthAnchor.constraint(lessThanOrEqualTo: stack.widthAnchor)
        ])
        content.frame = container.bounds
        content.autoresizingMask = [.width, .height]
        content.wantsLayer = true
        content.layer?.masksToBounds = true
        content.onPointer = capsule.onPointer
        content.onBoundary = { [weak self] in self?.pointerBoundaryChanged() }
        content.isHidden = true
        detailSurface = content
        panelStack = stack
        panel.focusOrder = { [weak self] in
            guard let self else { return [] }
            let buttons = [self.clearEnded, self.back, self.resume, self.open]
                .filter { $0.isEnabled && !$0.isHiddenOrHasHiddenAncestor }
            return (self.rowScroll.isHidden ? [] : [self.table] as [NSView]) + buttons
        }
        panel.autorecalculatesKeyViewLoop = false
        panel.initialFirstResponder = table
        table.nextKeyView = clearEnded
        clearEnded.nextKeyView = table
    }

    private func configure(_ button: NSButton, _ action: Selector) {
        button.target = self
        button.action = action
        button.bezelStyle = .rounded
    }

    private func configurePanelButton(_ button: NSButton, _ action: Selector) {
        configure(button, action)
        button.controlSize = .small
        button.bezelStyle = .recessed
        button.font = .systemFont(ofSize: 10, weight: .medium)
        button.setContentHuggingPriority(.required, for: .horizontal)
        button.setContentCompressionResistancePriority(.required, for: .horizontal)
    }

    private var selectedItem: StandaloneRadarFeed.Item? {
        let row = table.selectedRow
        return items.indices.contains(row) ? items[row] : nil
    }

    private func refresh(selection: StandaloneRadarFeed.Item? = nil) {
        refreshEntrypoints()
        let terminal = items.compactMap(StandaloneRadarDismissal.init)
        let hasDone = terminal.contains { $0.status == "done" }, hasFailed = terminal.contains { $0.status == "failed" }
        clearEnded.title = hasDone ? (hasFailed ? "清除已结束" : "清除已完成") : "清除失败"
        clearEnded.isHidden = !hasDone && !hasFailed
        rowScroll.isHidden = items.isEmpty
        tableHeight?.constant = CGFloat(max(1, min(6, items.count))) * 42
        empty.isHidden = !items.isEmpty
        restoringSelection = true
        table.reloadData()
        if let selection, let index = indexOfTarget(selection) {
            table.selectRowIndexes(IndexSet(integer: index), byExtendingSelection: false)
        } else if presentedCount == 0 && !items.isEmpty {
            table.selectRowIndexes(IndexSet(integer: 0), byExtendingSelection: false)
        } else {
            table.deselectAll(nil)
        }
        restoringSelection = false
        presentedCount = items.count
        refreshActions()
        refreshScrollRange()
        placeDetail()
    }

    private func refreshEntrypoints() {
        let keys = Set(items.compactMap { StandaloneRadarCompletion(item: $0) })
        lastVisibleCompletions = Set(completionBook.entries.lazy.filter { !$0.seen && keys.contains($0.key) }.map(\.key))
        let completion = !lastVisibleCompletions.isEmpty
        let counts = visibleCounts
        // Diagnostics can change while the feed remains byte-identical. Keep the
        // header, empty state, compact counter and accessibility text in sync.
        let coverage = coverageMessage
        let unavailableSummary = state.idle && missingDSH ? "\(state.summary) · \(coverage)" : state.summary
        if counts == nil {
            summary.stringValue = unavailableSummary
            empty.stringValue = "运行数待确认"
        } else if uncertainCount {
            summary.stringValue = items.isEmpty ? coverage : "已知 \(items.count) 项 · \(coverage)"
            empty.stringValue = "运行数待确认"
        } else {
            summary.stringValue = "\(items.count) 项"
            empty.stringValue = "暂无任务"
        }
        refreshStats(counts)
        capsule.model = StandaloneRadarCapsule(counts: counts, idle: state.idle, offline: state.offline,
                                                hasCompletion: completion, items: items, incomplete: uncertainCount)
        let running = counts.map { uncertainCount && $0.running == 0 ? "运行数待确认 · " : "正在运行 \($0.running) 条 · " } ?? ""
        let entries = counts.map { [($0.running, "进行中"), ($0.approvals ?? 0, "等批准"),
                                    ($0.questions ?? 0, "等回答"), ($0.failed ?? 0, "失败"), ($0.doneUnread ?? 0, "已完成")] }
        let visibleSummary = entries.map { parts in
            let labels = parts.filter { $0.0 > 0 }.map { "\($0.0) \($0.1)" }
            if uncertainCount { return (labels + [coverage]).joined(separator: " · ") }
            return labels.isEmpty ? "暂无任务" : labels.joined(separator: " · ")
        } ?? unavailableSummary
        let pill = capsule.model.pill.map { "，\($0)" } ?? ""
        capsule.toolTip = running + visibleSummary + pill + "\n" + StandaloneRadarStatusMenu.keyboardHint
        capsule.setAccessibilityHelp(StandaloneRadarStatusMenu.keyboardHint)
        capsule.setAccessibilityLabel("雷达胶囊，\(running)\(visibleSummary)\(pill)\(completion ? "，有新完成" : "")")
        layoutTray()
        syncCompactAppearance()
    }

    private func syncCompactAppearance() {
        capsule.horizontal = preferences.horizontal
        capsule.reduceMotion = shouldReduceMotion()
        capsule.compactVisible = showingTray && !sessionsExpanded && !animatingShape
        capsule.syncMotion()
        if capsule.reduceMotion || !showingTray { pendingPulses.removeAll() }
        if capsule.compactVisible && !pendingPulses.isDisjoint(with: lastVisibleCompletions) {
            pendingPulses.removeAll()
            capsule.pulse()
        }
        let idle = capsule.model.tone == .idle || capsule.model.tone == .unavailable
        let alpha: CGFloat = capsule.compactVisible && idle ? 0.72 : 1
        if let tray, tray.alphaValue != alpha { tray.alphaValue = alpha }
    }

    private func persistCompletions() {
        if let data = try? JSONEncoder().encode(completionBook) { defaults.set(data, forKey: Pref.completions) }
    }

    private func localOnly(_ item: StandaloneRadarFeed.Item) -> Bool { ambiguousRoutes.contains(Route(item)) }

    private func canOpen(_ item: StandaloneRadarFeed.Item) -> Bool {
        guard state.connected, !localOnly(item), item.client != "cli", item.src != "claude-code", item.src != "claude" else { return false }
        return item.allows("open", connected: state.connected) || openableSources.contains(item.src)
    }

    private func rowActionLabel(_ item: StandaloneRadarFeed.Item) -> String {
        if localOnly(item) { return "仅查看本地详情" }
        if item.allows("resume", connected: state.connected) { return "返回会话" }
        if canOpen(item) { return "仅打开应用" }
        return item.client == "cli" || ["claude-code", "claude"].contains(item.src) ? "请回运行它的终端" : "无可用跳转"
    }

    private func refreshActions() {
        if let inspectedItem {
            self.inspectedItem = indexOfTarget(inspectedItem).map { items[$0] }
        }
        let item = inspectedItem
        let restricted = item.map(localOnly) == true
        if restricted {
            actionFeedback.stringValue = ambiguousMessage
            actionFeedback.isHidden = false
        } else if actionFeedback.stringValue == ambiguousMessage {
            actionFeedback.isHidden = true
        }
        itemCard?.isHidden = item == nil
        taskHeaderView?.isHidden = item != nil
        rowScroll.isHidden = item != nil || items.isEmpty
        empty.isHidden = item != nil || !items.isEmpty
        let canResume = !restricted && item?.allows("resume", connected: state.connected) == true
        let canOpen = item.map { self.canOpen($0) } == true
        resume.isHidden = !canResume
        open.isHidden = !canOpen
        resume.isEnabled = pendingAction == nil && canResume
        open.isEnabled = pendingAction == nil && canOpen
        if let item {
            inspectedHeader.stringValue = item.result ? "任务结果" : (item.status == "running" ? "正在进行" : "会话详情")
            inspectedSource.stringValue = item.source
            inspectedTitle.stringValue = item.caption
            inspectedMeta.stringValue = item.detailText(connected: state.connected)
            let children = item.children ?? []
            let complete = children.filter { $0.status == "done" }.count
            let shown = children.prefix(children.count > 6 ? 5 : 6)
            var lines = shown.map { "\(StandaloneRadarFeed.Item.statusText($0.status)) · \(String(sessionTitle($0.title).prefix(18)))" }
            if shown.count < children.count { lines.append("还有 \(children.count - shown.count) 条未显示") }
            inspectedChildren.isHidden = children.isEmpty
            inspectedChildren.stringValue = (["子任务 \(complete)/\(children.count)"] + lines).joined(separator: "\n")
        }
    }

    private func refreshScrollRange() {
        rangeLabel.isHidden = items.count <= 6 || inspectedItem != nil
        guard !rangeLabel.isHidden else { return }
        let rows = table.rows(in: table.visibleRect)
        let first = rows.location == NSNotFound ? 0 : min(max(0, items.count - 1), rows.location)
        rangeLabel.stringValue = "\(first + 1)–\(min(items.count, first + 6))/\(items.count) · 滚轮翻页"
    }

    private func scrollPanelRows(by delta: CGFloat) {
        guard delta.isFinite, abs(delta) > 0.1 else { return }
        notePanelInteraction()
        guard items.count > 6 else { return }
        let clip = rowScroll.contentView
        let current = Int((clip.bounds.minY / 42).rounded())
        let step = abs(delta) >= 36 ? max(1, Int(min(CGFloat(items.count), abs(delta) / 12))) : 1
        let row = max(0, min(items.count - 6, current + (delta > 0 ? -step : step)))
        clip.scroll(to: NSPoint(x: clip.bounds.minX, y: CGFloat(row) * 42))
        rowScroll.reflectScrolledClipView(clip)
    }

    private func notePanelInteraction() {
        lastPanelInteraction = ProcessInfo.processInfo.systemUptime
        pointerOutsideSince = nil
        cancelExitTimer()
    }

    private func backgroundPointer(_ event: NSEvent) {
        guard let tray, showingTray else { return }
        let point = pointerLocation()
        switch event.type {
        case .leftMouseDown:
            notePanelInteraction()
            dragStart = nil
            dragMoved = false
            if event.clickCount == 2 {
                guard event.timestamp - lastRowGestureAt > NSEvent.doubleClickInterval else { return }
                guard openableSources.contains("dsh"), pendingAction == nil else { return }
                let token = UUID(), generation = detailGeneration
                pendingAction = token
                refreshActions()
                onOpenSource("dsh") { [weak self] reply in
                    guard let self, self.pendingAction == token else { return }
                    self.pendingAction = nil
                    self.refreshActions()
                    if reply["ok"] as? Bool != true, self.sessionsExpanded, self.detailGeneration == generation {
                        self.showActionFailure(reply["code"] as? String ?? "OFFLINE")
                    }
                }
            } else if event.clickCount == 1 {
                // A press can arrive while the window is still growing under the pointer.
                let frame = sessionsExpanded && animatingShape ? expandedFrame()?.origin : nil
                dragStart = (point, frame ?? tray.frame.origin, circleOrigin)
            }
        case .leftMouseDragged, .leftMouseUp:
            guard let start = dragStart else { return }
            let dx = point.x - start.point.x, dy = point.y - start.point.y
            if dragMoved || hypot(dx, dy) >= 4 {
                let firstMove = !dragMoved
                dragMoved = true
                if firstMove { syncCompactAppearance() }
                circleOrigin = NSPoint(x: start.anchor.x + dx, y: start.anchor.y + dy)
                if !animatingShape { tray.setFrameOrigin(NSPoint(x: start.frame.x + dx, y: start.frame.y + dy)) }
            }
            if event.type == .leftMouseUp {
                dragStart = nil
                notePanelInteraction()
                if dragMoved {
                    dragMoved = false
                    saveTrayPosition()
                    syncCompactAppearance()
                    if sessionsExpanded && !animatingShape && !tray.frame.contains(point) { closeDetail() }
                }
            }
        default: break
        }
    }

    @objc private func closeItemCard() {
        let target = inspectedItem
        inspectedItem = nil
        actionFeedback.isHidden = true
        notePanelInteraction()
        refreshActions()
        if let target, let index = indexOfTarget(target) {
            table.selectRowIndexes(IndexSet(integer: index), byExtendingSelection: false)
            table.scrollRowToVisible(index)
        }
        refreshScrollRange()
        placeDetail()
        if detail?.isKeyWindow == true { detail?.makeFirstResponder(table) }
    }

    private func inspect(_ item: StandaloneRadarFeed.Item) {
        inspectedItem = item
        actionFeedback.isHidden = true
        notePanelInteraction()
        refreshActions()
        refreshScrollRange()
        placeDetail()
        if detail?.isKeyWindow == true { detail?.makeFirstResponder(back) }
    }

    private func rememberExternal(_ app: NSRunningApplication?) {
        if let app, app.processIdentifier != ProcessInfo.processInfo.processIdentifier, app.activationPolicy == .regular {
            lastExternalApp = app
        }
    }

    @objc private func toggleDetail() {
        if sessionsExpanded && !preview { closeDetail() } else { showDetail(tracksPointer: true) }
    }

    func previewFromPointer(_ point: NSPoint) {
        guard showingTray, !sessionsExpanded, !animatingShape, !hoverSuppressed, !hudMenuTracking, dragStart == nil,
              NSApp.modalWindow == nil, let rect = capsuleScreenRect(), containsCapsule(point, rect: rect) else { return }
        preview = true
        detailGeneration = UUID()
        actionFeedback.isHidden = true
        refreshActions()
        morphHUD(expand: true)
        beginPointerWatch()
    }

    private func capsuleScreenRect() -> NSRect? {
        guard let tray else { return nil }
        if !sessionsExpanded, !animatingShape {
            return tray.convertToScreen(capsule.convert(capsule.bounds, to: nil))
        }
        return compactFrame
    }

    private func containsCapsule(_ point: NSPoint, rect: NSRect) -> Bool {
        let radius = min(rect.height, rect.width) / 2
        return NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius).contains(point)
    }

    private func expandedFrame() -> NSRect? {
        let anchor = NSRect(origin: circleOrigin, size: NSSize(width: 56, height: 56))
        guard let detail, let stack = panelStack,
              let screen = NSScreen.screens.first(where: { $0.frame.contains(NSPoint(x: anchor.midX, y: anchor.midY)) }) ?? detail.screen ?? NSScreen.main else { return nil }
        let margin: CGFloat = 12
        let region = screen.visibleFrame.insetBy(dx: margin, dy: margin)
        let width: CGFloat = min(320, region.width)
        let rowHeight: CGFloat = items.isEmpty ? 32 : CGFloat(min(6, items.count)) * 42
        let band: CGFloat = statsLabels.filter { !$0.isHidden }.count > 2 ? 48 : (clearEnded.isHidden && statsLabels.allSatisfy { $0.isHidden } ? 0 : 32)
        statsHeight.constant = band
        let baseHeight = band + 24 + 34 + rowHeight + (items.count > 6 ? 24 : 0)
        let desiredHeight = inspectedItem == nil && actionFeedback.isHidden ? baseHeight : max(170, 24 + band + ceil(stack.fittingSize.height))
        let height = min(region.height, desiredHeight)
        var left = anchor.midX >= screen.visibleFrame.midX
        var up = anchor.midY <= screen.visibleFrame.midY
        let needX = max(0, width - anchor.width - margin), needY = max(0, height - anchor.height - margin)
        let leftSpace = anchor.minX - region.minX, rightSpace = region.maxX - anchor.maxX
        let upSpace = region.maxY - anchor.maxY, downSpace = anchor.minY - region.minY
        if left && leftSpace < needX && rightSpace >= needX { left = false }
        if !left && rightSpace < needX && leftSpace >= needX { left = true }
        if up && upSpace < needY && downSpace >= needY { up = false }
        if !up && downSpace < needY && upSpace >= needY { up = true }
        growLeft = left
        if growUp != up {
            growUp = up
            if up {
                bandAtTop?.isActive = false; bodyAfterBand?.isActive = false
                bandAtBottom?.isActive = true; bodyStartsTop?.isActive = true
            } else {
                bandAtBottom?.isActive = false; bodyStartsTop?.isActive = false
                bandAtTop?.isActive = true; bodyAfterBand?.isActive = true
            }
        }
        statsBand.needsLayout = true
        let x = anchor.minX - (left ? width - margin - anchor.width : margin)
        let y = anchor.minY - (up ? margin : height - margin - anchor.height)
        return NSRect(x: max(region.minX, min(x, region.maxX - width)),
                      y: max(region.minY, min(y, region.maxY - height)), width: width, height: height).integral
    }

    private func placeDetail() {
        guard sessionsExpanded, !animatingShape, !dragMoved, let detail, let frame = expandedFrame(), detail.frame != frame else { return }
        detail.setFrame(frame, display: true)
        detail.invalidateShadow()
        layoutBanners()
    }

    // The capsule and the list are two states of the same macOS window, not stacked panels.
    private func morphHUD(expand: Bool) {
        guard let panel = tray, let compactView, let detailSurface, sessionsExpanded != expand else { return }
        guard let target = expand ? expandedFrame() : compactFrame else { return }
        sessionsExpanded = expand
        animatingShape = true
        shapeTransition?.cancel()
        let transition = RadarWindowTransition()
        shapeTransition = transition
        compactView.isHidden = true
        syncCompactAppearance()
        if expand {
            if let container = panel.contentView, detailSurface.superview == nil {
                detailSurface.frame = container.bounds
                container.addSubview(detailSurface)
            }
            if detailSurface.isHidden { detailSurface.alphaValue = 0 }
            detailSurface.isHidden = false
        }
        let start = panel.frame
        let startAlpha = detailSurface.alphaValue
        let endAlpha: CGFloat = expand ? 1 : 0
        guard shapeTransition === transition else { return }
        transition.run(animated: !shouldReduceMotion()) { [weak self, weak panel, weak compactView, weak detailSurface, weak transition] progress in
            guard let self, let panel, let compactView, let detailSurface, let transition,
                  self.shapeTransition === transition, self.tray === panel else { return }
            if progress < 1 {
                func mix(_ a: CGFloat, _ b: CGFloat) -> CGFloat { a + (b - a) * progress }
                let frame = NSRect(x: mix(start.minX, target.minX), y: mix(start.minY, target.minY),
                                   width: mix(start.width, target.width), height: mix(start.height, target.height))
                detailSurface.alphaValue = mix(startAlpha, endAlpha)
                panel.setFrame(frame.integral, display: true)
                return
            }
            // Hidden Auto Layout descendants still impose a minimum window size in AppKit.
            if !expand { detailSurface.removeFromSuperview() }
            guard self.shapeTransition === transition else { return }
            detailSurface.alphaValue = endAlpha
            detailSurface.isHidden = !expand
            compactView.isHidden = expand
            panel.setFrame(expand ? target : self.compactFrame, display: true)
            guard self.shapeTransition === transition else { return }
            self.shapeTransition = nil
            self.animatingShape = false
            // A refresh during the transition may have changed the row count or anchor.
            if expand { self.placeDetail() }
            else if panel.frame != self.compactFrame { panel.setFrame(self.compactFrame, display: true) }
            guard self.tray === panel, self.sessionsExpanded == expand, !self.animatingShape else { return }
            panel.contentView?.layoutSubtreeIfNeeded()
            self.syncCompactAppearance()
            self.layoutBanners()
            panel.invalidateShadow()
            if !expand, let rect = self.capsuleScreenRect() {
                // A tracking-area enter during the animation is lost by AppKit. Recheck the
                // actual endpoint, but don't undo a deliberate Esc/click dismissal.
                let point = self.pointerLocation()
                if !self.containsCapsule(point, rect: rect) { self.hoverSuppressed = false }
                else if !self.hoverSuppressed && self.showingTray { self.previewFromPointer(point) }
            }
        }
    }

    private func beginPointerWatch() {
        tracksPointer = true
        pointerOutsideSince = nil
        hoverWasInside = false
        cancelExitTimer()
        guard hoverTimer == nil else { return }
        let timer = Timer(timeInterval: 0.25, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.updatePointer(self.pointerLocation(), at: ProcessInfo.processInfo.systemUptime)
            }
        }
        RunLoop.main.add(timer, forMode: .common)
        hoverTimer = timer
    }

    private func endPointerWatch() {
        tracksPointer = false
        hoverTimer?.invalidate()
        hoverTimer = nil
        cancelExitTimer()
        pointerOutsideSince = nil
        hoverWasInside = false
    }

    private func cancelExitTimer() {
        exitTimer?.invalidate()
        exitTimer = nil
    }

    private var extendedExit: Bool {
        guard let inspectedItem else { return false }
        return ["failed", "needs-approval", "needs-answer"].contains(inspectedItem.status)
    }

    private var pointerWatchPaused: Bool {
        hudMenuTracking || detail?.attachedSheet != nil || NSApp.modalWindow != nil ||
        dragStart != nil || NSEvent.pressedMouseButtons != 0 || animatingShape
    }

    private func pointerBoundaryChanged() {
        guard tracksPointer, sessionsExpanded, let detail, !pointerWatchPaused else { return }
        if detail.frame.contains(pointerLocation()) {
            cancelExitTimer()
            pointerOutsideSince = nil
        } else if !extendedExit { armExitTimer() }
    }

    private func armExitTimer() {
        guard exitTimer == nil else { return }
        let timer = Timer(timeInterval: 0.4, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.exitTimer = nil
                guard self.tracksPointer, self.sessionsExpanded, !self.extendedExit, !self.pointerWatchPaused,
                      self.detail?.frame.contains(self.pointerLocation()) == false else { return }
                if let time = self.lastPanelInteraction, ProcessInfo.processInfo.systemUptime - time < 0.8 { self.armExitTimer() }
                else { self.closeDetail() }
            }
        }
        RunLoop.main.add(timer, forMode: .common)
        exitTimer = timer
    }

    func updatePointer(_ point: NSPoint, at now: TimeInterval) {
        guard tracksPointer, sessionsExpanded, let detail else { return }
        if pointerWatchPaused {
            cancelExitTimer()
            pointerOutsideSince = nil
            hoverWasInside = false
            return
        }
        if detail.frame.contains(point) {
            cancelExitTimer()
            hoverWasInside = true
            pointerOutsideSince = nil
            return
        }
        let departed = hoverWasInside
        hoverWasInside = false
        if extendedExit {
            cancelExitTimer()
            if let since = pointerOutsideSince, now - since >= 1.2 { closeDetail() }
            else if pointerOutsideSince == nil { pointerOutsideSince = now }
        } else if let last = lastPanelInteraction, now - last < 0.8 {
            pointerOutsideSince = nil
            armExitTimer()
        } else if departed || pointerOutsideSince.map({ now - $0 >= 0.4 }) == true {
            closeDetail()
        } else {
            if pointerOutsideSince == nil { pointerOutsideSince = now }
            armExitTimer()
        }
    }

    private func closeDetail() {
        guard sessionsExpanded, let detail else { return }
        hoverSuppressed = capsuleScreenRect().map { containsCapsule(pointerLocation(), rect: $0) } == true
        let restoreFocus = allowsFocusChanges && !suppressRestore && detail.isKeyWindow && NSApp.isActive
        let previous = returnApp
        let sameApp = returnWindow
        returnApp = nil
        returnWindow = nil
        if detail.isKeyWindow { detail.resignKey() }
        detail.keyboardEnabled = false
        preview = false
        endPointerWatch()
        lastPanelInteraction = nil
        inspectedItem = nil
        durationTimer?.invalidate()
        durationTimer = nil
        morphHUD(expand: false)
        guard restoreFocus else { return }
        DispatchQueue.main.async { [weak self, weak sameApp] in
            guard self?.sessionsExpanded == false, NSApp.isActive else { return }
            if let sameApp, sameApp.isVisible { sameApp.makeKeyAndOrderFront(nil) }
            else if NSApp.keyWindow == nil, let previous, !previous.isTerminated, !previous.isHidden {
                _ = previous.activate(options: [])
            }
        }
    }

    private func showDetail(tracksPointer: Bool = false) {
        guard let detail else { return }
        if !sessionsExpanded { detailGeneration = UUID(); actionFeedback.isHidden = true }
        preview = false
        refreshActions()
        if !sessionsExpanded { morphHUD(expand: true) }
        else { placeDetail() }
        if tracksPointer { beginPointerWatch() }
        else { endPointerWatch() }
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
        let shouldSetInitialFocus = !detail.isKeyWindow
        detail.keyboardEnabled = true
        if allowsFocusChanges {
            NSApp.activate(ignoringOtherApps: true)
            detail.makeKeyAndOrderFront(nil)
        }
        if shouldSetInitialFocus { detail.makeFirstResponder(table) }
        if durationTimer == nil {
            durationTimer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
                MainActor.assumeIsolated { self?.refreshVisibleDurations() }
            }
        }
    }

    func numberOfRows(in tableView: NSTableView) -> Int { items.count }

    func tableView(_ tableView: NSTableView, rowViewForRow row: Int) -> NSTableRowView? {
        StandaloneRadarPanelRow()
    }

    func tableViewSelectionDidChange(_ notification: Notification) {
        if !restoringSelection {
            if pendingAction == nil { actionFeedback.isHidden = true }
            refreshActions()
            placeDetail()
        }
    }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        guard items.indices.contains(row) else { return nil }
        let identifier = NSUserInterfaceItemIdentifier("root-session")
        let cell = tableView.makeView(withIdentifier: identifier, owner: nil) as? SessionCell ?? SessionCell()
        cell.identifier = identifier
        cell.show(items[row], connected: state.connected, action: rowActionLabel(items[row]))
        return cell
    }

    private func refreshVisibleDurations() {
        guard sessionsExpanded else { return }
        table.enumerateAvailableRowViews { rowView, index in
            guard self.items.indices.contains(index), let cell = rowView.view(atColumn: 0) as? SessionCell else { return }
            cell.show(self.items[index], connected: self.state.connected, action: self.rowActionLabel(self.items[index]))
        }
    }

    private func indexOfTarget(_ target: StandaloneRadarFeed.Item) -> Int? {
        let matches = items.indices.filter { target.matches(items[$0]) }
        return matches.count == 1 ? matches.first : nil
    }
    func activateTarget(_ pressed: StandaloneRadarFeed.Item, inspectOnly: Bool = false) {
        guard sessionsExpanded, !rowScroll.isHidden, let index = indexOfTarget(pressed) else { return }
        let item = items[index]
        table.selectRowIndexes(IndexSet(integer: index), byExtendingSelection: false)
        if inspectOnly || localOnly(item) { inspect(item); return }
        if pressed.actions.contains("resume") && !item.allows("resume", connected: state.connected) {
            showActionFailure("ACTION_UNAVAILABLE")
            return
        }
        activate(pressed)
    }
    func activateSelectedRow() { if let item = selectedItem { activateTarget(item) } }
    private func activate(_ item: StandaloneRadarFeed.Item) {
        guard pendingAction == nil, state.connected, item.status != "stale" else { return }
        notePanelInteraction()
        if item.allows("resume", connected: true) { invoke("resume", item) }
        else if canOpen(item) { invoke("open", item) }
        else { inspect(item) }
    }
    @objc private func invokeResume() { if let item = inspectedItem { invoke("resume", item) } }
    @objc private func invokeOpen() { if let item = inspectedItem { invoke("open", item) } }
    private func invoke(_ action: String, _ item: StandaloneRadarFeed.Item) {
        guard pendingAction == nil, state.connected, let index = indexOfTarget(item) else { return }
        let current = items[index]
        guard !localOnly(current) else { inspect(current); return }
        let canInvoke = item.allows(action, connected: true)
        guard canInvoke ? current.allows(action, connected: true) : (action == "open" && canOpen(current) && openableSources.contains(item.src)) else {
            showActionFailure("ACTION_UNAVAILABLE"); return
        }
        let operation = UUID(), generation = detailGeneration
        pendingAction = operation
        actionFeedback.isHidden = true
        refreshActions()
        placeDetail()
        let reply: Reply = { [weak self] response in
            guard let self, self.pendingAction == operation else { return }
            self.pendingAction = nil
            self.actionFeedback.isHidden = true
            self.refreshActions()
            self.placeDetail()
            guard self.detailGeneration == generation else { return }
            if !self.sessionsExpanded {
                if response["ok"] as? Bool != true { self.showActionFailure(response["code"] as? String ?? "OFFLINE") }
                return
            }
            guard response["ok"] as? Bool == true else {
                if self.preview || (NSApp.isActive && self.detail?.isKeyWindow == true) { self.showActionFailure(response["code"] as? String ?? "OFFLINE") }
                else { self.actionFeedback.isHidden = true }
                return
            }
            self.suppressRestore = true
            self.closeDetail()
            self.suppressRestore = false
        }
        if canInvoke, let onInvokeTarget { onInvokeTarget(item.src, action, item.ref, StandaloneRadarActionTarget(item), reply) }
        else if canInvoke { onInvoke(item.src, action, item.ref, reply) }
        else { onOpenSource(item.src, reply) }
    }
    @objc private func showDiagnostics() { onDiagnostics() }

    func menuNeedsUpdate(_ menu: NSMenu) {
        guard menu === rowMenu else { return }
        menu.removeAllItems()
        guard let row = table.menuTarget, indexOfTarget(row) != nil else { return }
        let details = NSMenuItem(title: "会话详情", action: #selector(invokeRowMenu(_:)), keyEquivalent: "")
        details.representedObject = (row, "details")
        details.target = self
        menu.addItem(details)
        guard !localOnly(row) else { return }
        for (name, action, available) in [("返回会话", "resume", row.allows("resume", connected: state.connected)),
                                           ("仅打开应用", "open", canOpen(row))] where available {
            let entry = NSMenuItem(title: name, action: #selector(invokeRowMenu(_:)), keyEquivalent: "")
            entry.representedObject = (row, action)
            entry.target = self
            entry.isEnabled = pendingAction == nil
            menu.addItem(entry)
        }
    }

    @objc private func invokeRowMenu(_ sender: NSMenuItem) {
        guard let (target, action) = sender.representedObject as? (StandaloneRadarFeed.Item, String),
              table.menuTarget == target,
              let index = indexOfTarget(target) else { return }
        if action == "details" { inspect(items[index]) }
        else { invoke(action, target) }
    }

    func menuWillOpen(_ menu: NSMenu) {
        hudMenuTracking = true
        cancelExitTimer()
        hoverWasInside = false
        pointerOutsideSince = nil
        if menu !== rowMenu {
            menu.item(withTitle: "置顶开/关")?.state = tray?.level == .screenSaver ? .on : .off
        }
    }

    func menuDidClose(_ menu: NSMenu) {
        hudMenuTracking = false
        pointerOutsideSince = nil
    }

    private final class SessionCell: NSTableCellView {
        private let title = NSTextField(labelWithString: "")
        private let subtitle = NSTextField(labelWithString: "")
        private let badge = NSImageView()
        private let failureBar = NSView()

        override func draw(_ dirtyRect: NSRect) {
            NSColor(calibratedWhite: 1, alpha: 0.055).setFill()
            NSBezierPath(rect: NSRect(x: 0, y: 0, width: bounds.width, height: 0.5)).fill()
        }

        override init(frame: NSRect = .zero) {
            super.init(frame: frame)
            title.lineBreakMode = .byTruncatingTail
            subtitle.lineBreakMode = .byTruncatingTail
            title.textColor = NSColor(calibratedWhite: 1, alpha: 0.92)
            title.font = .systemFont(ofSize: 12.5, weight: .medium)
            subtitle.font = .systemFont(ofSize: 10.5)
            title.setAccessibilityElement(false)
            subtitle.setAccessibilityElement(false)
            badge.setAccessibilityElement(false)
            badge.imageScaling = .scaleProportionallyUpOrDown
            failureBar.wantsLayer = true
            failureBar.layer?.cornerRadius = 1.5
            failureBar.layer?.backgroundColor = NSColor.systemRed.withAlphaComponent(0.9).cgColor
            setAccessibilityElement(true)
            setAccessibilityRole(.cell)
            let labels = NSStackView(views: [title, subtitle])
            labels.orientation = .vertical
            labels.alignment = .leading
            labels.spacing = 3
            addSubview(labels)
            addSubview(badge)
            addSubview(failureBar)
            labels.translatesAutoresizingMaskIntoConstraints = false
            badge.translatesAutoresizingMaskIntoConstraints = false
            failureBar.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([
                badge.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 5),
                badge.widthAnchor.constraint(equalToConstant: 27),
                badge.heightAnchor.constraint(equalToConstant: 27),
                badge.centerYAnchor.constraint(equalTo: centerYAnchor),
                failureBar.leadingAnchor.constraint(equalTo: leadingAnchor),
                failureBar.widthAnchor.constraint(equalToConstant: 3),
                failureBar.heightAnchor.constraint(equalToConstant: 24),
                failureBar.centerYAnchor.constraint(equalTo: centerYAnchor),
                labels.leadingAnchor.constraint(equalTo: badge.trailingAnchor, constant: 10),
                labels.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -2),
                labels.centerYAnchor.constraint(equalTo: centerYAnchor),
                title.widthAnchor.constraint(lessThanOrEqualTo: labels.widthAnchor),
                subtitle.widthAnchor.constraint(lessThanOrEqualTo: labels.widthAnchor)
            ])
        }
        required init?(coder: NSCoder) { nil }

        func show(_ item: StandaloneRadarFeed.Item, connected: Bool, action: String) {
            let heading = item.caption
            let status = item.statusText(connected: connected)
            let duration = item.durationText(connected: connected)
            title.stringValue = heading
            subtitle.stringValue = item.summary(connected: connected) + (action == "仅打开应用" ? " · 仅打开应用" : "")
            subtitle.toolTip = subtitle.stringValue
            badge.image = RadarSourceIcon.image(item.src, client: item.client, status: item.status)
            let failed = item.status == "failed"
            let waiting = ["needs-approval", "needs-answer"].contains(item.status)
            subtitle.textColor = failed ? .systemRed : (waiting ? .systemOrange : NSColor(calibratedWhite: 1, alpha: 0.73))
            failureBar.isHidden = !failed
            toolTip = "\(heading) · \(duration) · \(action)"
            setAccessibilityLabel("\(item.source) · \(heading) · \(status) · \(duration) · \(action)")
        }
    }
}
