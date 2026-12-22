import AppKit

@main struct UpdateCheckTests {
    static func main() async throws {
        func require(_ condition: @autoclosure () -> Bool, _ label: String) {
            guard condition() else { fputs("FAIL \(label)\n", stderr); exit(1) }
            print("PASS \(label)")
        }
        func data(_ version: String, _ assets: [[String: String]] = []) throws -> Data {
            try JSONSerialization.data(withJSONObject: ["tag_name": version, "body": "更新说明", "draft": false, "prerelease": false, "assets": assets])
        }
        let name = "Agent-Radar-mac-arm64.zip"
        let url = "https://github.com/pawsey0319/agent-radar/releases/download/v0.17.0/\(name)"
        let valid = ["name": name, "browser_download_url": url]
        let newer = try RadarUpdateCheck.evaluate(data: data("v0.17.0", [valid]), current: "0.16.0", architecture: "arm64")
        require(newer.download?.absoluteString == url && newer.message.contains("更新说明"), "new release offers validated asset")
        let same = try RadarUpdateCheck.evaluate(data: data("v0.16.0", [valid]), current: "0.16.0", architecture: "arm64")
        require(same.download == nil && same.message.contains("最新"), "same version")
        let older = try RadarUpdateCheck.evaluate(data: data("v0.15.0"), current: "0.16.0", architecture: "arm64")
        require(older.download == nil, "older version")
        let absent = try RadarUpdateCheck.evaluate(data: data("v0.17.0"), current: "0.16.0", architecture: "arm64")
        require(absent.download == nil && absent.message.contains("暂无"), "no compatible asset")
        let wrong = ["name": name, "browser_download_url": "https://example.com/evil.zip"]
        let invalid = try RadarUpdateCheck.evaluate(data: data("v0.17.0", [wrong]), current: "0.16.0", architecture: "arm64")
        require(invalid.download == nil, "untrusted link rejected")
        let duplicate = try RadarUpdateCheck.evaluate(data: data("v0.17.0", [valid, valid]), current: "0.16.0", architecture: "arm64")
        require(duplicate.download == nil, "ambiguous assets rejected")
        let missing = try RadarUpdateCheck.response(data: Data(), status: 404, current: "0.16.0", architecture: "arm64")
        require(missing.download == nil && missing.message.contains("暂无"), "missing release")
        do {
            _ = try RadarUpdateCheck.response(data: Data(), status: 503, current: "0.16.0", architecture: "arm64")
            require(false, "server failure rejected")
        } catch { print("PASS server failure rejected") }
        require(RadarUpdateCheck.version("v1.2.3") == [1, 2, 3], "parse release version")
        require(RadarUpdateCheck.version("v1.2.3-beta") == nil && RadarUpdateCheck.version("1.2") == nil, "invalid versions rejected")
        do {
            _ = try RadarUpdateCheck.evaluate(data: data("v1.0-beta"), current: "0.16.0", architecture: "arm64")
            require(false, "malformed release rejected")
        } catch { print("PASS malformed release rejected") }

        func fallback(_ location: String?, current: String = "0.16.0", status: Int = 403) async throws -> RadarUpdateCheck.Result {
            var paths: [URL] = []
            let result = try await RadarUpdateCheck.check(current: current, architecture: "arm64") { request in
                let url = request.url!
                paths.append(url)
                if url == RadarUpdateCheck.endpoint {
                    return (Data(), HTTPURLResponse(url: url, statusCode: status, httpVersion: nil,
                                                    headerFields: ["X-RateLimit-Remaining": "0"])!)
                }
                require(request.httpMethod == "HEAD", "fallback requests only release headers")
                return (Data(), HTTPURLResponse(url: url, statusCode: location == nil ? 404 : 302, httpVersion: nil,
                                                headerFields: location.map { ["Location": $0] })!)
            }
            require(paths == [RadarUpdateCheck.endpoint, RadarUpdateCheck.latestPage], "exactly one request per endpoint")
            return result
        }
        let tagPath = "/pawsey0319/agent-radar/releases/tag/v0.16.1"
        let limited = try await fallback(tagPath)
        require(limited.releasePage?.absoluteString == "https://github.com\(tagPath)" && limited.download == nil,
                "403 fallback identifies newer version without claiming a compatible asset")
        let current = try await fallback("https://github.com\(tagPath)", current: "0.16.1", status: 429)
        require(current.releasePage == nil && current.message.contains("已是最新正式版"), "429 fallback confirms current version")
        for location in ["https://example.com\(tagPath)", "https://github.com/other/agent-radar/releases/tag/v9.0.0",
                         "https://github.com\(tagPath)?extra=1", "\(tagPath)-beta", "\(tagPath)/extra", "%2f\(tagPath)", nil] {
            let result = try await fallback(location)
            require(result.releasePage == RadarUpdateCheck.latestPage && result.download == nil && !result.message.contains("发现新版本"),
                    "untrusted redirect or missing release does not confirm a version")
        }
        let api = try await RadarUpdateCheck.check(current: "0.16.0", architecture: "arm64") { request in
            require(request.url == RadarUpdateCheck.endpoint, "no fallback for successful API")
            return (try data("v0.17.0", [valid]), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        require(api.releasePage == nil && api.download?.absoluteString == url, "normal API still offers validated downloads")
        do {
            _ = try await RadarUpdateCheck.check(current: "0.16.0", architecture: "arm64") { request in
                require(request.url == RadarUpdateCheck.endpoint, "unrelated 403 must not fall back")
                return (Data(), HTTPURLResponse(url: request.url!, statusCode: 403, httpVersion: nil, headerFields: nil)!)
            }
            require(false, "non-rate-limit 403 must remain an error")
        } catch { print("PASS unrelated 403 remains an error") }
        if CommandLine.arguments.contains("--live") {
            let live = try await RadarUpdateCheck.check(current: "0.16.0", architecture: "arm64")
            require(live.message.contains("发现新版本"), "production network path verifies a published version")
            print("LIVE \(live.message)")
        }
        if CommandLine.arguments.contains("--live-fallback") {
            let live = try await RadarUpdateCheck.check(current: "0.16.0", architecture: "arm64") { request in
                if request.url == RadarUpdateCheck.endpoint {
                    return (Data(), HTTPURLResponse(url: RadarUpdateCheck.endpoint, statusCode: 403, httpVersion: nil,
                                                    headerFields: ["X-RateLimit-Remaining": "0"])!)
                }
                return try await RadarUpdateCheck.request(request)
            }
            require(live.message.contains("发现新版本") && live.releasePage != RadarUpdateCheck.latestPage &&
                    live.releasePage != nil && live.download == nil, "injected 403 falls back to the real GitHub release redirect")
            print("LIVE FALLBACK \(live.message)")
        }
    }
}
