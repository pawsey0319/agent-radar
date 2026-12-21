import AppKit

@main struct UpdateCheckTests {
    static func main() throws {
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
    }
}
