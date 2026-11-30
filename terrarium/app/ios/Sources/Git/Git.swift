import CGit
import Foundation

// Git through libgit2 (D64). Everything here runs on `Git.queue`; the views
// call it through `Git.run`. Spike: spikes/git/.

struct GitError: Error, CustomStringConvertible, Sendable {
    var code: Int32
    var message: String
    var description: String { message }
}

@discardableResult
func gitCheck(_ rc: Int32, _ what: String) throws -> Int32 {
    guard rc < 0 else { return rc }
    let message = git_error_last().map { String(cString: $0.pointee.message) } ?? "error \(rc)"
    throw GitError(code: rc, message: "\(what): \(message)")
}

extension git_oid {
    var hex: String {
        var oid = self
        return String(cString: git_oid_tostr_s(&oid))
    }
}

enum Git {
    static var version: String {
        var major: Int32 = 0, minor: Int32 = 0, patch: Int32 = 0
        git_libgit2_version(&major, &minor, &patch)
        return "\(major).\(minor).\(patch)"
    }

    /// Where the user's git config lives (user.name, user.email): libgit2's
    /// global level, in Application Support.
    static let configDirectory: URL = {
        let url = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("git")
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }()

    /// Once, at launch: no system or XDG config, our http(s) transport,
    /// timeouts, and the known hosts file libgit2 reads.
    static let setup: Void = {
        git_libgit2_init()
        for level in [GIT_CONFIG_LEVEL_SYSTEM, GIT_CONFIG_LEVEL_XDG, GIT_CONFIG_LEVEL_PROGRAMDATA] {
            tgit_set_search_path(level, "")
        }
        tgit_set_search_path(GIT_CONFIG_LEVEL_GLOBAL, configDirectory.path)
        // It guards against other users' repositories on shared machines; a phone has one user.
        tgit_set_owner_validation(0)
        tgit_set_user_agent(GitHTTP.userAgent)
        tgit_set_server_timeouts(15_000, 60_000)
        _ = GitHTTP.register()
        _ = KnownHosts.shared
    }()

    /// libgit2 work runs here, one operation at a time (a prompt blocks it).
    static let queue = DispatchQueue(label: "eu.ronacher.Terrarium.git", qos: .userInitiated)

    static func run<T: Sendable>(_ body: @escaping @Sendable () throws -> T) async throws -> T {
        _ = setup
        return try await withCheckedThrowingContinuation { continuation in
            queue.async {
                GitCancel.reset()
                continuation.resume(with: Result { try body() })
            }
        }
    }

    /// The name a clone of `remote` gets: its last path component without ".git".
    static func folderName(for remote: String) -> String {
        var name = remote.trimmingCharacters(in: .whitespaces)
            .split(whereSeparator: { $0 == "/" || $0 == ":" }).last.map(String.init) ?? ""
        if name.hasSuffix(".git") { name.removeLast(4) }
        return name.isEmpty ? "Repository" : name
    }

    /// Whether a remote URL goes over SSH: ssh://, git+ssh:// or scp-like
    /// `user@host:path` (not a local path or another scheme).
    static func isSSH(_ url: String) -> Bool {
        let u = url.trimmingCharacters(in: .whitespaces).lowercased()
        if u.hasPrefix("ssh://") || u.hasPrefix("git+ssh://") || u.hasPrefix("ssh+git://") { return true }
        guard !u.contains("://"), let colon = u.firstIndex(of: ":") else { return false }
        return !u[..<colon].contains("/") && u.distance(from: u.startIndex, to: colon) > 1
    }

    /// Read user.name and user.email from the global config.
    static func author() -> GitAuthor? {
        _ = setup
        var config: OpaquePointer?
        guard git_config_open_ondisk(&config, configDirectory.appendingPathComponent(".gitconfig").path) == 0 else { return nil }
        defer { git_config_free(config) }
        func get(_ key: String) -> String? {
            var buf = git_buf()
            defer { git_buf_dispose(&buf) }
            guard git_config_get_string_buf(&buf, config, key) == 0, let ptr = buf.ptr else { return nil }
            return String(cString: ptr)
        }
        guard let name = get("user.name"), let email = get("user.email") else { return nil }
        return GitAuthor(name: name, email: email)
    }

    static func setAuthor(_ author: GitAuthor) throws {
        _ = setup
        var config: OpaquePointer?
        try gitCheck(git_config_open_ondisk(&config, configDirectory.appendingPathComponent(".gitconfig").path), "config")
        defer { git_config_free(config) }
        for (key, value) in [("user.name", author.name), ("user.email", author.email)] {
            if value.isEmpty { _ = git_config_delete_entry(config, key) } else { try gitCheck(git_config_set_string(config, key, value), key) }
        }
    }
}

struct GitAuthor: Codable, Equatable, Sendable {
    var name: String
    var email: String
    var complete: Bool { !name.trimmingCharacters(in: .whitespaces).isEmpty && email.contains("@") }
}

struct GitTransferProgress: Sendable {
    var receivedObjects = 0, totalObjects = 0, indexedDeltas = 0, totalDeltas = 0, receivedBytes = 0
    var pushed = 0, pushTotal = 0
    var checkedOut = 0, checkoutTotal = 0

