// swift-tools-version: 6.0
import PackageDescription

let package = Package(
  name: "pi-voicemode-audio-server",
  platforms: [.macOS(.v14)],
  dependencies: [
    .package(url: "https://github.com/FluidInference/FluidAudio.git", branch: "main")
  ],
  targets: [
    .executableTarget(
      name: "pi-voicemode-audio-server",
      dependencies: [.product(name: "FluidAudio", package: "FluidAudio")]
    )
  ]
)
