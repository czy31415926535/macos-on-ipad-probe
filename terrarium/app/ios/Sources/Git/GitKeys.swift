import CryptoKit
import Foundation
import Security

// SSH keys for git (D64): made on the device or imported, kept in the Keychain,
// signed with CryptoKit for libssh2 (Git.swift's sign callback).

/// SSH's wire format: big-endian lengths, strings, mpints.
struct SSHWriter {
    var data = Data()
    mutating func u32(_ v: UInt32) { withUnsafeBytes(of: v.bigEndian) { data.append(contentsOf: $0) } }
    mutating func string(_ d: Data) { u32(UInt32(d.count)); data.append(d) }
    mutating func string(_ s: String) { string(Data(s.utf8)) }
    /// An unsigned big integer as an mpint: no leading zeros, a zero byte
    /// first when the high bit is set.
    mutating func mpint(_ bytes: Data) {
        var b = Data(bytes.drop(while: { $0 == 0 }))
        if let first = b.first, first & 0x80 != 0 { b.insert(0, at: 0) }
        string(b)
    }
}

struct SSHReader {
    let data: Data
    var offset = 0
    init(_ data: Data) { self.data = Data(data) }
    struct Truncated: Error {}
    mutating func bytes(_ n: Int) throws -> Data {
        guard n >= 0, offset + n <= data.count else { throw Truncated() }
        defer { offset += n }
        return data.subdata(in: offset..<offset + n)
    }
    mutating func u32() throws -> UInt32 { try bytes(4).reduce(0) { $0 << 8 | UInt32($1) } }
    mutating func string() throws -> Data { try bytes(Int(u32())) }
    mutating func text() throws -> String { String(decoding: try string(), as: UTF8.self) }
}

enum SSHKeyKind: String, Codable, CaseIterable, Sendable {
    case ed25519
    case p256
    case secureEnclaveP256

    var label: String {
        switch self {
        case .ed25519: "Ed25519"
        case .p256: "ECDSA P-256"
        case .secureEnclaveP256: "ECDSA P-256 (Secure Enclave)"
        }
    }
    var algorithm: String { self == .ed25519 ? "ssh-ed25519" : "ecdsa-sha2-nistp256" }
}

/// One of the user's SSH keys. The private part lives in the Keychain
/// (Ed25519 and P-256) or in the Secure Enclave (the Keychain holds only an
/// opaque handle that works on this device).
struct SSHKey: Codable, Sendable, Identifiable, Hashable {
    var id = UUID().uuidString
    /// What the user calls it ("Work", "GitHub", ...).
    var name: String
    var kind: SSHKeyKind
    var comment: String
    var created: Date
    var secret: Data

    init(name: String, kind: SSHKeyKind, comment: String, created: Date = Date(), secret: Data) {
        self.name = name
        self.kind = kind
        self.comment = comment
        self.created = created
        self.secret = secret
    }

