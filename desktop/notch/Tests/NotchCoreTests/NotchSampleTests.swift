import XCTest
@testable import NotchCore

@MainActor
final class NotchSampleTests: XCTestCase {
  private static let caption = "跳过的两个是真模型那格，要先下好模型才跑。它在你那台 Windows 上补跑过一次，也过了。"

  private static let scenes: [(String, CallSummary, Bool)] = [
    ("26-listen", NotchControllerTests.summary(phase: "listen", label: "在听"), false),
    ("26-think", NotchControllerTests.summary(phase: "think", label: "在想"), false),
    ("26-speak", NotchControllerTests.summary(phase: "speak", label: "在说"), false),
    ("26-muted", NotchControllerTests.summary(phase: "muted", label: "已静音", muted: true), false),
    ("26-retry", NotchControllerTests.summary(phase: "retry", label: "连接断了，正在重连…", tone: "warn"), false),
    ("26-failed", NotchControllerTests.summary(phase: "dropped", label: "通话断了", tone: "bad"), false),
    ("25b-caption", NotchControllerTests.summary(phase: "speak", label: "在说", caption: caption, spokenTo: 22), false),
    ("25-full", NotchControllerTests.summary(phase: "speak", label: "在说", caption: String(repeating: "前面说过的话，", count: 12) + caption, spokenTo: 106), true),
    ("25-full-muted", NotchControllerTests.summary(phase: "muted", label: "已静音", muted: true, caption: caption), true),
  ]

  func testDrawsEachSceneWhenAskedFor() throws {
    guard let directory = ProcessInfo.processInfo.environment["NOTCH_SAMPLES"] else { throw XCTSkip("没给 NOTCH_SAMPLES 就不出样张") }
    _ = NSApplication.shared
    guard NotchScreen.pick() != nil else { throw XCTSkip("这台机器现在没有带刘海的屏") }
    for (name, summary, hovered) in Self.scenes {
      let controller = NotchController(emit: { _ in }, quit: {})!
      controller.apply(.state(summary))
      controller.apply(.show)
      let until = Date().addingTimeInterval(1.2)
      while Date() < until {
        let rect = controller.hotRect()
        controller.tick(mouse: hovered ? NSPoint(x: rect.midX, y: rect.maxY - 2) : .zero)
        RunLoop.main.run(until: Date().addingTimeInterval(NotchController.tickInterval))
      }
      try write(controller, to: URL(fileURLWithPath: directory).appendingPathComponent("notch-\(name).png"))
      controller.apply(.hide)
      RunLoop.main.run(until: Date().addingTimeInterval(0.6))
    }
  }

  private func write(_ controller: NotchController, to url: URL) throws {
    let window = try XCTUnwrap(controller.window), view = try XCTUnwrap(window.contentView)
    let hot = controller.hotRect()
    let area = NSRect(x: hot.minX - window.frame.minX - 20, y: hot.minY - window.frame.minY - 20, width: hot.width + 40, height: hot.height + 20)
      .intersection(view.bounds)
    let rep = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: view.bounds))
    view.cacheDisplay(in: view.bounds, to: rep)
    let flipped = NSRect(x: area.minX, y: view.bounds.height - area.maxY, width: area.width, height: area.height)
    let crop = try XCTUnwrap(rep.cgImage?.cropping(to: flipped.applying(CGAffineTransform(scaleX: CGFloat(rep.pixelsWide) / view.bounds.width, y: CGFloat(rep.pixelsHigh) / view.bounds.height))))
    let backed = NSImage(size: area.size)
    backed.lockFocus()
    NSColor(calibratedRed: 0.9, green: 0.86, blue: 0.92, alpha: 1).setFill()
    area.offsetBy(dx: -area.minX, dy: -area.minY).fill()
    NSImage(cgImage: crop, size: area.size).draw(in: NSRect(origin: .zero, size: area.size))
    backed.unlockFocus()
    let png = try XCTUnwrap(NSBitmapImageRep(data: try XCTUnwrap(backed.tiffRepresentation))?.representation(using: .png, properties: [:]))
    try png.write(to: url)
  }
}