    var summary: String {
        if pushTotal > 0 { return "Sending \(pushed) of \(pushTotal)" }
        if checkoutTotal > 0 { return "Writing files: \(checkedOut) of \(checkoutTotal)" }
        if totalObjects == 0 { return "Connecting…" }
        if receivedObjects < totalObjects {
            return "Receiving \(receivedObjects) of \(totalObjects) (\(ByteCountFormatter.string(fromByteCount: Int64(receivedBytes), countStyle: .file)))"
        }
        return totalDeltas > 0 ? "Resolving \(indexedDeltas) of \(totalDeltas)" : "Done"
    }
}

/// State for one remote operation's callbacks (libgit2's payload).
final class GitRemoteContext {
    var onProgress: ((GitTransferProgress) -> Void)?
    var progress = GitTransferProgress()
    /// The key the repository picked (nil: each of the user's keys in turn).
    var sshKeyID: String?
    var sshKey: SSHKey?
    var sshTried: [SSHKey] = []
    var rejectedRefs: [String: String] = [:]

    func fill(_ callbacks: inout git_remote_callbacks) {
        callbacks.payload = Unmanaged.passUnretained(self).toOpaque()
        callbacks.credentials = remoteCredentials
        callbacks.certificate_check = remoteCertificateCheck
        callbacks.transfer_progress = remoteTransferProgress
        callbacks.push_transfer_progress = remotePushProgress
        callbacks.push_update_reference = remotePushUpdateReference
    }

    static func from(_ payload: UnsafeMutableRawPointer?) -> GitRemoteContext {
        Unmanaged<GitRemoteContext>.fromOpaque(payload!).takeUnretainedValue()
    }

    func report() { onProgress?(progress) }
}

private func sshError(_ message: String) -> Int32 {
    git_error_set_str(Int32(GIT_ERROR_SSH.rawValue), message)
    return Int32(GIT_EAUTH.rawValue)
}

/// SSH asks for a user name (when the URL has none) and then for a key: the
/// user's key, signed in Swift (GitKeys.swift). HTTP never gets here (GitHTTP).
private let remoteCredentials: git_credential_acquire_cb = { out, url, usernameFromURL, allowed, payload in
    let context = GitRemoteContext.from(payload)
    let username = usernameFromURL.map { String(cString: $0) } ?? "git"
    if allowed & GIT_CREDENTIAL_SSH_CUSTOM.rawValue != 0 {
        // libgit2 asks again after each key the server turns down.
        let keys: [SSHKey]
        if let id = context.sshKeyID {
            guard let key = SSHKeyStore.key(id: id) else {
                return sshError("the SSH key this repository uses was deleted. Pick another one in its Git sheet (Remotes → SSH Key)")
            }
            keys = [key]
        } else {
            keys = SSHKeyStore.all()
        }
        guard !keys.isEmpty else {
            return sshError("this server needs an SSH key. Create one in Settings → Git → SSH Keys and add its public key to your account on the server")
        }
        guard context.sshTried.count < keys.count else {
            let tried = context.sshTried.map { "“\($0.name)”" }.joined(separator: ", ")
            return sshError(context.sshTried.count == 1
                ? "the server did not accept your SSH key \(tried) (\(context.sshTried[0].fingerprint)) for “\(username)”. Add its public key to your account on the server"
                : "the server did not accept any of your SSH keys (\(tried)) for “\(username)”. Add one's public key to your account on the server")
        }
        let key = keys[context.sshTried.count]
        context.sshTried.append(key)
        context.sshKey = key
        GitAuth.shared.note("ssh key \(key.name) for \(username)")
        let blob = key.publicKeyBlob
        return blob.withUnsafeBytes { raw in
            git_credential_ssh_custom_new(out, username, raw.baseAddress!.assumingMemoryBound(to: CChar.self), blob.count, remoteSign, payload)
        }
    }
    if allowed & GIT_CREDENTIAL_USERNAME.rawValue != 0 {
        return git_credential_username_new(out, username)
    }
    return sshError("the server only accepts passwords over SSH; use an SSH key or an https:// URL")
}

/// libssh2 asks us to sign the authentication request with the user's key.
/// The signature is malloc'ed: libssh2 frees it with free().
private let remoteSign: git_credential_sign_cb = { _, sig, sigLength, data, dataLength, abstract in
    let context = GitRemoteContext.from(abstract!.pointee)
    guard let key = context.sshKey, let data else { return -1 }
    guard let signature = try? key.sign(Data(bytes: data, count: dataLength)) else { return -1 }
    let buffer = malloc(signature.count)!.assumingMemoryBound(to: UInt8.self)
    signature.copyBytes(to: buffer, count: signature.count)
    sig!.pointee = buffer
    sigLength!.pointee = signature.count
    return 0
}

private func sshKeyType(_ raw: git_cert_ssh_raw_type_t) -> String? {
    switch raw {
    case GIT_CERT_SSH_RAW_TYPE_RSA: "ssh-rsa"
    case GIT_CERT_SSH_RAW_TYPE_KEY_ECDSA_256: "ecdsa-sha2-nistp256"
    case GIT_CERT_SSH_RAW_TYPE_KEY_ECDSA_384: "ecdsa-sha2-nistp384"
    case GIT_CERT_SSH_RAW_TYPE_KEY_ECDSA_521: "ecdsa-sha2-nistp521"
    case GIT_CERT_SSH_RAW_TYPE_KEY_ED25519: "ssh-ed25519"
    default: nil
    }
}

