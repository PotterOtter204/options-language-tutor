import AVFoundation
import Foundation
import QuartzCore
#if os(macOS)
import CoreAudio
#endif

/// The app's one audio session (iOS; a no-op on the Mac, which has none).
///
/// Category `.playAndRecord` so the voice and the microphone can share it, with
/// `.allowBluetoothA2DP` so the voice plays through AirPods and other Bluetooth headphones in full
/// quality, and `.defaultToSpeaker` so with nothing plugged in it comes from the loudspeaker rather
/// than the earpiece. HFP (`.allowBluetooth`) is deliberately left out: when a headset offers both,
/// iOS routes to HFP, which turns the AirPods into a narrow-band phone-call headset for playback
/// too. With A2DP the microphone falls back to the phone's own, which is plenty for 16 kHz speech
/// recognition. (`.voiceChat` mode is avoided for the same reason: it switches HFP on implicitly.)
enum AudioSession {
    /// Called at launch, so the first line the voice says already follows the user's headphones.
    /// Only sets the category; playback activates the session itself when it starts, so opening
    /// the app does not cut off the user's music before Habla has anything to say.
    static func configure() {
        #if os(iOS)
        // Until the microphone is allowed, a record-capable session could raise the permission
        // prompt as soon as the voice speaks; `.playback` routes to AirPods (A2DP) on its own.
        // `Recorder` switches to `.playAndRecord` once it has asked for the microphone.
        let canRecord = AVAudioApplication.shared.recordPermission == .granted
        do {
            try setCategory(canRecord ? .playAndRecord : .playback)
        } catch {
            print("Habla: could not configure the audio session: \(error)")
        }
        #endif
    }

    #if os(iOS)
    static let options: AVAudioSession.CategoryOptions = [.defaultToSpeaker, .allowBluetoothA2DP]

    /// Record-and-play session, active. Used before the microphone starts.
    static func activate() throws {
        try setCategory(.playAndRecord)
        try AVAudioSession.sharedInstance().setActive(true)
    }

    private static func setCategory(_ category: AVAudioSession.Category) throws {
        let session = AVAudioSession.sharedInstance()
        // `.defaultToSpeaker` is only valid with `.playAndRecord`; `.playback` uses A2DP anyway
        let wanted: AVAudioSession.CategoryOptions = category == .playAndRecord ? options : []
        // Setting the same category again still triggers a route change, so skip it when unchanged
        guard session.category != category || session.mode != .default || session.categoryOptions != wanted else { return }
        try session.setCategory(category, mode: .default, options: wanted)
    }
    #endif
}

/// Microphone capture for one learner turn. Mirrors the web client's recorder: it keeps everything
/// said since the turn was armed, measures speech onset, and hands out 16 kHz WAV snapshots.
///
/// Headphones coming and going (AirPods connecting mid-session), interruptions such as a phone
/// call, and other hardware changes stop the `AVAudioEngine` and can change the microphone's
/// format. The recorder watches for them and, while the microphone is held, reinstalls the tap
/// with the new format and restarts the engine.
final class Recorder {
    private let engine = AVAudioEngine()
    /// Guards the sample state below; the audio tap takes it for every buffer.
    private let lock = NSLock()
    private var samples: [Float] = []
    private var sampleRate: Double = 48_000

    /// Serialises the engine wiring (tap, start, stop) between callers and the audio notifications.
    /// It may be held while taking `lock`, never the other way round, and the tap never takes it,
    /// so removing the tap while holding it cannot deadlock.
    private let wiring = NSLock()
    private var tapFormat: AVAudioFormat?  // guarded by `wiring`; non-nil while the tap is installed
    private var held = false  // guarded by `wiring`: the microphone is in use (between start and release)
    private var interrupted = false  // guarded by `wiring`
    /// Notifications are handled here, never on the thread that posted them, so a notification
    /// posted from inside an engine or session call cannot re-enter `wiring`.
    private let events = DispatchQueue(label: "habla.recorder.events")
    private var observers: [NSObjectProtocol] = []

    private var active = false
    private var paused = false
    private var t0: CFTimeInterval = 0
    private var pausedAt: CFTimeInterval = 0
    private var pausedTotal: CFTimeInterval = 0
    private var loud = 0
    private var onset: Double?
    private var _voiceAt: CFTimeInterval = 0
    private var _epoch = 0
    private var _level: Float = 0