    // Keys saved before there could be several have no id and no name.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        kind = try c.decode(SSHKeyKind.self, forKey: .kind)
        comment = try c.decode(String.self, forKey: .comment)
        created = try c.decode(Date.self, forKey: .created)
        secret = try c.decode(Data.self, forKey: .secret)
        id = try c.decodeIfPresent(String.self, forKey: .id) ?? UUID().uuidString
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? "SSH Key"
    }

    enum KeyError: Error, CustomStringConvertible {
        case notOpenSSH, encrypted(String), unsupported(String), corrupt, noSecureEnclave
        var description: String {
            switch self {
            case .notOpenSSH: "Not an OpenSSH private key (-----BEGIN OPENSSH PRIVATE KEY-----)."
            case .encrypted(let cipher): "The key is encrypted (\(cipher)); remove the passphrase with `ssh-keygen -p` first."
            case .unsupported(let type): "Unsupported key type \(type); use Ed25519 or ECDSA P-256."
            case .corrupt: "The key is damaged."
            case .noSecureEnclave: "This device has no Secure Enclave."
            }
        }
    }

    static func generate(_ kind: SSHKeyKind, name: String? = nil, comment: String) throws -> SSHKey {
        let secret: Data
        switch kind {
        case .ed25519: secret = Curve25519.Signing.PrivateKey().rawRepresentation
        case .p256: secret = P256.Signing.PrivateKey().rawRepresentation
        case .secureEnclaveP256:
            guard SecureEnclave.isAvailable else { throw KeyError.noSecureEnclave }
            secret = try SecureEnclave.P256.Signing.PrivateKey().dataRepresentation
        }
        return SSHKey(name: name ?? kind.label, kind: kind, comment: comment, secret: secret)
    }

    /// The public key as SSH sends it (and as known_hosts and GitHub show it).
    var publicKeyBlob: Data {
        var w = SSHWriter()
        w.string(kind.algorithm)
        switch kind {
        case .ed25519:
            w.string((try? Curve25519.Signing.PrivateKey(rawRepresentation: secret))?.publicKey.rawRepresentation ?? Data())
        case .p256:
            w.string("nistp256")
            w.string((try? P256.Signing.PrivateKey(rawRepresentation: secret))?.publicKey.x963Representation ?? Data())
        case .secureEnclaveP256:
            w.string("nistp256")
            w.string((try? SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: secret))?.publicKey.x963Representation ?? Data())
        }
        return w.data
    }

    var openSSHPublicKey: String { "\(kind.algorithm) \(publicKeyBlob.base64EncodedString()) \(comment)" }
    var fingerprint: String { SSHKey.fingerprint(publicKeyBlob) }

    static func fingerprint(_ blob: Data) -> String {
        "SHA256:" + Data(SHA256.hash(data: blob)).base64EncodedString().replacingOccurrences(of: "=", with: "")
    }

    /// The signature for libssh2's sign callback: the blob inside the
    /// signature string (Ed25519: 64 bytes; ECDSA: mpint r, mpint s).
    func sign(_ data: Data) throws -> Data {
        switch kind {
        case .ed25519:
            return try Curve25519.Signing.PrivateKey(rawRepresentation: secret).signature(for: data)
        case .p256:
            return Self.ecdsaBlob(try P256.Signing.PrivateKey(rawRepresentation: secret).signature(for: data).rawRepresentation)
        case .secureEnclaveP256:
            return Self.ecdsaBlob(try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: secret).signature(for: data).rawRepresentation)
        }
    }

    private static func ecdsaBlob(_ raw: Data) -> Data {
        var w = SSHWriter()
        w.mpint(raw.prefix(32))
        w.mpint(raw.suffix(32))
        return w.data
    }

    /// An unencrypted OpenSSH private key (what `ssh-keygen` writes), Ed25519
    /// or ECDSA P-256.
    static func importOpenSSH(_ text: String) throws -> SSHKey {
        let begin = "-----BEGIN OPENSSH PRIVATE KEY-----", end = "-----END OPENSSH PRIVATE KEY-----"
        guard let a = text.range(of: begin), let b = text.range(of: end), a.upperBound <= b.lowerBound else { throw KeyError.notOpenSSH }
        let body = text[a.upperBound..<b.lowerBound].filter { !$0.isWhitespace }
        guard let raw = Data(base64Encoded: String(body)) else { throw KeyError.corrupt }
        let magic = Data("openssh-key-v1\0".utf8)
        guard raw.prefix(magic.count) == magic else { throw KeyError.notOpenSSH }
        var r = SSHReader(raw.dropFirst(magic.count))
        do {
            let cipher = try r.text()
            _ = try r.text() // kdf
            _ = try r.string() // kdf options
            guard cipher == "none" else { throw KeyError.encrypted(cipher) }
            guard try r.u32() == 1 else { throw KeyError.corrupt }
            _ = try r.string() // public key
            var p = SSHReader(try r.string())
            guard try p.u32() == p.u32() else { throw KeyError.corrupt }
            let type = try p.text()
            switch type {
            case "ssh-ed25519":
                _ = try p.string()
                let priv = try p.string()
                guard priv.count == 64 else { throw KeyError.corrupt }
                let comment = try p.text()
                return SSHKey(name: comment.isEmpty ? "Imported Key" : comment, kind: .ed25519, comment: comment, secret: priv.prefix(32))
            case "ecdsa-sha2-nistp256":
                guard try p.text() == "nistp256" else { throw KeyError.unsupported(type) }
                _ = try p.string()
                let d = try p.string().drop(while: { $0 == 0 })
                guard d.count <= 32 else { throw KeyError.corrupt }
                let secret = Data(repeating: 0, count: 32 - d.count) + d
                _ = try P256.Signing.PrivateKey(rawRepresentation: secret)
                let comment = try p.text()
                return SSHKey(name: comment.isEmpty ? "Imported Key" : comment, kind: .p256, comment: comment, secret: secret)
            default:
                throw KeyError.unsupported(type)
            }
        } catch is SSHReader.Truncated {
            throw KeyError.corrupt
        }
    }
}