/// SSH host keys are checked against the known hosts (trusted on first use).
/// HTTPS certificates are URLSession's business and never get here.
private let remoteCertificateCheck: git_transport_certificate_check_cb = { cert, _, host, _ in
    guard let cert, let hostkey = tgit_cert_hostkey(cert)?.pointee else { return 0 }
    guard hostkey.type.rawValue & GIT_CERT_SSH_RAW.rawValue != 0, let raw = hostkey.hostkey,
          let type = sshKeyType(hostkey.raw_type), let host
    else { return sshError("the server's host key has an unknown type") }
    let key = Data(bytes: raw, count: hostkey.hostkey_len)
    return GitAuth.shared.checkHostKey(host: String(cString: host), port: SSHPort.current, type: type, key: key) ? 0 : Int32(GIT_ECERTIFICATE.rawValue)
}

/// The port of the SSH URL being connected to: libgit2 doesn't pass it to
/// the host key check (one operation at a time, on Git.queue).
enum SSHPort {
    nonisolated(unsafe) static var current = 22
    static func set(from url: String) {
        if let u = URL(string: url), let scheme = u.scheme, scheme.contains("ssh") { current = u.port ?? 22 } else { current = 22 }
    }
}

private let remoteTransferProgress: git_indexer_progress_cb = { stats, payload in
    let context = GitRemoteContext.from(payload)
    if let s = stats?.pointee {
        context.progress.receivedObjects = Int(s.received_objects)
        context.progress.totalObjects = Int(s.total_objects)
        context.progress.indexedDeltas = Int(s.indexed_deltas)
        context.progress.totalDeltas = Int(s.total_deltas)
        context.progress.receivedBytes = Int(s.received_bytes)
        context.report()
    }
    return GitCancel.isCancelled ? -1 : 0
}

private let remotePushProgress: git_push_transfer_progress_cb = { current, total, _, payload in
    let context = GitRemoteContext.from(payload)
    context.progress.pushed = Int(current)
    context.progress.pushTotal = Int(total)
    context.report()
    return GitCancel.isCancelled ? -1 : 0
}

private let remotePushUpdateReference: git_push_update_reference_cb = { refname, status, payload in
    if let refname, let status {
        GitRemoteContext.from(payload).rejectedRefs[String(cString: refname)] = String(cString: status)
    }
    return 0
}

private let checkoutProgress: git_checkout_progress_cb = { _, completed, total, payload in
    guard let payload else { return }
    let context = GitRemoteContext.from(payload)
    context.progress.checkedOut = completed
    context.progress.checkoutTotal = total
    context.report()
}

struct GitStatusEntry: Sendable, Identifiable, Hashable {
    enum Change: String, Sendable { case new, modified, deleted, renamed, typechange, conflicted }
    var path: String
    var change: Change
    var id: String { path }
}

struct GitCommitInfo: Sendable, Identifiable, Hashable {
    var id: String
    var summary: String
    var message: String
    var author: String
    var email: String
    var date: Date
}

struct GitRemote: Sendable, Hashable, Identifiable {
    var name: String
    var url: String
    var id: String { name }
}

enum GitPullResult: Sendable, Equatable { case upToDate, fastForward, merged }

/// A repository with a work tree. Use it on Git.queue only.
final class GitRepository: @unchecked Sendable {
    let pointer: OpaquePointer
    let workdir: URL

    private init(_ pointer: OpaquePointer) {
        self.pointer = pointer
        workdir = URL(fileURLWithPath: String(cString: git_repository_workdir(pointer)))
    }

    deinit { git_repository_free(pointer) }

    /// `git init` with "main" as the first branch, and a .gitignore for
    /// what Python and the app leave behind (unless there is one).
    static func create(at url: URL) throws -> GitRepository {
        var opts = git_repository_init_options()
        try gitCheck(git_repository_init_options_init(&opts, UInt32(GIT_REPOSITORY_INIT_OPTIONS_VERSION)), "init")
        opts.flags = GIT_REPOSITORY_INIT_MKPATH.rawValue
        var repo: OpaquePointer?
        try "main".withCString { branch in
            opts.initial_head = branch
            try gitCheck(git_repository_init_ext(&repo, url.path, &opts), "init")
        }
        let ignore = url.appendingPathComponent(".gitignore")
        if !FileManager.default.fileExists(atPath: ignore.path) {
            try? "__pycache__/\n*.pyc\n.ipynb_checkpoints/\n.DS_Store\n".write(to: ignore, atomically: true, encoding: .utf8)
        }
        return GitRepository(repo!)
    }

    /// A repository without a work tree, as on a server (the self-test's remote).
    static func createBare(at url: URL) throws {
        var opts = git_repository_init_options()
        try gitCheck(git_repository_init_options_init(&opts, UInt32(GIT_REPOSITORY_INIT_OPTIONS_VERSION)), "init")
        opts.flags = GIT_REPOSITORY_INIT_MKPATH.rawValue | GIT_REPOSITORY_INIT_BARE.rawValue
        var repo: OpaquePointer?
        try "main".withCString { branch in
            opts.initial_head = branch
            try gitCheck(git_repository_init_ext(&repo, url.path, &opts), "init")
        }
        git_repository_free(repo)
    }

    static func open(_ url: URL) throws -> GitRepository {
        var repo: OpaquePointer?
        try gitCheck(git_repository_open(&repo, url.path), "open")
        guard git_repository_is_bare(repo) == 0 else {
            git_repository_free(repo)
            throw GitError(code: -1, message: "\(url.lastPathComponent) is a bare repository")
        }
        return GitRepository(repo!)
    }

