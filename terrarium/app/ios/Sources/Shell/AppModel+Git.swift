import Foundation

// Git (D64): repositories are folders with a .git inside, in Documents or a
// linked folder. libgit2 does the work on Git.queue (Sources/Git/); this
// connects it to the files, the open tabs and the sheets (GitViews.swift).

extension AppModel {
    /// The repository a folder belongs to: the folder itself or the nearest
    /// folder above it with a .git, within Documents or its linked folder.
    func gitRepo(containing dir: String) -> String? {
        var path = dir
        while true {
            if let url = try? host.files.resolve(path), FileManager.default.fileExists(atPath: url.appendingPathComponent(".git").path) {
                return path
            }
            if path.isEmpty || isLocationRoot(path) { return nil }
            path = dirname(path)
        }
    }

    /// Whether a folder can become a repository: not Documents itself (the
    /// examples and templates live there), not inside another repository.
    func canInitGit(_ dir: String) -> Bool {
        !dir.isEmpty && gitRepo(containing: dir) == nil
    }

    /// `git init` in a folder, then (by default) the Git sheet for it.
    @discardableResult
    func gitInit(_ dir: String, open: Bool = true) async -> Bool {
        guard canInitGit(dir) else { return false }
        do {
            let url = try host.files.resolve(dir)
            _ = try await Git.run { try GitRepository.create(at: url) }
        } catch {
            showToast("Could not create the repository: \(error)")
            return false
        }
        fileListVersion += 1
        if open { activeSheet = .git(dir) }
        return true
    }

    /// Clone into a new folder `name` in `dir`; returns its path. A failed
    /// clone leaves nothing behind.
    func gitClone(_ remote: String, into dir: String, name: String, sshKeyID: String? = nil,
                  progress: @escaping @Sendable (GitTransferProgress) -> Void) async throws -> String {
        let name = name.trimmingCharacters(in: .whitespaces)
        guard !name.isEmpty, !name.contains("/"), !name.hasPrefix("."), !(dir.isEmpty && name.hasPrefix("@")) else {
            throw GitError(code: -1, message: "“\(name)” can't be a folder name")
        }
        let path = joinPath(dir, name)
        let url = try host.files.resolve(path)
        // Case-insensitively: the simulator's file system says "demo" is missing next to "Demo" but won't make it.
        let siblings = (try? FileManager.default.contentsOfDirectory(atPath: url.deletingLastPathComponent().path)) ?? []
        if let existing = siblings.first(where: { $0.lowercased() == name.lowercased() }) {
            throw GitError(code: -1, message: "There is already a “\(existing)” in \(displayName(dir)). Pick another name")
        }
        // Into a hidden folder next to it, renamed when done: a clone the app
        // didn't finish (quit, killed) leaves no half a repository behind.
        let parent = url.deletingLastPathComponent()
        for stale in siblings where stale.hasPrefix(".cloning-") {
            try? FileManager.default.removeItem(at: parent.appendingPathComponent(stale))
        }
        let staging = parent.appendingPathComponent(".cloning-\(UUID().uuidString)")
        do {
            _ = try await Git.run {
                _ = try GitRepository.clone(remote, to: staging, sshKeyID: sshKeyID, progress: progress)
                try FileManager.default.moveItem(at: staging, to: url)
            }
        } catch {
            try? FileManager.default.removeItem(at: staging)
            throw error
        }
        fileListVersion += 1
        return path
    }

    /// Run libgit2 work on a repository by its path.
    func withRepo<T: Sendable>(_ repo: String, _ body: @escaping @Sendable (GitRepository) throws -> T) async throws -> T {
        let url = try host.files.resolve(repo)
        return try await Git.run { try body(try GitRepository.open(url)) }
    }

    /// Commit everything (after what is typed is on disk).
    func gitCommit(_ repo: String, message: String) async throws -> String {
        await saveAll()
        let author = Git.author()
        return try await withRepo(repo) { try $0.commitAll(message: message, author: author) }
    }

    /// Files in the repository changed on disk (pull, switching branches,
    /// discarding): open tabs show the new text, or close when their file
    /// is gone, and the browser and ty catch up.
    func gitChangedFiles(in repo: String) async {
        fileListVersion += 1
        let inside = { (p: String) in repo.isEmpty || p.hasPrefix(repo + "/") }
        let open = Set(panes.flatMap(\.tabs)).filter(inside)
        var changed: [String] = []
        for path in open {
            if (try? await host.onFileQueue({ try $0.exists(path) })) == true { changed.append(path) } else { deleted(path) }
        }
        if !changed.isEmpty { filesChanged(changed) }
        await syncAnalysisRoot(force: true)
    }

    // MARK: self-test (web/src/selftest.ts, the "git" step)

    nonisolated(unsafe) private static var savedAuthor: GitAuthor??

