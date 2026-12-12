import XCTest
@testable import NotchCore

final class HelperMessageTests: XCTestCase {
  func testReadsTheStateTheAppSends() {
    let line = #"{"type":"state","phase":"speak","label":"在说","tone":null,"startedAt":1000,"muted":false,"speaking":true,"caption":{"who":"小鼠","side":"mouse","text":"你好","spokenTo":1},"controls":{"mute":true,"retract":"on","ended":false}}"#
    guard case .state(let summary)? = HelperInput.parse(line) else { return XCTFail("state not parsed") }
    XCTAssertEqual(summary.label, "在说")
    XCTAssertEqual(summary.caption, CallCaption(who: "小鼠", side: "mouse", text: "你好", spokenTo: 1))
    XCTAssertTrue(summary.mouseSpeaking)
    XCTAssertTrue(summary.controls.retractEnabled)
  }

  func testReadsAvatarShowAndHideAndSkipsAnythingElse() {
    XCTAssertEqual(HelperInput.parse(#"{"type":"avatar","png":"iVBORw=="}"#), .avatar(Data(base64Encoded: "iVBORw==")!))
    XCTAssertEqual(HelperInput.parse(#"{"type":"show"}"#), .show)
    XCTAssertEqual(HelperInput.parse(#"{"type":"hide"}"#), .hide)
    for line in ["", "not json", #"{"type":"state","phase":"speak"}"#, #"{"type":"avatar","png":"%%"}"#, #"{"type":"other"}"#] {
      XCTAssertNil(HelperInput.parse(line), line)
    }
  }

  func testWritesOneJsonObjectPerEvent() throws {
    for output in [HelperOutput.ready, .noNotch] + NotchAction.allCases.map(HelperOutput.button) {
      let object = try JSONSerialization.jsonObject(with: Data(output.line.utf8)) as? [String: String]
      XCTAssertNotNil(object?["event"], output.line)
    }
    XCTAssertEqual(HelperOutput.button(.hangup).line, #"{"event":"button","id":"hangup"}"#)
  }
}
