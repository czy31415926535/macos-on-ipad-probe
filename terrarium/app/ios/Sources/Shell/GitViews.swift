import CryptoKit
import SwiftUI
import UIKit

// Git's sheets (D64): a repository (changes, commit, pull and push, branches,
// remotes, history), cloning, the settings (name and email, SSH key, HTTPS
// logins, trusted servers) and the questions an operation asks while it
// waits: trust an SSH server, a login for an HTTPS server.

// MARK: prompts

/// The question a git operation is waiting on (it blocks Git.queue, never
/// the main thread). Shown by the sheet that started the operation.
@MainActor @Observable
final class GitPrompts {
    static let shared = GitPrompts()

    var hostKey: HostKeyQuestion?
    var login: LoginQuestion?
    @ObservationIgnored private var hostKeyAnswer: ((Bool) -> Void)?
    @ObservationIgnored private var loginAnswer: ((LoginAnswer?) -> Void)?
    /// When the last prompt was answered: the next one (a login turned down,
    /// asked again) waits for its sheet to go away first.
    @ObservationIgnored private var answered = Date.distantPast

    private func afterDismissal(_ show: @escaping () -> Void) {
        let wait = answered.addingTimeInterval(0.7).timeIntervalSinceNow
        if wait <= 0 { return show() }
        DispatchQueue.main.asyncAfter(deadline: .now() + wait) { show() }
    }

    func ask(_ q: HostKeyQuestion, _ answer: @escaping (Bool) -> Void) {
        hostKeyAnswer?(false)
        hostKeyAnswer = answer
        afterDismissal { self.hostKey = q }
    }

    func ask(_ q: LoginQuestion, _ answer: @escaping (LoginAnswer?) -> Void) {
        loginAnswer?(nil)
        loginAnswer = answer
        afterDismissal { self.login = q }
    }

    func answerHostKey(_ trust: Bool) {
        hostKey = nil
        answered = Date()
        hostKeyAnswer?(trust)
        hostKeyAnswer = nil
    }

    func answerLogin(_ answer: LoginAnswer?) {
        login = nil
        answered = Date()
        loginAnswer?(answer)
        loginAnswer = nil
    }

    /// A prompt went away without an answer (its sheet was dismissed with
    /// the one under it): the operation gets "no", unless another question
    /// has taken its place meanwhile.
    func gone(_ id: UUID) {
        if hostKey?.id == id { answerHostKey(false) }
        if login?.id == id { answerLogin(nil) }
    }
}

/// GitAuth's prompter in the app: asks on the main thread, waits on the git one.
struct GitUIPrompter: AuthPrompter {
    func trustHostKey(_ question: HostKeyQuestion) -> Bool {
        let semaphore = DispatchSemaphore(value: 0)
        nonisolated(unsafe) var result = false
        DispatchQueue.main.async {
            GitPrompts.shared.ask(question) { result = $0; semaphore.signal() }
        }
        semaphore.wait()
        return result
    }

    func login(_ question: LoginQuestion) -> LoginAnswer? {
        let semaphore = DispatchSemaphore(value: 0)
        nonisolated(unsafe) var result: LoginAnswer?
        DispatchQueue.main.async {
            GitPrompts.shared.ask(question) { result = $0; semaphore.signal() }
        }
        semaphore.wait()
        return result
    }
}

private struct GitPromptSheets: ViewModifier {
    let prompts = GitPrompts.shared

    func body(content: Content) -> some View {
        // Only an answer clears a question: SwiftUI's own nil (a sheet done
        // going away) could land on the next question.
        content
            .onAppear { if GitAuth.shared.prompter == nil { GitAuth.shared.prompter = GitUIPrompter() } }
            .sheet(item: Binding(get: { prompts.hostKey }, set: { _ in })) { HostKeyPromptView(question: $0) }
            .sheet(item: Binding(get: { prompts.login }, set: { _ in })) { LoginPromptView(question: $0) }
    }
}

extension View {
    func gitPrompts() -> some View { modifier(GitPromptSheets()) }
}

// MARK: a repository

struct GitView: View {
    let repo: String
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    @State private var loaded = false
    @State private var branch: String?
    @State private var branches: [String] = []
    @State private var hasCommits = false
    @State private var remotes: [GitRemote] = []
    @State private var syncRemote: String?
    @State private var aheadBehind: [Int] = []
    @State private var changes: [GitStatusEntry] = []
    @State private var history: [GitCommitInfo] = []
    @State private var author = GitAuthor(name: "", email: "")
    @State private var needsAuthor = false
    @State private var sshKeyID: String?
    @State private var sshKeys: [SSHKey] = []

    @State private var message = ""
    @State private var busy: String?
    @State private var progress = ""
    @State private var error: String?
    @State private var done: String?
    @State private var discarding: GitStatusEntry?
    @State private var editingRemote: RemoteEdit?
    @State private var newBranch = false
    @State private var newBranchName = ""

