import Foundation

public struct CallCaption: Codable, Equatable {
  public var who: String
  public var side: String
  public var text: String
  public var spokenTo: Int?

  public init(who: String, side: String, text: String, spokenTo: Int? = nil) {
    self.who = who
    self.side = side
    self.text = text
    self.spokenTo = spokenTo
  }

  public var fromMouse: Bool { side == "mouse" }
}

public struct CallControls: Codable, Equatable {
  public var mute: Bool
  public var retract: String
  public var ended: Bool

  public init(mute: Bool, retract: String, ended: Bool) {
    self.mute = mute
    self.retract = retract
    self.ended = ended
  }

  public var retractShown: Bool { retract != "none" }
  public var retractEnabled: Bool { retract == "on" }
}

public struct CallSummary: Codable, Equatable {
  public var phase: String
  public var label: String
  public var tone: String?
  public var startedAt: Double?
  public var muted: Bool
  public var speaking: Bool
  public var caption: CallCaption?
  public var controls: CallControls

  public init(phase: String, label: String, tone: String? = nil, startedAt: Double? = nil, muted: Bool = false,
              speaking: Bool = false, caption: CallCaption? = nil, controls: CallControls) {
    self.phase = phase
    self.label = label
    self.tone = tone
    self.startedAt = startedAt
    self.muted = muted
    self.speaking = speaking
    self.caption = caption
    self.controls = controls
  }

  public static let connecting = CallSummary(phase: "connect", label: "", controls: CallControls(mute: false, retract: "none", ended: false))

  public var failed: Bool { tone == "bad" }
  public var mouseSpeaking: Bool { speaking && caption?.fromMouse == true && caption?.text.isEmpty == false }
}
