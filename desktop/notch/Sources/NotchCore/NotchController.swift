import AppKit
import DynamicNotchKit

@MainActor
public final class NotchController {
  public static let tickInterval: TimeInterval = 0.05
  // 库在收起两侧外面各留 8、四周再加圆角 6，展开内容四周留 15；悬停区按我们画出来的那块往外让这么多。
  static let drawnMargin: CGFloat = 15

  public let model: NotchModel
  public private(set) var screen: NSScreen
  public private(set) var shown: NotchLayout?
  private let notch: DynamicNotch<NotchExpanded, NotchLeading, NotchTrailing>
  private let emit: (HelperOutput) -> Void
  private let quit: () -> Void
  private var hover = HoverTracker()
  private var rule = NotchLayoutRule()
  private var visible = false
  private var observers: [NSObjectProtocol] = []
  private var firstClick: FirstClick?

  public init?(emit: @escaping (HelperOutput) -> Void, quit: @escaping () -> Void) {
    guard let screen = NotchScreen.pick(), let geometry = NotchScreen.geometry(of: screen) else { return nil }
    let model = NotchModel(geometry: geometry)
    self.model = model
    self.screen = screen
    self.emit = emit
    self.quit = quit
    notch = DynamicNotch(hoverBehavior: [], style: .notch) { NotchExpanded(model: model) }
      compactLeading: { NotchLeading(model: model) } compactTrailing: { NotchTrailing(model: model) }
    notch.transitionConfiguration = DynamicNotchTransitionConfiguration(skipIntermediateHides: true)
    model.act = { emit(.button($0)) }
    model.reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
    firstClick = FirstClick { [weak self] in self?.window }
  }

  public var window: NSWindow? { notch.windowController?.window }

  public func start() {
    emit(.ready)
    Timer.scheduledTimer(withTimeInterval: Self.tickInterval, repeats: true) { [weak self] _ in
      MainActor.assumeIsolated { self?.tick() }
    }
    let center = NotificationCenter.default
    observers.append(center.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main) { [weak self] _ in
      // 库自己收到这个通知会拿 NSScreen.screens.first 重建窗口；等它重建完再挑回带刘海的那块。
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { MainActor.assumeIsolated { self?.screensChanged() } }
    })
    observers.append(NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification, object: nil, queue: .main) { [weak self] _ in
      MainActor.assumeIsolated { self?.model.reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }
    })
  }

  public func apply(_ input: HelperInput) {
    switch input {
    case .state(let summary): model.summary = summary
    case .avatar(let png): model.avatar = NSImage(data: png)
    case .show: visible = true
    case .hide: visible = false
    }
    tick()
  }

  public func tick(now: Date = Date(), mouse: NSPoint = NSEvent.mouseLocation) {
    let inside = shown != nil && hotRect().contains(mouse)
    let hovering = hover.update(inside: inside, now: now)
    window?.ignoresMouseEvents = !hovering
    let layout = rule.decide(summary: model.summary, hovering: hovering, now: now)
    if model.layout != layout { model.layout = layout }
    present(visible ? layout : nil)
  }

  public func hotRect() -> NSRect {
    guard let window, let shown else { return .zero }
    let parts: [NotchPart] = shown.expanded ? [.expanded] : [.leading, .trailing]
    let drawn = parts.compactMap { model.drawn[$0] }.reduce(CGRect.null) { $0.union($1) }
    guard !drawn.isNull else { return .zero }
    let onScreen = NSRect(x: window.frame.minX + drawn.minX, y: window.frame.maxY - drawn.maxY, width: drawn.width, height: drawn.height)
      .insetBy(dx: -Self.drawnMargin, dy: -Self.drawnMargin)
    return NSRect(x: onScreen.minX, y: onScreen.minY, width: onScreen.width, height: screen.frame.maxY - onScreen.minY)
  }

  private func present(_ target: NotchLayout?) {
    guard target?.expanded != shown?.expanded || (target == nil) != (shown == nil) else {
      shown = target
      return
    }
    shown = target
    let screen = self.screen
    Task { @MainActor in
      switch target?.expanded {
      case .some(true): await notch.expand(on: screen)
      case .some(false): await notch.compact(on: screen)
      case .none: await notch.hide()
      }
    }
  }

  private func screensChanged() {
    guard let screen = NotchScreen.pick(), let geometry = NotchScreen.geometry(of: screen) else {
      emit(.noNotch)
      quit()
      return
    }
    self.screen = screen
    if model.geometry != geometry { model.geometry = geometry }
    let target = shown
    shown = nil
    Task { @MainActor in
      await notch.hide()
      present(target)
    }
  }
}