    struct RemoteEdit: Identifiable {
        var original: GitRemote?
        var id: String { original?.name ?? "+" }
    }

    var body: some View {
        NavigationStack {
            Form {
                if let error {
                    Section {
                        Label { Text(error) } icon: { Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange) }
                            .textSelection(.enabled)
                    }
                }
                if let done, busy == nil {
                    Section { Label(done, systemImage: "checkmark.circle.fill").foregroundStyle(.green) }
                }
                if let busy {
                    Section {
                        HStack {
                            ProgressView()
                            VStack(alignment: .leading) {
                                Text(busy)
                                if !progress.isEmpty { Text(progress).font(.caption).foregroundStyle(.secondary) }
                            }
                            Spacer()
                            Button("Stop") { GitCancel.cancel() }
                        }
                    }
                }
                changesSection
                if loaded { syncSection }
                if loaded { branchSection }
                if loaded { remotesSection }
                historySection
            }
            .navigationTitle(displayName(repo))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .refreshable { await reload() }
            .task { await reload() }
            .confirmationDialog(discarding.map { "Discard the changes to “\(basename($0.path))”?" } ?? "",
                                isPresented: Binding(get: { discarding != nil }, set: { if !$0 { discarding = nil } }),
                                titleVisibility: .visible, presenting: discarding) { entry in
                Button(entry.change == .new ? "Delete File" : "Discard Changes", role: .destructive) { discard(entry) }
            } message: { entry in
                Text(entry.change == .new ? "The file is new since the last commit: it is deleted." : "It goes back to how it was in the last commit.")
            }
            .sheet(item: $editingRemote) { edit in
                RemoteEditor(original: edit.original) { name, url in saveRemote(edit.original, name: name, url: url) }
            }
            .alert("New Branch", isPresented: $newBranch) {
                TextField("Name", text: $newBranchName).textInputAutocapitalization(.never).autocorrectionDisabled()
                Button("Cancel", role: .cancel) {}
                Button("Create") { createBranch(newBranchName) }
            } message: {
                Text("A branch from the last commit; your changes come along.")
            }
            .gitPrompts()
        }
        .interactiveDismissDisabled(busy != nil)
    }

    // MARK: sections

    @ViewBuilder private var changesSection: some View {
        Section {
            if loaded && changes.isEmpty {
                Text(hasCommits ? "No changes since the last commit." : "No files yet.").foregroundStyle(.secondary)
            }
            ForEach(changes) { entry in
                NavigationLink {
                    GitDiffView(title: basename(entry.path)) { [repo] in
                        try await model.withRepo(repo) { try $0.diff(path: entry.path) }
                    }
                } label: {
                    ChangeRow(entry: entry)
                }
                .swipeActions(edge: .trailing) {
                    Button(role: .destructive) { discarding = entry } label: { Label("Discard", systemImage: "arrow.uturn.backward") }
                }
                .contextMenu {
                    Button { Task { await model.openFile(joinPath(repo, entry.path)); dismiss() } } label: { Label("Open", systemImage: "doc") }
                        .disabled(entry.change == .deleted)
                    Button(role: .destructive) { discarding = entry } label: {
                        Label(entry.change == .new ? "Delete File…" : "Discard Changes…", systemImage: "arrow.uturn.backward")
                    }
                }
            }
            if !changes.isEmpty {
                if needsAuthor {
                    TextField("Your name", text: $author.name).textContentType(.name)
                    TextField("Your email", text: $author.email).textContentType(.emailAddress).keyboardType(.emailAddress)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                }
                TextField("What did you change?", text: $message, axis: .vertical).lineLimit(1...6)
                    .accessibilityLabel("Commit message").accessibilityIdentifier("commitMessage")
                Button { commit() } label: {
                    Label(changes.count == 1 ? "Commit 1 Change" : "Commit \(changes.count) Changes", systemImage: "checkmark.circle")
                }
                .disabled(message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || busy != nil || (needsAuthor && !author.complete))
            }
        } header: {
            Text("Changes")
        } footer: {
            if needsAuthor && !changes.isEmpty {
                Text("Commits record who made them. Your name and email are saved for all repositories (Settings → Git).")
            } else if !changes.isEmpty {
                Text("A commit saves all of these changes in the history. Swipe one to discard it.")
            }
        }
    }

    @ViewBuilder private var syncSection: some View {
        Section {
            if let remote = remotes.first(where: { $0.name == syncRemote }) {
                Button { pull(remote.name) } label: {
                    Label(aheadBehind.count == 2 && aheadBehind[1] > 0 ? "Pull \(commits(aheadBehind[1]))" : "Pull", systemImage: "arrow.down.circle")
                }
                .disabled(busy != nil || branch == nil)
                Button { push(remote.name) } label: {
                    Label(aheadBehind.count == 2 && aheadBehind[0] > 0 ? "Push \(commits(aheadBehind[0]))" : "Push", systemImage: "arrow.up.circle")
                }
                .disabled(busy != nil || !hasCommits || branch == nil)
            } else {
                Button { editingRemote = RemoteEdit(original: nil) } label: { Label("Add Remote…", systemImage: "plus.circle") }
            }
        } header: {
            Text("Sync")
        } footer: {
            if let remote = remotes.first(where: { $0.name == syncRemote }) {
                Text("With \(remote.name): \(remote.url)")
            } else if remotes.isEmpty {
                Text("A remote is a copy of the repository on a server (GitHub, GitLab, your own). Add one to push your commits there.")
            } else {
                Text("Pick the remote to sync with: name one “origin”.")
            }
        }
    }

    @ViewBuilder private var branchSection: some View {
        Section("Branch") {
            if hasCommits, let branch {
                Picker("Branch", selection: Binding(get: { branch }, set: { switchBranch($0) })) {
                    ForEach(branches, id: \.self) { Text($0).tag($0) }
                }
            } else {
                LabeledContent("Branch", value: branch.map { hasCommits ? $0 : "\($0) (no commits yet)" } ?? "none (detached)")
            }
            Button("New Branch…") {
                newBranchName = ""
                newBranch = true
            }
            .disabled(!hasCommits || busy != nil)
        }
    }

    @ViewBuilder private var remotesSection: some View {
        Section("Remotes") {
            ForEach(remotes) { remote in
                Button { editingRemote = RemoteEdit(original: remote) } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(remote.name).foregroundStyle(.primary)
                        Text(remote.url).font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                    }
                }
                .swipeActions(edge: .trailing) {
                    Button(role: .destructive) { removeRemote(remote) } label: { Label("Remove", systemImage: "trash") }
                }
            }
            Button("Add Remote…") { editingRemote = RemoteEdit(original: nil) }
            if remotes.contains(where: { Git.isSSH($0.url) }) && (sshKeys.count > 1 || sshKeyID != nil) {
                SSHKeyPicker(selection: Binding(get: { sshKeyID }, set: { setSSHKey($0) }), keys: sshKeys)
            }
        }
    }

    @ViewBuilder private var historySection: some View {
        if !history.isEmpty {
            Section("History") {
                ForEach(history) { commit in
                    NavigationLink {
                        GitCommitView(repo: repo, commit: commit)
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(commit.summary).lineLimit(2)
                            Text("\(commit.id.prefix(7)) · \(commit.author) · \(commit.date.formatted(.relative(presentation: .named)))")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
            }
        }
    }

    private func commits(_ n: Int) -> String { n == 1 ? "1 Commit" : "\(n) Commits" }

    // MARK: actions

    private func reload() async {
        struct State: Sendable {
            var branch: String?, branches: [String], hasCommits: Bool, remotes: [GitRemote], syncRemote: String?
            var aheadBehind: [Int], changes: [GitStatusEntry], history: [GitCommitInfo], sshKeyID: String?
        }
        do {
            let s = try await model.withRepo(repo) { r in
                State(branch: r.currentBranch, branches: try r.branches(), hasCommits: r.hasCommits, remotes: try r.remotes(),
                      syncRemote: try r.defaultRemote(), aheadBehind: r.aheadBehind().map { [$0.ahead, $0.behind] } ?? [],
                      changes: try r.status(), history: try r.log(), sshKeyID: r.sshKeyID)
            }
            branch = s.branch
            branches = s.branches
            hasCommits = s.hasCommits
            remotes = s.remotes
            syncRemote = s.syncRemote
            aheadBehind = s.aheadBehind
            changes = s.changes
            history = s.history
            sshKeyID = s.sshKeyID
            sshKeys = SSHKeyStore.all()
            if let saved = Git.author() {
                author = saved
                needsAuthor = false
            } else {
                needsAuthor = true
            }
            loaded = true
        } catch {
            self.error = "\(error)"
        }
    }

    /// Runs one operation with a busy row; the error or what happened shows at the top.
    private func perform(_ label: String, changesFiles: Bool = false, _ body: @escaping () async throws -> String?) {
        busy = label
        progress = ""
        error = nil
        done = nil
        Task {
            do {
                done = try await body()
            } catch {
                self.error = "\(error)"
            }
            busy = nil
            if changesFiles { await model.gitChangedFiles(in: repo) } else { model.fileListVersion += 1 }
            await reload()
        }
    }

    private func onProgress() -> @Sendable (GitTransferProgress) -> Void {
        { p in
            let text = p.summary
            Task { @MainActor in progress = text }
        }
    }

    private func commit() {
        let text = message.trimmingCharacters(in: .whitespacesAndNewlines)
        let author = author
        let needsAuthor = needsAuthor
        perform("Committing") {
            if needsAuthor { try Git.setAuthor(author) }
            let id = try await model.gitCommit(repo, message: text)
            message = ""
            return "Committed \(id.prefix(7))."
        }
    }

    private func pull(_ remote: String) {
        let author = Git.author()
        let progress = onProgress()
        perform("Pulling from \(remote)", changesFiles: true) {
            let result = try await model.withRepo(repo) { try $0.pull(remote: remote, author: author, progress: progress) }
            switch result {
            case .upToDate: return "Already up to date."
            case .fastForward: return "Pulled the new commits from \(remote)."
            case .merged: return "Merged the new commits from \(remote) with yours."
            }
        }
    }

    private func push(_ remote: String) {
        let progress = onProgress()
        perform("Pushing to \(remote)") {
            try await model.withRepo(repo) { try $0.push(remote: remote, progress: progress) }
            return "Pushed to \(remote)."
        }
    }

    private func discard(_ entry: GitStatusEntry) {
        perform("Discarding", changesFiles: true) {
            await model.saveAll()
            try await model.withRepo(repo) { try $0.discard(entry.path) }
            return entry.change == .new ? "Deleted \(basename(entry.path))." : "Discarded the changes to \(basename(entry.path))."
        }
    }

    private func switchBranch(_ name: String) {
        guard name != branch else { return }
        perform("Switching to \(name)", changesFiles: true) {
            await model.saveAll()
            try await model.withRepo(repo) { try $0.checkout(branch: name) }
            return "On \(name)."
        }
    }

    private func createBranch(_ name: String) {
        let name = name.trimmingCharacters(in: .whitespaces)
        guard !name.isEmpty else { return }
        perform("Creating \(name)") {
            try await model.withRepo(repo) { try $0.createBranch(name) }
            return "On the new branch \(name)."
        }
    }

    private func saveRemote(_ original: GitRemote?, name: String, url: String) {
        perform("Saving the remote") {
            try await model.withRepo(repo) { r in
                if let original, original.name != name { try r.removeRemote(original.name) }
                try r.setRemote(name, url: url)
            }
            return nil
        }
    }

    private func setSSHKey(_ id: String?) {
        sshKeyID = id
        let name = id.flatMap { id in sshKeys.first { $0.id == id }?.name }
        perform("Saving") {
            try await model.withRepo(repo) { try $0.setSSHKeyID(id) }
            return name.map { "This repository uses the SSH key “\($0)”." } ?? "This repository tries each of your SSH keys."
        }
    }

    private func removeRemote(_ remote: GitRemote) {
        perform("Removing \(remote.name)") {
            try await model.withRepo(repo) { try $0.removeRemote(remote.name) }
            return "Removed \(remote.name)."
        }
    }
}

private struct ChangeRow: View {
    let entry: GitStatusEntry

    var body: some View {
        HStack(spacing: 10) {
            Text(letter)
                .font(.caption.monospaced().weight(.bold))
                .foregroundStyle(.white)
                .frame(width: 20, height: 20)
                .background(color, in: RoundedRectangle(cornerRadius: 5))
            VStack(alignment: .leading, spacing: 1) {
                Text(basename(entry.path)).lineLimit(1)
                if entry.path.contains("/") {
                    Text(dirname(entry.path)).font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.head)
                }
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(entry.path), \(entry.change.rawValue)")
    }

    private var letter: String {
        switch entry.change {
        case .new: "N"
        case .modified: "M"
        case .deleted: "D"
        case .renamed: "R"
        case .typechange: "T"
        case .conflicted: "C"
        }
    }

    private var color: Color {
        switch entry.change {
        case .new: .green
        case .modified, .typechange: .orange
        case .deleted, .conflicted: .red
        case .renamed: .blue
        }
    }
}

private struct RemoteEditor: View {
    let original: GitRemote?
    let save: (String, String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var name = "origin"
    @State private var url = ""

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("URL", text: $url, prompt: Text("https://… or git@host:user/repo.git"))
                        .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                } header: {
                    Text("URL")
                } footer: {
                    Text("Copy it from the repository's page on the server. https:// URLs ask for a user name and a password or token; git@… and ssh:// URLs use your SSH keys (Settings → Git).")
                }
                Section {
                    TextField("Name", text: $name).textInputAutocapitalization(.never).autocorrectionDisabled()
                } header: {
                    Text("Name")
                } footer: {
                    Text("“origin” is the usual name for the one you push to.")
                }
            }
            .navigationTitle(original == nil ? "Add Remote" : "Edit Remote")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        save(name.trimmingCharacters(in: .whitespaces), url.trimmingCharacters(in: .whitespaces))
                        dismiss()
                    }
                    .disabled(name.trimmingCharacters(in: .whitespaces).isEmpty || url.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
            .onAppear {
                if let original {
                    name = original.name
                    url = original.url
                }
            }
        }
    }
}

