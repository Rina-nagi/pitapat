import SwiftUI

struct WaveShape: Shape {
  var phase: Double
  var depth: CGFloat

  func path(in rect: CGRect) -> Path {
    let center = CGPoint(x: rect.midX, y: rect.midY)
    let radius = min(rect.width, rect.height) / 2 - depth
    var path = Path()
    for step in 0...96 {
      let angle = Double(step) / 96 * 2 * .pi
      let r = radius + depth * CGFloat(sin(angle * 7 + phase))
      let point = CGPoint(x: center.x + r * CGFloat(cos(angle)), y: center.y + r * CGFloat(sin(angle)))
      if step == 0 { path.move(to: point) } else { path.addLine(to: point) }
    }
    path.closeSubpath()
    return path
  }
}

struct WaveRing: View {
  let still: Bool

  var body: some View {
    if still {
      ring(at: 0)
    } else {
      TimelineView(.animation) { context in ring(at: context.date.timeIntervalSinceReferenceDate) }
    }
  }

  private func ring(at time: Double) -> some View {
    let breath = still ? 1 : 0.75 + 0.25 * sin(time * 2.2)
    return WaveShape(phase: time * 3, depth: 1.4 * breath)
      .stroke(AngularGradient(colors: NotchStyle.ringColors + [NotchStyle.ringColors[0]], center: .center), lineWidth: 1.6)
      .rotationEffect(.radians(still ? 0 : time * 0.8))
      .frame(width: NotchStyle.ring, height: NotchStyle.ring)
  }
}
