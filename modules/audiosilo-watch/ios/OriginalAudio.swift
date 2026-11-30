import AVFoundation

/// A folder book reports only its first file's codec. Inspect the other files as media assets
/// before offering the originals. Loading track descriptions does not start a player.
enum OriginalAudio {
  /// How long one file's header read may take. Past it the file counts as not AAC and its
  /// loading is cancelled, so a slow or silent server holds no request open (the phone's
  /// `PART_CHECK_MS` is the backstop past the bridge).
  static let TIMEOUT: TimeInterval = 10

  static func isAAC(_ url: URL, headers: [String: String], timeout: TimeInterval = TIMEOUT) async -> Bool {
    let asset = AVURLAsset(url: url, options: headers.isEmpty ? nil : ["AVURLAssetHTTPHeaderFieldsKey": headers])
    let answer = Answer()
    return await withCheckedContinuation { continuation in
      answer.continuation = continuation
      let timer = Task {
        try? await Task.sleep(nanoseconds: UInt64(timeout * 1_000_000_000))
        // The read answered first (and cancelled this sleep), or the loads are cancelled now.
        if answer.give(false) { asset.cancelLoading() }
      }
      Task {
        answer.give(await readsAAC(asset))
        timer.cancel()
      }
    }
  }

  private static func readsAAC(_ asset: AVURLAsset) async -> Bool {
    do {
      guard try await !asset.load(.hasProtectedContent) else { return false }
      let tracks = try await asset.loadTracks(withMediaType: .audio)
      guard !tracks.isEmpty else { return false }
      for track in tracks {
        let formats = try await track.load(.formatDescriptions)
        guard !formats.isEmpty, formats.allSatisfy({ description in
          switch CMFormatDescriptionGetMediaSubType(description) {
          case kAudioFormatMPEG4AAC, kAudioFormatMPEG4AAC_HE, kAudioFormatMPEG4AAC_HE_V2: return true
          default: return false
          }
        }) else { return false }
      }
      return true
    } catch {
      return false
    }
  }

  /// The first of the read and the timeout answers; the other is ignored.
  private final class Answer: @unchecked Sendable {
    private let lock = NSLock()
    var continuation: CheckedContinuation<Bool, Never>?

    @discardableResult
    func give(_ value: Bool) -> Bool {
      lock.lock()
      let waiting = continuation
      continuation = nil
      lock.unlock()
      waiting?.resume(returning: value)
      return waiting != nil
    }
  }
}