/// A unified diff with the added and removed lines tinted.
struct GitDiffView: View {
    let title: String
    let load: () async throws -> String
    @State private var lines: [String]?
    @State private var error: String?

    var body: some View {
        Group {
            if let error {
                ContentUnavailableView("Can't Show the Changes", systemImage: "exclamationmark.triangle", description: Text(error))
            } else if let lines {
                if lines.isEmpty {
                    ContentUnavailableView("No Changes", systemImage: "equal.circle")
                } else {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                                Text(line.isEmpty ? " " : line)
                                    .font(.system(.caption, design: .monospaced))
                                    .foregroundStyle(foreground(line))
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 1)
                                    .background(background(line))
                            }
                        }
                        .padding(.vertical, 8)
                        .textSelection(.enabled)
                    }
                }
            } else {
                ProgressView()
            }
        }
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .task {
            do {
                let text = try await load()
                lines = text.isEmpty ? [] : text.components(separatedBy: "\n").dropLast(text.hasSuffix("\n") ? 1 : 0).map { $0 }
            } catch {
                self.error = "\(error)"
            }
        }
    }

    private func isHeader(_ line: String) -> Bool {
        ["diff --git", "index ", "--- ", "+++ ", "new file", "deleted file", "similarity", "rename ", "old mode", "new mode", "Binary files"]
            .contains { line.hasPrefix($0) }
    }

    private func foreground(_ line: String) -> Color {
        if isHeader(line) { return .secondary }
        if line.hasPrefix("@@") { return .blue }
        return .primary
    }

    private func background(_ line: String) -> Color {
        if isHeader(line) || line.hasPrefix("@@") { return .clear }
        if line.hasPrefix("+") { return .green.opacity(0.15) }
        if line.hasPrefix("-") { return .red.opacity(0.15) }
        return .clear
    }
}

