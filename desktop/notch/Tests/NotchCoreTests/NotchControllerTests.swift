import XCTest
@testable import NotchCore

@MainActor
final class NotchControllerTests: XCTestCase {
  private var outputs: [HelperOutput] = []
  private var controller: NotchController!

  // async 的 setUp 跑在主线程的一个任务里，里面转 RunLoop 等不到库的 Task；所以用同步的。
  override func setUpWithError() throws {
    try MainActor.assumeIsolated { try prepare() }
  }

  override func tearDown() {
    MainActor.assumeIsolated {
      controller?.apply(.hide)
      settle()
      controller = nil
    }
  }

  private func prepare() throws {
    _ = NSApplication.shared
    guard NotchScreen.pick() != nil else { throw XCTSkip("这台机器现在没有带刘海的屏") }
    outputs = []
    controller = NotchController(emit: { [unowned self] in outputs.append($0) }, quit: {})
    controller.apply(.state(Self.summary(phase: "listen", label: "在听")))
    controller.apply(.show)
    settle()
  }

  static func summary(phase: String, label: String, tone: String? = nil, muted: Bool = false, caption: String = "", spokenTo: Int? = nil) -> CallSummary {
    CallSummary(phase: phase, label: label, tone: tone, startedAt: Date().timeIntervalSince1970 * 1000 - 192_000, muted: muted,
                speaking: phase == "speak", caption: caption.isEmpty ? nil : CallCaption(who: "小鼠", side: "mouse", text: caption, spokenTo: spokenTo),
                controls: CallControls(mute: tone != "bad", retract: "on", ended: tone == "bad"))
  }

  private func settle(_ seconds: TimeInterval = 0.9) {
    RunLoop.main.run(until: Date().addingTimeInterval(seconds))
  }

  private func hoverCenter() -> NSPoint {
    let rect = controller.hotRect()
    return NSPoint(x: rect.midX, y: rect.maxY - 2)
  }

  private func hover(_ seconds: TimeInterval = 0.9) {
    let until = Date().addingTimeInterval(seconds)
    while Date() < until {
      controller.tick(mouse: hoverCenter())
      settle(NotchController.tickInterval)
    }
  }

  private func buttons(in view: NSView?) -> [NotchButtonView] {
    guard let view else { return [] }
    return (view as? NotchButtonView).map { [$0] } ?? view.subviews.flatMap { buttons(in: $0) }
  }

  private func click(_ button: NotchButtonView) {
    let window = button.window!
    let point = button.convert(NSPoint(x: button.bounds.midX, y: button.bounds.midY), to: nil)
    for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
      let event = NSEvent.mouseEvent(with: type, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                     windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)!
      NSApp.sendEvent(event)
    }
  }

  func testSaysReadyAndSitsCompactBesideTheNotch() {
    controller.start()
    XCTAssertEqual(outputs.first, .ready)
    XCTAssertEqual(controller.shown, .compact)
    let notch = controller.model.geometry
    let leading = controller.hotRect()
    XCTAssertGreaterThan(leading.width, notch.width)
    XCTAssertEqual(leading.maxY, controller.screen.frame.maxY)
  }

  func testGrowsTheMouseCaptionWithoutHoverAndShrinksBack() {
    controller.apply(.state(Self.summary(phase: "speak", label: "在说", caption: "跳过的两个是真模型那格，要先下好模型才跑。", spokenTo: 10)))
    settle()
    XCTAssertEqual(controller.shown, .caption)
    XCTAssertTrue(buttons(in: controller.window?.contentView).isEmpty)
    controller.apply(.state(Self.summary(phase: "listen", label: "在听")))
    settle(NotchLayout.captionLinger + 0.2)
    controller.tick()
    settle()
    XCTAssertEqual(controller.shown, .compact)
  }

  func testAvatarAndDurationStayPutWhenItExpands() {
    settle()
    let compact = (controller.model.drawn[.compactAvatar], controller.model.drawn[.compactDuration])
    hover()
    XCTAssertEqual(controller.shown, .full)
    let expanded = (controller.model.drawn[.expandedAvatar], controller.model.drawn[.expandedDuration])
    for (before, after) in [(compact.0, expanded.0), (compact.1, expanded.1)] {
      guard let before, let after else { return XCTFail("没画出来") }
      XCTAssertEqual(before.midX, after.midX, accuracy: 1)
      XCTAssertEqual(before.midY, after.midY, accuracy: 1)
    }
  }

  func testHoverShowsButtonsThatTakeTheFirstClick() {
    hover()
    XCTAssertEqual(controller.shown, .full)
    XCTAssertEqual(controller.window?.ignoresMouseEvents, false)
    let found = buttons(in: controller.window?.contentView)
    XCTAssertEqual(found.map(\.label), ["打开通话窗口", "静音", "撤回最后一轮", "挂断"])
    XCTAssertEqual(controller.window?.isKeyWindow, false)
    for button in found { click(button) }
    XCTAssertEqual(controller.window?.isKeyWindow, false)
    XCTAssertEqual(outputs, [.button(.open), .button(.mute), .button(.retract), .button(.hangup)])
  }

  func testDisabledButtonsDoNotFire() {
    controller.apply(.state(Self.summary(phase: "failed", label: "没接通", tone: "bad")))
    hover()
    let found = buttons(in: controller.window?.contentView)
    XCTAssertEqual(found.map(\.label), ["打开通话窗口", "静音", "撤回最后一轮", "关闭"])
    click(found[1])
    XCTAssertEqual(outputs, [])
  }

  func testLetsClicksThroughWhenTheMouseIsElsewhereAndHides() {
    controller.tick(mouse: NSPoint(x: controller.screen.frame.minX + 5, y: controller.screen.frame.minY + 5))
    XCTAssertEqual(controller.window?.ignoresMouseEvents, true)
    controller.apply(.hide)
    settle()
    XCTAssertNil(controller.shown)
    XCTAssertNil(controller.window)
  }
}
