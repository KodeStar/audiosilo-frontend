// Host self-check for the pure Swift parts of the iOS engine (no simulator needed):
//   modules/audiosilo-player/ios/SelfCheck/run.sh
// Compiled with swiftc together with ../ChapterClips.swift, ../VoiceBoostDSP.swift, ../CarArtworkPath.swift
// ../AuthScope.swift and ../TransportReports.swift.
// Excluded from the pod (AudiosiloPlayer.podspec `exclude_files`). Exits non-zero on failure.

import AVFoundation
import Foundation

var failures = 0
var checks = 0

func check(_ cond: @autoclosure () -> Bool, _ what: String, line: Int = #line) {
  checks += 1
  if !cond() {
    failures += 1
    print("FAIL (line \(line)): \(what)")
  }
}

func near(_ a: Double, _ b: Double, _ eps: Double = 1e-6) -> Bool { abs(a - b) <= eps }

// MARK: - VoiceBoostDSP

/// Non-interleaved channels through the DSP in 512-frame calls (the tap's layout: one buffer per
/// channel), or one interleaved buffer when `interleaved`.
func boost(_ input: [[Float]], sampleRate: Double, enabled: Bool = true, interleaved: Bool = false) -> [[Float]] {
  var dsp = VoiceBoostDSP()
  precondition(dsp.prepare(sampleRate: sampleRate, channels: input.count))
  defer { dsp.release() }
  var out = input
  let nch = input.count
  let chunk = 512
  let abl = AudioBufferList.allocate(maximumBuffers: interleaved ? 1 : nch)
  defer { free(abl.unsafeMutablePointer) }
  let scratch = UnsafeMutablePointer<Float>.allocate(capacity: chunk * nch)
  defer { scratch.deallocate() }
  var start = 0
  while start < input[0].count {
    let n = min(chunk, input[0].count - start)
    for c in 0..<nch { for j in 0..<n { scratch[interleaved ? j * nch + c : c * chunk + j] = out[c][start + j] } }
    if interleaved {
      abl[0] = AudioBuffer(mNumberChannels: UInt32(nch), mDataByteSize: UInt32(n * nch * 4), mData: scratch)
    } else {
      for c in 0..<nch { abl[c] = AudioBuffer(mNumberChannels: 1, mDataByteSize: UInt32(n * 4), mData: scratch + c * chunk) }
    }
    dsp.render(abl.unsafeMutablePointer, frames: n, enabled: enabled)
    for c in 0..<nch { for j in 0..<n { out[c][start + j] = scratch[interleaved ? j * nch + c : c * chunk + j] } }
    start += n
  }
  return out
}

func dbfs(_ x: Double) -> Double { 20 * log10(max(x, 1e-12)) }

/// RMS over the 50 ms windows where `gate` (the input) is above -50 dBFS: the level of the
/// speech itself, not diluted by its pauses.
func activeRMS(_ x: [[Float]], gate: [[Float]], sampleRate: Double) -> Double {
  let w = Int(sampleRate * 0.05)
  var sum = 0.0, n = 0
  for i in 0..<(x[0].count / w) {
    var g = 0.0, s = 0.0
    for c in 0..<x.count {
      for j in (i * w)..<((i + 1) * w) { g += Double(gate[c][j] * gate[c][j]); s += Double(x[c][j] * x[c][j]) }
    }
    if dbfs(sqrt(g / Double(w * x.count))) > -50 { sum += s; n += w * x.count }
  }
  return sqrt(sum / Double(max(n, 1)))
}

func peakOf(_ x: [[Float]]) -> Float { x.flatMap { $0 }.reduce(0) { max($0, abs($1)) } }

/// The DSP's math written plainly, switched on, with `log10f` and `powf` on every sample: what
/// `VoiceBoostDSP.render` skips (no log below the knee, `powf` only when the gain moved) must
/// stay within `maxDeviationDb` of this.
func referenceBoost(_ input: [[Float]], sampleRate: Double) -> [[Float]] {
  let sr = Float(sampleRate)
  let rc = 1 / (2 * Float.pi * VoiceBoostPreset.highPassHz)
  let hpA = rc / (rc + 1 / sr)
  let attack = expf(-1 / (VoiceBoostPreset.attackSeconds * sr))
  let release = expf(-1 / (VoiceBoostPreset.releaseSeconds * sr))
  let limRelease = expf(-1 / (VoiceBoostPreset.limiterReleaseSeconds * sr))
  let step = 1 / (VoiceBoostPreset.rampSeconds * sr)
  let threshold = VoiceBoostPreset.thresholdDb, knee = VoiceBoostPreset.kneeDb
  let slope = 1 / VoiceBoostPreset.ratio - 1, makeup = VoiceBoostPreset.makeupDb
  let ceiling = powf(10, VoiceBoostPreset.ceilingDb / 20)
  var prevX = [Float](repeating: 0, count: input.count), prevY = prevX
  var gainDb: Float = 0, limGain: Float = 1, mix: Float = 0
  var out = input
  for f in 0..<input[0].count {
    var peak: Float = 0
    for c in 0..<input.count {
      let x = input[c][f]
      prevY[c] = hpA * (prevY[c] + x - prevX[c])
      prevX[c] = x
      peak = max(peak, abs(prevY[c]))
    }
    let over = 20 * log10f(max(peak, 1e-9)) - threshold
    var want: Float = 0
    if 2 * over > knee { want = slope * over } else if 2 * abs(over) <= knee { want = slope * (over + knee / 2) * (over + knee / 2) / (2 * knee) }
    gainDb = want < gainDb ? attack * gainDb + (1 - attack) * want : release * gainDb + (1 - release) * want
    let g = powf(10, (gainDb + makeup) / 20)
    let o = peak * g
    if o * limGain > ceiling { limGain = ceiling / o } else {
      limGain = limRelease * limGain + (1 - limRelease)
      if o * limGain > ceiling { limGain = ceiling / o }
    }
    mix = min(1, mix + step)
    for c in 0..<input.count {
      let p = min(ceiling, max(-ceiling, prevY[c] * g * limGain))
      out[c][f] = input[c][f] + (p - input[c][f]) * mix
    }
  }
  return out
}