    func gitTest(_ op: String, _ args: [Any]) async throws -> Any? {
        func str(_ i: Int) -> String { args.indices.contains(i) ? args[i] as? String ?? "" : "" }
        switch op {
        case "init":
            return await gitInit(str(0), open: args.count > 1 && args[1] as? Bool == true)
        case "repo":
            return gitRepo(containing: str(0)) ?? NSNull()
        case "canInit":
            return canInitGit(str(0))
        case "bare":
            // A remote to clone from and push to: a bare repository outside Documents.
            let url = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("git-test/\(str(0))")
            try? FileManager.default.removeItem(at: url)
            try await Git.run { try GitRepository.createBare(at: url) }
            return url.absoluteString
        case "author":
            // The user's own name and email come back with "restoreAuthor".
            if Self.savedAuthor == nil { Self.savedAuthor = .some(Git.author()) }
            try Git.setAuthor(GitAuthor(name: str(0), email: str(1)))
            return true
        case "restoreAuthor":
            if let saved = Self.savedAuthor { try Git.setAuthor(saved ?? GitAuthor(name: "", email: "")) }
            Self.savedAuthor = nil
            return Git.author().map { [$0.name, $0.email] } ?? []
        case "status":
            return try await withRepo(str(0)) { try $0.status().map { [$0.path, $0.change.rawValue] } }
        case "commit":
            return try await gitCommit(str(0), message: str(1))
        case "log":
            return try await withRepo(str(0)) { try $0.log().map(\.summary) }
        case "diff":
            let path = str(1)
            return try await withRepo(str(0)) { try $0.diff(path: path.isEmpty ? nil : path) }
        case "discard":
            let path = str(1)
            try await withRepo(str(0)) { try $0.discard(path) }
            await gitChangedFiles(in: str(0))
            return true
        case "setRemote":
            let name = str(1), url = str(2)
            try await withRepo(str(0)) { try $0.setRemote(name, url: url) }
            return true
        case "removeRemote":
            let name = str(1)
            try await withRepo(str(0)) { try $0.removeRemote(name) }
            return true
        case "remotes":
            return try await withRepo(str(0)) { try $0.remotes().map { [$0.name, $0.url] } }
        case "push":
            try await withRepo(str(0)) { repo in try repo.push(remote: try repo.defaultRemote() ?? "origin") }
            return true
        case "pull":
            let author = Git.author()
            let result = try await withRepo(str(0)) { repo in try repo.pull(remote: try repo.defaultRemote() ?? "origin", author: author) }
            await gitChangedFiles(in: str(0))
            return "\(result)"
        case "aheadBehind":
            return try await withRepo(str(0)) { repo -> [Int] in repo.aheadBehind().map { [$0.ahead, $0.behind] } ?? [] }
        case "clone":
            return try await gitClone(str(0), into: str(1), name: str(2)) { _ in }
        case "branch":
            let name = str(1)
            try await withRepo(str(0)) { try $0.createBranch(name) }
            return true
        case "switch":
            let name = str(1)
            try await withRepo(str(0)) { try $0.checkout(branch: name) }
            await gitChangedFiles(in: str(0))
            return true
        case "branches":
            return try await withRepo(str(0)) { try $0.branches() }
        case "current":
            return try await withRepo(str(0)) { $0.currentBranch ?? "" }
        case "sheet":
            activeSheet = str(0) == "clone" ? .clone(str(1)) : .git(str(1))
            return true
        case "sheetState":
            return [activeSheet?.id ?? "none", "\(route)", wide]
        case "sshKeys":
            // Several keys: add, order, rename, a legacy single key moving
            // in, a repository's pick. The user's own keys come back after.
            let saved = SSHKeyStore.all()
            defer { try? SSHKeyStore.replaceAll(saved) }
            try SSHKeyStore.replaceAll([])
            let legacy = try SSHKey.generate(.ed25519, comment: "old")
            let oldJSON = try JSONEncoder().encode(legacy)
            // As stored before there could be several: no id, no name.
            var dict = try JSONSerialization.jsonObject(with: oldJSON) as! [String: Any]
            dict["id"] = nil
            dict["name"] = nil
            try GitKeychain.delete(SSHKeyStore.account)
            try GitKeychain.set(SSHKeyStore.legacyAccount, JSONSerialization.data(withJSONObject: dict))
            let migrated = SSHKeyStore.all()
            guard migrated.count == 1, migrated[0].publicKeyBlob == legacy.publicKeyBlob, migrated[0].name == "SSH Key",
                  (try GitKeychain.data(SSHKeyStore.legacyAccount)) == nil else {
                throw GitError(code: -1, message: "legacy key not migrated: \(migrated.map(\.name))")
            }
            let work = try SSHKey.generate(.ed25519, name: "Work", comment: "work")
            let p256 = try SSHKey.generate(.p256, name: "Other", comment: "other")
            try SSHKeyStore.add(work)
            try SSHKeyStore.add(p256)
            try SSHKeyStore.move(from: IndexSet(integer: 2), to: 0)
            var renamed = work
            renamed.name = "Job"
            try SSHKeyStore.update(renamed)
            let names = SSHKeyStore.all().map(\.name)
            try SSHKeyStore.remove(id: migrated[0].id)
            let after = SSHKeyStore.all().map(\.name)
            // A repository's pick, in its .git/config.
            let repo = str(0), id = work.id
            let picked = try await withRepo(repo) { r -> [String] in
                try r.setSSHKeyID(id)
                let set = r.sshKeyID ?? ""
                try r.setSSHKeyID(nil)
                return [set, r.sshKeyID ?? ""]
            }
            let signature = try work.sign(Data("challenge".utf8)).count
            return ["names": names, "after": after, "picked": picked, "pickedOK": picked == [id, ""], "signature": signature,
                    "isSSH": ["git@github.com:a/b.git", "ssh://h/x", "https://h/x", "/local/path", "C:/x"].map(Git.isSSH)]
        default:
            throw GitError(code: -1, message: "unknown git test op \(op)")
        }
    }
}
