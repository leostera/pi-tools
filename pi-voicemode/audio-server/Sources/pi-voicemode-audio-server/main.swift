import AVFoundation
import FluidAudio
import Foundation

// MARK: - Process protocol

/// Send a JSON-RPC 2.0 notification to the parent Pi extension.
///
/// This audio server is intentionally a small, long-running child process. The
/// TypeScript Pi extension owns the user-facing Pi integration (`sendUserMessage`,
/// status bar updates, slash commands), while this Swift process owns the macOS
/// audio + local ASR work. stdout is the simplest durable boundary between them.
///
/// We use JSON-RPC-shaped notifications instead of ad-hoc log lines so stdout can
/// carry structured events:
///
///   {"jsonrpc":"2.0","method":"voice.transcript","params":{"text":"..."}}
///
/// There are no request ids because the server is not answering individual RPC
/// calls yet; it is publishing events. Keeping the envelope JSON-RPC-compatible
/// leaves room for future bidirectional control (pause, resume, set threshold,
/// switch model, etc.) over stdin.
private func rpcNotify(_ method: String, _ params: [String: String] = [:]) {
  let object: [String: Any] = ["jsonrpc": "2.0", "method": method, "params": params]
  if let data = try? JSONSerialization.data(withJSONObject: object),
     let line = String(data: data, encoding: .utf8) {
    print(line)
    // stdout is consumed line-by-line by the Node extension. Flush immediately
    // so UI status changes and transcripts are not delayed by stdio buffering.
    fflush(stdout)
  }
}

// MARK: - Parakeet model selection

/// The Parakeet model variants we expose for voice mode.
///
/// Hex supports these same public identifiers. We keep the env var-facing names
/// stable (`PI_VOICEMODE_PARAKEET_MODEL=...`) and translate them to FluidAudio's
/// `AsrModelVersion` values here.
private enum ParakeetVariant: String {
  case englishV2 = "parakeet-tdt-0.6b-v2-coreml"
  case multilingualV3 = "parakeet-tdt-0.6b-v3-coreml"

  var asrVersion: AsrModelVersion {
    switch self {
    case .englishV2: return .v2
    case .multilingualV3: return .v3
    }
  }
}

// MARK: - Parakeet wrapper