/// The largest level difference (dB) between `x` and the reference `ref`, sample by sample,
/// after the switch-on ramp (both fully processed) and above -100 dBFS.
func maxDeviationDb(_ x: [[Float]], _ ref: [[Float]], sampleRate: Double) -> Double {
  let skip = Int(sampleRate * Double(VoiceBoostPreset.rampSeconds)) + 1
  var worst = 0.0
  for c in 0..<x.count {
    for i in skip..<x[c].count where abs(ref[c][i]) > 1e-5 {
      worst = max(worst, abs(dbfs(Double(abs(x[c][i]))) - dbfs(Double(abs(ref[c][i])))))
    }
  }
  return worst
}

/// A speech-like test signal: a 180 Hz voice with harmonics, in 250 ms "syllables" (raised
/// cosine) with 150 ms gaps, scaled to `peakDb`.
func syllables(seconds: Double, sampleRate: Double, peakDb: Double) -> [Float] {
  let n = Int(seconds * sampleRate)
  var x = [Float](repeating: 0, count: n)
  for i in 0..<n {
    let t = Double(i) / sampleRate
    let phase = t.truncatingRemainder(dividingBy: 0.4)
    guard phase < 0.25 else { continue }
    let env = 0.5 - 0.5 * cos(2 * Double.pi * phase / 0.25)
    let v = sin(2 * Double.pi * 180 * t) + 0.5 * sin(2 * Double.pi * 360 * t) + 0.25 * sin(2 * Double.pi * 720 * t)
    x[i] = Float(env * v / 1.75)
  }
  let g = Float(pow(10, peakDb / 20)) / x.reduce(0) { max($0, abs($1)) }
  return x.map { $0 * g }
}

do {
  let sr = 44_100.0
  let ceiling = Float(pow(10, Double(VoiceBoostPreset.ceilingDb) / 20))
  var fmt = AudioStreamBasicDescription(
    mSampleRate: sr, mFormatID: kAudioFormatLinearPCM,
    mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked | kAudioFormatFlagIsNonInterleaved,
    mBytesPerPacket: 4, mFramesPerPacket: 1, mBytesPerFrame: 4, mChannelsPerFrame: 2, mBitsPerChannel: 32, mReserved: 0)
  check(VoiceBoostDSP.accepts(fmt), "float32 PCM (what AVPlayer hands a tap) is processed")
  fmt.mFormatFlags = kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked
  fmt.mBitsPerChannel = 16
  check(!VoiceBoostDSP.accepts(fmt), "16-bit integer PCM passes through")

  let quiet = syllables(seconds: 3, sampleRate: sr, peakDb: -26)
  let off = boost([quiet, quiet], sampleRate: sr, enabled: false)
  check(off[0] == quiet && off[1] == quiet, "switch off: the audio is untouched, bit for bit")

  let on = boost([quiet, quiet], sampleRate: sr)
  let lift = dbfs(activeRMS(on, gate: [quiet, quiet], sampleRate: sr)) - dbfs(activeRMS([quiet, quiet], gate: [quiet, quiet], sampleRate: sr))
  check(lift > 8, "quiet speech comes up by more than 8 dB: \(lift)")
  check(on[0] == on[1], "a linked detector keeps identical channels identical")

  let loud = syllables(seconds: 3, sampleRate: sr, peakDb: -0.5)
  let limited = boost([loud], sampleRate: sr)
  check(peakOf(limited) <= ceiling + 1e-6, "never above the -1 dBFS ceiling: \(dbfs(Double(peakOf(limited))))")

  let a = boost([quiet, loud], sampleRate: sr)
  let b = boost([quiet, loud], sampleRate: sr, interleaved: true)
  check(a == b, "interleaved and one-buffer-per-channel layouts give the same output")

  // The switch ramps: the first frames after enabling are still mostly dry.
  let ramp = boost([quiet], sampleRate: sr)
  let first = Int(sr * 0.002)
  var maxDiff: Float = 0
  for i in 0..<first { maxDiff = max(maxDiff, abs(ramp[0][i] - quiet[i])) }
  check(maxDiff < 0.2 * peakOf([quiet]), "no jump when switched on (20 ms ramp): \(maxDiff)")

  // A buffer that doesn't match the prepared layout passes through.
  var dsp = VoiceBoostDSP()
  _ = dsp.prepare(sampleRate: sr, channels: 2)
  var mono = Array(quiet.prefix(256))
  let before = mono
  mono.withUnsafeMutableBufferPointer { p in
    var list = AudioBufferList(mNumberBuffers: 1, mBuffers: AudioBuffer(mNumberChannels: 1, mDataByteSize: 256 * 4, mData: p.baseAddress))
    dsp.render(&list, frames: 256, enabled: true)
  }
  dsp.release()
  check(mono == before, "a layout other than the prepared one passes through")

  // The skipped log / powf: the optimised render matches the plain math within 0.05 dB, quiet
  // (mostly below the knee) to loud (limited), stereo included.
  for (name, x) in [("quiet", [quiet, quiet]), ("loud", [loud]), ("mixed", [quiet, loud]),
                    ("soft", [syllables(seconds: 3, sampleRate: sr, peakDb: -40)])] {
    let dev = maxDeviationDb(boost(x, sampleRate: sr), referenceBoost(x, sampleRate: sr), sampleRate: sr)
    check(dev <= 0.05, "\(name): within 0.05 dB of the reference: \(dev) dB")
  }
}

