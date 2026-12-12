import AppKit

// NSHostingView 自己接命中测试、不认第一下点击，面板不是 key 时按钮收不到；
// 落在我们按钮上的按下抬起直接交给按钮，也不让面板抢走键盘。
@MainActor
final class FirstClick {
  private var monitor: Any?
  private weak var pressed: NotchButtonView?

  init(window: @escaping () -> NSWindow?) {
    monitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .leftMouseUp]) { [weak self] event in
      let handled = MainActor.assumeIsolated {
        guard let self, let panel = window(), event.window === panel else { return false }
        return self.route(event, in: panel)
      }
      return handled ? nil : event
    }
  }

  deinit {
    if let monitor { NSEvent.removeMonitor(monitor) }
  }

  private func route(_ event: NSEvent, in panel: NSWindow) -> Bool {
    if event.type == .leftMouseUp {
      guard let button = pressed else { return false }
      pressed = nil
      button.mouseUp(with: event)
      return true
    }
    guard let button = Self.button(at: event.locationInWindow, in: panel.contentView) else { return false }
    pressed = button
    button.mouseDown(with: event)
    return true
  }

  static func button(at point: NSPoint, in view: NSView?) -> NotchButtonView? {
    guard let view, !view.isHidden else { return nil }
    if let button = view as? NotchButtonView {
      return button.bounds.contains(button.convert(point, from: nil)) ? button : nil
    }
    return view.subviews.reversed().lazy.compactMap { button(at: point, in: $0) }.first
  }
}