/// Actor-isolated wrapper around FluidAudio's Parakeet objects.
///
/// `AsrManager` and the Core ML models are expensive, stateful resources. The
/// actor keeps them behind one serialization point so recording/transcription
/// tasks cannot race with model loading or each other.
private actor ParakeetClient {
  /// Loaded FluidAudio ASR manager. Nil until `load(variant:)` completes.
  private var asr: AsrManager?

  /// Download (if needed) and load Parakeet into memory.
  ///
  /// Important behavior:
  /// - We compute FluidAudio's default cache directory explicitly and pass it to
  ///   `downloadAndLoad(to:)`. That makes it obvious that model files are reused
  ///   across `/voicemode-start` calls instead of being downloaded repeatedly.
  /// - FluidAudio stores the model under:
  ///     ~/Library/Application Support/FluidAudio/Models/<repo-folder>/
  /// - `AsrModels.modelsExist(...)` is used only for UI messaging; FluidAudio
  ///   also performs its own existence check internally before downloading.
  /// - While downloading, a lightweight polling task reports approximate cache
  ///   growth to Pi so first-run users can see that something is happening.
  func load(variant: ParakeetVariant) async throws {
    let cacheDir = AsrModels.defaultCacheDirectory(for: variant.asrVersion)
    let modelExists = AsrModels.modelsExist(at: cacheDir, version: variant.asrVersion)
    if modelExists {
      rpcNotify("voice.loading", ["message": "Found cached Parakeet model at \(cacheDir.path). Loading into memory..."])
    } else {
      rpcNotify("voice.loading", ["message": "Downloading Parakeet model \(variant.rawValue) to \(cacheDir.path). This only happens the first time."])
    }

    // FluidAudio's downloader may not expose a high-level progress callback for
    // every underlying asset in the way we want to display in Pi. Polling the
    // target cache directory gives an approximate but useful "bytes are moving"
    // signal during the first run. Once the model is cached, we skip this task.
    let progressTask = Task {
      var lastMessage = ""
      while !Task.isCancelled {
        let message = Self.modelProgressMessage(variant: variant, cacheDir: cacheDir)
        if message != lastMessage {
          lastMessage = message
          rpcNotify("voice.loading", ["message": message])
        }
        try? await Task.sleep(nanoseconds: 1_000_000_000)
      }
    }
    if modelExists { progressTask.cancel() }
    defer { progressTask.cancel() }

    let models = try await AsrModels.downloadAndLoad(to: cacheDir, version: variant.asrVersion)
    rpcNotify("voice.loading", ["message": "Loading Parakeet into memory..."])

    // Current FluidAudio API loads models by constructing AsrManager with the
    // `models:` argument. Older examples used an `initialize(models:)` method;
    // that no longer exists in the checked-out version.
    asr = AsrManager(config: .init(), models: models)
    rpcNotify("voice.ready")
  }

  /// Build an approximate human-readable download progress message.
  ///
  /// We do not treat this as exact progress. Model repos contain multiple files
  /// and Core ML may compile/copy files during loading. The goal is simply to
  /// distinguish "nothing is happening" from "the model cache is growing".
  private nonisolated static func modelProgressMessage(variant: ParakeetVariant, cacheDir: URL) -> String {
    let size = directorySize(cacheDir) ?? 0
    guard size > 0 else { return "Downloading Parakeet model \(variant.rawValue)..." }
    let target: Double = 650 * 1024 * 1024
    let percent = max(1, min(99, Int((Double(size) / target) * 100)))
    let mb = Int(Double(size) / 1024 / 1024)
    return "Downloading Parakeet model \(variant.rawValue): ~\(percent)% (\(mb) MB)"
  }

  /// Recursively sum regular file sizes below a directory.
  ///
  /// This is used only for approximate progress. It intentionally returns nil
  /// when the directory does not exist yet, which maps to the "Downloading..."
  /// message above.
  private nonisolated static func directorySize(_ dir: URL) -> UInt64? {
    guard let en = FileManager.default.enumerator(at: dir, includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey], options: .skipsHiddenFiles) else { return nil }
    var total: UInt64 = 0
    for case let url as URL in en {
      if let vals = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]), vals.isRegularFile == true {
        total &+= UInt64(vals.fileSize ?? 0)
      }
    }
    return total
  }

  /// Transcribe one completed utterance file.
  ///
  /// We create a fresh `TdtDecoderState` per utterance because each captured WAV
  /// is an independent command/note. Reusing decoder state across utterances
  /// could leak language context from one voice command into the next and cause
  /// surprising text. FluidAudio requires the decoder state argument explicitly.
  func transcribe(_ url: URL) async throws -> String {
    guard let asr else {
      throw NSError(domain: "pi-voicemode", code: 1, userInfo: [NSLocalizedDescriptionKey: "Parakeet is not loaded"])
    }
    var decoderState = try TdtDecoderState(decoderLayers: await asr.decoderLayerCount)
    let result = try await asr.transcribe(url, decoderState: &decoderState)
    return result.text.trimmingCharacters(in: CharacterSet.whitespacesAndNewlines)
  }
}

// MARK: - Audio server

/// Long-running macOS audio server for `/voicemode-start`.
///
/// Responsibilities:
/// 1. Start Parakeet model download/load immediately.
/// 2. Ask macOS for microphone permission in parallel.
/// 3. Once both model and microphone are ready, continuously record utterances.
/// 4. Detect the end of each utterance using simple audio metering/silence.
/// 5. Transcribe each utterance with Parakeet and notify the Pi extension.
///
/// This is not a full GUI app. It is a foreground child process launched by the
/// TypeScript extension. Keeping it separate from Node lets us use native Apple
/// audio APIs and FluidAudio/Core ML directly while the Pi extension remains a
/// small command/status/message bridge.
@main
final class VoiceModeAudioServer: NSObject, AVAudioRecorderDelegate {
  private let parakeet = ParakeetClient()