    static func clone(_ remote: String, to url: URL, sshKeyID: String? = nil,
                      progress: ((GitTransferProgress) -> Void)? = nil) throws -> GitRepository {
        let context = GitRemoteContext()
        context.onProgress = progress
        context.sshKeyID = sshKeyID
        var opts = git_clone_options()
        try gitCheck(git_clone_options_init(&opts, UInt32(GIT_CLONE_OPTIONS_VERSION)), "clone")
        context.fill(&opts.fetch_opts.callbacks)
        opts.checkout_opts.progress_cb = checkoutProgress
        opts.checkout_opts.progress_payload = Unmanaged.passUnretained(context).toOpaque()
        SSHPort.set(from: remote)
        var repo: OpaquePointer?
        let rc = git_clone(&repo, remote, url.path, &opts)
        withExtendedLifetime(context) {}
        try gitCheck(rc, "clone")
        let cloned = GitRepository(repo!)
        if let sshKeyID { try cloned.setSSHKeyID(sshKeyID) }
        try cloned.checkoutDefaultBranchIfUnborn()
        return cloned
    }

    /// A remote whose HEAD names a branch it doesn't have leaves the clone
    /// without files; check out main, master or the only branch instead.
    private func checkoutDefaultBranchIfUnborn() throws {
        guard !hasCommits else { return }
        var iterator: OpaquePointer?
        guard git_branch_iterator_new(&iterator, pointer, GIT_BRANCH_REMOTE) == 0 else { return }
        defer { git_branch_iterator_free(iterator) }
        var names: [String] = []
        var ref: OpaquePointer?
        var type = GIT_BRANCH_REMOTE
        while git_branch_next(&ref, &type, iterator) == 0 {
            if let name = git_reference_name(ref) { names.append(String(cString: name)) }
            git_reference_free(ref)
        }
        let candidates = names.filter { !$0.hasSuffix("/HEAD") }
        guard let pick = candidates.first(where: { $0.hasSuffix("/main") }) ?? candidates.first(where: { $0.hasSuffix("/master") })
            ?? (candidates.count == 1 ? candidates[0] : nil) else { return }
        let parts = pick.split(separator: "/") // refs/remotes/<remote>/<branch...>
        guard parts.count >= 4 else { return }
        let remote = String(parts[2]), branch = parts[3...].joined(separator: "/")
        var id = git_oid()
        try gitCheck(git_reference_name_to_id(&id, pointer, pick), "clone")
        var commit: OpaquePointer?
        try gitCheck(git_commit_lookup(&commit, pointer, &id), "clone")
        defer { git_commit_free(commit) }
        var local: OpaquePointer?
        try gitCheck(git_branch_create(&local, pointer, branch, commit, 1), "clone")
        git_branch_set_upstream(local, "\(remote)/\(branch)")
        git_reference_free(local)
        try checkout(branch: branch)
    }

    // MARK: branches

    var currentBranch: String? {
        var ref: OpaquePointer?
        if git_repository_head(&ref, pointer) == 0, let ref {
            defer { git_reference_free(ref) }
            guard git_reference_is_branch(ref) != 0 else { return nil } // detached
            return git_reference_shorthand(ref).map { String(cString: $0) }
        }
        // Unborn: HEAD points at a branch without commits.
        if git_reference_lookup(&ref, pointer, "HEAD") == 0, let ref {
            defer { git_reference_free(ref) }
            if let target = git_reference_symbolic_target(ref) {
                return String(cString: target).replacingOccurrences(of: "refs/heads/", with: "")
            }
        }
        return nil
    }

    var hasCommits: Bool { git_repository_head_unborn(pointer) == 0 }

    /// The SSH key this repository uses (`terrarium.sshkey` in .git/config);
    /// nil: SSH offers each of the user's keys in turn.
    var sshKeyID: String? {
        get {
            var config: OpaquePointer?
            guard git_repository_config(&config, pointer) == 0 else { return nil }
            defer { git_config_free(config) }
            var buf = git_buf()
            defer { git_buf_dispose(&buf) }
            guard git_config_get_string_buf(&buf, config, "terrarium.sshkey") == 0, let ptr = buf.ptr else { return nil }
            return String(cString: ptr)
        }
    }

    func setSSHKeyID(_ id: String?) throws {
        var config: OpaquePointer?
        try gitCheck(git_repository_config(&config, pointer), "config")
        defer { git_config_free(config) }
        if let id {
            try gitCheck(git_config_set_string(config, "terrarium.sshkey", id), "config")
        } else {
            _ = git_config_delete_entry(config, "terrarium.sshkey")
        }
    }

    func branches() throws -> [String] {
        var iterator: OpaquePointer?
        try gitCheck(git_branch_iterator_new(&iterator, pointer, GIT_BRANCH_LOCAL), "branches")
        defer { git_branch_iterator_free(iterator) }
        var out: [String] = []
        var ref: OpaquePointer?
        var type = GIT_BRANCH_LOCAL
        while git_branch_next(&ref, &type, iterator) == 0 {
            var name: UnsafePointer<CChar>?
            if git_branch_name(&name, ref) == 0, let name { out.append(String(cString: name)) }
            git_reference_free(ref)
        }
        return out.sorted()
    }

    func createBranch(_ name: String) throws {
        var headID = git_oid()
        try gitCheck(git_reference_name_to_id(&headID, pointer, "HEAD"), "new branch (make a commit first)")
        var commit: OpaquePointer?
        try gitCheck(git_commit_lookup(&commit, pointer, &headID), "HEAD")
        defer { git_commit_free(commit) }
        var branch: OpaquePointer?
        try gitCheck(git_branch_create(&branch, pointer, name, commit, 0), "new branch")
        git_reference_free(branch)
        try checkout(branch: name)
    }

