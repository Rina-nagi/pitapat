// swift-tools-version:5.9
import PackageDescription

let package = Package(
  name: "MousecrewNotch",
  platforms: [.macOS(.v13)],
  products: [.executable(name: "MousecrewNotch", targets: ["MousecrewNotch"])],
  dependencies: [.package(url: "https://github.com/MrKai77/DynamicNotchKit", exact: "1.1.0")],
  targets: [
    .target(name: "NotchCore", dependencies: ["DynamicNotchKit"]),
    .executableTarget(name: "MousecrewNotch", dependencies: ["NotchCore"]),
    .testTarget(name: "NotchCoreTests", dependencies: ["NotchCore"]),
  ]
)