// Real speech (macOS `say`), at three levels: the figures the preset is chosen by. Skipped where
// `say` can't run.
do {
  let dir = FileManager.default.temporaryDirectory.appendingPathComponent("vb-selfcheck-\(getpid())")
  try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
  defer { try? FileManager.default.removeItem(at: dir) }
  let file = dir.appendingPathComponent("speech.aiff")
  let say = Process()
  say.executableURL = URL(fileURLWithPath: "/usr/bin/say")
  say.arguments = ["-o", file.path, "The art of war is of vital importance to the State. It is a matter of life and death, a road either to safety or to ruin."]
  if (try? say.run()) != nil, ({ say.waitUntilExit(); return say.terminationStatus == 0 })(),
     let f = try? AVAudioFile(forReading: file),
     let buf = AVAudioPCMBuffer(pcmFormat: f.processingFormat, frameCapacity: AVAudioFrameCount(f.length)),
     (try? f.read(into: buf)) != nil, let data = buf.floatChannelData {
    let sr = f.processingFormat.sampleRate
    let speech = Array(UnsafeBufferPointer(start: data[0], count: Int(buf.frameLength)))
    let level = activeRMS([speech], gate: [speech], sampleRate: sr)
    let peak = Double(peakOf([speech]))
    var lifts: [Double] = []
    for target in [-32.0, -22.0, -17.0] {
      let g = Float(min(pow(10, (target - dbfs(level)) / 20), pow(10, -0.5 / 20) / peak))
      let x = speech.map { $0 * g }
      let y = boost([x], sampleRate: sr)
      lifts.append(dbfs(activeRMS(y, gate: [x], sampleRate: sr)) - dbfs(activeRMS([x], gate: [x], sampleRate: sr)))
      let dev = maxDeviationDb(y, referenceBoost([x], sampleRate: sr), sampleRate: sr)
      check(dev <= 0.05, "speech at \(target) dBFS: within 0.05 dB of the reference: \(dev) dB")
    }
    print(String(format: "Voice Boost on `say` speech: quiet %+.1f dB, normal %+.1f dB, loud %+.1f dB", lifts[0], lifts[1], lifts[2]))
    check(lifts[0] > 8 && lifts[1] > 6 && lifts[2] > 3, "speech comes up audibly at every level: \(lifts)")
  } else {
    print("(skipped the speech measurement: `say` unavailable)")
  }
}

// MARK: - ChapterClips