    /// Switch branches; changed files that would be overwritten stop it.
    func checkout(branch name: String) throws {
        let ref = "refs/heads/\(name)"
        var obj: OpaquePointer?
        try gitCheck(git_revparse_single(&obj, pointer, ref), "branch \(name)")
        defer { git_object_free(obj) }
        var opts = git_checkout_options()
        try gitCheck(git_checkout_options_init(&opts, UInt32(GIT_CHECKOUT_OPTIONS_VERSION)), "checkout")
        opts.checkout_strategy = GIT_CHECKOUT_SAFE.rawValue
        try gitCheck(git_checkout_tree(pointer, obj, &opts), "switch to \(name)")
        try gitCheck(git_repository_set_head(pointer, ref), "switch to \(name)")
    }

    // MARK: status and changes

    func status() throws -> [GitStatusEntry] {
        var opts = git_status_options()
        try gitCheck(git_status_options_init(&opts, UInt32(GIT_STATUS_OPTIONS_VERSION)), "status")
        opts.show = GIT_STATUS_SHOW_INDEX_AND_WORKDIR
        opts.flags = GIT_STATUS_OPT_INCLUDE_UNTRACKED.rawValue | GIT_STATUS_OPT_RECURSE_UNTRACKED_DIRS.rawValue
            | GIT_STATUS_OPT_RENAMES_HEAD_TO_INDEX.rawValue | GIT_STATUS_OPT_SORT_CASE_INSENSITIVELY.rawValue
        var list: OpaquePointer?
        try gitCheck(git_status_list_new(&list, pointer, &opts), "status")
        defer { git_status_list_free(list) }
        var out: [GitStatusEntry] = []
        for i in 0..<git_status_list_entrycount(list) {
            guard let e = git_status_byindex(list, i)?.pointee else { continue }
            let s = e.status.rawValue
            let change: GitStatusEntry.Change =
                if s & GIT_STATUS_CONFLICTED.rawValue != 0 { .conflicted }
                else if s & (GIT_STATUS_WT_NEW.rawValue | GIT_STATUS_INDEX_NEW.rawValue) != 0 { .new }
                else if s & (GIT_STATUS_WT_DELETED.rawValue | GIT_STATUS_INDEX_DELETED.rawValue) != 0 { .deleted }
                else if s & (GIT_STATUS_WT_RENAMED.rawValue | GIT_STATUS_INDEX_RENAMED.rawValue) != 0 { .renamed }
                else if s & (GIT_STATUS_WT_TYPECHANGE.rawValue | GIT_STATUS_INDEX_TYPECHANGE.rawValue) != 0 { .typechange }
                else { .modified }
            let delta = e.index_to_workdir ?? e.head_to_index
            guard let path = delta.flatMap({ $0.pointee.new_file.path ?? $0.pointee.old_file.path }).map({ String(cString: $0) }) else { continue }
            out.append(GitStatusEntry(path: path, change: change))
        }
        return out
    }

    private func headTree() throws -> OpaquePointer? {
        var headID = git_oid()
        guard git_reference_name_to_id(&headID, pointer, "HEAD") == 0 else { return nil }
        var commit: OpaquePointer?
        try gitCheck(git_commit_lookup(&commit, pointer, &headID), "HEAD")
        defer { git_commit_free(commit) }
        var tree: OpaquePointer?
        try gitCheck(git_commit_tree(&tree, commit), "HEAD")
        return tree
    }

    /// The changes since the last commit as a unified diff (all files, or one).
    func diff(path: String? = nil, maxBytes: Int = 400_000) throws -> String {
        let tree = try headTree()
        defer { if tree != nil { git_tree_free(tree) } }
        var opts = git_diff_options()
        try gitCheck(git_diff_options_init(&opts, UInt32(GIT_DIFF_OPTIONS_VERSION)), "diff")
        opts.flags = GIT_DIFF_INCLUDE_UNTRACKED.rawValue | GIT_DIFF_SHOW_UNTRACKED_CONTENT.rawValue | GIT_DIFF_RECURSE_UNTRACKED_DIRS.rawValue
            | GIT_DIFF_DISABLE_PATHSPEC_MATCH.rawValue
        var diff: OpaquePointer?
        let rc: Int32 = withPathspec(path) { spec in
            if let spec { opts.pathspec = spec.pointee }
            return git_diff_tree_to_workdir_with_index(&diff, pointer, tree, &opts)
        }
        try gitCheck(rc, "diff")
        defer { git_diff_free(diff) }
        var buf = git_buf()
        try gitCheck(git_diff_to_buf(&buf, diff, GIT_DIFF_FORMAT_PATCH), "diff")
        defer { git_buf_dispose(&buf) }
        guard let ptr = buf.ptr else { return "" }
        let text = String(decoding: Data(bytes: ptr, count: min(buf.size, maxBytes)), as: UTF8.self)
        return buf.size > maxBytes ? text + "\n… (the rest is not shown)" : text
    }

