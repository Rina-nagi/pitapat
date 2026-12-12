import SwiftUI

struct CaptionText: View {
  let caption: CallCaption
  let width: CGFloat

  var body: some View {
    let cut = CaptionCut.lastLines(of: caption, width: width, font: NotchStyle.captionFont)
    return (Text("\(cut.who) ").foregroundColor(.white.opacity(0.6))
      + Text((cut.trimmed ? CaptionCut.ellipsis : "") + cut.spoken).foregroundColor(.white)
      + Text(cut.unsaid).foregroundColor(NotchStyle.unsaid))
      .font(Font(NotchStyle.captionFont))
      .lineLimit(2)
      .frame(width: width, alignment: .leading)
      .fixedSize(horizontal: false, vertical: true)
  }
}
