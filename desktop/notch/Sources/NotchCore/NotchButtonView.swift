import AppKit

public final class NotchButtonView: NSView {
  public var onPress: () -> Void = {}
  public var enabled = true { didSet { refresh() } }
  public var symbol = "" { didSet { icon.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil) } }
  public var label = "" { didSet { toolTip = label; setAccessibilityLabel(label) } }
  public var fill = NSColor(white: 1, alpha: 0.14) { didSet { refresh() } }
  public var tint = NSColor.white { didSet { refresh() } }
  private let icon = NSImageView()
  private var pressed = false { didSet { refresh() } }

  public override init(frame: NSRect) {
    super.init(frame: frame)
    wantsLayer = true
    icon.symbolConfiguration = .init(pointSize: 14, weight: .regular)
    icon.translatesAutoresizingMaskIntoConstraints = false
    addSubview(icon)
    NSLayoutConstraint.activate([icon.centerXAnchor.constraint(equalTo: centerXAnchor), icon.centerYAnchor.constraint(equalTo: centerYAnchor)])
    setAccessibilityElement(true)
    setAccessibilityRole(.button)
    refresh()
  }

  required init?(coder: NSCoder) { nil }

  public override func layout() {
    super.layout()
    layer?.cornerRadius = bounds.height / 2
  }

  public override func mouseDown(with event: NSEvent) {
    if enabled { pressed = true }
  }

  public override func mouseUp(with event: NSEvent) {
    guard pressed else { return }
    pressed = false
    if bounds.contains(convert(event.locationInWindow, from: nil)) { onPress() }
  }

  public override func accessibilityPerformPress() -> Bool {
    guard enabled else { return false }
    onPress()
    return true
  }

  private func refresh() {
    layer?.backgroundColor = (pressed ? fill.blended(withFraction: 0.25, of: .black) : fill)?.cgColor
    icon.contentTintColor = tint
    alphaValue = enabled ? 1 : 0.35
    setAccessibilityEnabled(enabled)
  }
}