    /// Put a file back as it was in the last commit (a new file is deleted).
    func discard(_ path: String) throws {
        let entry = try status().first { $0.path == path }
        if entry?.change == .new {
            var index: OpaquePointer?
            try gitCheck(git_repository_index(&index, pointer), "index")
            defer { git_index_free(index) }
            _ = git_index_remove_bypath(index, path)
            try gitCheck(git_index_write(index), "index")
            try? FileManager.default.removeItem(at: workdir.appendingPathComponent(path))
            return
        }
        var opts = git_checkout_options()
        try gitCheck(git_checkout_options_init(&opts, UInt32(GIT_CHECKOUT_OPTIONS_VERSION)), "checkout")
        opts.checkout_strategy = GIT_CHECKOUT_FORCE.rawValue | GIT_CHECKOUT_DISABLE_PATHSPEC_MATCH.rawValue
        let rc: Int32 = withPathspec(path) { spec in
            opts.paths = spec!.pointee
            return git_checkout_head(pointer, &opts)
        }
        try gitCheck(rc, "discard \(path)")
    }

    private func withPathspec<T>(_ path: String?, _ body: (UnsafeMutablePointer<git_strarray>?) -> T) -> T {
        guard let path else { return body(nil) }
        var cpath = strdup(path)
        defer { free(cpath) }
        return withUnsafeMutablePointer(to: &cpath) { strings in
            var array = git_strarray(strings: strings, count: 1)
            return withUnsafeMutablePointer(to: &array) { body($0) }
        }
    }

    // MARK: committing

    /// `git add -A`, then commit: every change in the work tree.
    @discardableResult
    func commitAll(message: String, author fallback: GitAuthor?) throws -> String {
        var index: OpaquePointer?
        try gitCheck(git_repository_index(&index, pointer), "index")
        defer { git_index_free(index) }
        var star = strdup("*")
        defer { free(star) }
        try withUnsafeMutablePointer(to: &star) { strings in
            var paths = git_strarray(strings: strings, count: 1)
            try gitCheck(git_index_add_all(index, &paths, GIT_INDEX_ADD_DEFAULT.rawValue, nil, nil), "add")
            try gitCheck(git_index_update_all(index, &paths, nil, nil), "add")
        }
        try gitCheck(git_index_write(index), "index")
        var treeID = git_oid()
        try gitCheck(git_index_write_tree(&treeID, index), "commit")
        return try commit(tree: treeID, message: message, author: fallback, parents: headCommitID().map { [$0] } ?? [])
    }

    private func headCommitID() -> git_oid? {
        var id = git_oid()
        return git_reference_name_to_id(&id, pointer, "HEAD") == 0 ? id : nil
    }

    /// The repository's own user.name/email if set, else the app's.
    private func signature(_ fallback: GitAuthor?) throws -> UnsafeMutablePointer<git_signature> {
        var signature: UnsafeMutablePointer<git_signature>?
        if git_signature_default(&signature, pointer) == 0, let signature { return signature }
        guard let fallback, fallback.complete else {
            throw GitError(code: -1, message: "Set your name and email for commits first (Settings → Git)")
        }
        try gitCheck(git_signature_now(&signature, fallback.name, fallback.email), "author")
        return signature!
    }

    private func commit(tree treeID: git_oid, message: String, author: GitAuthor?, parents parentIDs: [git_oid]) throws -> String {
        var treeID = treeID
        var tree: OpaquePointer?
        try gitCheck(git_tree_lookup(&tree, pointer, &treeID), "commit")
        defer { git_tree_free(tree) }
        let signature = try self.signature(author)
        defer { git_signature_free(signature) }
        var parents: [OpaquePointer?] = []
        defer { parents.forEach { git_commit_free($0) } }
        for var id in parentIDs {
            var parent: OpaquePointer?
            try gitCheck(git_commit_lookup(&parent, pointer, &id), "commit")
            parents.append(parent)
        }
        var id = git_oid()
        _ = try parents.withUnsafeMutableBufferPointer { buffer in
            try gitCheck(git_commit_create(&id, pointer, "HEAD", signature, signature, nil, message, tree, buffer.count, buffer.baseAddress), "commit")
        }
        return id.hex
    }

    func log(limit: Int = 100) throws -> [GitCommitInfo] {
        var walk: OpaquePointer?
        try gitCheck(git_revwalk_new(&walk, pointer), "history")
        defer { git_revwalk_free(walk) }
        git_revwalk_sorting(walk, GIT_SORT_TIME.rawValue)
        if git_revwalk_push_head(walk) < 0 { return [] } // no commits yet
        var out: [GitCommitInfo] = []
        var id = git_oid()
        while out.count < limit, git_revwalk_next(&id, walk) == 0 {
            var commit: OpaquePointer?
            guard git_commit_lookup(&commit, pointer, &id) == 0 else { continue }
            defer { git_commit_free(commit) }
            let author = git_commit_author(commit).pointee
            out.append(GitCommitInfo(
                id: id.hex,
                summary: git_commit_summary(commit).map { String(cString: $0) } ?? "",
                message: git_commit_message(commit).map { String(cString: $0) } ?? "",
                author: String(cString: author.name), email: String(cString: author.email),
                date: Date(timeIntervalSince1970: TimeInterval(author.when.time))))
        }
        return out
    }

