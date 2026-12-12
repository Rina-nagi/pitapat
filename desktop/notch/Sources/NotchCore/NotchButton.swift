import SwiftUI

struct NotchButton: NSViewRepresentable {
  let symbol: String
  let label: String
  var enabled = true
  var fill = NSColor(white: 1, alpha: 0.14)
  var tint = NSColor.white
  let press: () -> Void

  func makeNSView(context: Context) -> NotchButtonView { NotchButtonView(frame: .zero) }

  func updateNSView(_ view: NotchButtonView, context: Context) {
    view.symbol = symbol
    view.label = label
    view.enabled = enabled
    view.fill = fill
    view.tint = tint
    view.onPress = press
  }
}