    /// When speech was last heard (media time), or 0 if nothing has been said this turn.
    var voiceAt: CFTimeInterval { lock.withLock { _voiceAt } }
    /// Bumped whenever the turn is re-armed, so stale recognition results can be told apart.
    var epoch: Int { lock.withLock { _epoch } }
    var level: Float { lock.withLock { active && !paused ? _level : 0 } }
    var isPaused: Bool { lock.withLock { paused } }
    var isActive: Bool { lock.withLock { active } }

    init() {
        let center = NotificationCenter.default
        // The engine stops itself when the input or output hardware changes (on the Mac too)
        observers.append(center.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil) { [weak self] _ in
            self?.events.async { self?.reconnect() }
        })
        #if os(iOS)
        observers.append(center.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: nil) { [weak self] _ in
            self?.events.async { self?.reconnect() }
        })
        observers.append(center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: nil) { [weak self] note in
            guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                  let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
            self?.events.async { self?.interruption(type) }
        })
        #endif
    }

    deinit {
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
    }

    private func prepare() async throws {
        guard await AVCaptureDevice.requestAccess(for: .audio) else {
            throw APIError(message: "Habla needs the microphone. Allow it in Settings, then try again.")
        }
        try hold()
    }

    /// Take the microphone: session active, tap installed, engine running.
    private func hold() throws {
        wiring.lock()
        defer { wiring.unlock() }
        #if os(iOS)
        try AudioSession.activate()
        interrupted = false
        #endif
        try connect()
        held = true
    }

    /// Make sure the tap matches the microphone's current format and the engine is running.
    /// The caller holds `wiring`.
    private func connect() throws {
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            throw APIError(message: "No microphone was found.")
        }
        // A tap whose format no longer matches the hardware cannot be started, so replace it
        if let old = tapFormat, !old.isEqual(format) {
            if engine.isRunning { engine.stop() }
            input.removeTap(onBus: 0)
            tapFormat = nil
        }
        if tapFormat == nil {
            input.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
                self?.take(buffer)
            }
            tapFormat = format
            retime(to: format.sampleRate)
        }
        if !engine.isRunning {
            engine.prepare()
            try engine.start()
        }
    }

    /// The microphone's sample rate changed: carry what this turn has already recorded over to the
    /// new rate, so the turn's WAV is not a mix of two rates.
    private func retime(to rate: Double) {
        lock.withLock {
            guard rate != sampleRate else { return }
            if !samples.isEmpty { samples = Recorder.resample(samples, from: sampleRate, to: rate) }
            sampleRate = rate
        }
    }

    private static func resample(_ x: [Float], from inRate: Double, to outRate: Double) -> [Float] {
        let count = Int(Double(x.count) * outRate / inRate)
        guard count > 0, x.count > 1 else { return [] }
        let step = inRate / outRate
        var out = [Float](repeating: 0, count: count)
        for i in 0..<count {
            let p = Double(i) * step
            let j = min(Int(p), x.count - 2)
            let f = Float(min(1, p - Double(j)))
            out[i] = x[j] + (x[j + 1] - x[j]) * f
        }
        return out
    }

    /// After a route change, interruption or engine configuration change: if the microphone is in
    /// use, bring the engine back (with a fresh tap if the format changed). Runs on `events`.
    private func reconnect(attempt: Int = 0) {
        wiring.lock()
        defer { wiring.unlock() }
        guard held, !interrupted else { return }
        do {
            #if os(iOS)
            try AVAudioSession.sharedInstance().setActive(true)
            #endif
            try connect()
        } catch {
            // Straight after a route change the input can briefly report no format; try again shortly
            guard attempt < 5 else {
                print("Habla: could not restart the microphone: \(error)")
                return
            }
            events.asyncAfter(deadline: .now() + 0.3) { [weak self] in self?.reconnect(attempt: attempt + 1) }
        }
    }

    #if os(iOS)
    private func interruption(_ type: AVAudioSession.InterruptionType) {
        switch type {
        case .began:
            // The system has stopped the engine; leave it until the interruption ends
            wiring.withLock { interrupted = true }
        case .ended:
            wiring.withLock { interrupted = false }
            reconnect()
        @unknown default:
            break
        }
    }
    #endif

    private func take(_ buffer: AVAudioPCMBuffer) {
        guard let data = buffer.floatChannelData?[0] else { return }
        let n = Int(buffer.frameLength)
        let now = CACurrentMediaTime()
        lock.lock()
        defer { lock.unlock() }
        guard active, !paused else { return }
        samples.append(contentsOf: UnsafeBufferPointer(start: data, count: n))
        // Analyse in ~20 ms windows whatever buffer size the hardware delivers
        let win = max(64, Int(sampleRate * 0.02))
        var i = 0
        while i < n {
            let m = min(win, n - i)
            var e: Float = 0
            for j in i..<(i + m) { e += data[j] * data[j] }
            let rms = (e / Float(m)).squareRoot()
            _level = rms
            if rms > 0.02 { _voiceAt = now }
            if onset == nil {
                loud = rms > 0.025 ? loud + 1 : 0
                if loud >= 4 { onset = max(0, (now - t0 - pausedTotal) * 1000 - 90) }
            }
            i += m
        }
    }

    func start() async throws {
        try await prepare()
        rearm()
        lock.withLock {
            active = true
            paused = false
        }
    }

    /// Forget what was said and listen afresh.
    func rearm() {
        lock.withLock {
            samples.removeAll(keepingCapacity: true)
            _epoch += 1
            t0 = CACurrentMediaTime()
            onset = nil
            pausedTotal = 0
            loud = 0
            _voiceAt = 0
        }
    }

    func pause() {
        lock.withLock {
            if active && !paused {
                paused = true
                pausedAt = CACurrentMediaTime()
            }
        }
    }

    func resume() {
        lock.withLock {
            if active && paused {
                paused = false
                pausedTotal += CACurrentMediaTime() - pausedAt
            }
        }
    }

    /// WAV of everything recorded so far (recording continues), or nil while it is silent.
    func snapshot() -> String? {
        let (pcm, rate) = lock.withLock { (active ? samples : [], sampleRate) }
        return pcm.isEmpty ? nil : Wav.encode(pcm, rate: rate)
    }

    func stop() -> (wav: String?, onsetMs: Int?, seconds: Double) {
        let (pcm, rate, on, was) = lock.withLock { () -> ([Float], Double, Double?, Bool) in
            let out = (samples, sampleRate, onset, active)
            active = false
            samples.removeAll(keepingCapacity: true)
            return out
        }
        guard was else { return (nil, nil, 0) }
        return (Wav.encode(pcm, rate: rate), on.map { Int($0.rounded()) }, Double(pcm.count) / rate)
    }

    func cancel() {
        lock.withLock {
            active = false
            samples.removeAll(keepingCapacity: true)
        }
    }

    /// Let go of the microphone (the orange dot goes out).
    func release() {
        cancel()
        wiring.withLock {
            held = false
            if tapFormat != nil {
                engine.inputNode.removeTap(onBus: 0)
                tapFormat = nil
            }
            engine.stop()
        }
    }
}