private struct GitCommitView: View {
    let repo: String
    let commit: GitCommitInfo
    @Environment(AppModel.self) private var model

    var body: some View {
        List {
            Section {
                Text(commit.message.trimmingCharacters(in: .whitespacesAndNewlines)).textSelection(.enabled)
            }
            Section {
                LabeledContent("Author", value: "\(commit.author) <\(commit.email)>")
                LabeledContent("Date", value: commit.date.formatted(date: .abbreviated, time: .shortened))
                LabeledContent("Commit") { Text(commit.id).font(.caption.monospaced()).textSelection(.enabled) }
            }
            Section {
                NavigationLink("Show Changes") {
                    GitDiffView(title: String(commit.id.prefix(7))) { [repo] in
                        let id = commit.id
                        return try await model.withRepo(repo) { try $0.show(id) }
                    }
                }
            }
        }
        .navigationTitle(String(commit.id.prefix(7)))
        .navigationBarTitleDisplayMode(.inline)
    }
}

// MARK: clone

struct CloneView: View {
    let dir: String
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var url = ""
    @State private var name = ""
    @State private var running = false
    @State private var progress = ""
    @State private var error: String?
    @State private var sshKeyID: String?
    @State private var sshKeys: [SSHKey] = []
    @FocusState private var urlFocused: Bool