    /// What a commit changed, as a unified diff against its first parent.
    func show(_ hex: String, maxBytes: Int = 400_000) throws -> String {
        var id = git_oid()
        try gitCheck(git_oid_fromstr(&id, hex), "commit")
        var commit: OpaquePointer?
        try gitCheck(git_commit_lookup(&commit, pointer, &id), "commit")
        defer { git_commit_free(commit) }
        var tree: OpaquePointer?
        try gitCheck(git_commit_tree(&tree, commit), "commit")
        defer { git_tree_free(tree) }
        var parentTree: OpaquePointer?
        var parent: OpaquePointer?
        if git_commit_parent(&parent, commit, 0) == 0 {
            git_commit_tree(&parentTree, parent)
            git_commit_free(parent)
        }
        defer { if parentTree != nil { git_tree_free(parentTree) } }
        var diff: OpaquePointer?
        try gitCheck(git_diff_tree_to_tree(&diff, pointer, parentTree, tree, nil), "diff")
        defer { git_diff_free(diff) }
        var buf = git_buf()
        try gitCheck(git_diff_to_buf(&buf, diff, GIT_DIFF_FORMAT_PATCH), "diff")
        defer { git_buf_dispose(&buf) }
        guard let ptr = buf.ptr else { return "" }
        let text = String(decoding: Data(bytes: ptr, count: min(buf.size, maxBytes)), as: UTF8.self)
        return buf.size > maxBytes ? text + "\n… (the rest is not shown)" : text
    }

    // MARK: remotes

    func remotes() throws -> [GitRemote] {
        var names = git_strarray()
        try gitCheck(git_remote_list(&names, pointer), "remotes")
        defer { git_strarray_dispose(&names) }
        return (0..<names.count).compactMap { i in
            guard let cname = names.strings[i] else { return nil }
            let name = String(cString: cname)
            var remote: OpaquePointer?
            guard git_remote_lookup(&remote, pointer, name) == 0 else { return nil }
            defer { git_remote_free(remote) }
            return GitRemote(name: name, url: git_remote_url(remote).map { String(cString: $0) } ?? "")
        }
    }

    /// Add the remote, or change its URL.
    func setRemote(_ name: String, url: String) throws {
        var remote: OpaquePointer?
        if git_remote_lookup(&remote, pointer, name) == 0 {
            git_remote_free(remote)
            try gitCheck(git_remote_set_url(pointer, name, url), "remote")
        } else {
            try gitCheck(git_remote_create(&remote, pointer, name, url), "remote")
            git_remote_free(remote)
        }
    }

    func removeRemote(_ name: String) throws {
        try gitCheck(git_remote_delete(pointer, name), "remove remote")
    }

    /// The remote the current branch pushes to and pulls from: its upstream's,
    /// else "origin", else the only one.
    func defaultRemote() throws -> String? {
        if let branch = currentBranch {
            var buf = git_buf()
            defer { git_buf_dispose(&buf) }
            if git_branch_upstream_remote(&buf, pointer, "refs/heads/\(branch)") == 0, let ptr = buf.ptr { return String(cString: ptr) }
        }
        let all = try remotes()
        return all.first { $0.name == "origin" }?.name ?? (all.count == 1 ? all[0].name : nil)
    }

    // MARK: sync

    /// Push the current branch to the same name on the remote, and make that
    /// its upstream.
    func push(remote name: String, progress: ((GitTransferProgress) -> Void)? = nil) throws {
        guard let branch = currentBranch else { throw GitError(code: -1, message: "Push: not on a branch") }
        guard hasCommits else { throw GitError(code: -1, message: "Push: there are no commits yet") }
        var remote: OpaquePointer?
        try gitCheck(git_remote_lookup(&remote, pointer, name), "push")
        defer { git_remote_free(remote) }
        let context = GitRemoteContext()
        context.onProgress = progress
        context.sshKeyID = sshKeyID
        var opts = git_push_options()
        try gitCheck(git_push_options_init(&opts, UInt32(GIT_PUSH_OPTIONS_VERSION)), "push")
        context.fill(&opts.callbacks)
        SSHPort.set(from: git_remote_url(remote).map { String(cString: $0) } ?? "")
        var spec = strdup("refs/heads/\(branch):refs/heads/\(branch)")
        defer { free(spec) }
        let rc = withUnsafeMutablePointer(to: &spec) { strings in
            var refspecs = git_strarray(strings: strings, count: 1)
            return git_remote_push(remote, &refspecs, &opts)
        }
        withExtendedLifetime(context) {}
        if rc == GIT_ENONFASTFORWARD.rawValue {
            throw GitError(code: rc, message: "Push: \(name) has commits you don't have yet. Pull first, then push again")
        }
        try gitCheck(rc, "push")
        if let (ref, why) = context.rejectedRefs.first {
            throw GitError(code: -1, message: "Push: \(name) refused \(ref.replacingOccurrences(of: "refs/heads/", with: "")): \(why)")
        }
        var ref: OpaquePointer?
        if git_branch_lookup(&ref, pointer, branch, GIT_BRANCH_LOCAL) == 0 {
            git_branch_set_upstream(ref, "\(name)/\(branch)")
            git_reference_free(ref)
        }
    }

    func fetch(remote name: String, progress: ((GitTransferProgress) -> Void)? = nil) throws {
        var remote: OpaquePointer?
        try gitCheck(git_remote_lookup(&remote, pointer, name), "fetch")
        defer { git_remote_free(remote) }
        let context = GitRemoteContext()
        context.onProgress = progress
        context.sshKeyID = sshKeyID
        var opts = git_fetch_options()
        try gitCheck(git_fetch_options_init(&opts, UInt32(GIT_FETCH_OPTIONS_VERSION)), "fetch")
        context.fill(&opts.callbacks)
        SSHPort.set(from: git_remote_url(remote).map { String(cString: $0) } ?? "")
        let rc = git_remote_fetch(remote, nil, &opts, nil)
        withExtendedLifetime(context) {}
        try gitCheck(rc, "fetch")
    }

