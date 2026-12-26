import Foundation

/// Study notes and short-lived pre-edit versions never enter the project, Git,
/// Python, or the agent's database. Two editor panes share a single serial writer.
final class StudyStore: Sendable {
    private let db: AgentDatabase

    init() {
        var dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("HomeworkStudy", isDirectory: true)
        db = AgentDatabase(directory: dir)
        var flags = URLResourceValues()
        flags.isExcludedFromBackup = true
        try? dir.setResourceValues(flags)
        request(["action": "prune"])
    }

    func request(_ args: [String: String], reply: @escaping WebHost.Reply = { _, _ in }) {
        db.queue.async { [self] in
            do {
                let json = try execute(args)
                Task { @MainActor in reply(json, nil) }
            } catch {
                let message = String(describing: error)
                Task { @MainActor in reply(nil, message) }
            }
        }
    }

    // Only fixed statements can be selected by the editor. Values are bound,
    // including file names containing SQL wildcard characters, apostrophes, etc.
    private func execute(_ a: [String: String]) throws -> String {
        @discardableResult func query(_ sql: String, _ params: [Any] = []) throws -> [[Any]] {
            let result = try db.perform(["action": "all", "sql": sql, "params": params])
            let table = result as? [String: Any]
            return table?["rows"] as? [[Any]] ?? []
        }
        _ = try db.perform(["action": "open"])
        if a["action"] == "library.list" || a["action"] == "library.save" {
            return try library(a)
        }
        try query("CREATE TABLE IF NOT EXISTS study (path TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, stamp INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(path,kind,id))")
        try query("CREATE INDEX IF NOT EXISTS study_time ON study(kind,stamp)")
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        let cutoff = now - 1_800_000
        let path = a["path"] ?? ""
        let id = a["id"] ?? ""
        let body = a["body"] ?? ""
        let action = a["action"] ?? ""
        try query("BEGIN IMMEDIATE")
        do {
            try query("DELETE FROM study WHERE kind='version' AND (stamp<=? OR stamp>?)", [cutoff, now])
            var rows: [[Any]] = []
            switch action {
            case "prune": break
            case "snapshot":
                guard body.utf8.count <= 16_777_216 else { throw AgentDatabase.SqlError(description: "version too large") }
                try query("INSERT INTO study VALUES(?, 'version', ?, ?, ?, ?)", [path, UUID().uuidString, now, a["title"] ?? "", body])
                // Limit large files independently, keeping the newest snapshot even at the size boundary.
                try query("DELETE FROM study WHERE rowid IN (SELECT r FROM (SELECT rowid AS r, SUM(length(CAST(body AS BLOB))) OVER (ORDER BY stamp DESC,rowid DESC) AS bytes FROM study WHERE kind='version' AND path=?) WHERE bytes>33554432)", [path])
            case "history":
                rows = try query("SELECT id,stamp,title FROM study WHERE path=? AND kind='version' ORDER BY stamp DESC,rowid DESC", [path])
            case "read":
                rows = try query("SELECT body FROM study WHERE path=? AND kind='version' AND id=?", [path, id])
            case "notes":
                rows = try query("SELECT body FROM study WHERE path=? AND kind='note' ORDER BY stamp DESC,rowid DESC", [path])
            case "save":
                try query("INSERT OR REPLACE INTO study VALUES(?, 'note', ?, ?, '', ?)", [path, id, now, body])
            case "remove":
                try query("DELETE FROM study WHERE path=? AND kind='note' AND id=?", [path, id])
            case "rename":
                guard let to = a["to"], !path.isEmpty else { throw AgentDatabase.SqlError(description: "missing path") }
                try query("UPDATE study SET path=? || substr(path,length(?)+1) WHERE path=? OR substr(path,1,length(?)+1)=? || '/'", [to, path, path, path, path])
            case "forgetFile":
                try query("DELETE FROM study WHERE path=? OR substr(path,1,length(?)+1)=? || '/'", [path, path, path])
            default: throw AgentDatabase.SqlError(description: "unknown study operation")
            }
            let data = try JSONSerialization.data(withJSONObject: rows)
            try query("COMMIT")
            return String(decoding: data, as: UTF8.self)
        } catch {
            _ = db.rollbackAll()
            throw error
        }
    }

    // Cards are intentionally independent of project paths: pruning history,
    // moving a folder or removing a source note never touches the library.
    // Optimistic revisions protect the same card opened in two editor panes.
    private func library(_ a: [String: String]) throws -> String {
        @discardableResult func shelfSQL(_ sql: String, _ params: [Any] = []) throws -> [[Any]] {
            let raw = try db.perform(["action": "all", "sql": sql, "params": params])
            guard let table = raw as? [String: Any], let rows = table["rows"] as? [[Any]] else {
                throw AgentDatabase.SqlError(description: "Invalid library response")
            }
            return rows
        }
        try shelfSQL("CREATE TABLE IF NOT EXISTS learning_cards (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, body TEXT NOT NULL)")
        if a["action"] == "library.list" {
            let rows = try shelfSQL("SELECT id,revision,body FROM learning_cards ORDER BY id")
            return String(decoding: try JSONSerialization.data(withJSONObject: rows), as: UTF8.self)
        }
        guard let id = a["id"], !id.isEmpty, id.utf8.count <= 90,
              id.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }),
              let revision = Int(a["revision"] ?? ""), (0..<Int(Int32.max)).contains(revision),
              let body = a["body"], body.utf8.count <= 262144,
              let decoded = try JSONSerialization.jsonObject(with: Data(body.utf8)) as? [String: Any],
              decoded["id"] as? String == id else {
            throw AgentDatabase.SqlError(description: "Invalid or oversized learning card")
        }
        try shelfSQL("BEGIN IMMEDIATE")
        do {
            let current = try shelfSQL("SELECT revision FROM learning_cards WHERE id=?", [id])
            guard ((current.first?.first as? NSNumber)?.intValue ?? 0) == revision else {
                _ = db.rollbackAll()
                return "conflict"
            }
            try shelfSQL("INSERT INTO learning_cards(id,revision,body) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,body=excluded.body", [id, revision + 1, body])
            try shelfSQL("COMMIT")
            return String(revision + 1)
        } catch {
            _ = db.rollbackAll()
            throw error
        }
    }
}