enum Wav {
    /// Resample to 16 kHz mono, trim the silence either side, and return base64 WAV. Nil if nothing was said.
    static func encode(_ input: [Float], rate inRate: Double) -> String? {
        let rate = 16_000
        let step = inRate / Double(rate)
        let count = Int(Double(input.count) / step)
        guard count > 0 else { return nil }
        var pcm = [Float](repeating: 0, count: count)
        for i in 0..<count {
            let a = Int(Double(i) * step)
            let b = min(input.count, max(a + 1, Int(Double(i + 1) * step)))
            var s: Float = 0
            for j in a..<b { s += input[j] }
            pcm[i] = s / Float(b - a)
        }

        let win = 320
        var energy: [Float] = []
        var i = 0
        while i + win <= pcm.count {
            var e: Float = 0
            for j in i..<(i + win) { e += pcm[j] * pcm[j] }
            energy.append((e / Float(win)).squareRoot())
            i += win
        }
        let peak = energy.max() ?? 0
        guard peak >= 0.003 else { return nil }
        let floor = max(0.003, peak * 0.08)
        guard let firstIx = energy.firstIndex(where: { $0 > floor }), let lastIx = energy.lastIndex(where: { $0 > floor }) else { return nil }
        let first = firstIx * win, last = (lastIx + 1) * win
        guard last - first >= Int(Double(rate) * 0.15) else { return nil }
        let pad = rate / 4
        let slice = pcm[max(0, first - pad)..<min(pcm.count, last + pad)]

        var data = Data(capacity: 44 + slice.count * 2)
        func u32(_ v: UInt32) { withUnsafeBytes(of: v.littleEndian) { data.append(contentsOf: $0) } }
        func u16(_ v: UInt16) { withUnsafeBytes(of: v.littleEndian) { data.append(contentsOf: $0) } }
        data.append(contentsOf: Array("RIFF".utf8)); u32(UInt32(36 + slice.count * 2))
        data.append(contentsOf: Array("WAVEfmt ".utf8))
        u32(16); u16(1); u16(1); u32(UInt32(rate)); u32(UInt32(rate * 2)); u16(2); u16(16)
        data.append(contentsOf: Array("data".utf8)); u32(UInt32(slice.count * 2))
        for s in slice {
            let v = Int16(max(-1, min(1, s)) * 32767)
            withUnsafeBytes(of: v.littleEndian) { data.append(contentsOf: $0) }
        }
        return data.base64EncodedString()
    }
}