do {
  // Two files: file 0 has chapters at 0, 100, 250 (last to EOF); file 1 has one chapter (to EOF).
  let clips = ChapterClips([
    ChapterClip(fileIndex: 0, startInFile: 0, endInFile: 100, title: "One"),
    ChapterClip(fileIndex: 0, startInFile: 100, endInFile: 250, title: "Two"),
    ChapterClip(fileIndex: 0, startInFile: 250, endInFile: 0, title: "Three"),
    ChapterClip(fileIndex: 1, startInFile: 0, endInFile: 0, title: "Four"),
  ])
  check(clips.isActive, "4 clips is active")
  check(!ChapterClips([ChapterClip(fileIndex: 0, startInFile: 0, endInFile: 0, title: "x")]).isActive, "1 clip keeps file mode")
  check(!ChapterClips().isActive, "0 clips keeps file mode")

  check(clips.index(fileIndex: 0, position: 0) == 0, "file 0 @0 -> One")
  check(clips.index(fileIndex: 0, position: 99.9) == 0, "file 0 @99.9 -> One")
  check(clips.index(fileIndex: 0, position: 100) == 1, "file 0 @100 -> Two")
  check(clips.index(fileIndex: 0, position: 4000) == 2, "file 0 past every bound -> Three (to EOF)")
  check(clips.index(fileIndex: 1, position: 12) == 3, "file 1 -> Four")
  check(clips.index(fileIndex: 7, position: 0) == nil, "an uncovered file has no clip")

  // The 1 s tick's fast path: still inside the shown clip means `index` would say the same.
  check(clips.contains(clip: 1, fileIndex: 0, position: 100), "Two holds its start")
  check(!clips.contains(clip: 1, fileIndex: 0, position: 250), "Two ends where Three starts")
  check(!clips.contains(clip: 1, fileIndex: 0, position: 99.9), "Two doesn't hold One's end")
  check(clips.contains(clip: 2, fileIndex: 0, position: 4000), "a to-EOF clip holds any later position")
  check(!clips.contains(clip: 2, fileIndex: 1, position: 300), "another file is never in the clip")
  check(!clips.contains(clip: nil, fileIndex: 0, position: 0) && !clips.contains(clip: 9, fileIndex: 0, position: 0),
        "no clip shown, or an index out of range: search")
  for (file, pos) in [(0, 0.0), (0, 99.9), (0, 100), (0, 260), (1, 5)] {
    for i in 0..<clips.count where clips.contains(clip: i, fileIndex: file, position: pos) {
      check(clips.index(fileIndex: file, position: pos) == i, "contains agrees with index at file \(file) @\(pos)")
    }
  }

  // Scrubber: chapter-relative to file, clamped inside the clip.
  check(clips.filePosition(clip: 1, chapterTime: 30, fileDuration: 400) == ClipTarget(fileIndex: 0, position: 130), "Two +30 -> 130")
  check(clips.filePosition(clip: 1, chapterTime: 500, fileDuration: 400) == ClipTarget(fileIndex: 0, position: 249.999), "clamped inside Two")
  check(clips.filePosition(clip: 2, chapterTime: 500, fileDuration: 400) == ClipTarget(fileIndex: 0, position: 399.999), "a to-EOF clip clamps to the file end")
  check(clips.filePosition(clip: 2, chapterTime: 500, fileDuration: nil) == ClipTarget(fileIndex: 0, position: 750), "unknown file end: unclamped")
  check(clips.filePosition(clip: 0, chapterTime: -5, fileDuration: 400) == ClipTarget(fileIndex: 0, position: 0), "negative clamps to the clip start")

  // Next / previous.
  check(clips.next(from: 0) == ClipTarget(fileIndex: 0, position: 100), "next from One -> Two")
  check(clips.next(from: 2) == ClipTarget(fileIndex: 1, position: 0), "next from Three crosses into file 1")
  check(clips.next(from: 3) == nil, "next at the last chapter is a no-op")
  check(clips.previous(from: 1, position: 104) == ClipTarget(fileIndex: 0, position: 100), "previous > 3 s in restarts Two")
  check(clips.previous(from: 1, position: 102) == ClipTarget(fileIndex: 0, position: 0), "previous <= 3 s in goes to One")
  check(clips.previous(from: 3, position: 1) == ClipTarget(fileIndex: 0, position: 250), "previous crosses back into file 0")
  check(clips.previous(from: 0, position: 1) == ClipTarget(fileIndex: 0, position: 0), "previous at the first chapter restarts it")

  // Now Playing times.
  let t1 = clips.nowPlayingTimes(clip: 1, position: 130, fileDuration: 400)
  check(near(t1.elapsed, 30) && t1.duration == 150, "Two: 30 of 150: \(t1)")
  let t2 = clips.nowPlayingTimes(clip: 2, position: 300, fileDuration: 400)
  check(near(t2.elapsed, 50) && t2.duration == 150, "Three to EOF: 50 of 150: \(t2)")
  let t3 = clips.nowPlayingTimes(clip: 2, position: 300, fileDuration: nil)
  check(near(t3.elapsed, 50) && t3.duration == nil, "Three, file end unknown: no duration yet")
}

// MARK: - CarArtworkPath