    private var folderName: String { name.isEmpty ? Git.folderName(for: url) : name }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("URL", text: $url, prompt: Text("https://… or git@host:user/repo.git"))
                        .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                        .focused($urlFocused)
                        .onSubmit { if canClone { clone() } }
                } header: {
                    Text("Repository URL")
                } footer: {
                    Text("https:// URLs ask for a login only if the server wants one (a password or an access token). git@… and ssh:// URLs use your SSH keys (Settings → Git).")
                }
                Section {
                    TextField("Folder", text: $name, prompt: Text(url.isEmpty ? "Folder" : Git.folderName(for: url)))
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                } header: {
                    Text("Folder")
                } footer: {
                    Text("A new folder in \(displayName(dir)).")
                }
                if Git.isSSH(url) && sshKeys.count > 1 {
                    Section {
                        SSHKeyPicker(selection: $sshKeyID, keys: sshKeys)
                    } footer: {
                        Text("Automatic offers each of your keys until the server takes one. Pick one for a server where you have several accounts.")
                    }
                }
                if running {
                    Section {
                        HStack {
                            ProgressView()
                            Text(progress.isEmpty ? "Connecting…" : progress).foregroundStyle(.secondary)
                        }
                    }
                }
                if let error {
                    Section { Text(error).foregroundStyle(.red).textSelection(.enabled) }
                }
            }
            .navigationTitle("Clone Repository")
            .navigationBarTitleDisplayMode(.inline)
            .onAppear {
                urlFocused = true
                sshKeys = SSHKeyStore.all()
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(running ? "Stop" : "Cancel") { if running { GitCancel.cancel() } else { dismiss() } }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Clone") { clone() }.disabled(!canClone)
                }
            }
            .gitPrompts()
        }
        .interactiveDismissDisabled(running)
    }

    private var canClone: Bool { !running && !url.trimmingCharacters(in: .whitespaces).isEmpty }

    private func clone() {
        running = true
        error = nil
        progress = ""
        let remote = url.trimmingCharacters(in: .whitespaces)
        let folder = folderName
        Task {
            defer { running = false }
            do {
                let path = try await model.gitClone(remote, into: dir, name: folder, sshKeyID: Git.isSSH(remote) ? sshKeyID : nil) { p in
                    let text = p.summary
                    Task { @MainActor in progress = text }
                }
                dismiss()
                model.route.append(.folder(path))
                model.showToast("Cloned “\(basename(path))”")
            } catch {
                self.error = "\(error)"
            }
        }
    }
}

