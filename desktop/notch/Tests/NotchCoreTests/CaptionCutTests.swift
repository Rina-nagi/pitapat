import XCTest
@testable import NotchCore

final class CaptionCutTests: XCTestCase {
  private let font = NSFont.systemFont(ofSize: 13, weight: .semibold)
  private let width: CGFloat = 392

  private func rendered(_ cut: CaptionCut) -> String {
    "\(cut.who) \(cut.trimmed ? CaptionCut.ellipsis : "")\(cut.spoken)\(cut.unsaid)"
  }

  func testShortCaptionStaysWhole() {
    let cut = CaptionCut.lastLines(of: CallCaption(who: "小鼠", side: "mouse", text: "好的", spokenTo: 1), width: width, font: font)
    XCTAssertEqual(cut, CaptionCut(who: "小鼠", spoken: "好", unsaid: "的", trimmed: false))
  }

  func testLongCaptionKeepsTheLatestTwoLines() {
    let text = String(repeating: "跳过的两个是真模型那格，要先下好模型才跑。", count: 12) + "它在你那台 Windows 上补跑过一次，也过了。"
    let cut = CaptionCut.lastLines(of: CallCaption(who: "小鼠", side: "mouse", text: text, spokenTo: text.utf16.count - 10), width: width, font: font)
    XCTAssertTrue(cut.trimmed)
    XCTAssertTrue(text.hasSuffix(cut.spoken + cut.unsaid))
    XCTAssertEqual(cut.unsaid.utf16.count, 10)
    XCTAssertLessThanOrEqual(CaptionCut.lineCount(rendered(cut), width: width, font: font), 2)
    let kept = (cut.spoken + cut.unsaid) as NSString, whole = text as NSString
    let before = whole.substring(with: NSRange(location: whole.length - kept.length - 1, length: 1))
    XCTAssertGreaterThan(CaptionCut.lineCount("小鼠 …" + before + (kept as String), width: width, font: font), 2)
  }

  func testNeverSplitsACharacterThatTakesTwoUnits() {
    let text = String(repeating: "🐹", count: 200)
    let cut = CaptionCut.lastLines(of: CallCaption(who: "小鼠", side: "mouse", text: text), width: width, font: font)
    XCTAssertTrue(cut.spoken.allSatisfy { $0 == "🐹" })
    XCTAssertTrue(cut.trimmed)
  }
}
