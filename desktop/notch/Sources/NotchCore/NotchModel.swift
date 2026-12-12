import AppKit
import Combine

public final class NotchModel: ObservableObject {
  @Published public var summary: CallSummary = .connecting
  @Published public var avatar: NSImage?
  @Published public var layout: NotchLayout = .compact
  @Published public var geometry: NotchGeometry
  @Published public var reduceMotion = false
  public var act: (NotchAction) -> Void = { _ in }
  public internal(set) var drawn: [NotchPart: CGRect] = [:]

  public init(geometry: NotchGeometry) {
    self.geometry = geometry
  }
}

public enum NotchPart: Hashable {
  case leading
  case trailing
  case expanded
  case compactAvatar
  case expandedAvatar
  case compactDuration
  case expandedDuration
}
