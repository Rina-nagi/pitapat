import AppKit
import NotchCore

func send(_ output: HelperOutput) {
  FileHandle.standardOutput.write(Data((output.line + "\n").utf8))
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)

let controller = MainActor.assumeIsolated { NotchController(emit: send, quit: { exit(0) }) }
guard let controller else {
  send(.noNotch)
  exit(0)
}
MainActor.assumeIsolated { controller.start() }

Thread.detachNewThread {
  while let line = readLine() {
    guard let input = HelperInput.parse(line) else { continue }
    DispatchQueue.main.async { MainActor.assumeIsolated { controller.apply(input) } }
  }
  exit(0)
}

app.run()
