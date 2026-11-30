import Foundation
import os

/// A login for git over HTTPS (basic auth): a user name and a password or token.
struct GitLogin: Codable, Equatable, Sendable {
    var host: String
    var username: String
    var password: String
}

/// A question for the user while a git operation waits (on its own thread).
struct HostKeyQuestion: Identifiable, Sendable {
    let id = UUID()
    var host: String
    var port: Int
    var type: String
    var fingerprint: String
    var changed: Bool
}

struct LoginQuestion: Identifiable, Sendable {
    let id = UUID()
    var host: String
    var realm: String?
    /// The login that the server just turned down, if any.
    var rejected: GitLogin?
}

struct LoginAnswer: Sendable {
    var login: GitLogin
    var remember: Bool
}

/// Answers questions. Called on a git thread, never the main thread; it
/// blocks until the user answers.
protocol AuthPrompter: Sendable {
    func trustHostKey(_ question: HostKeyQuestion) -> Bool
    func login(_ question: LoginQuestion) -> LoginAnswer?
}

/// Where git operations get their credentials: the SSH key, saved HTTPS
/// logins (HTTP basic auth), and the user (prompts).
final class GitAuth: @unchecked Sendable {
    static let shared = GitAuth()

    private let lock = NSLock()
    private var _prompter: (any AuthPrompter)?
    /// Logins entered this session but not saved, by host.
    private var sessionLogins: [String: GitLogin] = [:]
    /// Logins entered but not yet accepted by the server (saved once they are).
    private var pending: [String: LoginAnswer] = [:]
    private(set) var events: [String] = []

    var prompter: (any AuthPrompter)? {
        get { lock.withLock { _prompter } }
        set { lock.withLock { _prompter = newValue } }
    }

    /// A short log of what happened (the self-test reads it).
    private static let log = Logger(subsystem: "eu.ronacher.Terrarium", category: "Git")

    func note(_ event: String) {
        Self.log.notice("\(event, privacy: .public)")
        lock.withLock {
            events.append(event)
            if events.count > 100 { events.removeFirst(events.count - 100) }
        }
    }
    func clearEvents() { lock.withLock { events = [] } }

    // MARK: HTTPS

    private static func loginAccount(_ host: String) -> String { "login:\(host.lowercased())" }

    func savedLogins() -> [GitLogin] {
        ((try? GitKeychain.accounts()) ?? []).filter { $0.hasPrefix("login:") }.compactMap { GitKeychain.get($0, as: GitLogin.self) }
    }

    func removeLogin(host: String) {
        try? GitKeychain.delete(Self.loginAccount(host))
        lock.withLock { _ = sessionLogins.removeValue(forKey: host.lowercased()) }
    }

    /// The login to send to `host` before the server asks: one entered this
    /// session, else a saved one.
    func knownLogin(host: String) -> GitLogin? {
        let h = host.lowercased()
        if let login = lock.withLock({ sessionLogins[h] }) { return login }
        return GitKeychain.get(Self.loginAccount(h), as: GitLogin.self)
    }

    /// The server answered 401. `rejected` is what was sent (nil: nothing).
    /// Returns the next login to try, or nil to give up.
    func loginAfterChallenge(host: String, realm: String?, rejected: GitLogin?) -> GitLogin? {
        let h = host.lowercased()
        if let rejected {
            note("rejected \(h)")
            lock.withLock {
                if sessionLogins[h] == rejected { sessionLogins[h] = nil }
                pending[h] = nil
            }
            if let saved = GitKeychain.get(Self.loginAccount(h), as: GitLogin.self), saved == rejected {
                try? GitKeychain.delete(Self.loginAccount(h))
            }
        } else if let known = knownLogin(host: h) {
            return known
        }
        guard let prompter else { return nil }
        note("prompt login \(h)")
        guard let answer = prompter.login(LoginQuestion(host: h, realm: realm, rejected: rejected)) else {
            note("prompt login \(h): cancelled")
            return nil
        }
        lock.withLock {
            pending[h] = answer
            sessionLogins[h] = answer.login
        }
        return answer.login
    }

    /// The server accepted `login` for `host`.
    func loginAccepted(host: String, login: GitLogin) {
        let h = host.lowercased()
        guard let answer = lock.withLock({ pending.removeValue(forKey: h) }), answer.login == login, answer.remember else { return }
        try? GitKeychain.put(Self.loginAccount(h), login)
        note("saved login \(h)")
    }

    // MARK: SSH

    func checkHostKey(host: String, port: Int, type: String, key: Data) -> Bool {
        let check = KnownHosts.shared.check(host: host, port: port, type: type, key: key)
        note("host key \(host):\(port) \(type) \(check)")
        if check == .trusted { return true }
        guard let prompter else { return false }
        let question = HostKeyQuestion(host: host, port: port, type: type, fingerprint: SSHKey.fingerprint(key), changed: check == .changed)
        guard prompter.trustHostKey(question), check == .unknown else { return false }
        KnownHosts.shared.trust(host: host, port: port, type: type, key: key)
        return true
    }
}