// MARK: settings

/// Settings → Git.
struct GitSettingsSection: View {
    @State private var author = Git.author()
    @State private var keys = SSHKeyStore.all().count
    @State private var logins = GitAuth.shared.savedLogins().count
    @State private var hosts = KnownHosts.shared.all.count

    var body: some View {
        Section {
            NavigationLink { GitAuthorView() } label: {
                LabeledContent("Name and Email", value: author?.name ?? "Not set")
            }
            NavigationLink { SSHKeysView() } label: {
                LabeledContent("SSH Keys", value: keys == 0 ? "None" : "\(keys)")
            }
            NavigationLink { GitLoginsView() } label: {
                LabeledContent("HTTPS Logins", value: logins == 0 ? "None" : "\(logins)")
            }
            NavigationLink { KnownHostsView() } label: {
                LabeledContent("Trusted SSH Servers", value: hosts == 0 ? "None" : "\(hosts)")
            }
        } header: {
            Text("Git")
        } footer: {
            Text("To make a folder a repository or to clone one, use the ⋯ menu in Files.")
        }
        .onAppear {
            author = Git.author()
            keys = SSHKeyStore.all().count
            logins = GitAuth.shared.savedLogins().count
            hosts = KnownHosts.shared.all.count
        }
    }
}

private struct GitAuthorView: View {
    @State private var author = Git.author() ?? GitAuthor(name: "", email: "")
    @State private var error: String?

    var body: some View {
        Form {
            Section {
                TextField("Name", text: $author.name).textContentType(.name)
                TextField("Email", text: $author.email).textContentType(.emailAddress).keyboardType(.emailAddress)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
            } footer: {
                Text("Every commit records who made it. Servers like GitHub show it with the commit and link it to your account by the email. Each repository can override it with user.name and user.email in its .git/config.")
            }
            if let error { Section { Text(error).foregroundStyle(.red) } }
        }
        .navigationTitle("Name and Email")
        .navigationBarTitleDisplayMode(.inline)
        .onDisappear {
            do { try Git.setAuthor(author) } catch { self.error = "\(error)" }
        }
    }
}

/// The user's SSH keys, in the order SSH tries them.
struct SSHKeysView: View {
    @State private var keys = SSHKeyStore.all()
    @State private var importing = false
    @State private var error: String?

    var body: some View {
        List {
            Section {
                ForEach(keys) { key in
                    NavigationLink { SSHKeyDetailView(id: key.id) } label: { SSHKeyRow(key: key) }
                }
                .onDelete { offsets in
                    for i in offsets { try? SSHKeyStore.remove(id: keys[i].id) }
                    keys = SSHKeyStore.all()
                }
                .onMove { from, to in
                    try? SSHKeyStore.move(from: from, to: to)
                    keys = SSHKeyStore.all()
                }
                if keys.isEmpty {
                    Text("No keys yet.").foregroundStyle(.secondary)
                }
            } footer: {
                Text(keys.count > 1
                     ? "A repository can pick its key (Git sheet → Remotes → SSH Key). Otherwise SSH offers them in this order until the server takes one; drag to change it."
                     : "git@… and ssh:// URLs sign in with an SSH key. Make one, then add its public key to your account on the server. Several keys are for several accounts or servers.")
            }
            Section {
                ForEach(SSHKeyKind.allCases, id: \.self) { kind in
                    Button { create(kind) } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Create \(kind.label) Key")
                            Text(detail(kind)).font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    .disabled(kind == .secureEnclaveP256 && !SecureEnclave.isAvailable)
                }
                Button("Import a Key…") { importing = true }
            }
            if let error { Section { Text(error).foregroundStyle(.red) } }
        }
        .navigationTitle("SSH Keys")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { if keys.count > 1 { EditButton() } }
        .onAppear { keys = SSHKeyStore.all() }
        .sheet(isPresented: $importing) {
            ImportKeyView { imported in
                do {
                    var key = imported
                    key.name = uniqueName(key.name)
                    try SSHKeyStore.add(key)
                    keys = SSHKeyStore.all()
                } catch {
                    self.error = "\(error)"
                }
            }
        }
    }

    private func detail(_ kind: SSHKeyKind) -> String {
        switch kind {
        case .ed25519: "Recommended. Works with GitHub, GitLab and current servers."
        case .p256: "For servers that don't take Ed25519 keys."
        case .secureEnclaveP256: "Never leaves this device; lost with it."
        }
    }

