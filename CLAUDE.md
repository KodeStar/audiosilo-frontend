# AudioSilo Frontend - project guide

The audiobook **player** frontend for **audiosilo-server** (a self-hosted Go
audiobook server at `~/dev/audiosilo/audiosilo-server`). One Expo / React Native codebase
shipping to **web PWA + iOS + Android**. The design system is **Stacks** (the player
redesign): [STYLEGUIDE.md](STYLEGUIDE.md) is authoritative for tokens, type, components and
voice. Screens still carry the layouts ported from the old Nuxt client
(`~/dev/audiosilo-old`) until their redesign phase.

Full roadmap and milestone status: [docs/PLAN.md](docs/PLAN.md). M1–M2 complete;
**M3 (offline downloads)** shipped (`src/downloads/` - `engine.native.ts`/
`engine.web.ts`/`store.ts`, a `(app)/(offline)/downloads` route, and the
`download-control` component); **M4 (PWA / service worker)**
shipped (`public/sw.js`, `public/manifest.json`, `src/lib/register-sw{,.web}.ts`).
Several features have landed since the original plan: **demo mode**, **favourites**,
**self-service password**, and **i18n** (`src/i18n/`). M5 (release/store) is the main
remaining track.

## Model routing (every session follows this)

Work runs through the workspace `/ship` skill (`~/dev/audiosilo/.claude/skills/ship/`):
the main session plans, decides and checks; fresh agents (`ship-implementer`,
`ship-reviewer`, `ship-deep-reviewer`, `ship-verifier`) do the reading, writing,
reviewing and live verification, so the large main context is never what reviews or
edits code. Which model each agent runs on is pinned in its definition
(`~/dev/audiosilo/.claude/agents/`), not here.

## Stack
- **Expo SDK 58** (expo 58.0.23), **React Native 0.88** (new architecture), **React 19.3**, **Expo Router** (file-based, in `src/app`), **Jest 30**.
- **Uniwind** (Tailwind v4) for styling - `className` on core RN components, on every platform. No
  `tailwind.config.js`: the theme is CSS in `src/global.css`; colour tokens are generated into it
  from `src/theme/tokens.json` (see Styling below). Replaced NativeWind v4 in player-redesign Phase 0a.
- **TanStack Query** (server state) + **Zustand** (session + player state).
- **Custom native playback module** (`modules/audiosilo-player`, a local Expo
  module): **AVQueuePlayer** on iOS, **Media3/ExoPlayer** on Android. **HTML5 Audio +
  Media Session** on web. (This replaced react-native-track-player - that dep is gone;
  ignore any older doc that still names it.)
- **Icons**: FontAwesome Pro 7 glyphs **vendored as raw SVG** in
  `src/components/ui/icon-data.ts` and drawn with `react-native-svg` - the app has
  **no `@fortawesome/*` dependency** (so no token to build). To add/change an icon,
  edit `scripts/glyphs/manifest.mjs` and regenerate (see `scripts/glyphs/README.md`).
- **expo-secure-store** for the session token and the credentials kept beside it (the calendar
  link, proxy headers) (`src/lib/secure-store.ts`; on iOS in an
  after-first-unlock keychain service, so CarPlay can start a book on a locked phone: see Car
  below); **AsyncStorage** for everything else.
- **expo-widgets** for the iOS home screen widget and the sleep timer Live Activity
  (`src/widgets/`, see Widgets below).

## ⚠️ Environment gotchas (read before running)
- **Node 24 required.** RN 0.88 needs ^22.13 || ^24.3, and the Expo CLI's env-file loader
  uses `util.parseEnv` (Node ≥20.12) - older Node crashes once a `.env` exists.
  This machine's default `node` (`/usr/local/bin/node`) is old; use nvm's 24:
  `export PATH="$HOME/.nvm/versions/node/v24.16.0/bin:$PATH"` (or set the nvm default).
