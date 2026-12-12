import Foundation

public struct HoverTracker {
  public static let leaveDelay: TimeInterval = 0.4

  private var lastInside = Date.distantPast
  public private(set) var hovering = false

  public init() {}

  public mutating func update(inside: Bool, now: Date) -> Bool {
    if inside { lastInside = now }
    hovering = inside || now.timeIntervalSince(lastInside) < Self.leaveDelay
    return hovering
  }
}