do {
  // An app update moved the data container from OLD to NEW (both real UUID shapes).
  let old = "/var/mobile/Containers/Data/Application/0A1B2C3D-0000-4000-8000-000000000001"
  let new = "/var/mobile/Containers/Data/Application/9F8E7D6C-0000-4000-8000-000000000002"
  let onDisk: Set<String> = [
    "\(new)/Documents/car-artwork/abc.jpg",
    "\(new)/Documents/downloads/c1/1/My%20Book/cover.jpg".removingPercentEncoding!,
    "\(new)/Library/Caches/x.jpg",
    "/etc/passwd",
  ]
  var reads: [String] = []
  let read = { (p: String) -> String? in
    reads.append(p)
    return onDisk.contains(p) ? p : nil
  }
  let resolve = { (uri: String) in CarArtworkPath.resolve(uri, home: new, read: read) }

  check(resolve("file://\(old)/Documents/car-artwork/abc.jpg") == "\(new)/Documents/car-artwork/abc.jpg",
        "a car cover under the old container is read from the new one")
  check(resolve("file://\(old)/Documents/downloads/c1/1/My%20Book/cover.jpg") == "\(new)/Documents/downloads/c1/1/My Book/cover.jpg",
        "a download's cover (percent-encoded) is re-rooted, decoded")
  check(resolve("file:///private\(old)/Library/Caches/x.jpg") == "\(new)/Library/Caches/x.jpg",
        "a /private/var path and Library/ re-root too")
  reads = []
  check(resolve("file://\(new)/Documents/car-artwork/abc.jpg") == "\(new)/Documents/car-artwork/abc.jpg"
        && reads == ["\(new)/Documents/car-artwork/abc.jpg"],
        "a file that exists is read as it is, in one read")
  reads = []
  check(resolve("file://\(old)/Documents/car-artwork/abc.jpg") != nil
        && reads == ["\(old)/Documents/car-artwork/abc.jpg", "\(new)/Documents/car-artwork/abc.jpg"],
        "the re-rooted path is read only after the path as it is fails")
  check(resolve("file://\(old)/Documents/car-artwork/gone.jpg") == nil, "missing in both containers: nil")
  check(resolve("file://\(new)/Documents/car-artwork/gone.jpg") == nil, "missing in the current container: nil")
  check(resolve("file://\(old)/Documents/../../../../../../etc/passwd") == nil
        && CarArtworkPath.reroot("\(old)/Documents/../../etc/passwd", home: new) == nil,
        "a `..` never leaves the container")
  check(CarArtworkPath.reroot("\(old)/tmp/x.jpg", home: new) == nil, "only Documents/ or Library/ move")
  check(CarArtworkPath.reroot("\(old)/Documents", home: new) == nil, "a bare folder is no file")
  check(CarArtworkPath.reroot("/var/mobile/Containers/Shared/AppGroup/0A1B2C3D-0000-4000-8000-000000000001/x.jpg",
                              home: new) == nil, "an App Group path is never re-rooted")
  check(CarArtworkPath.reroot("/var/mobile/Containers/Data/Application/not-a-uuid/Documents/x.jpg", home: new) == nil,
        "the container segment must be a UUID")
  check(resolve("file:///etc/passwd") == "/etc/passwd" && resolve("https://example.com/x.jpg") == nil
        && resolve("not a uri") == nil,
        "an existing file is read as it is (as before); a URL or junk is not a file")
  let sim = "/Users/me/Library/Developer/CoreSimulator/Devices/D7A1D0E8-0000-4000-8000-000000000003/data/Containers/Data/Application/0A1B2C3D-0000-4000-8000-000000000001"
  check(CarArtworkPath.reroot("\(sim)/Documents/car-artwork/abc.jpg", home: new + "/") == "\(new)/Documents/car-artwork/abc.jpg",
        "a Simulator path anchors on the app's container, not the Mac's Library; a trailing / on home is fine")
  let nested = "Documents/downloads/c1/1/Containers/Data/Application/9F8E7D6C-0000-4000-8000-000000000009/Library/cover.jpg"
  check(CarArtworkPath.reroot("\(old)/\(nested)", home: new) == "\(new)/\(nested)",
        "a container-shaped folder inside the container (a server path) never anchors the move")
}

// MARK: - AuthScope (fe#295)

do {
  let book = ["Authorization": "Bearer t", "CF-Access-Client-Secret": "proxy-secret"]
  let https = URL(string: "https://Books.Example.com/api/v1/libraries/1/stream?path=a.mp3")!
  let http = URL(string: "http://192.168.1.20:8080/api/v1/libraries/1/stream?path=a.mp3")!
  check(AuthScope.origin(https) == "https://books.example.com:443"
        && AuthScope.origin(http) == "http://192.168.1.20:8080"
        && AuthScope.origin(URL(string: "http://nas/x")!) == "http://nas:80",
        "an origin is lower-cased with the scheme's default port")
  check(AuthScope.origin(URL(string: "file:///var/mobile/a.mp3")!) == nil, "a file URL has no origin")
  // Allowed: the track's own https origin gets the token and the proxy headers.
  check(AuthScope.headers(for: https, from: book, scope: https) == book, "https gets every header")
  check(AuthScope.headers(for: URL(string: "https://books.example.com:443/api/v1/cover?id=1")!,
                          from: book, scope: https) == book,
        "a cover on the track's origin (the default port named) gets them too")
  // Denied: plain http gets the token only, never a proxy header.
  check(AuthScope.headers(for: http, from: book, scope: http) == ["Authorization": "Bearer t"],
        "plain http gets the token only")
  check(AuthScope.headers(for: http, from: ["X-Proxy": "secret"], scope: http) == nil,
        "plain http with only a proxy header gets nothing")
  // Denied: another origin (host, port or scheme) gets nothing at all.
  check(AuthScope.headers(for: URL(string: "https://covers.example.net/a.jpg")!, from: book, scope: https) == nil,
        "a cover on another host gets nothing")
  check(AuthScope.headers(for: URL(string: "https://books.example.com:8443/a.jpg")!, from: book, scope: https) == nil,
        "another port is another origin")
  check(AuthScope.headers(for: URL(string: "http://books.example.com/a.jpg")!, from: book, scope: https) == nil,
        "http on the same host is another origin")
  check(AuthScope.headers(for: URL(string: "file:///var/mobile/cover.jpg")!, from: book, scope: https) == nil,
        "a local file gets nothing")
  check(AuthScope.headers(for: https, from: nil, scope: https) == nil
        && AuthScope.headers(for: https, from: [:], scope: https) == nil,
        "no headers are none")
}

// MARK: - TransportReports (fe#510)