/// The room under a line: a scene's background sound (`ambience-<scene>.m4a`, rendered by
/// scene_gen/render_ambience.py), looped at the volume the line's listening conditions ask for.
/// It plays only while the learner listens and is faded out before the microphone opens, so the
/// recogniser never hears it.
@MainActor
final class Ambience {
    private var player: AVAudioPlayer?
    private var scene = ""
    private var fading: Task<Void, Never>?

    var isPlaying: Bool { player?.isPlaying ?? false }

    private func load(_ scene: String) {
        guard scene != self.scene || player == nil else { return }
        player?.stop()
        player = nil
        self.scene = scene
        let name = "ambience-\(scene)"
        guard let url = Bundle.main.url(forResource: name, withExtension: "m4a")
                ?? Bundle.main.url(forResource: name, withExtension: "m4a", subdirectory: "Ambience"),
              let p = try? AVAudioPlayer(contentsOf: url) else { return }
        p.numberOfLoops = -1
        p.volume = 0
        p.prepareToPlay()
        player = p
    }

    /// Bring the room up to `volume` (0…1) over `fade` seconds; a scene without a recording stays quiet.
    func start(scene: String, volume: Float, fade: Double = 0.6) {
        fading?.cancel()
        fading = nil
        guard volume > 0 else { stopNow(); return }
        load(scene)
        guard let p = player else { return }
        if !p.isPlaying {
            p.volume = 0
            // Somewhere new in the loop each time, so the same clatter doesn't come with every line
            p.currentTime = Double.random(in: 0..<max(0.1, p.duration - 1))
            p.play()
        }
        p.setVolume(volume, fadeDuration: fade)
    }

    /// Fade the room out and wait until it is silent.
    func stop(fade: Double = 0.3) async {
        guard let p = player, p.isPlaying else { return }
        p.setVolume(0, fadeDuration: fade)
        let task = Task { @MainActor in
            try? await Task.sleep(for: .seconds(fade + 0.05))
            if !Task.isCancelled { p.pause() }
        }
        fading = task
        await task.value
    }

    func stopNow() {
        fading?.cancel()
        fading = nil
        player?.pause()
        player?.volume = 0
    }
}

/// The voice: Pocket TTS recordings bundled with the app, with the system Spanish voice as a fallback.
///
/// A line said with `lips` (the character's mouth) starts only once both are ready: the recording is
/// loaded and its player prepared, and the mouth's timeline is built in the stage. That timeline is fitted
/// to the recording itself: the mouth talks through the stretches where the voice sounds and rests in its
/// pauses, rather than spreading the text evenly over the line. The sound is then scheduled a moment ahead
/// on the audio device's clock and the mouth is told when it will be heard, output latency (AirPods and
/// other Bluetooth routes add 0.15–0.3 s) included.
@MainActor
final class Speaker: NSObject, AVAudioPlayerDelegate, AVSpeechSynthesizerDelegate {
    /// A recording, and the stretches where the voice sounds in it (s, in order): the files carry a little
    /// silence at each end, and the voice pauses within a line.
    private struct Voice {
        let data: Data
        let runs: [(from: Double, to: Double)]
    }

