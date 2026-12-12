import Foundation

public enum NotchLayout: Equatable {
  case compact
  case caption
  case full

  public static let captionLinger: TimeInterval = 1.5

  public var expanded: Bool { self != .compact }
}

public struct NotchLayoutRule {
  private var lastSpeech = Date.distantPast

  public init() {}

  public mutating func decide(summary: CallSummary, hovering: Bool, now: Date) -> NotchLayout {
    if summary.mouseSpeaking { lastSpeech = now }
    if hovering { return .full }
    return now.timeIntervalSince(lastSpeech) < NotchLayout.captionLinger ? .caption : .compact
  }
}