do {
  func ended(told: Double?, file: Int = 1, duration: Double = 73) -> [String] {
    var events: [String] = []
    let place = told.map { ClipTarget(fileIndex: file, position: $0) }
    TransportReports.queueEnded(told: place, index: 1, duration: duration) { name, body in
      let place = body["trackIndex"].map { "@\($0):\(body["position"]!)" } ?? ""
      events.append(name + place + (body["state"].map { "=\($0)" } ?? ""))
    }
    return events
  }
  let toEnd = ["onRemoteMove@1:73.0", "onProgress@1:73.0", "onState=ended"]
  check(ended(told: 73) == ["onState=ended"],
        "a remote skip off the queue told its place as it was made: the last file's end is not told twice")
  check(ended(told: 60) == toEnd && ended(told: 70) == toEnd && ended(told: 73, file: 0) == toEnd,
        "one told elsewhere moves to the last file's end, then ended")
  check(ended(told: 100) == toEnd, "so does one told past the end, the length not known yet as it was made")
  check(ended(told: nil) == ["onState=ended"], "a natural end tells ended alone")
  check(ended(told: 60, duration: 0) == ["onState=ended"],
        "with no known length there is no end to move to: ended alone")
}

// MARK: - A seek still landing (fe#724)

do {
  func rewind(_ max: Double, _ pausedFor: Double, seekOut: Bool = false) -> Double? {
    TransportReports.resumeRewind(max: max, pausedFor: pausedFor, seekOut: seekOut)
  }
  check(rewind(10, 4) == 4 && rewind(10, 60) == 10, "a play steps back as long as the pause, up to the most")
  check(rewind(0, 60) == nil && rewind(10, 0.5) == nil, "not with it off, nor after a blink")
  check(rewind(10, 60, seekOut: true) == nil, "never over a seek still on its way, whoever made it")

  func at(_ index: Int, _ position: Double) -> ClipTarget { ClipTarget(fileIndex: index, position: position) }
  check(TransportReports.landed(at(1, 74.4), told: at(1, 74.4)) && TransportReports.landed(at(1, 73.6), told: at(1, 74.4))
        && TransportReports.landed(at(1, 77), told: at(1, 74.4)),
        "a remote seek that lands where it was told, give or take, moves nothing more")
  check(!TransportReports.landed(at(1, 14), told: at(1, 74.4)) && !TransportReports.landed(at(1, 90), told: at(1, 74.4))
        && !TransportReports.landed(at(2, 74.4), told: at(1, 74.4)),
        "one that failed, or ran into another file, is told where it is")
}

// MARK: - A remote skip on an item not ready yet (fe#510, fe#543)

do {
  check(TransportReports.remoteSkipTarget(90, length: 60) == 60,
        "a remote skip past a file's end lands at that end, last file or not")
  check(TransportReports.remoteSkipTarget(30, length: 60) == 30, "a skip inside the file lands there")
  check(TransportReports.remoteSkipTarget(-5, length: 60) == 0, "a skip back before the start lands at it")
  check(TransportReports.remoteSkipTarget(90, length: 0) == 90
        && TransportReports.remoteSkipTarget(90, length: .nan) == 90,
        "with no known length the skip lands where asked")
}

// MARK: - A remote skip across files (fe#247)

do {
  /// A skip in a queue of files this long (0 = unknown).
  func skip(_ index: Int, _ at: Double, _ by: Double, _ lengths: [Double]) -> ClipTarget {
    TransportReports.skipPlace(index: index, position: at, by: by, count: lengths.count) { lengths[$0] }
  }
  func at(_ index: Int, _ position: Double) -> ClipTarget { ClipTarget(fileIndex: index, position: position) }
  check(skip(1, 100, -15, [60, 600, 60]) == at(1, 85) && skip(1, 100, 30, [60, 600, 60]) == at(1, 130)
        && skip(1, 15, -15, [60, 600]) == at(1, 0),
        "a skip inside a file stays in it")
  check(skip(1, 3, -15, [600, 600]) == at(0, 588) && skip(1, 0, -15, [600, 600]) == at(0, 585)
        && skip(3, 3, -15, [600, 5, 3, 600]) == at(0, 596),
        "a skip back past a file's start goes on into the file before, over short ones too")
  check(skip(0, 3, -15, [600, 600]) == at(0, 0) && skip(1, 2, -15, [5, 600]) == at(0, 0),
        "it stops at the book's start")
  check(skip(1, 3, -15, [0, 600]) == at(1, 0) && skip(1, 1.1, -15, [0, 600]) == at(1, 0)
        && skip(2, 0, -15, [0, 5, 600]) == at(1, 0),
        "a file of unknown length before is not skipped over")
  check(skip(1, 0, -15, [0, 600]) == at(0, 0) && skip(1, 1, -15, [0, 600]) == at(0, 0),
        "but a press at the start goes to its start, so none is stuck")
  check(skip(0, 590, 30, [600, 600, 600]) == at(1, 20) && skip(0, 590, 30, [600, 5, 600, 600]) == at(2, 15)
        && skip(0, 590, 30, [600, 0, 600]) == at(1, 20) && skip(0, 590, 30, [0, 600]) == at(0, 620),
        "a skip forward goes on into the file after, never over or out of one of unknown length")
  check(skip(0, 590, 30, [600, 60]) == at(1, 20) && skip(0, 590, 30, [600, 10]) == at(1, 0)
        && skip(0, 590, 30, [600, 0]) == at(1, 0),
        "from an earlier file it never reaches the last one's end")
  check(skip(1, 50, 30, [600, 60]) == at(1, 80), "off the last file's end, as ever: the player ends")
}