  // Current AVAudioRecorder, if we are actively listening. We record to a temp
  // WAV file because FluidAudio's Parakeet file transcription path is simple and
  // mirrors Hex's record-then-transcribe architecture.
  private var recorder: AVAudioRecorder?
  private var meterTimer: Timer?
  private var currentURL: URL?

  // Utterance detection state. We do not stream partial ASR; instead we record
  // until the input has been quiet for `silenceSeconds`, then transcribe one
  // complete phrase. This avoids duplicate live-recognition callbacks and gives
  // Pi one normal user message per spoken command.
  private var hasSpeech = false
  private var lastSpeechAt = Date()
  private var isProcessing = false

  // Readiness gates. Model loading and microphone permission run concurrently,
  // but recording should start only when both are ready.
  private var modelReady = false
  private var microphoneReady = false

  // Tunables exposed via env vars so we can adjust behavior without recompiling:
  // - PI_VOICEMODE_SILENCE_SECONDS: quiet time that ends an utterance
  // - PI_VOICEMODE_MIN_SPEECH_SECONDS: discard very short noises/clicks
  // - PI_VOICEMODE_SPEECH_THRESHOLD_DB: AVAudioRecorder average-power threshold
  private let silenceSeconds = Double(ProcessInfo.processInfo.environment["PI_VOICEMODE_SILENCE_SECONDS"] ?? "1.0") ?? 1.0
  private let minSpeechSeconds = Double(ProcessInfo.processInfo.environment["PI_VOICEMODE_MIN_SPEECH_SECONDS"] ?? "0.35") ?? 0.35
  private let speechThresholdDb = Float(ProcessInfo.processInfo.environment["PI_VOICEMODE_SPEECH_THRESHOLD_DB"] ?? "-42") ?? -42
  private var speechStartedAt: Date?

  static func main() {
    let server = VoiceModeAudioServer()
    server.run()
  }

  /// Bootstrap the two slow startup paths in parallel.
  ///
  /// Model preparation can take a long time the first run because it may download
  /// hundreds of MB of Core ML assets. Microphone permission can also block on a
  /// macOS prompt. Starting both immediately makes `/voicemode-start` feel much
  /// better than waiting for permission before even beginning the model download.
  private func run() {
    Task {
      do {
        let modelName = ProcessInfo.processInfo.environment["PI_VOICEMODE_PARAKEET_MODEL"] ?? ParakeetVariant.multilingualV3.rawValue
        let variant = ParakeetVariant(rawValue: modelName) ?? .multilingualV3
        try await self.parakeet.load(variant: variant)
        await MainActor.run {
          self.modelReady = true
          self.startRecordingIfReady()
        }
      } catch {
        rpcNotify("voice.error", ["message": "Failed to load Parakeet: \(error.localizedDescription)"])
        exit(4)
      }
    }

    AVCaptureDevice.requestAccess(for: .audio) { ok in
      guard ok else {
        rpcNotify("voice.error", ["message": "Microphone permission was denied."])
        exit(3)
      }
      DispatchQueue.main.async {
        self.microphoneReady = true
        self.startRecordingIfReady()
      }
    }

    // Keep this command-line process alive. AVFoundation callbacks, timers, and
    // the microphone permission callback all need the main run loop.
    RunLoop.main.run()
  }

  /// Start the recorder once both startup gates have completed.
  private func startRecordingIfReady() {
    guard modelReady && microphoneReady && recorder == nil && !isProcessing else { return }
    startRecording()
  }

