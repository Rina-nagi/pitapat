import SwiftUI

struct LeadingContent: View {
  @ObservedObject var model: NotchModel
  let avatar: NotchPart

  var body: some View {
    HStack(spacing: 4) {
      CallAvatar(model: model, part: avatar)
      if !model.summary.speaking, let symbol = NotchStyle.symbol(for: model.summary.phase) {
        Image(systemName: symbol).font(.system(size: 11, weight: .regular)).foregroundStyle(NotchStyle.tone(model.summary.tone).opacity(0.8))
      }
    }
    .padding(.trailing, NotchStyle.sideGap)
  }
}

struct TrailingContent: View {
  @ObservedObject var model: NotchModel
  let duration: NotchPart

  var body: some View {
    CallDuration(model: model, part: duration).padding(.leading, NotchStyle.sideGap)
  }
}

public struct NotchLeading: View {
  let model: NotchModel

  public init(model: NotchModel) { self.model = model }

  public var body: some View { LeadingContent(model: model, avatar: .compactAvatar).drawn(.leading, in: model) }
}

public struct NotchTrailing: View {
  let model: NotchModel

  public init(model: NotchModel) { self.model = model }

  public var body: some View { TrailingContent(model: model, duration: .compactDuration).drawn(.trailing, in: model) }
}
