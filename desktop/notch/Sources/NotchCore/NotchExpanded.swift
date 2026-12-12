import SwiftUI

public struct NotchExpanded: View {
  @ObservedObject var model: NotchModel

  public init(model: NotchModel) { self.model = model }

  private var width: CGFloat { model.geometry.width + NotchStyle.sideWidth * 2 }

  public var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      band
      if let line = line { line }
      if model.layout == .full { NotchButtons(model: model) }
    }
    .frame(width: width, alignment: .leading)
    .drawn(.expanded, in: model)
  }

  // 库在展开内容顶上留一条刘海高的空带；头像、时长那一行挪进这条带，和收起时左右两边对齐。
  private var band: some View {
    HStack(spacing: 0) {
      HStack(spacing: 6) {
        Text(model.summary.label).font(.system(size: 11, weight: .medium)).foregroundStyle(NotchStyle.tone(model.summary.tone)).lineLimit(1)
        LeadingContent(model: model, avatar: .expandedAvatar)
      }
      .frame(width: NotchStyle.sideWidth, alignment: .trailing)
      Color.clear.frame(width: model.geometry.width)
      TrailingContent(model: model, duration: .expandedDuration).frame(width: NotchStyle.sideWidth, alignment: .leading)
    }
    .padding(.top, 4)
    .padding(.bottom, 8)
    .frame(height: model.geometry.height)
    .padding(.top, -model.geometry.height)
  }

  private var line: AnyView? {
    let summary = model.summary
    if summary.tone != nil {
      return AnyView(Text(summary.label).font(Font(NotchStyle.captionFont)).foregroundStyle(NotchStyle.tone(summary.tone)).frame(width: width, alignment: .leading))
    }
    guard let caption = summary.caption, !caption.text.isEmpty else { return nil }
    return AnyView(CaptionText(caption: caption, width: width))
  }
}