    /// Fetch, then bring the current branch up to date with the remote's:
    /// fast-forward, or a merge commit when both sides have new commits. A
    /// merge with conflicts is undone and reported (resolving them is not
    /// built); it needs a work tree without uncommitted changes.
    func pull(remote name: String, author: GitAuthor?, progress: ((GitTransferProgress) -> Void)? = nil) throws -> GitPullResult {
        try fetch(remote: name, progress: progress)
        guard let branch = currentBranch else { throw GitError(code: -1, message: "Pull: not on a branch") }
        var theirsID = git_oid()
        guard git_reference_name_to_id(&theirsID, pointer, "refs/remotes/\(name)/\(branch)") == 0 else {
            throw GitError(code: -1, message: "Pull: \(name) has no branch “\(branch)” yet. Push to create it")
        }
        var theirs: OpaquePointer?
        try gitCheck(git_annotated_commit_lookup(&theirs, pointer, &theirsID), "pull")
        defer { git_annotated_commit_free(theirs) }
        var analysis = git_merge_analysis_t(0)
        var preference = git_merge_preference_t(0)
        var heads: [OpaquePointer?] = [theirs]
        _ = try heads.withUnsafeMutableBufferPointer { buffer in
            try gitCheck(git_merge_analysis(&analysis, &preference, pointer, buffer.baseAddress, 1), "pull")
        }
        if analysis.rawValue & GIT_MERGE_ANALYSIS_UP_TO_DATE.rawValue != 0 { return .upToDate }

        var checkout = git_checkout_options()
        try gitCheck(git_checkout_options_init(&checkout, UInt32(GIT_CHECKOUT_OPTIONS_VERSION)), "pull")
        checkout.checkout_strategy = GIT_CHECKOUT_SAFE.rawValue

        if analysis.rawValue & (GIT_MERGE_ANALYSIS_FASTFORWARD.rawValue | GIT_MERGE_ANALYSIS_UNBORN.rawValue) != 0 {
            var target: OpaquePointer?
            try gitCheck(git_object_lookup(&target, pointer, &theirsID, GIT_OBJECT_COMMIT), "pull")
            defer { git_object_free(target) }
            try gitCheck(git_checkout_tree(pointer, target, &checkout), "pull (a changed file is in the way; commit or discard it)")
            var ref: OpaquePointer?
            try gitCheck(git_reference_create(&ref, pointer, "refs/heads/\(branch)", &theirsID, 1, "pull: fast-forward"), "pull")
            git_reference_free(ref)
            return .fastForward
        }

        guard try status().isEmpty else {
            throw GitError(code: -1, message: "Pull: both you and \(name) have new commits. Commit or discard your changes first, then pull to merge them")
        }
        var merge = git_merge_options()
        try gitCheck(git_merge_options_init(&merge, UInt32(GIT_MERGE_OPTIONS_VERSION)), "merge")
        _ = try heads.withUnsafeMutableBufferPointer { buffer in
            try gitCheck(git_merge(pointer, buffer.baseAddress, 1, &merge, &checkout), "merge")
        }
        var index: OpaquePointer?
        try gitCheck(git_repository_index(&index, pointer), "merge")
        defer { git_index_free(index) }
        if git_index_has_conflicts(index) != 0 {
            let conflicted = (try? status().filter { $0.change == .conflicted }.map(\.path)) ?? []
            undoMerge()
            throw GitError(code: Int32(GIT_EMERGECONFLICT.rawValue), message:
                "Pull: your commits and \(name)'s change the same lines in \(conflicted.joined(separator: ", ")). Merging them by hand is not supported yet; nothing was changed")
        }
        var treeID = git_oid()
        try gitCheck(git_index_write_tree(&treeID, index), "merge")
        guard let ours = headCommitID() else { throw GitError(code: -1, message: "merge: no HEAD") }
        do {
            _ = try commit(tree: treeID, message: "Merge \(name)/\(branch) into \(branch)\n", author: author, parents: [ours, theirsID])
        } catch {
            undoMerge()
            throw error
        }
        git_repository_state_cleanup(pointer)
        return .merged
    }

    private func undoMerge() {
        var head: OpaquePointer?
        if git_revparse_single(&head, pointer, "HEAD") == 0 {
            git_reset(pointer, head, GIT_RESET_HARD, nil)
            git_object_free(head)
        }
        git_repository_state_cleanup(pointer)
    }

    /// Commits ahead of and behind the upstream branch (nil without one).
    func aheadBehind() -> (ahead: Int, behind: Int)? {
        guard let branch = currentBranch else { return nil }
        var upstreamName = git_buf()
        defer { git_buf_dispose(&upstreamName) }
        guard git_branch_upstream_name(&upstreamName, pointer, "refs/heads/\(branch)") == 0, let ptr = upstreamName.ptr else { return nil }
        var local = git_oid(), upstream = git_oid()
        guard git_reference_name_to_id(&local, pointer, "refs/heads/\(branch)") == 0,
              git_reference_name_to_id(&upstream, pointer, ptr) == 0 else { return nil }
        var ahead = 0, behind = 0
        guard git_graph_ahead_behind(&ahead, &behind, pointer, &local, &upstream) == 0 else { return nil }
        return (ahead, behind)
    }
}