  /// Begin recording the next utterance to a temporary 16 kHz mono WAV file.
  ///
  /// Parakeet expects speech audio; Hex also records clips and then transcribes
  /// files. The format below is intentionally plain linear PCM to avoid codec
  /// surprises and to keep FluidAudio's resampling/conversion path predictable.
  private func startRecording() {
    guard !isProcessing else { return }
    hasSpeech = false
    speechStartedAt = nil
    lastSpeechAt = Date()
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("pi-voicemode-\(UUID().uuidString).wav")
    currentURL = url

    let settings: [String: Any] = [
      AVFormatIDKey: kAudioFormatLinearPCM,
      AVSampleRateKey: 16_000,
      AVNumberOfChannelsKey: 1,
      AVLinearPCMBitDepthKey: 16,
      AVLinearPCMIsFloatKey: false,
      AVLinearPCMIsBigEndianKey: false
    ]

    do {
      let recorder = try AVAudioRecorder(url: url, settings: settings)
      recorder.delegate = self
      recorder.isMeteringEnabled = true
      recorder.record()
      self.recorder = recorder

      // Poll metering every 100ms. This is deliberately simple: it is good
      // enough to segment voice notes into utterances, and avoids adding a VAD
      // dependency before we know we need one.
      meterTimer?.invalidate()
      meterTimer = Timer.scheduledTimer(withTimeInterval: 0.10, repeats: true) { [weak self] _ in self?.tick() }
    } catch {
      rpcNotify("voice.error", ["message": "Could not start recorder: \(error.localizedDescription)"])
      // If the audio device is temporarily unavailable, retry instead of making
      // the user restart voice mode.
      DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) { self.startRecording() }
    }
  }

  /// Meter callback used as a small utterance segmenter.
  ///
  /// `AVAudioRecorder.averagePower` is in dBFS. Values closer to 0 are louder;
  /// silence tends toward -60/-80 depending on the device. When the level rises
  /// above `speechThresholdDb` we consider speech active. Once it has been quiet
  /// for `silenceSeconds`, we stop and transcribe the file.
  private func tick() {
    guard let recorder else { return }
    recorder.updateMeters()
    let power = recorder.averagePower(forChannel: 0)
    let now = Date()
    if power >= speechThresholdDb {
      if !hasSpeech { speechStartedAt = now }
      hasSpeech = true
      lastSpeechAt = now
    }
    guard hasSpeech, now.timeIntervalSince(lastSpeechAt) >= silenceSeconds else { return }
    let speechDuration = now.timeIntervalSince(speechStartedAt ?? now)
    stopAndTranscribe(shouldTranscribe: speechDuration >= minSpeechSeconds)
  }

  /// Finish the current recording, optionally transcribe it, then resume.
  ///
  /// We always restart recording after processing so `/voicemode-start` is truly
  /// continuous. Very short sounds are discarded before transcription to avoid
  /// sending accidental clicks/breaths as Pi messages and to avoid Parakeet edge
  /// cases on tiny clips.
  private func stopAndTranscribe(shouldTranscribe: Bool) {
    guard !isProcessing else { return }
    isProcessing = true
    meterTimer?.invalidate()
    meterTimer = nil
    recorder?.stop()
    recorder = nil
    guard let url = currentURL else {
      isProcessing = false
      startRecording()
      return
    }
    currentURL = nil

    Task {
      // Temporary audio files are only an implementation detail. Remove them
      // once transcription finishes (or fails) so long voice sessions do not
      // fill /tmp.
      defer { try? FileManager.default.removeItem(at: url) }
      if shouldTranscribe {
        do {
          let text = try await parakeet.transcribe(url)
          if !text.isEmpty { rpcNotify("voice.transcript", ["text": text]) }
        } catch {
          rpcNotify("voice.error", ["message": "Transcription failed: \(error.localizedDescription)"])
        }
      }
      await MainActor.run {
        self.isProcessing = false
        self.startRecording()
      }
    }
  }
}
