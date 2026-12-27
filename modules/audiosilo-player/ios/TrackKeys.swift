// What a next / previous track press does (fe#247). Headphones, a keyboard's media keys and the
// lock screen all send these commands, and so do CarPlay's chapter buttons. Pure, so the host
// self-check covers it (SelfCheck/run.sh).
enum TrackKeys {
  /// How far the press skips, in seconds (negative = back), or nil to step by chapter: the
  /// listener's choice (`headphoneKeys`, "skip" unless "chapter"), always by chapter while the
  /// sound plays through CarPlay (`inCarPlay`). A car on plain Bluetooth sends what headphones
  /// send, so it follows the choice.
  static func skip(next: Bool, headphoneKeys: String, inCarPlay: Bool,
                   forward: Double, back: Double) -> Double? {
    if inCarPlay || headphoneKeys == "chapter" { return nil }
    return next ? forward : -back
  }
}
