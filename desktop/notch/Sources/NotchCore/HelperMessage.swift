import Foundation

public enum HelperInput: Equatable {
  case state(CallSummary)
  case avatar(Data)
  case show
  case hide

  private struct Envelope: Decodable { let type: String; let png: String? }

  public static func parse(_ line: String) -> HelperInput? {
    guard let data = line.data(using: .utf8), let envelope = try? JSONDecoder().decode(Envelope.self, from: data) else { return nil }
    switch envelope.type {
    case "state": return (try? JSONDecoder().decode(CallSummary.self, from: data)).map(HelperInput.state)
    case "avatar": return envelope.png.flatMap { Data(base64Encoded: $0) }.map(HelperInput.avatar)
    case "show": return .show
    case "hide": return .hide
    default: return nil
    }
  }
}

public enum HelperOutput: Equatable {
  case ready
  case noNotch
  case button(NotchAction)

  public var line: String {
    switch self {
    case .ready: return #"{"event":"ready"}"#
    case .noNotch: return #"{"event":"no-notch"}"#
    case .button(let action): return #"{"event":"button","id":"\#(action.rawValue)"}"#
    }
  }
}