// MARK: - TransportReports.playerState (fe#752)

do {
  func state(_ status: AVPlayer.TimeControlStatus, asked: Bool? = nil, playedOut: Bool = false,
             failed: Bool = false, startWaits: Bool = false) -> String? {
    TransportReports.playerState(status, asked: asked ?? (status != .paused), playedOut: playedOut,
                                 failed: failed, startWaits: startWaits)
  }
  let waiting = AVPlayer.TimeControlStatus.waitingToPlayAtSpecifiedRate
  check([waiting, .playing, .paused].allSatisfy { state($0, playedOut: true) == nil }
        && state(waiting, playedOut: true, startWaits: true) == nil,
        "a queue that played out reports nothing after ended, whatever its player still wants")
  check(state(.playing) == "playing" && state(waiting) == "loading" && state(.paused) == "paused",
        "with an item the player's own state is told, a stall as loading")
  check(state(.playing, asked: false) == "paused" && state(waiting, asked: false) == "paused"
        && state(.paused, asked: true) == "loading"
        && state(.playing, asked: false, startWaits: true) == "loading",
        "a status that lags the play or pause asked for is not told: paused stays paused, a play is on its way")
  check(state(.paused, failed: true) == "loading" && state(.paused, startWaits: true) == "loading",
        "a failed item, or a play waiting for its start seek, is loading, not paused")
  check(state(.playing, failed: true) == "loading",
        "a damaged file that still sounds, or runs on in silence, is on its way to an error (fe#753)")
  let deadLast = TransportReports.runOut(failed: true, reached: true, left: 0) == .ended
  check(!deadLast && state(waiting, playedOut: deadLast, failed: true) == "loading"
        && state(.paused, playedOut: deadLast, failed: true) == "loading",
        "a queue whose last file failed is a dead stream, not the book's end")
  check(!TransportReports.started(.playing, seekWaits: false, ready: false)
        && !TransportReports.started(.playing, seekWaits: true, ready: true)
        && !TransportReports.started(waiting, seekWaits: false, ready: true)
        && TransportReports.started(.playing, seekWaits: false, ready: true),
        "a play asked for has begun once its item is ready and its start seek landed (fe#753)")
  func still(_ s: AVPlayer.TimeControlStatus, _ playedOut: Bool, _ failed: Bool) -> Bool {
    TransportReports.standsStill(s, playedOut: playedOut, failed: failed)
  }
  check(still(waiting, true, false) && still(waiting, false, true) && still(.paused, false, true)
        && !still(waiting, false, false) && !still(.playing, false, true),
        "the end of the queue and a file that failed stand still; a stall, or a damaged file that sounds, does not")
}

// MARK: - TransportReports.runOut (fe#753)

do {
  /// A book of `files` files played from the first to where the engine stops, as the engine drives
  /// it: `loads` says whether the nth load (0 first) of a file succeeds. The files heard, the
  /// loads each took and what the queue stands at.
  func play(_ files: Int, loads: (Int, Int) -> Bool) -> (heard: [Int], tries: [Int], at: TransportReports.RunOut) {
    var heard: [Int] = [], tries = Array(repeating: 0, count: files), given = 0, reached = 0
    func load(_ file: Int) -> Bool { tries[file] += 1; return loads(file, tries[file] - 1) }
    given = 1
    var ready = load(0)
    while true {
      if ready {
        // The file plays with the one after it waiting behind it, and the player goes on into that
        // one, unless it failed.
        heard.append(reached)
        if given < files {
          given += 1
          if load(given - 1) { reached += 1; continue }
          ready = false
        }
      }
      switch TransportReports.runOut(failed: !ready, reached: reached == given - 1, left: files - given) {
      case .next: given += 1
      case .again: break
      case let end: return (heard, tries, end)
      }
      reached = given - 1
      ready = load(reached)
    }
  }
  let whole = play(5) { _, _ in true }
  check(whole.heard == [0, 1, 2, 3, 4] && whole.tries == [1, 1, 1, 1, 1] && whole.at == .ended,
        "a book whose files load plays to its end, each loaded once")
  let dead = play(5) { file, _ in file != 2 }
  check(dead.heard == [0, 1] && dead.tries == [1, 1, 2, 0, 0] && dead.at == .failed,
        "a file that fails twice stops the book there, and nothing behind it is ever loaded")
  let blip = play(5) { file, n in file != 2 || n > 0 }
  check(blip.heard == [0, 1, 2, 3, 4] && blip.at == .ended,
        "one that failed ahead of time and loads as it is reached plays on")
  check(play(3) { file, _ in file != 0 } == ([], [1, 0, 0], .failed),
        "the first file, or the one a skip goes to, is tried once: that failure is told")
  check(play(3) { file, _ in file != 2 } == ([0, 1], [1, 1, 2], .failed),
        "a last file that fails is no end of the book (fe#752)")
  check(TransportReports.runOut(failed: false, reached: true, left: 2) == .next,
        "a file that ended before the next was given goes on into it")
}

// MARK: - TransportReports.place (fe#752)

