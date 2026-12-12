import SwiftUI

struct DrawnFrame: ViewModifier {
  let model: NotchModel
  let part: NotchPart

  func body(content: Content) -> some View {
    content.background(GeometryReader { proxy in
      Color.clear
        .onAppear { model.drawn[part] = proxy.frame(in: .global) }
        .onChange(of: proxy.frame(in: .global)) { model.drawn[part] = $0 }
        .onDisappear { model.drawn[part] = nil }
    })
  }
}

extension View {
  func drawn(_ part: NotchPart, in model: NotchModel) -> some View { modifier(DrawnFrame(model: model, part: part)) }
}
