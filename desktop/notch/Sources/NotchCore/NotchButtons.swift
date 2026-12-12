import SwiftUI

struct NotchButtons: View {
  @ObservedObject var model: NotchModel

  var body: some View {
    let controls = model.summary.controls
    let muted = model.summary.muted
    HStack(spacing: 10) {
      button("arrow.up.forward.square", "打开通话窗口", .open)
      button(muted ? "mic.slash" : "mic", muted ? "取消静音" : "静音", .mute, enabled: controls.mute,
             fill: muted ? .white : nil, tint: muted ? .black : nil)
      if controls.retractShown { button("arrow.uturn.backward", "撤回最后一轮", .retract, enabled: controls.retractEnabled) }
      Spacer(minLength: 0)
      button("phone.down.fill", controls.ended ? "关闭" : "挂断", .hangup, fill: NSColor(NotchStyle.hangup))
    }
  }

  private func button(_ symbol: String, _ label: String, _ action: NotchAction, enabled: Bool = true, fill: NSColor? = nil, tint: NSColor? = nil) -> some View {
    NotchButton(symbol: symbol, label: label, enabled: enabled, fill: fill ?? NSColor(white: 1, alpha: 0.14), tint: tint ?? .white) { [model] in model.act(action) }
      .frame(width: NotchStyle.button, height: NotchStyle.button)
  }
}
