import Combine
import Observation
import PDFKit
import SwiftUI
import UIKit
import UniformTypeIdentifiers

@main
struct PDFViewIPadApp: App {
    var body: some Scene {
        WindowGroup { ReaderScreen() }
    }
}

@MainActor
@Observable
private final class ReaderSession {
    let view = PDFView()
    let find = FindController()
    var title = "PDFView"
    var pageIndex: Int?
    var pageCount = 0
    var isOpening = false

    init() {
        view.displayMode = .singlePageContinuous
        view.displayDirection = .vertical
        view.minScaleFactor = 0.25
        view.maxScaleFactor = 5
        view.backgroundColor = .secondarySystemBackground
        view.autoScales = true
        find.attach(to: view)
    }

    func open(_ url: URL) async throws {
        isOpening = true
        defer { isOpening = false }
        let bytes = try await Task.detached(priority: .userInitiated) {
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            return try Data(contentsOf: url)
        }.value
        try load(bytes, title: url.lastPathComponent)
    }

    func openSample() throws {
        let size = CGRect(x: 0, y: 0, width: 612, height: 792)
        let data = UIGraphicsPDFRenderer(bounds: size).pdfData { renderer in
            let paragraphs = [
                ["Reader Test — Page 1", "The signal is visible in the first chart."],
                ["Reader Test — Page 2", "Follow the signal to its source.", "Verify the signal in the results."]
            ]
            for lines in paragraphs {
                renderer.beginPage()
                for (index, line) in lines.enumerated() {
                    let font = index == 0 ? UIFont.boldSystemFont(ofSize: 28) : UIFont.systemFont(ofSize: 18)
                    (line as NSString).draw(at: CGPoint(x: 48, y: 48 + 54 * CGFloat(index)), withAttributes: [
                        .font: font,
                        .foregroundColor: UIColor.black
                    ])
                }
            }
        }
        try load(data, title: "测试样页")
    }

    private func load(_ data: Data, title: String) throws {
        guard let document = PDFDocument(data: data), !document.isLocked, document.pageCount > 0 else {
            throw CocoaError(.fileReadCorruptFile)
        }
        find.close()
        self.title = title
        pageCount = document.pageCount
        view.document = document
        view.autoScales = true
        pageIndex = 0
    }

    func updatePage() {
        guard let current = view.currentPage, let document = view.document else { return }
        let index = document.index(for: current)
        if index != NSNotFound { pageIndex = index }
    }

    func zoom(by multiplier: CGFloat) {
        let target = view.scaleFactor * multiplier
        view.autoScales = false
        view.scaleFactor = min(max(target, view.minScaleFactor), view.maxScaleFactor)
    }
}

@MainActor
private struct PDFCanvas: UIViewRepresentable {
    let view: PDFView
    func makeUIView(context: Context) -> PDFView { view }
    func updateUIView(_ uiView: PDFView, context: Context) {}
}

@MainActor
private struct ReaderScreen: View {
    @State private var session = ReaderSession()
    @State private var showingImporter = false
    @State private var openError = ""
    @State private var showingError = false

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if session.find.isVisible { searchBar }
                PDFCanvas(view: session.view)
                controls.padding(.horizontal).padding(.vertical, 8)
            }
            .navigationTitle(session.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItemGroup(placement: .topBarLeading) {
                    Button("打开 PDF", systemImage: "folder") { showingImporter = true }
                        .disabled(session.isOpening)
                    Button("测试样页", systemImage: "doc.text") { showSample() }
                        .disabled(session.isOpening)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("搜索", systemImage: "magnifyingglass") { session.find.show() }
                        .disabled(session.pageCount == 0)
                }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .PDFViewPageChanged, object: session.view)) { _ in
            session.updatePage()
        }
        .task { if session.pageCount == 0 { showSample() } }
        .fileImporter(isPresented: $showingImporter, allowedContentTypes: [.pdf]) { result in
            Task {
                do { try await session.open(result.get()) }
                catch { report(error) }
            }
        }
        .alert("无法打开 PDF", isPresented: $showingError) {
            Button("好", role: .cancel) {}
        } message: {
            Text(openError)
        }
    }

    private var searchBar: some View {
        HStack {
            TextField("在 PDF 中查找", text: Binding(get: { session.find.state.query }, set: session.find.search))
                .textFieldStyle(.roundedBorder)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            Text(session.find.state.matchText)
                .monospacedDigit()
                .accessibilityIdentifier("search-results")
            Button("上一个匹配", systemImage: "chevron.up") { session.find.advance(backwards: true) }
                .disabled(session.find.state.isEmpty)
                .labelStyle(.iconOnly)
            Button("下一个匹配", systemImage: "chevron.down") { session.find.advance() }
                .disabled(session.find.state.isEmpty)
                .labelStyle(.iconOnly)
            Button("完成", action: session.find.close)
        }
        .padding(8)
    }

    private var controls: some View {
        HStack(spacing: 20) {
            Button("上一页", systemImage: "chevron.left") { session.view.goToPreviousPage(nil) }
                .disabled((session.pageIndex ?? 0) == 0)
            Text(ReaderLogic.pageIndicator(index: session.pageIndex, count: session.pageCount, label: nil))
                .monospacedDigit()
                .accessibilityIdentifier("page-number")
            Button("下一页", systemImage: "chevron.right") { session.view.goToNextPage(nil) }
                .disabled((session.pageIndex ?? 0) + 1 >= session.pageCount)
            Spacer()
            Button("缩小", systemImage: "minus.magnifyingglass") { session.zoom(by: 0.8) }
            Button("放大", systemImage: "plus.magnifyingglass") { session.zoom(by: 1.25) }
            Button("适合页面", systemImage: "arrow.down.right.and.arrow.up.left") { session.view.autoScales = true }
        }
        .labelStyle(.iconOnly)
    }

    private func showSample() {
        do { try session.openSample() }
        catch { report(error) }
    }

    private func report(_ error: Error) {
        openError = error.localizedDescription
        showingError = true
    }
}