    private func uniqueName(_ base: String) -> String {
        var name = base, n = 2
        while keys.contains(where: { $0.name == name }) {
            name = "\(base) \(n)"
            n += 1
        }
        return name
    }

    private func create(_ kind: SSHKeyKind) {
        do {
            let device = UIDevice.current.name.replacingOccurrences(of: " ", with: "-")
            let key = try SSHKey.generate(kind, name: uniqueName(keys.isEmpty ? "SSH Key" : kind.label), comment: "terrarium@\(device)")
            try SSHKeyStore.add(key)
            keys = SSHKeyStore.all()
            error = nil
        } catch {
            self.error = "\(error)"
        }
    }
}

private struct SSHKeyRow: View {
    let key: SSHKey

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(key.name)
            Text("\(key.kind.label) · \(key.fingerprint)").font(.caption).foregroundStyle(.secondary)
                .lineLimit(1).truncationMode(.middle)
        }
    }
}

private struct SSHKeyDetailView: View {
    let id: String
    @Environment(\.dismiss) private var dismiss
    @State private var key: SSHKey?
    @State private var name = ""
    @State private var confirmDelete = false

    var body: some View {
        Form {
            if let key {
                Section {
                    TextField("Name", text: $name)
                        .onSubmit { rename() }
                } header: {
                    Text("Name")
                } footer: {
                    Text("Only for you, to tell your keys apart (e.g. “Work”). The server sees the public key.")
                }
                Section {
                    LabeledContent("Type", value: key.kind.label)
                    LabeledContent("Created", value: key.created.formatted(date: .abbreviated, time: .omitted))
                }
                Section {
                    Text(key.openSSHPublicKey).font(.caption.monospaced()).textSelection(.enabled)
                    Button { UIPasteboard.general.string = key.openSSHPublicKey } label: { Label("Copy Public Key", systemImage: "doc.on.doc") }
                    ShareLink(item: key.openSSHPublicKey) { Label("Share Public Key", systemImage: "square.and.arrow.up") }
                } header: {
                    Text("Public key")
                } footer: {
                    Text("Add it to your account on the git server, usually under Settings → SSH keys. Fingerprint: \(key.fingerprint)")
                }
                Section {
                    Button("Delete Key…", role: .destructive) { confirmDelete = true }
                } footer: {
                    Text(key.kind == .secureEnclaveP256
                         ? "The private key is in this device's Secure Enclave: it can't be copied, and it is not in backups."
                         : "The private key is in this device's Keychain, not in backups.")
                }
            }
        }
        .navigationTitle(key?.name ?? "SSH Key")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear {
            key = SSHKeyStore.key(id: id)
            name = key?.name ?? ""
        }
        .onDisappear { rename() }
        .confirmationDialog("Delete “\(key?.name ?? "")”?", isPresented: $confirmDelete, titleVisibility: .visible) {
            Button("Delete", role: .destructive) {
                try? SSHKeyStore.remove(id: id)
                key = nil
                dismiss()
            }
        } message: {
            Text("Servers that know it won't let this device in with it anymore. Repositories that use it need another key (in their Git sheet).")
        }
    }

    private func rename() {
        let trimmed = name.trimmingCharacters(in: .whitespaces)
        guard var key, !trimmed.isEmpty, trimmed != key.name else { return }
        key.name = trimmed
        try? SSHKeyStore.update(key)
        self.key = key
    }
}

/// Which SSH key a repository uses: one of the user's, or each in turn.
struct SSHKeyPicker: View {
    @Binding var selection: String?
    let keys: [SSHKey]

    var body: some View {
        Picker("SSH Key", selection: $selection) {
            Text("Automatic").tag(String?.none)
            ForEach(keys) { key in Text(key.name).tag(Optional(key.id)) }
            if let selection, !keys.contains(where: { $0.id == selection }) {
                Text("Deleted Key").tag(Optional(selection))
            }
        }
    }
}

private struct ImportKeyView: View {
    var done: (SSHKey) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextEditor(text: $text).font(.caption.monospaced()).frame(minHeight: 180)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                    Button("Paste") { text = UIPasteboard.general.string ?? "" }
                } footer: {
                    Text("An OpenSSH private key without a passphrase (Ed25519 or ECDSA P-256), like the contents of ~/.ssh/id_ed25519.")
                }
                if let error { Section { Text(error).foregroundStyle(.red) } }
            }
            .navigationTitle("Import SSH Key")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Import") {
                        do {
                            done(try SSHKey.importOpenSSH(text))
                            dismiss()
                        } catch {
                            self.error = "\(error)"
                        }
                    }
                    .disabled(text.isEmpty)
                }
            }
        }
    }
}

private struct GitLoginsView: View {
    @State private var logins = GitAuth.shared.savedLogins()