- **No FontAwesome token needed to build.** Icons are vendored SVG
  (`src/components/ui/icon-data.ts`), so `npm install` pulls nothing private. A
  FontAwesome Pro token (`FONTAWESOME_NPM_AUTH_TOKEN`) is only needed to
  **add/regenerate** an icon via the isolated generator in
  `scripts/glyphs/` (its own `package.json`/`.npmrc`) - see `scripts/glyphs/README.md`.
- **Native runs need a dev build, not Expo Go** (the `audiosilo-player` module, svg,
  secure-store are native): `npx expo prebuild` then `npx expo run:ios` / `run:android`.
  **Editing native code under `modules/audiosilo-player/{ios,android}` requires a full
  rebuild** (`run:ios`/`run:android`) - a Metro/JS reload won't pick it up.
- **iOS build carries TWO Xcode 26+ / Expo 58 workarounds (both were load-bearing on Expo 56,
  a device link verified green with them, red without; whether Expo 58 still needs them is an
  open follow-up, so keep both).** `ios/` is gitignored (CNG), so both
  live in config so `expo prebuild` preserves them - never hand-edit `ios/` for these.
  1. **SwiftUICore autolink (`plugins/withXcode26SwiftUICoreFix.js`).** On the iOS 26 SDK,
     `import SwiftUI` (pulled in transitively by ExpoModulesCore, so effectively every Expo
     module + the generated `ExpoModulesProvider`) makes the compiler emit a direct
     `-framework SwiftUICore` autolink. Xcode 26's linker rejects it (`cannot link directly
     with 'SwiftUICore' ... not an allowed client` -> `ld` error 65) because the app isn't on
     `SwiftUICore.tbd`'s `allowable_clients` list - and it rejects BOTH the implicit autolink
     and an explicit `-weak_framework` (don't reach for weak-linking; it doesn't work). The
     plugin instead **suppresses** the autolink with `-disable-autolink-framework SwiftUICore`
     (`-Xfrontend`) on the app target *and* every pod (a Podfile `post_install` loop), so the
     symbols resolve through SwiftUI's re-export (SwiftUI *is* an allowed client). It also
     sets `ENABLE_DEBUG_DYLIB = NO` (Xcode 26's Debug `AudioSilo.debug.dylib` hits the same
     wall; RN doesn't use SwiftUI previews).
  2. **Build React Native from source (`expo-build-properties` -> `ios.buildReactNativeFromSource: true`).**
     Expo 56+ defaults to a **prebuilt** React core (`RCT_USE_PREBUILT_RNCORE`; RN 0.87 reworked
     its headers, untested here), but on Expo 56 that
     prebuilt `React.xcframework` doesn't export the Fabric renderer symbols
     (`facebook::react::Props`/`BaseViewProps`/`YogaStylableProps`/`Sealable`/`DebugStringConvertible`)
     that source-built `RNSVG`/`RNScreens`/`RNGestureHandler` link against -> undefined-symbol
     `ld` failure. Building RN from source restores the exported symbols. `pod install` then
     also builds Expo modules from source (precompiled modules require the prebuilt core), so
     builds are slower but correct. Do not re-enable the prebuilt core without confirming the
     Fabric symbols are exported.
- **Android release builds run R8** (`expo-build-properties` `android.enableMinifyInReleaseBuilds`
  + `android.enableShrinkResourcesInReleaseBuilds`; Play flags unoptimised DEX). A release-only
  ClassNotFound/NoSuchMethod crash gets a keep rule in `android.extraProguardRules` (one comment
  per rule saying what it keeps); a resource looked up only by name needs a `tools:keep` from a
  config plugin. Never turn minify off. The AAB carries the mapping for Play; for an APK, keep
  that build's `android/app/build/outputs/mapping/release/mapping.txt` to retrace.
- **The Android window does not resize for the keyboard** (edge to edge, since SDK 56): an overlay or a
  bottom-anchored panel must lift itself (`useKeyboardAvoidance`, Styling below), and only a device
  run shows it; neither jest nor the web build has a software keyboard.
- **Web dev needs CORS**: set `cors_origins` in the server config to the web origin
  (e.g. `http://localhost:8081`), or serve same-origin. Self-signed TLS may need
  trusting / `tls.mode: autocert`.