    private var player: AVAudioPlayer?
    private var waiting: CheckedContinuation<Void, Never>?
    private var seq = 0
    private var cache: [String: Voice] = [:]
    /// What moves with the line being said (the character's mouth), once it is ready.
    private var follower: VoiceFollower?
    /// The system voice's line being said, to tell its callbacks from those of a stopped one.
    private var utterance: AVSpeechUtterance?
    private lazy var synth: AVSpeechSynthesizer = {
        let s = AVSpeechSynthesizer()
        s.delegate = self
        return s
    }()

    /// How far ahead the sound is scheduled once everything is ready, so the mouth hears of it in time.
    private static let lead: Double = 0.1

    /// From the sound leaving the app to reaching the ear.
    nonisolated private static var outputLatency: Double {
        #if os(iOS)
        let l = AVAudioSession.sharedInstance().outputLatency
        return l.isFinite && l > 0 && l < 1 ? l : 0
        #else
        // The Mac has no audio session: ask the default output device (its latency and safety offset, in frames)
        var device = AudioDeviceID(0)
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultOutputDevice,
                                                 mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &device) == noErr
        else { return 0 }
        var frames = 0.0
        for selector in [kAudioDevicePropertyLatency, kAudioDevicePropertySafetyOffset] {
            var value: UInt32 = 0
            size = UInt32(MemoryLayout<UInt32>.size)
            address = AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeOutput,
                                                 mElement: kAudioObjectPropertyElementMain)
            if AudioObjectGetPropertyData(device, &address, 0, nil, &size, &value) == noErr { frames += Double(value) }
        }
        var sampleRate: Float64 = 0
        size = UInt32(MemoryLayout<Float64>.size)
        address = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyNominalSampleRate,
                                             mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        guard AudioObjectGetPropertyData(device, &address, 0, nil, &size, &sampleRate) == noErr, sampleRate > 0 else { return 0 }
        let l = frames / sampleRate
        return l.isFinite && l > 0 && l < 1 ? l : 0
        #endif
    }

    func stop() {
        seq += 1
        player?.stop()
        player = nil
        utterance = nil
        if synth.isSpeaking { synth.stopSpeaking(at: .immediate) }
        follower?.cancel()
        follower = nil
        finish()
    }

    private func finish() {
        waiting?.resume()
        waiting = nil
    }

    /// Say a Spanish line. With `lips`, nothing starts until the voice and the lips are both ready; then
    /// they start together. Lips that are not ready in time (they time out on their own) are left out.
    /// `voice` names a second speaker (e.g. "Puck"); nil is the scene's own voice.
    func speak(_ text: String, rate: Float = 1, lips: VoiceFollower? = nil, voice speakerVoice: String? = nil) async {
        guard !text.isEmpty else { return }
        stop()
        let mine = seq
        follower = lips
        let r = Double(rate > 0 ? rate : 1)
        let cacheKey = speakerVoice.map { "\($0)|\(text)" } ?? text
        var voice = cache[cacheKey]
        if voice == nil {
            // Bundled recordings; a line without one falls through to the system voice
            if let d = try? await API.voice(text, voice: speakerVoice) {
                let runs = await Task.detached(priority: .userInitiated) { Speaker.voicedRuns(d) }.value
                if cache.count > 80 { cache.removeAll() }
                let v = Voice(data: d, runs: runs)
                cache[cacheKey] = v
                voice = v
            }
        }
        guard mine == seq else { return }
        if Task.isCancelled { stop(); return }

        if let voice, let p = try? AVAudioPlayer(data: voice.data) {
            p.delegate = self
            p.enableRate = true
            p.rate = rate
            p.prepareToPlay()
            player = p
            let onset = min(max(0, voice.runs.first?.from ?? 0), p.duration)
            let end = min(max(onset, voice.runs.last?.to ?? p.duration), p.duration)
            if let lips {
                // Where the voice sounds, as the listener will hear it: from its first sound, at this speed
                let runs = voice.runs.map { (from: ($0.from - onset) / r, to: ($0.to - onset) / r) }
                let ready = await lips.prepare(seconds: (end - onset) / r, runs: runs)
                guard mine == seq else { return }
                if Task.isCancelled { stop(); return }
                if !ready { follower = nil }
            }
            // Both are ready: start the sound a moment from now on the device's clock, and tell the
            // mouth when its first sound will be heard
            let lead = follower == nil ? 0 : Self.lead
            let host = CACurrentMediaTime(), device = p.deviceCurrentTime
            guard lead > 0 ? p.play(atTime: device + lead) : p.play() else {
                player = nil
                follower?.cancel()
                follower = nil
                return
            }
            follower?.start(at: host + lead + Self.outputLatency + onset / r)
        } else {
            let u = AVSpeechUtterance(string: text)
            u.voice = AVSpeechSynthesisVoice(language: "es-MX") ?? AVSpeechSynthesisVoice(language: "es-ES")
            u.rate = AVSpeechUtteranceDefaultSpeechRate * (0.75 + 0.25 * rate)
            if let lips {
                // The system voice's length is only a guess: its callbacks start the mouth with the sound
                // and pin it to each word as it is said
                let ready = await lips.prepare(seconds: max(1, Double(text.count) * 0.075 / r), runs: [])
                guard mine == seq else { return }
                if Task.isCancelled { stop(); return }
                if !ready { follower = nil }
            }
            utterance = u
            synth.speak(u)
        }
        await withTaskCancellationHandler {
            await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
                if Task.isCancelled || mine != seq { c.resume() } else { waiting = c }
            }
        } onCancel: {
            Task { @MainActor in self.stop() }
        }
    }

    /// The stretches of a recording where the voice sounds (s, at normal speed, in order), with its pauses
    /// between them. Sound is a 10 ms window within 30 dB of the loudest. A silence shorter than `pause` is
    /// part of the speech around it (the closure of a p, t or k lasts up to about 0.15 s), and a stretch
    /// shorter than `blip` standing on its own is a click or a breath, not voice. Empty if the recording
    /// can't be read; the whole of it is used then.
    nonisolated private static func voicedRuns(_ data: Data, pause: Double = 0.18, blip: Double = 0.05) -> [(from: Double, to: Double)] {
        let ext = data.starts(with: Array("RIFF".utf8)) ? "wav" : "m4a"
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("habla-voice-\(UUID().uuidString).\(ext)")
        guard (try? data.write(to: url)) != nil else { return [] }
        defer { try? FileManager.default.removeItem(at: url) }
        guard let file = try? AVAudioFile(forReading: url), file.length > 0, file.length < 10_000_000,
              let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)),
              (try? file.read(into: buffer)) != nil,
              let channels = buffer.floatChannelData
        else { return [] }
        let sampleRate = file.processingFormat.sampleRate
        let window = max(1, Int(sampleRate * 0.01)), count = Int(buffer.frameLength) / window
        guard sampleRate > 0, count > 0 else { return [] }
        var energy = [Float](repeating: 0, count: count)
        for c in 0..<Int(file.processingFormat.channelCount) {
            let samples = channels[c]
            for w in 0..<count {
                var sum: Float = 0
                for i in w * window..<(w + 1) * window { sum += samples[i] * samples[i] }
                energy[w] += sum
            }
        }
        guard let peak = energy.max(), peak > 0 else { return [] }
        let step = Double(window) / sampleRate
        var runs: [(from: Double, to: Double)] = []
        var start: Int?
        for w in 0...count {
            let sounds = w < count && energy[w] > peak / 1000
            if sounds, start == nil { start = w }
            if !sounds, let s = start {
                let from = Double(s) * step, to = Double(w) * step
                if let last = runs.last, from - last.to < pause { runs[runs.count - 1].to = to } else { runs.append((from, to)) }
                start = nil
            }
        }
        let voiced = runs.filter { $0.to - $0.from >= blip }
        return voiced.isEmpty ? runs : voiced
    }

    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        Task { @MainActor in
            if self.player === player {
                self.player = nil
                self.follower = nil
                self.finish()
            }
        }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didStart utterance: AVSpeechUtterance) {
        let heard = CACurrentMediaTime() + Self.outputLatency
        Task { @MainActor in
            guard self.utterance === utterance else { return }
            self.follower?.start(at: heard)
        }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, willSpeakRangeOfSpeechString characterRange: NSRange,
                                       utterance: AVSpeechUtterance) {
        let heard = CACurrentMediaTime() + Self.outputLatency, location = characterRange.location
        Task { @MainActor in
            guard self.utterance === utterance else { return }
            self.follower?.reach(location, at: heard)
        }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        Task { @MainActor in
            guard self.utterance === utterance else { return }
            self.utterance = nil
            self.follower = nil
            self.finish()
        }
    }
}
