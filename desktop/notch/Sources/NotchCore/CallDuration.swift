import SwiftUI

struct CallDuration: View {
  @ObservedObject var model: NotchModel
  let part: NotchPart

  static func text(startedAt: Double?, now: Date) -> String {
    guard let startedAt else { return "" }
    let seconds = max(0, Int((now.timeIntervalSince1970 * 1000 - startedAt) / 1000))
    let hours = seconds / 3600, minutes = seconds / 60 % 60
    return hours > 0 ? String(format: "%d:%02d:%02d", hours, minutes, seconds % 60) : String(format: "%02d:%02d", minutes, seconds % 60)
  }

  var body: some View {
    Group {
      if model.summary.failed {
        Text("出错").foregroundStyle(NotchStyle.tone("bad"))
      } else {
        TimelineView(.periodic(from: .now, by: 1)) { context in
          Text(Self.text(startedAt: model.summary.startedAt, now: context.date)).foregroundStyle(.white)
        }
      }
    }
    .font(.system(size: 12, weight: .semibold).monospacedDigit())
    .drawn(part, in: model)
  }
}
