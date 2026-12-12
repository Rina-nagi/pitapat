import AppKit
import XCTest
@testable import NotchCore

private final class FakeScreen: NSScreen {
  private let size: NSRect
  private let top: CGFloat
  private let left: NSRect?
  private let right: NSRect?

  init(width: CGFloat, notch: (left: CGFloat, right: CGFloat, height: CGFloat)?) {
    size = NSRect(x: 0, y: 0, width: width, height: 900)
    top = notch?.height ?? 0
    left = notch.map { NSRect(x: 0, y: 900 - $0.height, width: $0.left, height: $0.height) }
    right = notch.map { NSRect(x: width - $0.right, y: 900 - $0.height, width: $0.right, height: $0.height) }
    super.init()
  }

  override var frame: NSRect { size }
  override var safeAreaInsets: NSEdgeInsets { NSEdgeInsets(top: top, left: 0, bottom: 0, right: 0) }
  // AppKit 的 auxiliaryTopLeftArea / RightArea 是 Swift 扩展里包出来的可选值，盖不了；底下 ObjC 那层叫 __auxiliary…，空矩形就是 nil。
  override var __auxiliaryTopLeftArea: NSRect { left ?? .zero }
  override var __auxiliaryTopRightArea: NSRect { right ?? .zero }
}

final class NotchScreenTests: XCTestCase {
  func testPicksTheNotchedScreenEvenWhenAnExternalScreenComesFirst() throws {
    let external = FakeScreen(width: 2560, notch: nil)
    let builtIn = FakeScreen(width: 1512, notch: (left: 678, right: 678, height: 32))
    let picked = try XCTUnwrap(NotchScreen.pick(from: [external, builtIn]))
    XCTAssertTrue(picked === builtIn)
    XCTAssertEqual(NotchScreen.geometry(of: picked), NotchGeometry(width: 156, height: 32))
  }

  func testNoNotchedScreenLeftMeansNoNotch() {
    XCTAssertNil(NotchScreen.pick(from: [FakeScreen(width: 2560, notch: nil), FakeScreen(width: 1920, notch: nil)]))
    XCTAssertNil(NotchScreen.pick(from: []))
  }
}
