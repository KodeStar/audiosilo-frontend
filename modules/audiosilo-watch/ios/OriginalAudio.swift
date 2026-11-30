import AVFoundation

/// A folder book reports only its first file's codec. Inspect the other files as media assets
/// before offering the originals. Loading track descriptions does not start a player.
enum OriginalAudio {
  static func isAAC(_ url: URL, headers: [String: String]) async -> Bool {
    let asset = AVURLAsset(url: url, options: headers.isEmpty ? nil : ["AVURLAssetHTTPHeaderFieldsKey": headers])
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
}