- Run tool commands from the **repo root** (a stray `cd` into `node_modules`
  persists between Bash calls and breaks Expo's config resolution).

## Commands
```sh
npm run web                 # expo start --web (testable without a dev build)
npm run ios / npm run android
npx tsc --noEmit            # typecheck (strict; must stay clean)
npm run lint                # eslint flat config (eslint-config-expo + prettier); an unused variable is an error
npm run knip                # unused files, exports and dependencies (knip.json); CI reports it, does not gate on it
npm test                    # colour-token drift + generator tests + style guards (scripts/check-styles.cjs), then jest-expo (npm test -- --coverage for coverage)
npm run test:watch          # the watch app's Core and APIClient tests (SwiftPM, watch-core/; skips without swift)
npm run test:wear           # the Wear OS app's Core tests (Gradle, wear-core/; skips without a JDK)
npm run format              # prettier --check . (CI-gated; fails on unformatted files)
npx prettier --write .      # auto-fix formatting locally before committing
npx expo export -p web      # bundle smoke test (run after meaningful changes)
npm run gen:tokens          # regenerate colour tokens after editing src/theme/tokens.json
npm run wire:sync           # copy the server's wire goldens into src/api/__wire__ (then the parity test checks types.ts)
npm run wire:check          # the copy still matches the server commit it pins (CI-gated; -- --server <dir> reads a checkout, not GitHub)
```

**Before a change is done, run `npx tsc --noEmit && npm run lint && npm run format && npm test`**
(after a dependency change also `npx expo install --check && node scripts/check-native-dupes.mjs`)
- CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) gates all of them (the Expo SDK
pins, one copy of each native module, typecheck, lint, **prettier `--check`** via the `format`
script, `wire:check`, test) on every PR/push.
`.nvmrc` pins Node `24.16.0`,
which CI reads via `node-version-file`; keep the lockfile committed in sync (regenerate
with `npm install` after changing deps).

> Before adding code, read the workspace **[CODE-HEALTH.md](../CODE-HEALTH.md)** -
> Definition of Done + the recurring drift patterns (wire-contract drift, dead
> exports, stale docs, untested modules) a full review found. Especially: change
> the wire format → change **both** repos **and** add a test on both sides.

## Documentation

The product docs live in [`../audiosilo-docs`](../audiosilo-docs/) (Docusaurus:
User Guide + Developer Docs, generated screenshots). **Updating them is part of
Definition of Done**: a change here that touches player behaviour, screens/
strings, or the wire contract updates the affected pages in the same logical
change - for this repo that's chiefly `docs-users/listening/**` and
`docs-developers/frontend/**`, plus regenerated `web-player/` screenshots
(`audiosilo-docs/screenshots/run.sh`) when the UI changes. Mapping table:
`audiosilo-docs/docs-developers/contributing/documentation.md`. Docs gate:
`npm run build` in audiosilo-docs.

## Reference: CONVENTIONS.md (read on demand)

These topics live in [CONVENTIONS.md](CONVENTIONS.md), not here, to keep this file small.
**Before changing code a topic below covers, read its entry** (`grep -n '<topic>'
CONVENTIONS.md`, then Read that range). When you add or change a rule, edit it there and
keep this index in step (one line per topic).

