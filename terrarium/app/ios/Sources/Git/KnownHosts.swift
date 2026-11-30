import Foundation

/// The SSH servers the user trusts, by host key (D64): trusted on first use,
/// after the user compares the fingerprint. No keys are built in.
struct KnownHost: Codable, Hashable, Identifiable, Sendable {
    var host: String
    var port: Int
    var type: String
    var key: String // base64 of the public key blob, as in known_hosts
    var added = Date()

    var id: String { "\(host):\(port) \(type) \(key)" }
    var hostLabel: String { port == 22 ? host : "[\(host)]:\(port)" }
    var fingerprint: String { SSHKey.fingerprint(Data(base64Encoded: key) ?? Data()) }
}

final class KnownHosts: @unchecked Sendable {
    static let shared = KnownHosts()

    /// Host key types libssh2 can verify in this build (mbedTLS: no Ed25519).
    static let supportedTypes: Set<String> = ["ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521", "ssh-rsa"]

    enum Check: Equatable { case trusted, unknown, changed }

    private let lock = NSLock()
    private var added: [KnownHost]
    private let file: URL

    init() {
        file = Git.configDirectory.appendingPathComponent("known_hosts.json")
        added = (try? JSONDecoder().decode([KnownHost].self, from: Data(contentsOf: file))) ?? []
        writeOpenSSHFile()
    }

    var all: [KnownHost] { lock.withLock { added } }

    func check(host: String, port: Int, type: String, key: Data) -> Check {
        let entries = all.filter { $0.host.lowercased() == host.lowercased() && $0.port == port }
        if entries.contains(where: { $0.type == type && $0.key == key.base64EncodedString() }) { return .trusted }
        // A known host with another key of the same type, or only keys of
        // types that this build can't negotiate, is a changed key: no prompt
        // to trust it, the user has to remove the old entry first.
        return entries.isEmpty ? .unknown : .changed
    }

    func trust(host: String, port: Int, type: String, key: Data) {
        lock.withLock {
            added.append(KnownHost(host: host, port: port, type: type, key: key.base64EncodedString()))
            save()
        }
        writeOpenSSHFile()
    }

    func remove(_ entry: KnownHost) {
        lock.withLock {
            added.removeAll { $0.id == entry.id }
            save()
        }
        writeOpenSSHFile()
    }

    func removeAll() {
        lock.withLock {
            added = []
            save()
        }
        writeOpenSSHFile()
    }

    private func save() {
        try? JSONEncoder().encode(added).write(to: file, options: .atomic)
    }

    /// libgit2 reads ~/.ssh/known_hosts (HOME is the app's container) to
    /// pick which host key type to ask for; the check itself is ours.
    private func writeOpenSSHFile() {
        let dir = URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent(".ssh")
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let lines = all.filter { Self.supportedTypes.contains($0.type) }.map { "\($0.hostLabel) \($0.type) \($0.key)" }
        try? (lines.joined(separator: "\n") + "\n").write(to: dir.appendingPathComponent("known_hosts"), atomically: true, encoding: .utf8)
    }
}
