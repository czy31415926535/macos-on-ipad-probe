import XCTest

final class PDFViewReaderUITests: XCTestCase {
    @MainActor
    func testLaunchShowsTheTwoPageSample() {
        let app = launchReader()
        expectLabel("1 of 2", on: app.staticTexts["page-number"])
        XCTAssertTrue(app.buttons["下一页"].isEnabled)
        XCTAssertFalse(app.buttons["上一页"].isEnabled)
    }

    @MainActor
    func testNextAndPreviousPage() {
        let app = launchReader()
        app.buttons["下一页"].tap()
        expectLabel("2 of 2", on: app.staticTexts["page-number"])
        app.buttons["上一页"].tap()
        expectLabel("1 of 2", on: app.staticTexts["page-number"])
    }

    @MainActor
    func testSearchFindsThreeMatchesAndCanAdvance() {
        let app = launchReader()
        app.buttons["搜索"].tap()
        let search = app.textFields["在 PDF 中查找"]
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        search.tap()
        search.typeText("signal")
        expectLabel("1 of 3", on: app.staticTexts["search-results"])
        app.buttons["下一个匹配"].tap()
        expectLabel("2 of 3", on: app.staticTexts["search-results"])
    }

    @MainActor
    private func launchReader() -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        expectLabel("1 of 2", on: app.staticTexts["page-number"])
        return app
    }

    @MainActor
    private func expectLabel(
        _ expected: String, on element: XCUIElement,
        file: StaticString = #filePath, line: UInt = #line
    ) {
        let predicate = NSPredicate(format: "exists == true AND label == %@", expected)
        let expectation = XCTNSPredicateExpectation(predicate: predicate, object: element)
        XCTAssertEqual(XCTWaiter.wait(for: [expectation], timeout: 8), .completed,
                       "The indicator never displayed \(expected).", file: file, line: line)
    }
}