- **Architecture & conventions**
  - Server display names
  - Wire parity (the server's goldens)
  - `AUTH_STORAGE_VERSION`
  - `CACHE_STORAGE_VERSION`
  - Startup cache (web)
  - Startup queries (web)
  - Web start (the split build)
  - Web start scripts compiled off the main thread
  - Cache reads at render (the React Compiler)
  - Proxy headers (fe#167)
  - `mayActFor(cid)`
  - Routes carrying `?connection=`
  - Route params are decoded once
  - Nobody chosen
  - Switching
  - The PIN's authority is the secure store
  - A document that can't be read
  - Wire
  - Refusals
  - Naming the owner
  - Signing a member in here
  - Kids
  - The Household page
  - Wire
  - Hooks
  - The gate
  - Surfaces
  - Player modules registry
  - Module flags are mirrored
  - Slots
  - Podcasts
  - Find on LibriVox
  - The fetch watcher (a followed LibriVox fetch outlives the page)
  - The ebook reader
  - An ebook written from the narration
  - One session setup
  - The bytes and the place together
  - Read-along
  - Following the narration in the player
  - Bookmarks made offline wait on the device (fe#356)
  - Upcoming releases
  - The upcoming calendar
  - E-readers (KOReader)
  - The module's surface
  - Remote moves vs the resume floor
  - The iOS engine is split into files
  - Android: a `MediaLibraryService` with chapter controls (Audible parity)
  - Next / previous track (headphones, media keys: skip or chapter)
  - Smart speed and Voice boost
  - The download hot-swap plays on from intent, not from `playing`
  - Native counts go through `nativeNumber`
  - Downloads store absolute file URIs
  - Stream the file, not the book
  - Whole-book timeline
  - An engine's file length is not the book's
  - Start playback only after chapters/files have loaded
  - The listener's last press wins over a start still being looked up
  - Never navigate while the app is in the background
  - The periodic save's pace
  - Off screen, a tick is not redrawn
  - Never restart an in-progress book from 0
  - The replay guard (legacy PUT path)
  - A loaded book picks up another device's place
  - Listening sync
  - One tab plays at a time (web)
  - Stall → error watchdog lives in shared JS
  - Why not interpret engine events
  - A browser autoplay refusal is a pause, not an error
  - A failed start says why (`PlaybackStartError`)
  - A web load ignores its own first `timeupdate`
  - Server media loads in CORS mode on web
  - The web engine's file advance is not a pause
  - JS decides what the car lists
  - `car-controller.ts`
  - `src/playback/book-source.ts`
  - Auto sleep stays off in the car
  - Android Auto
  - CarPlay and the UIScene life cycle
  - Tokens on a locked phone
  - Apple Watch app (`targets/watch/`: Swift ports, Foundation-only Core, one WCSession delegate, before the first unlock, the watch scheme, the player, spans and background sync, sign-out, whose a 401 is, no token to an address not proven, a redirect takes no body or token elsewhere (both watches), the phone's side `modules/audiosilo-watch` + `src/watch/` (iOS, and Android's Wear OS link), the watch in Downloads and `remove`, DEBUG launch variables)
  - Wear OS app (`wear/` + `wear-core/`: build wiring and AUDIOSILO_NO_WEAR, the Core boundary and what is not ported, BookWorker downloads and the Wi-Fi wait, TokenStore, sign-in, the Data Layer contract with receipts, PhoneLink, playback and the speaker question, sync triggers and SyncWorker, the debug sign-in, build and test)
  - A route, not a second player (decision 7)
  - The receiver never gets the session token
  - Generations
  - Foreign media
  - Transcoded streams
  - Primitives are react-native-reusables
  - The keyboard over a bottom-anchored overlay
  - Web keyboard (Space)
  - Dependency patches (`patches/`, `patch-package`)
  - Expo SDK pins, and one copy of each native module
  - Colour tokens are the Stacks semantic tokens, with ONE source, `src/theme/tokens.json`
  - Fonts (Stacks)
  - `<Text>` variants are the Stacks type roles
  - rem is 14px on native
  - Large text (`text-scale.ts`, the 1.3 threshold, capped controls, web twins of px text)
  - Touch targets (44, 48 dp on Android)
  - Screen-reader semantics (heading levels, modal sheets, toast timing, lists)
  - Theme
  - Conflicting classes are not de-duplicated
  - Web cascade layers
  - `className` only works on React Native's own components
  - Native shadows
  - The pushing tab owns a detail page
  - Cold deep link owner = Home
  - Tab presses from our chrome dispatch `JUMP_TO`
  - The navigation container is read through `src/lib/router-ref.ts`
  - Navigation at mount uses `useRouter()`
  - Web: `<TabSlot/>` stays at a FIXED ancestor path at every width
  - The You hub is the Me tab's ROOT
  - Settings is a page of the array group
  - A tab page's scroller is `TabPageScroll`
  - Every page names the browser tab (web)
  - Keep the next books ready
  - Keep the latest episodes
  - The session decline mark
  - One choke point
  - Kept files
  - Web
  - Changed chapters
  - Read-along offline
  - Offline companion
  - Seek lock (the padlock: every control that moves the player's place goes through `seek-lock.tsx`)
  - Full player
  - Previously on
  - Command palette (web only)
  - Up next
  - Search
  - Profile menu
  - Toasts
  - The device's online signal
  - Offline states
  - The kept `/server` answer
  - Banners

## Layout
```
src/app/            Expo Router routes ((app) tab groups, connect/, player + finished modals)
src/api/            client.ts, types.ts, hooks.ts (React Query), provider.tsx
src/playback/       PlaybackService + web/native engines, store, book-queue, book-source, progress-sync, effects, time-saved
src/car/            CarPlay + Android Auto JS: snapshot model, car sync controller, headless task, native seam
src/cast/           Chromecast: the routed service, the cast engine, cast tokens, native + web drivers
src/widgets/        iOS widget + sleep timer Live Activity ('widget' functions, model, sync)
src/watch/          the phone's side of the watch: message model, link (no-op off iOS), store, Send to watch
src/downloads/      offline downloads: native/web engines + store (sibling of playback)
src/reader/         the ebook reader's hosts (web iframe, app WebView), EPUB file + chunks, protocol, reading place queue
src/modules/        player modules (Bridge Phase 2a): the registry (empty) + the slot wrapper; NOT the root modules/
src/components/      ui/ (primitives + Icon), shell/ (tabs, top bar, dock, headers, palette), layout/ (banners, ContentScope), player/, book/ (the book page), annotations/ (bookmark + note rows, editors), journal/, you/ (the You hub: stats/, year/), settings/ (Settings panes), account/ (the account page), connect/ (onboarding), library/ (covers, Library modes, book actions), home/, series/ (series + people pages), search/, upnext/, downloads/, profiles/ (people, PIN, Household), kids/ (kids mode), house/ (listening in the house), librivox/ (Find on LibriVox, admin)
src/stores/         Zustand: session, profiles, search, settings, series-orderings, library-selection
src/i18n/           i18next setup, language provider, catalogs (English bundled eagerly; the rest load on use, native via require, web via import), locale JSONs (locales/)
src/theme/          tokens (tokens.json source -> generated tokens.ts) + ThemeProvider
src/lib/            storage (+ storage-keys), secure-store, bootstrap (launch steps), storage + identity migrations, connection-id, profile-pin, sha256, native-intent, device, paths, format, register-sw
reader/             the reader document's source + vendored foliate-js; `npm run reader:build` -> public/reader.html + src/reader/reader-html.native.ts
modules/audiosilo-player/   the native playback module (ios/ Swift, android/ Kotlin, src/ its TS surface)
modules/audiosilo-watch/    the phone's watch link: WatchConnectivity on iOS (the single WCSessionDelegate), the Wear Data Layer on Android (WearLink, the single Data Layer user)
targets/watch/      the Apple Watch app (Swift, not bundled by Metro): Core/ (Foundation-only ports of the player's rules), Net/, Storage/, Phone/, Playback/, UI/
watch-core/         SwiftPM package over targets/watch/Core and Net/APIClient.swift (symlinks), so their tests run on the host
wear/               the Wear OS app (Kotlin, Compose for Wear M3; Gradle module :wear wired by withWearApp): storage/, net/, phone/, playback/, ui/, AppModel; src/debug the debug sign-in
wear-core/          pure Kotlin/JVM rules for the Wear app (ports of targets/watch/Core + downloads), its own Gradle build and JUnit tests
plugins/            config plugins: withCast, withCarPlay, withWatchScheme, withWearApp, withXcode26SwiftUICoreFix (+ widgets-entitlements.test.ts)
index.ts            app entry: registers the car task, then expo-router/entry
```

@AGENTS.md
