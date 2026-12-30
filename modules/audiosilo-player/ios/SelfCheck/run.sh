#!/bin/sh
# Compile and run the host self-check for the iOS engine's pure Swift parts (the lock screen's
# chapter-clip maths; Voice Boost's DSP on synthetic signals and on `say` speech; the car covers'
# re-rooting into the current app container; which of a track's headers go where, fe#295; what
# an emptied queue reports, fe#510; what a seek still landing allows, fe#724; a play it
# resumed by itself, fe#723; whether a call's end plays the book on, fe#753; what the player's own state and place are told as, fe#752; what follows
# a player out of items, a failed file included, fe#753; what a next / previous track press does,
# fe#247).
# Needs only the Xcode toolchain (no simulator). Usage: modules/audiosilo-player/ios/SelfCheck/run.sh
set -eu
here=$(cd "$(dirname "$0")" && pwd)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
xcrun swiftc -O -o "$out/selfcheck" \
  "$here/../VoiceBoostDSP.swift" "$here/../ChapterClips.swift" "$here/../CarArtworkPath.swift" \
  "$here/../AuthScope.swift" "$here/../TransportReports.swift" "$here/../TrackKeys.swift" "$here/main.swift"
"$out/selfcheck"