/// The user's SSH keys, in the order they are tried (one Keychain item).
/// A repository can pick one (`GitRepository.sshKeyID`); otherwise SSH
/// offers them one after the other until the server takes one.
enum SSHKeyStore {
    static let account = "ssh-keys"
    /// Where the one key was before there could be several.
    static let legacyAccount = "ssh-key"
    private static let lock = NSLock()

    static func all() -> [SSHKey] {
        lock.withLock {
            if let keys = GitKeychain.get(account, as: [SSHKey].self) { return keys }
            guard let old = GitKeychain.get(legacyAccount, as: SSHKey.self) else { return [] }
            if (try? GitKeychain.put(account, [old])) != nil { try? GitKeychain.delete(legacyAccount) }
            return [old]
        }
    }

    static func key(id: String) -> SSHKey? { all().first { $0.id == id } }

    static func replaceAll(_ keys: [SSHKey]) throws {
        try lock.withLock { try GitKeychain.put(account, keys) }
    }

    static func add(_ key: SSHKey) throws { try replaceAll(all() + [key]) }

    static func update(_ key: SSHKey) throws {
        try replaceAll(all().map { $0.id == key.id ? key : $0 })
    }

    static func remove(id: String) throws { try replaceAll(all().filter { $0.id != id }) }

    static func move(from: IndexSet, to: Int) throws {
        let keys = all()
        let moving = from.map { keys[$0] }
        var rest = keys.enumerated().filter { !from.contains($0.offset) }.map(\.element)
        rest.insert(contentsOf: moving, at: to - from.filter { $0 < to }.count)
        try replaceAll(rest)
    }
}


/// Git's secrets at rest (D64): the SSH key and HTTPS logins, generic-password
/// items, this device only, readable after first unlock.
enum GitKeychain {
    static let service = "eu.ronacher.Terrarium.git"

    struct KeychainError: Error, CustomStringConvertible {
        let status: OSStatus
        var description: String { "keychain error \(status): \(SecCopyErrorMessageString(status, nil) as String? ?? "")" }
    }

    private static func base(_ account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
    }

    static func data(_ account: String) throws -> Data? {
        var query = base(account)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = item as? Data else { throw KeychainError(status: status) }
        return data
    }

    static func set(_ account: String, _ data: Data) throws {
        let update = SecItemUpdate(base(account) as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        if update == errSecSuccess { return }
        guard update == errSecItemNotFound else { throw KeychainError(status: update) }
        var add = base(account)
        add[kSecValueData as String] = data
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(add as CFDictionary, nil)
        guard status == errSecSuccess else { throw KeychainError(status: status) }
    }

    static func delete(_ account: String) throws {
        let status = SecItemDelete(base(account) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw KeychainError(status: status) }
    }

    static func accounts() throws -> [String] {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
            kSecReturnAttributes as String: true, kSecMatchLimit as String: kSecMatchLimitAll,
        ]
        var items: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &items)
        if status == errSecItemNotFound { return [] }
        guard status == errSecSuccess, let list = items as? [[String: Any]] else { throw KeychainError(status: status) }
        return list.compactMap { $0[kSecAttrAccount as String] as? String }.sorted()
    }

    static func get<T: Decodable>(_ account: String, as: T.Type) -> T? {
        guard let data = try? data(account) else { return nil }
        return try? JSONDecoder().decode(T.self, from: data)
    }

    static func put<T: Encodable>(_ account: String, _ value: T) throws {
        try set(account, JSONEncoder().encode(value))
    }
}
