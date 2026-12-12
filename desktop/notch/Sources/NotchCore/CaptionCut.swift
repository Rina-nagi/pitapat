import AppKit

public struct CaptionCut: Equatable {
  public static let ellipsis = "…"

  public let who: String
  public let spoken: String
  public let unsaid: String
  public let trimmed: Bool

  public init(who: String, spoken: String, unsaid: String, trimmed: Bool) {
    self.who = who
    self.spoken = spoken
    self.unsaid = unsaid
    self.trimmed = trimmed
  }

  // SwiftUI 的 truncationMode(.head) 遇上两行会出「首行 + 尾巴」，所以按宽度自己裁出最后几行。
  public static func lastLines(of caption: CallCaption, width: CGFloat, font: NSFont, lines: Int = 2) -> CaptionCut {
    let text = caption.text as NSString
    let spokenTo = min(max(caption.spokenTo ?? text.length, 0), text.length)
    let fits = { (start: Int) in lineCount(rendered(caption.who, text.substring(from: start), trimmed: start > 0), width: width, font: font) <= lines }
    var low = 0, high = text.length
    while low < high {
      let middle = (low + high) / 2
      if fits(middle) { high = middle } else { low = middle + 1 }
    }
    let start = low < text.length ? text.rangeOfComposedCharacterSequence(at: low).location : low
    let cut = max(spokenTo, start)
    return CaptionCut(
      who: caption.who,
      spoken: text.substring(with: NSRange(location: start, length: cut - start)),
      unsaid: text.substring(from: cut),
      trimmed: start > 0
    )
  }

  private static func rendered(_ who: String, _ rest: String, trimmed: Bool) -> String {
    "\(who) \(trimmed ? ellipsis : "")\(rest)"
  }

  static func lineCount(_ string: String, width: CGFloat, font: NSFont) -> Int {
    let storage = NSTextStorage(string: string, attributes: [.font: font])
    let container = NSTextContainer(size: NSSize(width: width, height: .greatestFiniteMagnitude))
    container.lineFragmentPadding = 0
    let manager = NSLayoutManager()
    manager.addTextContainer(container)
    storage.addLayoutManager(manager)
    manager.ensureLayout(for: container)
    var count = 0, glyph = 0
    while glyph < manager.numberOfGlyphs {
      var range = NSRange()
      manager.lineFragmentRect(forGlyphAt: glyph, effectiveRange: &range)
      count += 1
      glyph = NSMaxRange(range)
    }
    return count
  }
}
