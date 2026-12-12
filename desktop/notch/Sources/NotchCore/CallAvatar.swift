import SwiftUI

struct CallAvatar: View {
  @ObservedObject var model: NotchModel
  let part: NotchPart

  var body: some View {
    ZStack {
      if model.summary.speaking { WaveRing(still: model.reduceMotion) }
      face.frame(width: NotchStyle.avatar, height: NotchStyle.avatar).clipShape(Circle())
    }
    .frame(width: NotchStyle.ring, height: NotchStyle.ring)
    .drawn(part, in: model)
  }

  @ViewBuilder private var face: some View {
    if let image = model.avatar {
      Image(nsImage: image).resizable().scaledToFill()
    } else {
      Image(systemName: "person.crop.circle.fill").resizable().foregroundStyle(.white.opacity(0.8))
    }
  }
}
