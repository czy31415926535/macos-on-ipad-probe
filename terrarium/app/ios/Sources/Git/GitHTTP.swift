import CGit
import Foundation

/// git's smart HTTP protocol on URLSession (D64): system TLS and trust,
/// proxies, HTTP/2. libgit2 builds and parses the protocol (GitShim.c hands
/// us whole requests); this sends them and streams the responses back. A
/// 401 asks GitAuth for a login (HTTP basic auth).
final class GitHTTP: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    static let shared = GitHTTP()
    static let userAgent = "git/2.0 (Terrarium; libgit2 \(Git.version))"

    private struct Service {
        var method: String, suffix: String, contentType: String?, accept: String
    }
    private static func service(_ s: Int32) -> Service? {
        switch git_smart_service_t(rawValue: UInt32(s)) {
        case GIT_SERVICE_UPLOADPACK_LS:
            Service(method: "GET", suffix: "/info/refs?service=git-upload-pack", contentType: nil,
                    accept: "application/x-git-upload-pack-advertisement")
        case GIT_SERVICE_UPLOADPACK:
            Service(method: "POST", suffix: "/git-upload-pack", contentType: "application/x-git-upload-pack-request",
                    accept: "application/x-git-upload-pack-result")
        case GIT_SERVICE_RECEIVEPACK_LS:
            Service(method: "GET", suffix: "/info/refs?service=git-receive-pack", contentType: nil,
                    accept: "application/x-git-receive-pack-advertisement")
        case GIT_SERVICE_RECEIVEPACK:
            Service(method: "POST", suffix: "/git-receive-pack", contentType: "application/x-git-receive-pack-request",
                    accept: "application/x-git-receive-pack-result")
        default: nil
        }
    }

    /// One request's response, read by libgit2's thread while URLSession's
    /// queue fills it.
    final class Response: @unchecked Sendable {
        let condition = NSCondition()
        var task: URLSessionDataTask?
        var response: HTTPURLResponse?
        var buffer = Data()
        var offset = 0
        var finished = false
        var error: Error?
        var suspended = false
        var received = 0
    }

    private let lock = NSLock()
    private var responses: [Int: Response] = [:]
    /// Repositories that moved: the URL asked for -> where the server sent us.
    private var moved: [String: String] = [:]
    private var session: URLSession!
    static let highWater = 16 << 20, lowWater = 4 << 20
    static let timeout: TimeInterval = 60

    override init() {
        super.init()
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = Self.timeout
        config.httpCookieStorage = nil
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.httpAdditionalHeaders = ["User-Agent": Self.userAgent]
        let queue = OperationQueue()
        queue.maxConcurrentOperationCount = 1
        session = URLSession(configuration: config, delegate: self, delegateQueue: queue)
    }

    static func register() -> Int32 {
        tgit_register_http(tgit_http_callbacks(
            request: { service, url, body, length, handle in
                GitHTTP.shared.request(service: service, url: String(cString: url!), body: body, length: length, handle: handle!)
            },
            read: { handle, buffer, size, read in
                let response = Unmanaged<Response>.fromOpaque(handle!).takeUnretainedValue()
                return GitHTTP.shared.read(response, into: buffer!, size: size, read: read!)
            },
            free: { handle in
                let response = Unmanaged<Response>.fromOpaque(handle!).takeRetainedValue()
                GitHTTP.shared.finish(response)
            }))
    }

    private func fail(_ message: String, code: Int32 = -1) -> Int32 {
        git_error_set_str(Int32(GIT_ERROR_HTTP.rawValue), message)
        return code
    }

    private func request(service s: Int32, url: String, body: UnsafePointer<CChar>?, length: Int,
                         handle: UnsafeMutablePointer<UnsafeMutableRawPointer?>) -> Int32 {
        guard let service = Self.service(s) else { return fail("unknown git service \(s)") }
        var base = url.hasSuffix("/") ? String(url.dropLast()) : url
        if let to = lock.withLock({ moved[base] }) { base = to }
        guard let target = URL(string: base + service.suffix), let host = target.host else { return fail("invalid URL: \(url)") }
        let payload = body.map { Data(bytes: $0, count: length) }

        var login = GitAuth.shared.knownLogin(host: host)
        for _ in 0..<4 {
            if GitCancel.isCancelled { return fail("cancelled", code: Int32(GIT_EUSER.rawValue)) }
            var request = URLRequest(url: target)
            request.httpMethod = service.method
            request.setValue(service.accept, forHTTPHeaderField: "Accept")
            if let contentType = service.contentType { request.setValue(contentType, forHTTPHeaderField: "Content-Type") }
            if let login {
                let basic = Data("\(login.username):\(login.password)".utf8).base64EncodedString()
                request.setValue("Basic \(basic)", forHTTPHeaderField: "Authorization")
            }
            request.httpBody = payload

            let response = Response()
            let task = session.dataTask(with: request)
            response.task = task
            lock.withLock { responses[task.taskIdentifier] = response }
            task.resume()

            response.condition.lock()
            let deadline = Date().addingTimeInterval(Self.timeout)
            while response.response == nil && response.error == nil && !response.finished {
                if GitCancel.isCancelled || Date() >= deadline { break }
                response.condition.wait(until: min(deadline, Date().addingTimeInterval(0.25)))
            }
            let http = response.response, error = response.error
            response.condition.unlock()

            if GitCancel.isCancelled {
                task.cancel()
                return fail("cancelled", code: Int32(GIT_EUSER.rawValue))
            }
            if let error { return fail("\(host): \(error.localizedDescription)") }
            guard let http else {
                task.cancel()
                return fail("\(host): no response after \(Int(Self.timeout)) s")
            }
            GitAuth.shared.note("\(service.method) \(host) \(http.statusCode)\(login == nil ? "" : " with a login")")
            switch http.statusCode {
            case 200:
                break
            case 401:
                task.cancel()
                let realm = (http.value(forHTTPHeaderField: "WWW-Authenticate")).flatMap { header in
                    header.range(of: "realm=\"").map { String(header[$0.upperBound...].prefix { $0 != "\"" }) }
                }
                guard let next = GitAuth.shared.loginAfterChallenge(host: host, realm: realm, rejected: login) else {
                    return fail(login == nil ? "\(host) needs a login" : "\(host) did not accept the login", code: Int32(GIT_EAUTH.rawValue))
                }
                login = next
                continue
            case 403:
                task.cancel()
                return fail("\(host): access denied (403)\(login == nil ? "" : " for \(login!.username)")", code: Int32(GIT_EAUTH.rawValue))
            case 404:
                task.cancel()
                return fail("\(host): repository not found (404)", code: Int32(GIT_ENOTFOUND.rawValue))
            default:
                task.cancel()
                return fail("\(host): unexpected HTTP status \(http.statusCode)")
            }
            let contentType = http.value(forHTTPHeaderField: "Content-Type")?.split(separator: ";").first.map { $0.trimmingCharacters(in: .whitespaces) }
            guard contentType == service.accept else {
                task.cancel()
                return fail("\(host) is not a git server (content type \(contentType ?? "none"))")
            }
            if let login { GitAuth.shared.loginAccepted(host: host, login: login) }
            if let final = http.url?.absoluteString, final != target.absoluteString, final.hasSuffix(service.suffix) {
                let to = String(final.dropLast(service.suffix.count))
                lock.withLock { moved[base] = to; moved[url] = to }
            }
            handle.pointee = Unmanaged.passRetained(response).toOpaque()
            return 0
        }
        return fail("\(host): too many login attempts", code: Int32(GIT_EAUTH.rawValue))
    }

    private func read(_ response: Response, into buffer: UnsafeMutablePointer<CChar>, size: Int, read: UnsafeMutablePointer<Int>) -> Int32 {
        read.pointee = 0
        response.condition.lock()
        defer { response.condition.unlock() }
        var deadline = Date().addingTimeInterval(Self.timeout)
        var seen = response.received
        while response.offset == response.buffer.count && !response.finished && response.error == nil {
            if GitCancel.isCancelled {
                response.task?.cancel()
                return fail("cancelled", code: Int32(GIT_EUSER.rawValue))
            }
            response.condition.wait(until: Date().addingTimeInterval(0.25))
            if response.received != seen { seen = response.received; deadline = Date().addingTimeInterval(Self.timeout) }
            if Date() >= deadline {
                response.task?.cancel()
                return fail("no data for \(Int(Self.timeout)) s")
            }
        }
        if response.offset == response.buffer.count, let error = response.error {
            return fail(error.localizedDescription)
        }
        let n = min(size, response.buffer.count - response.offset)
        if n > 0 {
            response.buffer.withUnsafeBytes { raw in
                UnsafeMutableRawPointer(buffer).copyMemory(from: raw.baseAddress! + response.offset, byteCount: n)
            }
            response.offset += n
            if response.offset > (1 << 20) {
                response.buffer.removeSubrange(0..<response.offset)
                response.offset = 0
            }
            if response.suspended && response.buffer.count - response.offset < Self.lowWater {
                response.suspended = false
                response.task?.resume()
            }
        }
        read.pointee = n
        return 0
    }

    private func finish(_ response: Response) {
        if let task = response.task {
            if task.state != .completed { task.cancel() }
            lock.withLock { _ = responses.removeValue(forKey: task.taskIdentifier) }
        }
    }

    private func response(for task: URLSessionTask) -> Response? { lock.withLock { responses[task.taskIdentifier] } }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void) {
        guard let r = self.response(for: dataTask) else { return completionHandler(.cancel) }
        r.condition.lock()
        r.response = response as? HTTPURLResponse
        r.condition.broadcast()
        r.condition.unlock()
        completionHandler(.allow)
    }

    /// Logins are ours (GitAuth): a 401 comes back to request() as it is,
    /// without URLSession trying again on its own. TLS stays URLSession's.
    func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        if challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust {
            completionHandler(.performDefaultHandling, nil)
        } else {
            completionHandler(.rejectProtectionSpace, nil)
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard let r = response(for: dataTask) else { return }
        r.condition.lock()
        r.buffer.append(data)
        r.received += data.count
        if !r.suspended && r.buffer.count - r.offset > Self.highWater {
            r.suspended = true
            dataTask.suspend()
        }
        r.condition.broadcast()
        r.condition.unlock()
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let r = response(for: task) else { return }
        r.condition.lock()
        r.finished = true
        if let error, (error as? URLError)?.code != .cancelled { r.error = error }
        r.condition.broadcast()
        r.condition.unlock()
    }
}

/// Stops the running git operation (checked by the transports and the
/// progress callbacks).
enum GitCancel {
    nonisolated(unsafe) private static var flag = false
    private static let lock = NSLock()
    static var isCancelled: Bool { lock.withLock { flag } }
    static func cancel() { lock.withLock { flag = true } }
    static func reset() { lock.withLock { flag = false } }
}
