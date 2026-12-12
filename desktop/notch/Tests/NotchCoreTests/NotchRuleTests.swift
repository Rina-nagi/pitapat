import XCTest
@testable import NotchCore

final class NotchRuleTests: XCTestCase {
  private let start = Date(timeIntervalSinceReferenceDate: 0)

  private func summary(speaking: Bool, text: String = "这一句") -> CallSummary {
    CallSummary(phase: speaking ? "speak" : "listen", label: "", speaking: speaking,
                caption: CallCaption(who: "小鼠", side: "mouse", text: text), controls: CallControls(mute: true, retract: "on", ended: false))
  }

  func testHoverStaysALittleAfterTheMouseLeaves() {
    var hover = HoverTracker()
    XCTAssertTrue(hover.update(inside: true, now: start))
    XCTAssertTrue(hover.update(inside: false, now: start.addingTimeInterval(HoverTracker.leaveDelay - 0.05)))
    XCTAssertFalse(hover.update(inside: false, now: start.addingTimeInterval(HoverTracker.leaveDelay + 0.05)))
  }

  func testTheMouseSpeakingGrowsTheCaptionAndShrinksBackAfterward() {
    var rule = NotchLayoutRule()
    XCTAssertEqual(rule.decide(summary: summary(speaking: false), hovering: false, now: start), .compact)
    XCTAssertEqual(rule.decide(summary: summary(speaking: true), hovering: false, now: start), .caption)
    let quiet = summary(speaking: false)
    XCTAssertEqual(rule.decide(summary: quiet, hovering: false, now: start.addingTimeInterval(NotchLayout.captionLinger - 0.1)), .caption)
    XCTAssertEqual(rule.decide(summary: quiet, hovering: false, now: start.addingTimeInterval(NotchLayout.captionLinger + 0.1)), .compact)
  }

  func testOnlyTheMouseSpeakingGrowsIt() {
    var rule = NotchLayoutRule()
    var mine = summary(speaking: true)
    mine.caption?.side = "me"
    XCTAssertEqual(rule.decide(summary: mine, hovering: false, now: start), .compact)
    XCTAssertEqual(rule.decide(summary: summary(speaking: true, text: ""), hovering: false, now: start), .compact)
  }

  func testHoverShowsTheButtonsWhetherOrNotItIsSpeaking() {
    var rule = NotchLayoutRule()
    XCTAssertEqual(rule.decide(summary: summary(speaking: true), hovering: true, now: start), .full)
    XCTAssertEqual(rule.decide(summary: summary(speaking: false), hovering: true, now: start), .full)
  }
}