do {
  check(TransportReports.place(59.97, length: 60, playedOut: true) == 60
        && TransportReports.place(59.97, length: 0, playedOut: true) == 59.97,
        "a queue that played out is at its last file's end, or where that file stopped")
  check(TransportReports.place(12, length: 60, playedOut: false) == 12
        && TransportReports.place(.nan, length: 60, playedOut: false) == 0,
        "before that the item's own time is the place, 0 until it has one")
}

// MARK: - TransportReports.state (fe#723)

do {
  var resuming = true
  let told = ["loading", "playing", "playing"].map {
    TransportReports.state($0, resuming: &resuming)["resumed"] as? Bool ?? false
  }
  check(told == [false, true, false] && !resuming,
        "the first playing after a call says the engine resumed by itself, once")
  resuming = false
  check(TransportReports.state("playing", resuming: &resuming)["resumed"] == nil,
        "a pressed play says nothing")
}

// MARK: - InterruptionResume (fe#753)

do {
  let end = Date(timeIntervalSince1970: 0)
  /// Does the book play once a call ends that began with it `playing`, after `during`? It was on
  /// headphones or not (`from`), and would sound there or not (`to`) at the end.
  func plays(_ playing: Bool, from: Bool = false, to: Bool = false, shouldResume: Bool = true,
             _ during: (inout InterruptionResume) -> Void = { _ in }) -> Bool {
    var call = InterruptionResume()
    call.began(playing: playing, onHeadphones: from)
    during(&call)
    return call.ended(shouldResume: shouldResume, onHeadphones: to, at: end)
  }
  check(plays(true), "a call on a playing book plays it on")
  check(!plays(false), "a book paused before the call, or the charging chime, stays paused")
  check(!plays(true, shouldResume: false), "an end that does not say so resumes nothing")
  check(!plays(true) { $0.paused() }, "a pause or a stop during the call stands after it")
  check(!plays(true) { $0.loaded(sameBook: false) }, "another book loaded during the call does not start")
  check(plays(true) { $0.loaded(sameBook: true) }, "the same book, loaded again as its download ended, plays on")
  check(!plays(true) { $0.began(playing: false, onHeadphones: false) },
        "a second call that begins during the first finds the book paused")
  check(plays(true, from: true, to: true), "a book on headphones plays on there")
  check(plays(true, from: true, to: true) { $0.headphonesGone() },
        "headphones the call took over and gave back play the book on")
  check(!plays(true, from: true), "headphones gone by the end: the book never starts out loud")
  check(!plays(true) { $0.headphonesGone() },
        "nor when they were told gone, the route read as the call began being the call's own")
  check(plays(true, to: true), "headphones put on during the call play the book on")
  check(!plays(true, from: true, to: true) { $0.headphonesGone(); $0.paused() },
        "a pause after the headphones went stands")
  var call = InterruptionResume()
  check(!call.ended(shouldResume: true, onHeadphones: true, at: end), "an end that never began plays nothing")
  call.began(playing: true, onHeadphones: false)
  check(!call.ended(shouldResume: false, onHeadphones: false, at: end)
        && !call.ended(shouldResume: true, onHeadphones: false, at: end), "a call that is over holds nothing")

  /// The book was on headphones, and the route still names the speaker as the call ends. Does it
  /// play once they are back, `after` seconds later?
  func playsBack(after: TimeInterval, shouldResume: Bool = true,
                 _ meanwhile: (inout InterruptionResume) -> Void = { _ in }) -> Bool {
    var call = InterruptionResume()
    call.began(playing: true, onHeadphones: true)
    if call.ended(shouldResume: shouldResume, onHeadphones: false, at: end) { return false }
    meanwhile(&call)
    return call.routeChanged(onHeadphones: true, at: end + after)
  }
  check(playsBack(after: 1), "headphones back a moment after the call play the book on")
  check(playsBack(after: 1) { _ = $0.routeChanged(onHeadphones: false, at: end) },
        "another route change before they are back ends nothing")
  check(!playsBack(after: 60), "headphones put on later start nothing")
  check(!playsBack(after: 1, shouldResume: false), "nor after an end that does not say so")
  check(!playsBack(after: 1) { $0.paused() }, "nor after a pause meanwhile")
  check(!playsBack(after: 1) { $0.began(playing: false, onHeadphones: false) }, "nor into the next call")
  check(!playsBack(after: 1) { _ = $0.routeChanged(onHeadphones: true, at: end) }, "and once only")
}

// MARK: - TrackKeys (fe#247)

do {
  func press(_ next: Bool, _ keys: String, inCarPlay: Bool = false) -> Double? {
    TrackKeys.skip(next: next, headphoneKeys: keys, inCarPlay: inCarPlay, forward: 30, back: 15)
  }
  check(press(true, "skip") == 30 && press(false, "skip") == -15,
        "headphones' next and previous skip by the skip lengths")
  check(press(true, "chapter") == nil && press(false, "chapter") == nil,
        "they step by chapter where the listener chose it")
  check(press(true, "skip", inCarPlay: true) == nil && press(false, "skip", inCarPlay: true) == nil,
        "CarPlay's next and previous stay chapter buttons")
  check(press(true, "") == 30, "a value it does not know skips, the default")
}

print("\(checks - failures)/\(checks) checks passed")
if failures > 0 { exit(1) }
