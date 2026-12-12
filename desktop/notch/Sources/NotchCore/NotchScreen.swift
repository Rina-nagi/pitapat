import AppKit

public struct NotchGeometry: Equatable {
  public let width: CGFloat
  public let height: CGFloat

  public init(width: CGFloat, height: CGFloat) {
    self.width = width
    self.height = height
  }
}

public enum NotchScreen {
  public static func geometry(of screen: NSScreen) -> NotchGeometry? {
    guard screen.safeAreaInsets.top > 0, let left = screen.auxiliaryTopLeftArea, let right = screen.auxiliaryTopRightArea else { return nil }
    return NotchGeometry(width: screen.frame.width - left.width - right.width, height: screen.safeAreaInsets.top)
  }

  public static func pick(from screens: [NSScreen] = NSScreen.screens) -> NSScreen? {
    screens.first { geometry(of: $0) != nil }
  }
}