    var body: some View {
        List {
            Section {
                ForEach(logins, id: \.host) { login in
                    LabeledContent(login.host, value: login.username)
                }
                .onDelete { offsets in
                    for i in offsets { GitAuth.shared.removeLogin(host: logins[i].host) }
                    logins = GitAuth.shared.savedLogins()
                }
                if logins.isEmpty { Text("None").foregroundStyle(.secondary) }
            } footer: {
                Text("Saved when you sign in to a server that asks, with Remember on. Swipe to delete one.")
            }
        }
        .navigationTitle("HTTPS Logins")
        .navigationBarTitleDisplayMode(.inline)
    }
}

private struct KnownHostsView: View {
    @State private var hosts = KnownHosts.shared.all

    var body: some View {
        List {
            Section {
                ForEach(hosts) { host in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(host.hostLabel)
                        Text(host.type).font(.caption).foregroundStyle(.secondary)
                        Text(host.fingerprint).font(.caption2.monospaced()).foregroundStyle(.secondary).textSelection(.enabled)
                    }
                }
                .onDelete { offsets in
                    for i in offsets { KnownHosts.shared.remove(hosts[i]) }
                    hosts = KnownHosts.shared.all
                }
                if hosts.isEmpty { Text("None").foregroundStyle(.secondary) }
            } footer: {
                Text("A server is added when you trust it on the first connection. If a server's key changes, delete it here to trust the new one.")
            }
        }
        .navigationTitle("Trusted SSH Servers")
        .navigationBarTitleDisplayMode(.inline)
    }
}

// MARK: the questions

/// "Trust this server?" for an SSH host key seen for the first time, or a
/// warning when a known server's key changed.
private struct HostKeyPromptView: View {
    let question: HostKeyQuestion

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    LabeledContent("Server", value: question.port == 22 ? question.host : "\(question.host):\(question.port)")
                    LabeledContent("Key type", value: question.type)
                    VStack(alignment: .leading) {
                        Text("Fingerprint").font(.caption).foregroundStyle(.secondary)
                        Text(question.fingerprint).font(.callout.monospaced()).textSelection(.enabled)
                    }
                } footer: {
                    Text(question.changed
                         ? "This server's key is not the one you trusted before. Someone may be intercepting the connection. If the server's owner changed its key, delete the old one in Settings → Git → Trusted SSH Servers, then try again."
                         : "This is the first connection to this server. Compare the fingerprint with the one its owner publishes (for GitHub: docs.github.com, “GitHub's SSH key fingerprints”) before you trust it.")
                }
                Section {
                    if !question.changed {
                        Button("Trust and Connect") { GitPrompts.shared.answerHostKey(true) }
                    }
                    Button("Cancel", role: .cancel) { GitPrompts.shared.answerHostKey(false) }
                }
            }
            .navigationTitle(question.changed ? "Server Key Changed" : "Unknown Server")
            .navigationBarTitleDisplayMode(.inline)
        }
        .interactiveDismissDisabled()
        .onDisappear { GitPrompts.shared.gone(question.id) }
    }
}

/// A login for an HTTPS server that asked for one (basic auth).
private struct LoginPromptView: View {
    let question: LoginQuestion
    @State private var username = ""
    @State private var password = ""
    @State private var remember = true
    @FocusState private var focus: Field?

    enum Field { case username, password }

    var body: some View {
        NavigationStack {
            Form {
                if let rejected = question.rejected {
                    Section { Text("\(question.host) did not accept the login for \(rejected.username).").foregroundStyle(.red) }
                }
                Section {
                    TextField("User name", text: $username).textContentType(.username)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                        .focused($focus, equals: .username)
                        .onSubmit { focus = .password }
                    SecureField("Password or token", text: $password).textContentType(.password)
                        .focused($focus, equals: .password)
                        .onSubmit { if !username.isEmpty && !password.isEmpty { signIn() } }
                    Toggle("Remember", isOn: $remember)
                } header: {
                    Text(question.realm.map { "\(question.host) (\($0))" } ?? question.host)
                } footer: {
                    Text("Many servers don't take your account password for git, and none do with two-factor authentication: make an access token in the server's settings (GitHub: Settings → Developer settings → Personal access tokens) and enter it as the password.")
                }
                Section {
                    Button("Sign In") { signIn() }
                    .disabled(username.isEmpty || password.isEmpty)
                    Button("Cancel", role: .cancel) { GitPrompts.shared.answerLogin(nil) }
                }
            }
            .navigationTitle("Sign In")
            .navigationBarTitleDisplayMode(.inline)
            .onDisappear { GitPrompts.shared.gone(question.id) }
            .onAppear {
                username = question.rejected?.username ?? ""
                focus = username.isEmpty ? .username : .password
            }
        }
        .interactiveDismissDisabled()
    }

    private func signIn() {
        GitPrompts.shared.answerLogin(LoginAnswer(login: GitLogin(host: question.host, username: username, password: password), remember: remember))
    }
}
