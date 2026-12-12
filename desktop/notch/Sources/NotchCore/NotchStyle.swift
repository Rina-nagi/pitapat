import SwiftUI

enum NotchStyle {
  static let avatar: CGFloat = 20
  static let ring: CGFloat = 26
  static let sideGap: CGFloat = 8
  static let sideWidth: CGFloat = 120
  static let button: CGFloat = 32
  static let captionFont = NSFont.systemFont(ofSize: 13, weight: .semibold)
  static let unsaid = Color.white.opacity(0.5)
  static let hangup = Color(red: 0.85, green: 0.29, blue: 0.23)
  static let ringColors = [Color(red: 0.80, green: 0.72, blue: 0.98), Color.white, Color(red: 0.62, green: 0.55, blue: 0.92)]

  static func tone(_ tone: String?) -> Color {
    switch tone {
    case "bad": return Color(red: 1, green: 0.42, blue: 0.38)
    case "warn": return Color(red: 1, green: 0.78, blue: 0.35)
    default: return Color.white.opacity(0.85)
    }
  }

  static func symbol(for phase: String) -> String? {
    switch phase {
    case "listen": return "waveform"
    case "think": return "ellipsis"
    case "muted": return "mic.slash"
    case "retry": return "arrow.clockwise"
    case "wait": return "arrow.down.circle"
    case "failed", "dropped": return "exclamationmark.circle"
    case "speak": return nil
    default: return "phone"
    }
  }
}
