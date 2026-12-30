# AudioSilo Frontend - architecture & conventions

Moved verbatim out of CLAUDE.md so it is read on demand instead of loading into
every session. CLAUDE.md keeps a one-line index of these topics.

## Architecture & conventions

**Server display names** (`src/lib/server-display-name.ts`): account switchers, account rows,
profile menus and the phone's Apple Watch card append the paired host and port only when another
saved server has the same name. Multiple accounts on one server do not create a collision. Servers
sharing a host use their full address. Stable connection and server ids never change. The phone
sends this same label in the existing `pair.server_name`, so the watch's account text agrees after
Set up or Send again: built from the saved connection name (`buildPairMessage`), never the pairing
payload's fresh `server_name`, which after a rename on the server would disagree with the card
(fe#233). A label change on an already paired watch takes Send again; no token is
minted silently just to refresh a label.

**Wire parity (the server's goldens)** (`src/api/wire-parity.test.ts`, `src/api/__wire__/`,
`scripts/wire-sync.mjs`; audiosilo#96, server#347): the server records the shape of each important
player envelope (each field's JSON type, never a value) in `internal/api/testdata/wire/`, and this
repo keeps a byte copy in `src/api/__wire__/`, pinned to a server commit by `source.json`. The parity
test checks each golden against the named response type from `types.ts` that `client.ts` uses.
The matched and unmatched metadata cases each check their branch of `BookMeta`. The server
merges array elements into one shape, so the test walks the fields from each represented union
member. A missing required field, an incompatible JSON type (including `null`) or an unknown
server field fails the test. To skip a field deliberately, add its path and reason to `UNMIRRORED`.
The test also reports unused entries and goldens without an `ENVELOPES` entry.

The parity test reads the committed copy offline. After a server wire change, run
`npm run wire:sync` and update `types.ts`. Sync fetches the server's main branch before
copying from `origin/main` (use `-- --server <dir> --ref <rev>` for another checkout or revision;
offline it warns and copies the last fetched one).
CI runs `npm run wire:check` to compare git blob ids at the pin and report any difference.
It also warns (never fails) when server main has at least 50 commits beyond the pin, or when it
can't tell. `-- --server <dir>` reads the pinned commit from a checkout instead of GitHub, and
counts from that checkout's last fetched `origin/main`.

**Path is identity, scoped by connection.** All content is addressed by
`(library_id, rel_path)`, never a DB id, and every content call passes
`?path=<rel_path>`. But the app is **multi-connection** (signed in to several
servers at once, and two servers can each have a "library 1"), so **durable/cache
client state is additionally scoped by connection id**: React Query keys (`qk.*`),
the downloads registry + on-disk/Cache-API files, the progress mirror + offline
replay queue, and browse scroll memory all key on `(connectionId, library_id,
path)`, not just `(library_id, path)`. Without the connection id two servers'
libraries bleed together and the offline queue could replay one server's positions
onto another. **A connection is one user on one server**, so its id is
`<server_id>.<user_id>` (`connectionIdOf`, `src/lib/connection-id.ts`; two people signed in to
one server are two connections with their own tokens, downloads, progress and cache). Never
split an id yourself, never compare one with a `server_id` (compare servers through
`serverIdOf(conn)`), and keep every id-keyed document's key in `src/lib/storage-keys.ts` (one
leaf module the launch-time migrations read without importing the stores; add a new
connection-keyed document to `ID_DOCUMENTS` in the identity migration too). The seam is `src/api/connection-clients.ts` - framework-free modules
(progress-sync, the downloads store) resolve a connection id to its `ApiClient`
(`resolveClient`) and gate on the session having hydrated (`sessionReady`) before
reading storage, without importing React; removing/signing out of a connection
**purges** its scoped state through the `onConnectionRemoved` registry in
`src/stores/session.ts`. On the web every tab does. Each tab follows the stored list, tokens
and the proxy-header sets (`followStored`, on the `storage` events of another tab's writes; a write
heard while it reads, the launch's hydrate included, has it read again) and writes the list
holding a `tabLock` the tabs share, reading it again first (`writingList`), so it never writes
its older copy over another tab's sign-in; its default connection and reconnect flags stay its
own (the default follows only once it is gone). A connection another tab's identity migration
renamed (the same token under `<server_id>.<user_id>`, `renamesIn` by `renamedIn`'s rule) has
not gone: its flag, its being the default and its own proxy set go on under the new id, the
move joins this tab's aliases (`setConnectionAliases`: the book it plays and its saves, spans
and bookmarks reach the new id, the web's files are found under the old; anything comparing a
playing book's or a queue's connection id takes either id, `sameConnection`), what this tab holds
in memory under the old id moves (`onConnectionRenamed`: a proxy's refusals of it,
`moveProxyRefusal`), and it is never left (`leaveConnection`). Before
its teardown's flush the removing tab tells the others the connection is going
(`tellOtherTabsGoing`): a tab playing through it stops and sends its place and listening while
the token works (`onConnectionGoingInOtherTab`), and the removing tab waits on it
(`GOING_ANSWER_MS` for an answer, at most `GOING_FLUSH_MS`). Once its list is written and the
token gone it tells them it is removed (`removedInOtherTab`, the same tab channel), and each
takes the stored list (its screens leave it as the list changes, as the removing tab's do),
stops playing through it first (`onConnectionRemovedInOtherTab`,
`playback/removed-in-other-tab.ts`; a tab with no book loaded through it has nothing to stop,
and stays off the span lock the tabs share) and runs the same cleanups over its own copies.
Not when the token is back (signed in again before the word arrived; no cleanups when it is
back once the tab stopped playing).
A tab stops as soon as the stored list drops the connection (`applyStored` ->
`leaveConnection`, one stop at a time), the word or not: a tab held while another removed it
hears the list first. Never before the list changes (the stop's listening would be sent with
the revoked token; on a server without `listening_sync` the player's own client PUTs the place
either way, and is refused), so a screen can render once through a connection that is
gone while the player still holds its book: `ConnectionScope` renders nothing then, never a
`useApi()` throw (`keepWhenGone` keeps content that says so itself: the companion and its Text
chip, which a download plays on with). The cleanups still wait for the word.
The channel and the `storage` events are listened to from
`hydrate`, never at import (the static render imports the store in Node, where an open
`BroadcastChannel` holds the export's process). A stale identity a sign-in retires
(`setSession`'s `retire`) stops the same way in the tab that retired it, before its purge, and
the other tabs are told of it with the connection that replaced it (`retired`, `replacedBy`;
never as a `removed`, which a tab still on an earlier build would take as a removal and drop the
person with): each moves the person to it first (`onConnectionReplaced`), so their profile keeps
its PIN, name and kids settings. Stale
persisted state is reconciled once, before any store
hydrates, by `resetStaleStorage()` (run inside the memoised launch migration `migrateStorage()`,
`src/lib/storage-migration.ts`, which `bootstrapPlayback` (the launch steps, below) and ThemeProvider both await) along **two independent version axes** so cache churn
can never log anyone out (`{ authReset, cacheReset }`):
- **`AUTH_STORAGE_VERSION`** gates the auth wipe (connections + their secure-store session
  tokens). Session tokens never expire server-side, so wiping them is the ONLY thing that
  logs a user out and forces a re-pair. Bump it **ONLY** when the connection *identity
  scheme itself* changes AND can't be re-keyed (like v2: ids became the server-minted
  `server_id`) - a deliberate, rare, breaking act that logs **everyone** out. **Never bump it
  for a cache reason**, and not for an identity change that can be re-keyed: Phase 8's
  `<server_id>.<user_id>` ids moved every connection with the identity migration (below) and
  nobody was signed out.
- **`CACHE_STORAGE_VERSION`** gates the disposable per-server cache (downloads + the
  progress mirror/queue + the on-disk downloads root). Bump **this** for any scoped-state /
  cache schema change: it wipes that cache (it re-downloads / re-syncs from the server)
  while keeping every login intact. A pre-existing install that predates this split adopts
  the cache version silently, without wiping its downloads.
- **Startup cache (web)** (`src/api/startup-cache.ts`, `STARTUP_CACHE_KEY`): a small first-screen
  query opts in through its query options' `meta.startup`, and is then kept by its key
  (`startupMeta`), whichever reader set the query's options last. The cache keeps the signed-in
  connections' last answers under `MAX_CHARS`, including only the first page of the whole
  library grid. Signed-in device rows are stripped of addresses. A reload restores the
  answers before rendering and the first observer refreshes each one, including observers
  with `refetchOnMount: false`. Refused answers and a signed-out connection's entries are
  cleared. Storage resets clear the document, and a different app or document version is
  discarded. Per-book details stay out. The compact copies of books on progress rows let Home
  title those rows offline. Native uses its in-memory query cache.
- **Startup queries (web)** (`src/components/shell/startup-queries.ts`,
  `startup-gate{,.web}.tsx`): once the router selects the first signed-in destination,
  `AuthGate`'s `StartupGate` asks for the missing queries that page uses (it alone reads the
  route, so the gate around the shell never renders again per navigation). Connect, demo and the profile picker
  hold the underlying Home until the destination is known. A direct player or reader link
  warms the shell. Startup query options identify the page
  and the capability a read needs. Home warms its shelves, This week, stats, the selected
  queue and household settings. The Library grid waits for the selected library's kind
  before asking for its first page of books. The wait ends as soon as its reads settle or
  after `STARTUP_WAIT_MS` (200 ms). Native screens mount without this wait.
- **Web start (the split build)**: the web export uses Expo Router async routes (`app.json`
  `asyncRoutes: { web: "production", default: false }`; native and `npm run web` stay one
  bundle), so a page's chunk loads when it is first opened and each page's static HTML names
  only its own chunks. Expo Router still evaluates EVERY `_layout` file of a group to read its
  settings, the plain one as well as the platform one: `src/app/(app)/_layout.tsx` only
  re-exports `NativeAppShell` (`components/shell/native-shell.tsx`), whose web file is an empty
  stand-in, so the native shell's graph never loads on the web. What the first screen never
  shows loads after it has painted (`deferred`, `src/lib/deferred.tsx`, and `afterPaint`): the
  web shell's overlays (`ShellPlayerOverlays`, `CommandPalette`, `ShortcutsDialog`; their keys
  and open states stay in the shell, `usePaletteShortcut` lives in `palette-store.ts`; the
  player's sheets are in the start anyway, the player route imports them, so only their
  render waits; a failed load tries again `DEFERRED_RETRY_MS` later while mounted) and the
  root's lifetime services and listeners (`useRootServices`/`RootListeners`,
  `root-services{,.web}.tsx` over `root-services-impl.tsx`: the web mounts `RootServices` behind
  `deferred`, the services starting as it mounts; native starts them with the first commit, as
  before). A service that starts late must take what happened before it: the chapter refresh
  reads the answers already cached, the drift watch starts `late` so a play that began first
  is still offered on. Only English is bundled on the web (`i18n/catalogs.web.ts`); another
  language's catalog is loaded before switching to it (`switchLanguage`, the last switch wins;
  first paint waits for a saved language at most `LANGUAGE_WAIT_MS`, then paints in English
  and switches when the chunk lands), so a string needed in every language at once has its own table (`fell-asleep-notes.ts`, held
  to the catalogs by its test). Native starts with English alone too (`i18n/catalogs.ts`, PERF-SPIKE
  P5): the others stay in its one bundle but are `require()`d only when `switchLanguage` asks for
  one, so never `i18n.changeLanguage` directly (tests included: the catalog would not be in; a
  `no-restricted-syntax` lint rule says so). A new module for the first screen keeps a static import; one
  for an overlay or a listener goes behind `deferred` in a web file, never in a shared one
  (native must not change).
  The web export writes its startup scripts and CSS, route chunks, language catalogs and fonts
  into `sw.js` (`scripts/web-precache.cjs`, through the Metro serializer). A normal
  `npx expo export -p web` produces the worker. The app registers it at `sw.js` with the
  resolved non-English language in `?lang=`. The worker's bytes change with the build.
  Installation fetches at most four files at a time, starting with the current catalog and
  startup files. Other catalogs load when used. Fonts and the files every build serves under
  the same names (`UNHASHED_FILES`: the reader document, the install manifest and its icons,
  fetched as each build installs, the last build's copy kept when the server can't send one) are
  optional. A failed required transfer (or a redirected root) stops the install and leaves the
  prior worker active (a worker from before the manifest, `sw.js?build=`, is then asked to
  precache this build, as its pages always did, also when a long-open tab's later update
  check fails: `updatefound`); with no prior worker (a first visit) the
  worker installs anyway, so
  downloaded media plays, and its next online page completes the precache. A newer worker
  installing defers retiring old builds to its own activation. A build
  cache another worker deleted (the admin console's, scope `/`, on activation) is installed
  again at the next online page of that build (`repairBuild`). Once the new build is complete,
  an open tab can still load the previous build's hashed files (the kept cache drops the ones
  the new build holds itself). The upgrade from
  `audiosilo-shell-v1` also discards stale pages and the old build record. Downloaded media
  keeps its own cache. Pairing and sign-on pages carrying `token` or `flow` stay out of
  Cache Storage. The build's hashed files and fonts are served cache-first. A page is
  network-first; a gateway's answer for a server that is away (502, 504, Cloudflare's 520
  to 524, `SERVER_AWAY`) counts as no answer, so the page's
  offline copy or the app shell boots and the app says the server isn't answering (fe#469;
  with no copy, a first visit, the gateway's page shows). A 503 passes through: the start
  gate's own page reloads itself into the build the server serves once it opens (the offline
  copy may be the build before an upgrade). Every POST, PUT, PATCH and DELETE is routed around the worker at install
  (`addRoutes`, the Static Routing API; elsewhere the fetch handler's early return): in Chrome
  a keepalive POST sent as a controlled page goes away (the listening span on pagehide) went
  to the worker first and its network fallback died with the page (v2.5.1 PLAYER-14).
- **Web start scripts compiled off the main thread** (`scripts/web-start-chunks.cjs`, wrapped
  around Expo's serializer in `metro.config.js`; web export only, never the dev server, native
  or an export with source maps): every web script starts with V8's compile hint
  `//# allFunctionsCalledOnLoad` (compiled whole on a background thread as it streams in, not
  function by function on the main thread as it runs), and a start script (`isAsync: false`)
  over `PART_CHARS` is cut at module boundaries into `<name>-<n>-<hash>.js` parts (`hash` of
  the part itself: the whole's name hashes its code, not the cut, and the build's files are
  cached as immutable, so a changed cut must never reuse a part's name), chained by
  `requires` so the HTML names them in order (whatever required the whole requires the last
  part): several parts compile on several threads at once. Every part compiles on its own: a
  boundary that would leave one that doesn't (a `__d(` line inside a template literal) is
  dropped and its part joined to the next, so the other boundaries stay. This is what makes
  a start fast where no service worker can help (a page on plain http, a private window: no
  code cache), about 60-80 ms off both cold and warm starts. An async chunk is never cut (the
  runtime loads it by its name).

**The launch steps are ONE memoised run, `bootstrapPlayback()` (`src/lib/bootstrap.ts`)**: the
storage migration, then the downloads-root wipe (`engine.clearAll()`) when **either** axis reset,
then hydrating the session, settings, downloads, series orderings and library selection, with the
listener's language applied alongside. The root layout calls it before any screen, and so does the
Android car's headless task (Car below), which has no layout; a later activity on the same JS
runtime finds it done. Add a new launch step there, never in `_layout.tsx` alone, or the car runs
without it.
`migrateStorage()` first writes the theme default (see Theme below), so the existing-install signal is read
before the reset can rewrite the session keys - no effect-order contract.
See `src/api/client.ts` + `src/api/types.ts`.

**Connection identity migration (Phase 8, `src/lib/identity-migration.ts`)**, run by `migrateStorage()`
after the reset and before any store hydrates: every connection saved with a legacy id (the bare
`server_id`) moves to `<server_id>.<user_id>` with everything keyed by it (`ID_DOCUMENTS`), and
nobody is signed out. Tokens are copied and read back first (any failure, such as a CarPlay launch
with the phone locked, aborts with nothing changed); then the plan is stored
(`audiosilo.identityPlan`) and from there it only goes **forward**: native download folders move
(`engine.moveConnection`, never reversed), every document is rewritten in one `setMany`, the
aliases (`{ legacyId: newId }`, `audiosilo.connectionAliases`, never wiped) and the first profiles
document are written, the version is recorded, and only then are the old tokens and the plan
deleted. Every rewrite maps through the plan, so a run cut short is finished by the next with the
same plan; `migrateStorage` retries a few times holding every reader, then gives up for this launch
with `identityMovePending` set, so downloads and the offline queue keep what names an id no
connection has yet instead of pruning it. Nothing moves while the Android service holds a book of
a connection being moved (`busy`). A connection with no usable `user.id` stays legacy, and a
legacy id must keep working everywhere (`Connection.serverId` is optional for it: read it through
`serverIdOf`). **Old ids arriving from outside** (a widget link, a car snapshot item, a bookmark
the Android service queued, web history) go through `resolveConnectionId` (`connectionParam` does
it for routes; `resolveClient` too, as a safety net). **The web moves no files**: the Cache API
can't rename, so `engine.web.ts` keeps a moved connection's files under its legacy id
(`legacyIdOf`) while the registry uses the new one.

**API envelopes** (from the Go handlers): auth returns `{ token, user }`; `/me`
returns the user directly; lists are wrapped (`{ libraries }`, `{ books, next_cursor }`,
`{ progress }`, `{ bookmarks }`, `{ notes }`); errors are `{ error }`. Pairing deep
link is `audiosilo://connect?server=<base>&token=<pairing_token>`.

**Cache reads at render (the React Compiler).** The app builds with the React Compiler
(`app.json` `experiments.reactCompiler`), which memoises what a component or hook computes
against its inputs: a `queryClient.getQueryData(...)` in a render body is read again only when
the key's parts change, never because the cache did or because something else rendered the
component again (fe#280: a row's menu kept offering Download after the episode page found the
episode not available). Read the cache at render through a subscription: a query hook, or
`useCachedQueryData(key)` (`src/api/use-cached-query-data.ts`: cache only, no fetch, no
observer, one cache listener per reader, notified in React Query's batches; `false` for no key
reads nothing; a test of it sets `notifyQueriesSynchronously()`), or `useCachedQueryState(key,
pick)` beside it for another part of the entry's state (its `dataUpdatedAt`); both read the
app's `queryClient`, never a context one. `getQueryData` stays fine in
callbacks, effects and framework-free code. One render read is held on purpose: the Cast
button's item and chapters (`use-cast-button.ts`), which a subscription would lose when the
cache collects them with only the docked player showing. Jest builds the app's code with the
compiler on too (the `src/` transform in `jest.config.js`; test files and `src/testing/` stay
as written; `src/testing/react-compiler.test.ts` guards it), so a test renders what ships,
with `--coverage` too: the compiler is a plugin there, with the preset's options, so it
builds each file before istanbul adds its counters (why: the comment in `jest.config.js`). The
compiler skips a component or hook it can't build without a word (a condition inside a `try`
is enough), so a test of what it memoises first asserts `builtByCompiler(subject)`
(`src/testing/react-compiler.ts`; the fe#280 guard in `book-actions.test.tsx` does).

**Client identification.** `ApiClient.request()` sends
`X-AudioSilo-Client: AudioSilo/<APP_VERSION or dev> (<Platform.OS>)` on every API call
so the server can record which app owns each session token (`src/lib/client-id.ts`), and from
2.8.0 `X-AudioSilo-Accepts: podcasts,narration-ebooks` beside it (`identityHeaders`,
`ACCEPTED_KINDS`): the content kinds the server hides from a client that can't show them
(server#736; the ones it knows are `ServerInfo.accepts`). A released 2.8.0 player also passes those
two gates by its version; a **new gate** may have no version rule, so add its kind to
`ACCEPTED_KINDS` when the player can show it. The watch apps send no list (they show neither kind).
On web both are sent **only when the API base is same-origin with the page**: a custom
header makes a cross-origin request non-simple (CORS preflight), and servers released
before a header don't allow it. The embedded `/web` player is same-origin and always
identifies; native has no CORS. `authHeaders()` (media layers) does not carry them: the server
goes by what the token last sent.

**Self-service password.** A signed-in user can set/change a password
(`client.setPassword`) from the per-server account screen so they can get back in on any
device after signing out without an admin. A change's toast names what it signed out:
a server since server#285 answers `{signed_out}` (`PasswordChange`), the account's own
other devices, and the toast counts them; an older one answers 204 with nothing, and the
toast falls back to comparing the devices list before and after (`use-password-editor.ts`).
Sign-out is guarded
(`src/lib/account.ts` `needsPasswordWarning`): a non-admin, non-demo user with **neither a
password nor a recovery code** (`has_password === false && has_recovery === false`) is
warned before their only credential (the session token) is revoked - a legacy user who
still holds a working recovery code is exempt (it re-pairs them via the connect screen's
code field, so the "you'll need a new invite" warning would be false for them). The
warning's remedy is **"Set a password"** - it dismisses the
sheet and opens the account screen's set-password editor
(`src/components/account/sign-out-confirm.tsx`). The connect screen's code field still
redeems an admin invite code as the other way in.

The **recovery-code** feature (a durable user-owned auth code minted from Settings) was
**removed from this client's UI** - it was confusing and unused. The server keeps its
`/auth/recovery` endpoints for already-shipped older clients, and `/me` still returns a
`has_recovery` field, so `User.has_recovery` (`src/api/types.ts`) is **retained as a
tolerated legacy wire field** (marked `@deprecated`). The only reader is
`needsPasswordWarning` (above), which uses it solely to **suppress** the sign-out warning
for a legacy user who still holds a working recovery code - the feature itself has no UI.
Any legacy recovery code a user still holds keeps working because the connect
screen's code field redeems it through the same `redeemCode → exchange` path as an invite.

**Dead-token reconnect.** Session tokens never expire server-side, so an involuntary
logout is rare - but when a token IS genuinely dead (admin revoked it, or the server's
data dir was reset) the app must not fail every request silently forever. Detection lives
at ONE choke point - the `ApiClient` itself - so it covers **every** request path
(queries, the `useMutation`s in `src/api/hooks.ts`, and the framework-free progress-sync
save loop) without per-call handling or a background poller. `ApiClient.request()` invokes
an injected `onAuthError` callback whenever a request produces an `ApiError` with status
**401 only** (a 403 is "valid token, forbidden" - a scope/share denial, admin-only, or
api-key/demo restriction - NOT a dead token, so flagging it would false-positive the
reconnect prompt for a scoped user browsing outside their share). That check is reliable
because `ApiClient` only throws `ApiError` for a real HTTP response; a network/offline
failure throws `TimeoutError` or `NetworkError` (a `TypeError`, the fetch's rejection as its
`cause`) with no status - so a 401 inherently
proves "server answered, token rejected", cleanly distinct from offline (the reachability
layer relies on the same invariant; the full rationale + the server-source citations live
on the `onAuthError` constructor doc in `client.ts`). The callback is injected wherever a per-connection client is
built - `provider.tsx`'s client map AND `connection-clients.resolveClient` - as `() =>
markNeedsReconnect(cid, 'auth')` (`connectionClient`), only while the connection still holds
the token that client carries: a request sent before a re-pair that comes back 401 says nothing
of the new token. Never keep a connection's client across awaits or between saves: resolve it
when the request goes (`resolveClient`), or take `liveClient` (`src/api/live-client.ts`), which
reads the connection again at each call, when a send comes only after awaits of its own
(`progress-sync`'s `saveProgress` and replay, `flushGroup`, and the listening outbox's flush; a
client handed in is used only for a connection not signed in now). A start (`playBook`,
`adoptNow`) resolves it again after each await. The loaded book's streamed tracks carry the
token in their urls (and headers on native): each change of the connection list re-addresses
them (`restreamTracks`, `restreamLoaded` in `store.ts`), in the store's queue, which a Retry, a
reload and the download hot-swap load from, and in the engine's (`PlaybackService.restream`: the
web engine's next file and transcoded seek; native has none and keeps the items it loaded until
its next load). `client.ts` never imports the session store (no cycle).
**Onboarding** flows (connect / sign-in / demo) build bare clients with NO callback, so a
wrong-password 401 on `/auth/login` can't false-flag a reconnect. The React Query cache clears the flag when
an authenticated query succeeds (the connection id resolved by `connectionIdFromKey`).
A connection client's public `/server` request first checks the address and identity
that answered (`acceptsServerAnswer`). An answer from a previous address is ignored. A
different `server_id` on the current paired or away address flags `server-reset`. At an
address known only as home, another host may hold it on the new network, so the answer
is discarded without flagging a reset. Public successes never clear a reconnect flag.

The flag is a per-connection `Connection.needsReconnect?: 'auth' | 'server-reset'` in
`src/stores/session.ts` (`markNeedsReconnect`/`clearNeedsReconnect`) - **in-memory only**
(stripped from the persisted shape, recomputed from the next failure), and marking it
never removes the connection or its token (only a successful `setSession` re-pair replaces
the token) - and `markNeedsReconnect` never downgrades a `server-reset` flag to `auth`, so
frequent authed 401s can't clobber the rarer, more informative server-reset reason.
A sign-in, a user refresh and a removal apply their change to the live connection list
after their storage writes. Flags raised or cleared for other accounts during those writes
keep their latest value. A
re-pair of a reset server (a *stale same-URL connection under a different `server_id`*,
`staleIdentities`) retires **only the signer's own** stale identity (`setSession({ retire })`;
`finishConnect` names them with `staleToRetire`: the reconnect banner's person, else the person
listening, nobody's for "Add someone"): its dead token and scoped state go through the
`onConnectionRemoved` registry, and the new connection takes its place in that person's profile
(`onConnectionReplaced`, so their PIN and kids settings stay). Every other person's stale
identity stays, flagged `server-reset`, for them to sign in again: never delete another person
from the device. At a home-network address (`looksLikeHomeAddress`, `src/lib/url-host.ts`) only
the reconnect's own connection is a stale identity (`staleIdentities`' `named`, fe#298): another
box answers at the same private address on another network, so a sign-in there to another server
is a new connection that flags and retires nobody. A kids profile never runs the connect flow (`connect/_layout.tsx` is the only
gate, Phase 8b-1): a grown-up signs it in again. It surfaces as a slim accent bar (`src/components/layout/reconnect-banner.tsx`,
rendered by the shell beside the offline banner - under the phone header, or under the top bar
on tablet/desktop); tapping it pre-fills `pendingServerUrl`
and routes into the EXISTING connect → sign-in screens to re-enter a code/password.
`setSession` also upserts a durable, tokenless **known-servers** entry
(`src/lib/known-servers.ts`, AsyncStorage key `audiosilo.knownServers`, NOT touched by
`resetStaleStorage`), so after a full logout the connect screen offers one-tap
"Reconnect to <server>" shortcuts (with a per-entry forget).

**Home and away addresses (Phase 5, capability `addresses`).** A connection keeps the server's
`addresses: { home?, away? }` (persisted with its metadata, no storage-version bump). Addresses are
cleaned once where they arrive (`parsePairingScan`, and the `ApiClient` methods that return them);
`setSession` merges what a pairing link, redeem payload, exchange or login says and keeps the prior
value when absent, and `learnAddresses` does the same for a `GET /addresses` answer;
`mergeAddresses` (`src/lib/server-address.ts`) keeps a known `home` an answer lacks, because the
server derives home from the request (an answer read through the away address can't know it).
Automatic address switching leaves the saved `serverUrl` alone. Which address requests go to is
an in-memory pick (`src/api/address-route.ts`: `useAddressRoute`, `effectiveUrl(c)`, and
`useActiveAddress(cid)` plus `ADDRESS_KIND_LABEL`/`ADDRESS_IN_USE_LABEL` for UI); `ApiProvider` and
`resolveClient` are the only places that build a connection client and both use it, so never build
one from `serverUrl`. The pick rule is pure (`pickAddress`): home only when a tokenless
`GET <home>/api/v1/server` (`probeServerId`, `src/api/server-id-probe.ts`) answers with this
connection's `server_id` (another box at the same private IP must never get the token), else away,
else `serverUrl`. Before switching from a paired HTTPS URL to an HTTP away address, the
player checks that away address's `server_id` tokenlessly too. A network move drops either
probed HTTP pick. Any other answer that names no server (the rate limit's 429 on `/server`, a
proxy's 502 for a server that is down) is no answer: the phone moves to its away address, even
from a proven home (fe#610, a decision). A probe that meets the start gate (503 `server_starting`, `PROBE_STARTING`)
reached the address but names no server: the address in use keeps its pick only when a probe
proved it on this network (the runner's `proven`; never the paired URL at launch or as the
fallback, and forgotten on any network event or return to the foreground, since one Wi-Fi to
another can keep the device's IP; so a home at its gate at launch is left for away until the next
home check finds it ready, fe#610), any other is never picked on it, and reachability still keeps the connection offline until the API answers. The web never switches (the served player is same-origin). The runner
(`src/api/address-runner.ts`, `startAddressRouting` from the root layout, native only) re-picks at
launch, on foreground, on a network change and when reachability marks a connection offline, asks
home again every `HOME_RECHECK_MS` in the foreground (away, to come home; on home, to notice it
stopped answering, since an idle app sends nothing else that would fail), drops a
home pick at once when the device moves network, refreshes `GET /addresses` (`useServerAddresses`
is the hook form), and restarts a streamed book still playing from a previous address in place
through `startBookInPlace` (never a paused one). `parsePairingScan` returns `addresses` from
`home=`/`away=` on both link carriers. The known-servers entry keeps the addresses too
(the session hands `remember` / `rememberAddresses` what it merged, and `setSession` falls back to
them when signing in again after signing out), and a "Reconnect to <server>" row on native signs in
through the home address when it answers as that server (`reconnectAddress`). The "At home and
away" card is ONE component, `AddressesCard` (`src/components/layout/addresses-card.tsx`): connect
shows it when the server has both addresses, Account shows whichever it knows and, on native, the
one in use (`inUse`); the web passes no `inUse` and says only what the addresses are for.

**Proxy headers (fe#167): custom headers for a server behind an auth proxy** (Cloudflare Access
service tokens, Authentik, Authelia and the like; nothing changes on the server). Rules in
`src/lib/proxy-headers.ts`, storage in `src/lib/proxy-headers-store.ts`. They are credentials:
- **One set per origin, kept like the token (fe#295).** A set is `{ origin, headers }`, and the
  device keeps ONE per https origin, shared by everyone signed in here who reaches the server there
  (a member, a second person): `useSession`'s `proxySets`, stored as one secure-store item
  `audiosilo.proxy-sets` = `{ "<origin>": { headers } }` (iOS: the after-first-unlock service, so
  CarPlay streams on a locked phone; web: localStorage, as the token), with a non-secret
  AsyncStorage marker `audiosilo.proxySets` while the item exists, so a device with no set costs no
  keychain read at launch (a locked-phone CarPlay start included). Never in the connection list,
  the query cache, a URL or a log line. A connection holds none: `proxySetFor(sets, url)` finds the
  set for a request's origin. A set stays until it is removed or replaced on purpose (the Account
  card, or a sign-in that got in with a set typed for that address: `setSession`'s `proxyHeaders`,
  saved before the list is written); a sign-out, a retired identity and a sign-in without headers
  leave it. With nobody signed in through it, it goes when its remembered server is forgotten on
  the connect screen (`proxyOriginsToForget`: never one a signed-in connection or another
  remembered server still reaches), and the connect screen's Proxy headers section says it is
  sent to the typed address and removes it after asking (`unusedProxySet`, `proxy-headers-kept`:
  only while no signed-in connection reaches that address, and nothing is typed over it). The
  auth reset forgets every set (`forgetProxySets`). `hydrate` reads them
  beside the tokens, and a refused read fails the hydrate as a token read does. What this build
  can't read is kept as it is, never deleted: an entry of the item it can't use is skipped and
  written back untouched, a damaged item is read as none and replaced only by an explicit save.
  Writes go one at a time through the tabs' lock (`tabLock(PROXY_SETS_KEY)`), and on the web the
  other tabs follow them (`followStored`). Earlier builds kept a copy per connection
  (`audiosilo.proxy-headers.<connection id>`, marked `hasProxyHeaders` in the stored list; the
  identity migration still copies those, `copyProxyHeaders`): `hydrate` moves them first
  (`moveLegacyProxySets`): each becomes its origin's set unless the origin has one (the stored set
  wins, then the first connection's in the list; the other copies are deleted), written and read
  back before any old item is deleted; a copy this build can't read stays where it is with its
  mark (`legacyMarks`, written again by `persist`), and a mark with no item behind it is
  dropped. A read the platform refuses fails the hydrate with nothing deleted. A move that can't
  be written (storage full, a write refused, a copy that does not read back) never does: the sets
  are used from where they are for that launch, every old item and mark left for the next one (a
  failed hydrate would show the listener as signed out at every launch, and a sign-in then writes
  the list with its server alone); a set removed (or moved to another address) meanwhile takes
  its old items and their marks with it (`forgetLegacyProxySets`), or the next move would bring
  it back, while a sign-out or a retired identity, which leave a set, write one used from their
  item to its origin's before the item goes (`keepInPlaceSets`, `inPlace`), and a tab that
  follows another's write keeps the sets it uses in place while their marks stand
  (`followInPlace`). A tab also keeps, in its own writes of the list, a mark it
  never wrote (an earlier build's tab keeping a set since this one launched, `applyStored`): a
  mark dropped would leave its item with nothing to move it.
- **One https origin.** A set names the origin (scheme, host, port) it was entered for, and
  `proxyHeaderRecord` is the one rule: only a request to that origin carries them, so the home
  address (which the proxy doesn't guard), a plain-http fallback, another port and anything else
  get none. **The app never puts them on a plain-http request**: a set for an http origin is
  refused at entry and dropped at load (`cleanProxyHeaders`), `proxyHeaderRecord` sends none to an
  http URL whatever the set says, `proxyOriginChoices` offers https addresses only, and the
  connect screen and the Account card say so for an http address. So the tokenless `server_id`
  probe of the home address (`probeServerId`, every 90 s) carries a set only to an https home
  address the set was entered for. The iOS player holds the same line by itself
  (`modules/audiosilo-player/ios/AuthScope.swift`, the twin of Android's `AuthScope`): a track's
  headers go only to the track's own origin (the stream, and its cover only when the cover is
  there), every one to https, only `Authorization` to plain http (covered by
  `ios/SelfCheck/run.sh`). (What a redirect from that request does is the next bullet's
  open question.) On the web only same-origin with the page: a web player at another origin than
  its server is not supported behind a proxy (the server's CORS lists a fixed set of request
  headers, so a custom one cross-origin would fail its preflight; fe#295 struck changing that). `ApiClient` takes the set as its sixth argument and computes the record once:
  `request()` and every hand-built request send it, `authHeaders()` hands it with the token to
  expo-image, the native player (AVURLAsset headers, Media3's origin-scoped `AuthHolder`) and the
  reader's EPUB download, and `proxyHeadersFor(url)` gives it alone for a request whose URL
  carries `?token=` (a book's files and cover, the car's covers, the widget's, a community cover
  the server serves, a podcast directory's artwork). A new image or download of the server's needs
  one of the two, or the proxy turns it away. `buildClients` rebuilds a client whose set changed,
  and the provider reads failed queries again (`useReadAgainOnSignIn`).
- **Open: redirects.** The rule covers the request the app makes, not what a 3xx does with it.
  The platform's HTTP stack follows a redirect by itself (React Native's `fetch` has no manual
  mode), so whether a request's custom headers go on to the address the redirect names (a proxy's
  own sign-in host, for a set it no longer takes) is that stack's rule, not `proxyHeaderRecord`'s.
  Unverified: a device check is owed for `fetch`, expo-image, the download tasks and the native
  players (iOS and Android), and the web's `fetch`. Until it is done, claim no more than "the
  request goes to one origin": the UI says "sent with requests to <origin>", never "and nowhere
  else" or "they go only to" (`src/i18n/locales.test.ts` refuses those in every locale).
- **Before a connection exists.** The connect screen's "Proxy headers" section is for the address
  as the listener typed it, and hands its set to the session (`pendingProxyHeaders`, in memory
  only) as the flow moves on, never at each keystroke (`holdTyped`: Continue, a remembered
  server's row, a link, the scanner, Sign in, an invite, the demo; `/web/demo`'s request carries
  the origin's set too, `connectClient`, and stores none; a handler holds them before its
  first await, never after, since its render's rows are stale by then). Closing the section only
  hides them, with a caption saying how many are held for which address (`proxy-headers-held`).
  An address the flow fills in by itself (a link that failed) is theirs only when none was typed
  (`fillAddress`); a remembered server's row with none typed binds them to its paired address,
  never to the home address its probe may pick. The pending set is never rebound when the flow
  rewrites the field (the plain-http fallback), is taken up again by the new screen the scanner
  hands a code to, and is dropped when the flow's layout unmounts or a sign-in stores it. The
  flow's bare clients are `connectClient(base)` (`src/api/connect-client.ts`) and `probeServerId`
  (built by it), through `connectProxyHeaders(url)`: the pending set for that origin, else the set
  kept for it. `connectClientFor` names the set its client was built with (`proxy`), and
  `finishConnect` keeps it (`carried`) only when it is the pending set (typed, and it got the
  sign-in or the exchange in): a kept set that carried the sign-in is kept already, and is never
  written back (it may have been removed or changed on purpose while the sign-in was on its way).
  Else the pending set when its origin is one of the connection's addresses and has no set yet: a
  typed set that was never sent proved nothing, so it replaces no kept one. A demo or a kid's
  account replaces a kept set only while no full account on the device reaches that address
  (`mayReplaceProxySet`, the Account card's `canManageProxySet` rule for one address, both in
  `src/lib/proxy-headers.ts`; the identities the sign-in retires don't count); where none is kept
  yet, its set is kept as anyone's (a kid's own device works). The keep is decided inside
  `setSession`, under the list's lock against the list and sets as stored (`proxyChoice`;
  `finishConnect` hands it the typed set, `proxyUnsent`), so a full account another tab signed in
  meanwhile counts, and so does a set another tab kept or changed (`catchUp` reads the sets as
  well as the list: a change to a set alone leaves the list as it was). A kid's set that got in where such a kept set differs has the kept one probed
  first (`keptSetRefused`: a tokenless `GET /server` carrying it, refused by the proxy itself):
  when the proxy refuses it, the kid's sign-in uses its typed set for itself until the app closes
  (`signInProxySets`, memory only, `connectionSetFor`: only while the address's kept set is still
  the one it stood in for, so a grown-up's update takes over; it ends with that sign-in, signed out
  or signed in again here or in another tab, `ownSetsStill`, and goes on under the new id when
  another tab's identity migration renames the connection, `renamedIn`), and kids mode and the shell ask a
  grown-up to update the proxy headers (`useProxyNotice`, `ProxyRefusedBanner`). A pairing QR or link
  pairs with them when its address is the field's: type the address and the headers first, then
  scan.
- **A proxy's 401 is not a sign-out, nor its 403 no access.** The server marks every 401 of its
  own with `X-AudioSilo-Unauthorized` (WS-401-MARK; the body's `code`, or `unauthorized`; exposed
  cross-origin), and the mark decides first: a marked 401 is the server's whatever its body (a
  proxy that rewrote the server's page), the mark's code standing in for a lost body `code`.
  Next a body exactly the server's (`serverUnauthorizedBody`: `{error}` or `{error, code}` with
  one of its 401 codes, nothing else) is the server's: a server before the mark (§15 of
  CROSS-REPO.md, shipped clients meet older servers), or a proxy that passed it on. Not once the
  connection's last `/server` answer says the server marks its 401s (capability
  `unauthorized_mark`, read from the query cache by `connectionClient`, never a request on the
  401 path; unknown or false keeps the steps below): an unmarked 401 is then never the
  server's, whatever its body and whether or not the request carried proxy headers, so
  something in front of it answering in the server's exact shape signs nobody out (the proxy
  notice instead; a real revoke behind a proxy that drops the mark has its Sign in again,
  below). Else a 401 to an address the request carried proxy headers to is the proxy's even
  with a JSON `error` (`send` notes the answer, `unauthorizedOrigin` reads it, so every reader
  gets it). Else the body decides, as for every 403: the server's own always carry its JSON
  `error`; one without it (a page, an empty body, someone else's JSON) is the proxy's
  (`ApiError.fromProxy`, `unauthorizedOrigin`).
  `isSignedOutError` is false for it (and for the server's own 401 `current_password_incorrect`:
  a wrong current password on `POST /auth/password` keeps the session), and so is
  `accessRefusal`'s no access (fe#280), so no reconnect banner and no sign-out, and the sign-in step
  says the proxy refused the request (`isProxyRefusal`, `connect.signIn.errors.proxyRefused`).
  The sign-in step asks `/server` once as it opens and hands its client the mark flag
  (`connectClientFor`'s `marksUnauthorized`): on a server that marks its 401s an unmarked one to
  the redeem, the exchange or the login is that refusal, never a wrong code or password.
  Nor is its 403 "not in the library" (`isNotInLibraryError` is never a proxy's: the book, browse
  and player pages keep their Retry, read-along its Try again, and a podcast show's page never
  reads it as a bad link), and `accessRefusal` names it
  `proxy` (an episode's fetch and its download wait fail with the app's `proxy_refused` reason,
  worded as the proxy headers). A pairing link naming a book opens it when a proxy turns the
  token check away (`stillSignedIn` counts only the server's own 401), and `apiErrorKind` reads it
  as `failed`, never `forbidden`.
  **Signed in, it is said once per run** (`src/api/proxy-refusal.ts`): every signed-in
  connection's client tells, per answer, whether the proxy refused it or let it through
  (`ApiClient`'s `onProxyAnswer` -> `noteProxyAnswer`); the first refusal starts the
  connection's episode (keeping its status: a 401 once any was, `ProxyRefusalStatus`, back to a
  403 when the connection signs in again, `noteNewToken`) and the
  next answer the server gave past its token check ends it: a success, or its own error envelope
  but a 401, a 429 or a 503, which it writes before or instead of its token check (`ApiError.fromServer`:
  a 403, a 404, a 500), to a request that carried the token the
  connection holds, since the proxy let that request through and the token was taken. A public
  route's answer (`/server`, the sign-in routes: `request`'s `publicRoute`) says nothing: a
  revoked token behind a proxy that drops the mark is refused everywhere else while `/server`
  answers 200, and ending the episode there raised it again at the next request and had every
  queue send again each time. A gateway's page or no answer says nothing either (memory only; a removed connection's goes
  with it, and a renamed one's moves to its new id, or ends there when that is not signed in,
  `moveProxyRefusal`; an answer to a request sent with a set the connection no longer sends there counts for
  nothing, and so does a refusal of a token it no longer holds (sent before a Sign in again),
  `connectionClient`). Its end tells the stored queues (`onProxyRefusalsOver`, a signed-in
  connection only): bookmarks, progress, reading places and listening events each send what the
  refusals held at once, by the same kick as a 429's end. While it lasts the shell shows `ProxyRefusedBanner` beside the reconnect banner (not
  for a connection that needs signing in again). On the web, sign in to the proxy in the
  same browser, then press the banner to reload. Kids mode also offers the reload and asks a
  grown-up to handle sign-in. On iOS and Android the banner opens the connection's Account page when the
  listener may edit the set (`canManageProxySet`; on that page already a tap pushes nothing,
  `onAccountPage`), else asks a grown-up, as kids mode does over the stories (`useProxyNotice`,
  by the same rule: never for a connection that needs signing in again). A demo account that
  may not edit the set is only told what happened (`proxyHeaders.refusedPlain`): no grown-up is
  behind a demo. A full account's banner, and the Account page's Proxy headers card while a 401
  episode lasts, also offer Sign in again (`reconnectConnection`, the reconnect banner's flow;
  its screen-reader name starts with its label, `reconnect.signInAgainTo`): a real revoke that a
  proxy dropping the mark turned into a refusal is otherwise a dead end. A proxy's 403 offers
  none (no sign-in gets past it); a kid's account, which never signs itself in, is told to ask a
  grown-up to pair the device again (`proxyHeaders.refusedBannerPair`,
  `refusedAskGrownUpPair`, kids mode's `askGrownUpPair`). The strip's padding and edges also
  run the primary action. Beside the button no chevron is drawn, and on a phone the
  button always wraps under the words. Sign in again opens the sign-in step on the password for
  an account that has one (`has_password`), else on the code. The
  Library's load errors say the proxy refused, with their Retry (`proxyHeaders.refusedRetry`),
  not that the server did not answer, while a refusal lasts (`useProxyRefused`: never for a sign-in's
  own set gone stale alone).
  Nor is it refused for good (`isRefusedForGood`): the server never saw the request, so a
  progress or reading save it turned away is queued for once the headers are fixed, never dropped
  (nor is the car's bookmark, `addCarBookmark`, nor a waiting one: a replay stops at it as at a
  401, never counting it toward giving up, `connectionFailure`). A download task hands back the status alone (the
  reader's EPUB, `ebook-file.native.ts`): its 401 reads as signed out only when the server itself
  then refuses the token (`refusalOf` asks `me`). The connect screen's own probe says the proxy
  refused it too.
- **Edited** on the Account page's Proxy headers card (`ProxyHeadersCard`, shown whatever the
  server's flags, since it is needed most when the proxy refuses everything; for a demo
  account only when a set is kept for one of its addresses, as for a demo started behind a
  proxy; never for a demo or a kid's account while a full account on the device reaches an
  address the card could write to (the set's, or another of the connection's it could add or
  move one to), `canManageProxySet`: the set is shared, and removing or replacing it would turn
  that person's requests away too), with a choice of the connection's origins
  (`proxyOriginChoices`). It edits the
  address's set, which it says is shared with everyone here who reaches that address
  (`proxy-headers-shared`); saving it for another of the connection's addresses moves it
  (`setProxySet(origin, set, movedFrom)`), and Remove removes it for everyone. A value is never
  shown again: a stored row's field says "Kept as it is" and keeps it unless a new one is typed.
  Reserved names (`Authorization`, `Cookie`, `Host`, `Range`, `Content-Type`, `X-AudioSilo-Client`,
  `X-AudioSilo-Accepts` and framing headers) and values with control characters are refused at entry and dropped at load.
- **Not carried:** Chromecast (`castBlockReason` `proxy`, when the address in use is the set's
  origin, on every platform: the receiver fetches by itself), the watch apps (they talk to the
  server themselves; the pair message is unchanged), calendar apps (the `releases.ics` link), and
  on the web cross-origin requests and `<img>`/`<audio>` (same-origin they ride the proxy's
  browser sign-in).

**Connect and onboarding** (`src/components/connect/`, routes `src/app/connect/{index,sign-in,ready,scan}.tsx`):
every way in (pairing link or QR, invite code, password, single sign-on, demo) ends in `finishConnect`, which
stores the connection with the server's name and the addresses the link (`linkAddresses`) and the
answer taught, merged there once, and shows `/connect/ready?connection=` ("Your library is
ready.") only for the device's first connection (over the flow's first screen: `endConnect` pops the
connect stack to its root and pushes it, so Back from it never lands on the scanner or the sign-in
step; a first step that is spent itself (any step but `/connect`, or a pairing link's `/connect`
still holding its token) is replaced too, so Back leaves the flow, fe#357; the web keeps the steps
that pop leaves as Forward entries, so the tokens on the run's steps are spent as it ends
(`endLinkTokens`: digests, in memory and the tab's `sessionStorage`, so a reload keeps them) and
a `/connect` mounted again with one opens no link, never exchanging it twice); an added server goes back with `leaveOnboarding()`. A
link naming a book (`book=<library_id>&path=<rel_path>` + `uid`, the admin console's "Listen in
player": `parseConnectBook`, carried on `PairingScan` as `book` + `userId` by the route and a pasted
link alike) ends on that book instead (`endConnect`, the one ending `finishConnect` shares: a
`dismissTo` of `bookHref`, never a URL from the link), and `useLinkPairing.pair` skips the exchange
when the device is already signed in as `uid` on `sid` (`signedInAs`) and the server still takes
that stored token (`stillSignedIn`: `GET /me` through the connection's own client, never the
link's base; `needsReconnect` is never stored, so a fresh tab can't tell otherwise), never for
"Add someone"; an invalid `book` is ignored.

Invite-code and QR sign-in read the chosen address's `/server` capabilities before submitting.
A device can recover a lost invite exchange once within 60 seconds. It sends the same
`pairing_token` and its per-address sign-in key as `device_id`. The server rotates the
bearer on the original session. A marked `invite_used_by_this_device` names the spent
retry. A strict older server can take a first exchange without the key (its 400, or a
proxy's page in its place). If that answer is lost, or its session can't be kept
(`isIdlessExchange`), the player never sends it again and directs the listener to sign in
or get a new invite. The sign-in step keeps every invite whose exchange went unanswered
(`keepUnansweredInvite`, by server and code) until the connect flow is left.

A pairing link whose https discovery can't connect (a server on its own self-signed certificate) exchanges
once at the link's `home` instead (native only): only when that is plain http on the base's own
host and port, never after an `ApiError` or a timeout, and only when the link names the server
(`sid=<server_id>`, `PairingScan.serverId`; an older server's link has none, so no fallback) and
home, asked with no token (`probeServerId`), answers as exactly that server (`pairingFallback`); a
session another server issues there is not kept. The token crosses the network in the clear, so
it goes to that server only. A new connection is stored with the https base as its `serverUrl`
(the address used when home is not an option fails safely by TLS on another network, where a
plain-http address could be another box), and `finishConnect`'s `answeredAt` makes home its first
address pick so the first requests go there; the address runner re-checks it as any home pick.
Android allows cleartext for it (`expo-build-properties` `android.usesCleartextTraffic`).
Single sign-on (server#235, `oidc-sign-in.ts`) is the served web player's only: the sign-in step
at its own origin (`onlyOwnServer`) asks `GET /server` and offers "Sign in with <name>" while the
`oidc` capability is on, a full page load of `client.oidcStartUrl(tag)`; the server lands on
`/connect?oidc=1&flow=<key>` with the sign-in in an HttpOnly cookie of that flow's
(`oidcReturnOrigin` tells a return, for the route and the screen; `oidcFlowKey` reads the key),
and `ConnectStart` takes the params off first (the screen's own `useNavigation().setParams`: it
runs at mount), then `POST /auth/oidc/finish` naming the `flow` (so two tabs back at once each
finish their own sign-in, server#406; none from a server before the key) (`finishOidcSignIn`, the
exchange's answer) and `finishConnect`; a failure is worded above the served card
(`oidcFinishText`; a 429's named wait, there as on the sign-in step and a pairing link, gives way
to words with no time once it is over: `refusalWaitOver`, `useRefusalError`), with Try again when the server kept the sign-in (`oidcRetryWait`: no answer,
a 408, a 5xx, a 429 once its `Retry-After` is over, within the done cookie's minute and gone
with it, the reason then the refusal's (`doneBy`, `OIDC_DONE_MS`); the same
finish from memory, its flow key never in the address, storage or a log; never for a refusal, nor
while a kids-mode pass waits; dropped as the screen leaves for another sign-in), and a session
that answers once the screen has gone is signed out again, never kept. Nothing in memory
survives the page load, so what the flow is for (a grown-up's pass through kids mode, "Add someone", a signed-out visit's book) goes through the tab's `sessionStorage`
(`oidc-intent.ts`, fe#310): the step writes it as it leaves (`holdOidcIntent`), and the connect
layout takes it once as it opens (`peekOidcIntent`, only on the return: `oidcReturnOnLoad` reads
the address itself, `/connect?oidc=1` and no other route of the flow) and puts "Add someone" and
the book back once the profiles are read (`resumeConnectIntent`). The grown-up's pass is never
put back by the address alone (typed within the stamp's 10 minutes of a trip abandoned at the
provider, it would open the flow for a child): while `openAddSomeone`'s rule would give it now
it waits on the finish, the layout holding kids mode back for the return's own screen only (it
shows a spinner and finishes the sign-in), and `finishOidcSignIn` settles it (`settleOidcPass`):
back only with a session echoing the trip's own tag, before `finishConnect`; otherwise kids mode
takes the flow back and the reason is a toast. The tag (audiosilo#202): `holdOidcIntent` makes 32
random bytes in hex per trip, keeps them in the intent and returns them for the start URL's
`intent`; the server carries it through the provider and echoes it on that trip's finish only,
once (`AuthSession.intent`). While a pass waits, the finish also sends the tag it expects (the
request's `intent`, `oidcPassTag`), and the server refuses any other sign-in before it makes a
session (403 `oidc_intent_mismatch`, the `notThisTrip` toast): with the provider still signed in,
the server's start URL typed in the tab finishes a sign-in too. A server with single sign-on
from before the tag refuses a finish that names one (400: its bodies take no field it doesn't
know) and makes no session, and the toast says the server needs updating (`needsUpdate`); a
session that finishes a waiting pass without the echo all the same is signed out again under
the same toast: it fails safe. A sign-in with no pass waiting sends no tag and never reads one,
so it is kept as before. A page load that is not the return ends the trip the tab still holds,
on any route (`endOidcTripOnLoad` in `oidc-return.ts`, run by the root layout's module before
anything renders): while the tag is held, the server's start URL sent again from the history
would complete it. The server's own connect page removes the held intent
(`audiosilo.oidcIntent`) too, when a trip ends there with no sign-in. The layout
(`oidcReturnOnLoad`) and the screen (`ConnectStart`) tell a return by the one rule
(`oidcReturnOrigin`) over params shaped alike (a repeated one is a list, as the router hands
it), and a first step that is no return refuses a pass still waiting (`settleOidcPass(null)`):
the layout never holds kids mode back for a finish that does not run. A page restored from the
browser's back/forward cache comes back with the pass in memory: the connect layout ends it on
a persisted `pageshow`, as a page load would, and holds that as state (`passEnded`), since the
compiled gate is worked out again only when something the render holds changes ("Cache reads at
render", above; `connect-layout.test.tsx` runs it compiled). A reconnect's sign-in carries the
connection it re-pairs with the
address the step signed in through (the in-memory hold's, fe#298): without it a server reset at a
home address keeps the dead connection (`staleIdentities`' `named`) and the banner keeps asking.
It shares the stamp and the drop as the flow is left, is taken once by `finishOidcSignIn`
(`takeOidcResumed`) only for the origin the return is at, and goes to `finishConnect` only with
the server's session; a `?reconnect=` in the return's address does nothing.
iOS does NOT allow arbitrary loads: Expo's ATS default is `NSAllowsArbitraryLoads: false` with
`NSAllowsLocalNetworking: true`, so plain http works there for IP addresses, `.local` and
single-label names, but not for a `.lan`, `.home.arpa` or `.internal` home. When the same account
signs in over HTTPS, its saved HTTP `serverUrl` is upgraded in place (`savedUrlAfterSignIn` and
`addressesAfterUpgrade`, decided by `setSession` against the list as stored when it writes, not
the connect flow's earlier read; `repairPlan` plans the same URL); a connection with no
home address keeps the old URL as its home when it looks like one (`looksLikeHomeAddress`, the
server's rule) and the HTTPS address does not, so it is probed before use as any home is. A
sign-in at a home address in either the stored routes or the new answer keeps the saved URL.
The same upgrade applies to a new person on the server, a remembered server, and a confirmed
reset when HTTPS authenticated the account. Another person's connection, the remembered
server or a reset lends its paired URL only to a sign-in through one of its own addresses, and
its HTTP URL to an HTTPS sign-in only when the account signed in at that URL itself (a link's
HTTP fallback): an HTTPS sign-in at the lender's home or away address saves that address, so
the new account's token never goes to an HTTP URL it did not reach. Only the signer's own
connection keeps its HTTP URL at its HTTPS home. A link that used its HTTP fallback keeps the
signer's previous paired URL. A reset still identifies the old account at its former paired
URL, and a sign-in through another person's (or the remembered server's) address still looks for the
signer's stale identity at that connection's paired URL (`repairPlan`'s `staleAt`), as well
as at the URL it saves.
Signing in at an
HTTP address keeps a saved HTTPS URL. Within one scheme, signing in through one of the
connection's own addresses keeps its paired URL. The reconnect
banner signs in through `effectiveUrl` and hands the sign-in step the connection it re-pairs in
memory, by that address (`holdReconnect` / `takeReconnect`, taken once as the step opens: read as
the screen renders and taken once it is on screen, `useHandoff`, as every hand-off of the flow is,
the layout's `peekOidcIntent` too, since a first render can be thrown away and run again; never a
`/connect/sign-in` param, fe#298: a link opens that route and must not name the connection a
sign-in replaces), so a reset server reached through its away address still retires its dead
identity. Whether that hand-off still re-pairs is decided once the server answered, by who
answered and as whom (`reconnectFor`, `connect-model.ts`, fe#298), never by the address alone: the
connection's own `server_id` re-pairs it through any of its addresses; another `server_id` (the
server reset) only through the connection's paired or away address (`scanReconnect`'s rule) and
signed in to as the same person (`sameUser`: the username the connection kept, both known);
anything else is a new connection that retires nothing on the reconnect's account (`finishConnect`
skips `staleToRetire` for it) and takes none of its addresses. Nor does a sign-in take over a
connection saved without a user id unless it kept the signer's username (`priorConnection`). The sign-in step's "Scan a QR code
instead" (fe#264) hands that reconnect to the scanner in memory (`openScanner` / `takeScanFor`,
never a `/connect/scan` param: a link opens that route too, and every way into the scanner goes
through `openScanner`, so one without a reconnect clears what was held; the flow's layout drops
what nothing took as it is left, `dropConnectHandoffs`), which keeps it only for a code of the
connection's paired or away address (`scanReconnect`: any other server is a new connection, and
so is a home address it was not paired at, where another box can answer on another network and
would read as this server reset): an invite code's sign-in step gets it in memory (`holdReconnect`),
a pairing code's `/connect` takes it from memory by the code's token (`holdScanReconnect` /
`takeScanReconnect`, never a `/connect` param: a link opens that route; checked against the
code's address again as it pairs) and `useLinkPairing` pairs with it (`finishConnect`'s
`reconnectId`, decided by `reconnectFor`). The book the sign-in step was heading to goes to the
scanner as `/connect/scan`'s book params (`openScanner(reconnectId, book)`), and a scanned code
for that step's server (`pendingServerUrl`) that names no book of its own carries it on. `/connect` decides its "nothing to add"
bounce when it opens and when it is back on top, never while the flow is over it (a link's flow
holds it once the link's param has gone only for a listener signed in as it opened, so Back from a
first run's "Your library is ready." leaves, fe#357); `sign-in` reads
`pendingServerUrl` once. The connect screens are full screens: `ConnectFrame` shrinks its column by
the keyboard overlap and `ConnectInput` scrolls the focused field into view (use both for any new
field there; Android edge to edge doesn't resize the window). The cascade panel is generated art:
never put fake titles on it. **The served player** (its server sends `connect-src 'self'`, so it reaches only its own origin) asks for no address: `/connect` asks its own origin who it is and shows the found card
(Sign in, Try the demo) with no field or remembered servers, falling back to the field filled with
the origin when that fails. If the API path returns a 403, a 404 or no server identity,
the browser checks the player document's policy separately: a static host leaves the field free
for another server, while the served player shows the error at its own address.
"Add a server" (profile menu, Account) is hidden while every
connection is that origin (`onlyOwnServer`: a production build on a static host of its own, beside
servers whose CORS let it in, still adds them) and the sign-in step's "Another server" reads "Back"
and goes back (to the card, or to the app the reconnect banner was tapped in). Metro dev
(`npm run web`) is not the server and keeps the field.

**Account page (Phase 5).** One server's account is `AccountSection({ connectionId? })`
(`src/components/account/account-section.tsx`): the `/account?connection=<cid>` route renders it,
with a breadcrumb only when the page under it is one the crumb can name (Settings, or a You hub
section: `accountParentKey`; from the profile menu or a cold link the chrome's own Back is the way
back); the phone You hub's Account segment renders it without an id (the default server, with a
server switcher when several are signed in). It is a non-scrolling column: the host scrolls it
(`TabPageScroll`). Blocks, each gated on its capability: identity (the session count needs
`my_devices`), password (hidden for demo; set/change in a dialog that lifts above the keyboard), pair
another device (`api.pair()`: QR, a 10-minute countdown from arrival, Copy link on web, Share on
native), "At home and away" (`addresses`, above), signed-in devices (`my_devices`; sessions only,
each with a glyph from `deviceGlyph`: laptop for a browser, a neutral drive for a watch
(`watchos`/`wearos`, named Apple Watch or Wear OS), tablet when its name says so, else phone, or
the neutral drive when no app is reported and the name names no phone), personal API keys
(`api_keys`; a notice when the flag is false; hidden for demo), sign out
of the server. **The current device's row never offers a sign-out** (`canRevoke` refuses
`current`); this device signs out only through `useSignOut` (teardown first). Pure helpers in
`account-model.ts`.

**Personal API keys.** The account page (`AccountSection`, above)
renders an API-keys section (`src/components/account/api-keys-section.tsx` +
`use-api-keys-manager.ts`, one-time secret via `api-key-created-modal.tsx`) for
user-minted, non-expiring bearer tokens (dashboards, cron). It is **capability-gated**
(server `api_keys`) and hidden for demo and kid accounts. When the flag is unread offline,
the section shows its offline state. Create and Revoke require a confirmed flag.
State is connection-scoped: hooks
(`useApiKeys`/`useCreateApiKey`/`useRevokeApiKey`) key on `qk.apiKeys(cid)`;
`client.{createApiKey,listApiKeys,revokeApiKey}` hit `/auth/tokens`. The secret is
returned once by `createApiKey` and shown in the copy-once modal (`ApiKeyCreated`);
the list is metadata-only (`ApiKey`, with `last_seen`). Strings under
`settings.apiKeys.*`.

**Profiles and PIN (Phase 8, `src/stores/profiles.ts`, `src/components/profiles/`).** A profile
is a PERSON on this device: a device-local group of connections, at most one per server, with an
optional 4-digit PIN and kids mode. One document, `audiosilo.profiles` (the identity migration
writes the first, `initialProfiles`), hydrated in `bootstrapPlayback()` and kept consistent with
the session by `reconcileProfiles` (a removed connection leaves its profile, an empty profile is
deleted, an unplaced connection goes to the active person unless they have that server); the
connect flow places a new sign-in with `placeConnection` (another user on a server the active
person has, or "Add someone" `ADD_SOMEONE_HREF`, is a new person). **Background work keeps ALL
connections** (the offline queue, downloads, address routing, car bookmarks: a switch must never
make another person's saves unroutable); **every list a person SEES is the active profile's**
(`useProfileConnections` / `profileConnections`, never `useSession((s) => s.connections)`; the car
snapshot and the widget follow `activeProfileId`). The rules:
- **`mayActFor(cid)`** is the one play rule, enforced in the playback store at every start
  (`playBook`, `startBookInPlace`, `adoptLoaded`: the player route, the car, a resumed Cast
  session): never another person's book, never while nobody is chosen. Screens only offer the
  switch.
- **Routes carrying `?connection=`** follow `useRouteConnection` (`content-scope.tsx`; `ContentScope`
  for the content screens, called directly by the root routes: player, end credits, year,
  `/connect/ready`): an unknown connection gets a not-found state, another person's gets
  `OtherPersonGate` (switch first, their PIN asked).
- **Route params are decoded once**: read them with `useRouteParams` (`src/lib/route-params.ts`),
  never Expo Router's `useLocalSearchParams` (lint refuses it), which runs `decodeURIComponent`
  over values the router already decoded, so a folder named `Lit%20Book` could not be opened and
  a double-encoded link opened a book it does not name (CONNECT-01).
- **Nobody chosen** (`mustChoose`: the active person left and others remain; persisted as
  `activeProfileId: null`): the auth gate holds the shell and opens "Who's listening?"
  (`/profiles`, a root full-screen modal); every person-facing list is empty
  (`visibleConnectionIds`), the car lists nothing, the widget clears. A cold launch asks once
  when `askAtLaunch` (turned on when a second person appears).
- **Switching** (`switchProfile`, through `useChooseProfile`): the PIN first when there is one,
  then the other person's playing book is stopped (paused, saved, unloaded) and the default
  connection moves to the new person's first.
- **The PIN's authority is the secure store** (`src/lib/profile-pin.ts`, `audiosilo.profilePin.<id>`:
  a salted, 10,000-round SHA-256 chain, constant-time compare, 5 tries then a 30 s wait). The
  profile's `hasPin` is only a mirror: a hash the mirror lost still asks (and repairs it), and
  setting a PIN over a stored one asks for it first. SHA-256 is pure JS (`src/lib/sha256.ts`:
  no subtle crypto on a plain-http web origin, and an async digest per round was too slow),
  hashed in chunks that let the UI paint. A forgotten PIN: remove that person from the device.
- **Tabs (web)** share the stored document, each holding its own copy: a tab takes another's
  writes (`followStoredDoc`), and writes holding a `tabLock` the tabs share, its list caught up
  and the document read again first (`writeChanges`), making its changes again over a newer one
  (a change is a function of the document, `commit`; a guard such as `mayTurnOnKids` is asked
  inside it, and the ids a change makes are the same each time it is made). A list change a
  tab followed from another tab is never reconciled there (`sessionChangeFollowed`): the tab
  that made it writes the people that go with it. The person listening stays each tab's own
  (taken as the tab had it before its unwritten changes, then kept when they made it).
- **A document that can't be read** is retried (`HYDRATE_ATTEMPTS`), never taken as missing
  (rebuilding it would drop every PIN and kids setting). Then: with someone signed in the store
  stays shut (`hydrationFailed`: nothing shows or plays, nobody new signs in) and reads again
  on the foreground; with nobody signed in (web storage blocked) it runs `unread`, in memory,
  for whoever signs in now, never writing the document and never placing a connection it did
  not see signed in.

**Kids mode (Phase 8, `src/components/kids/`, route `/kids`).** A profile's `kids` settings
(library, bedtime). The whole app for that profile is `/kids`: `KidsRouteGuard` (root layout)
sends it back from anywhere but `/kids`, `/profiles` and `/connect` (`kidsAllowsPath`), and sends
a grown-up off `/kids`; the auth gate never mounts the shell for it. The page is ONE `FlashList`
(`KidsStoriesList`: the header, then the shelf as big cover tiles, stories in progress first,
paged as it scrolls; offline, the stories downloaded for that shelf, `kidsOfflineScope`); a story
starts in place with `startBookInPlace` (never the full player), played by `KidsPlayer`. The
Grown-ups button is a 2 s hold that opens "Who's listening?", where PINs apply. The shell's
reconnect banner never shows there (it opens the connect flow): a kid whose sign-in ended sees
`SignedOutNotice` in the page header, a line asking a grown-up (who signs them in again from the
Household page). **Bedtime** is the auto sleep rule while a kids
profile is active (`listenerSettings()` in `src/playback/listener-settings.ts`, which also makes
its default speed 1x: from its bedtime until `KIDS_BEDTIME_UNTIL`, a `KIDS_BEDTIME_MINUTES` timer on
every story; never in the car). **The gate**: `connect/_layout.tsx` is the only gate between the
connect flow and kids mode: while a kids profile listens it runs none of the flow (a link or the
reconnect banner takes the child back to `/kids`, with a toast asking a grown-up), except a
grown-up's "Add someone" on a device with no grown-up (`kidsConnectAllowed`). Nobody new joins
while a kids profile listens and a grown-up is on the device (`mayAddPerson`, in `finishConnect`
and `addMemberHere`), and kids mode is never turned on for the last grown-up (`mayTurnOnKids`; a
device already without one keeps "Add someone" as its way out).

**Listening in the house (Phase 8, capability `household`, `src/components/house/`).** A person
who shares (`HouseSharingRow` on the Household page, `useSetHousehold`) sees what the others on
that server who share are listening to: the Home row (`HouseRow`, after "Next in your series") and
the book page aside's `InTheHouseCard`. `useHouseRows(cid, active)` asks `useHousehold` first and
polls `useHouseListening` (`HOUSE_POLL_MS`, foreground only) only while the caller shares and the
surface is on screen; loading, errors and "not sharing" all read as no rows. The pure rules
(`house-model.ts`) compute the local calendar day by hand (Hermes has no
`Intl.RelativeTimeFormat`). Strings under `house.*`.

**Household members (Phase 8b-1, capability `household_members`, `src/components/household/`).**
An owner adds and manages accounts of their own: a kid (no password or API keys; the owner signs
them in) or a grown-up, each on "Everything I can listen to" or "Only collections I share".
- **Wire**: `useHouseholdMembers` and the member hooks in `hooks.ts`; their mutations reject with
  `CapabilityError` (no request sent: not a network failure). `allowed` (else a `reason`) gates adding only: an owner
  can always rename, sign out and delete their members. `useRevokeMyDevice({ id, alsoMembers })`
  also signs out the members signed in on that device (its `member_sign_ins`; sent only to a
  server with the flag). Switching a member to everything sends `collection_ids: []` (the owner's
  shares to them stop). Removing any connection reads the household again on its server
  (`removeConnection`'s hook in `hooks.ts`).
- **Refusals**: `ApiError.code` with `apiErrorKind(e)` (`client.ts`): branch on the code, fall back
  on the status for an older server, and say it in the app's words; never show `ApiError.message`.
- **Naming the owner**: copy names a member's owner through `managerName(user, { connection,
  people })` / `useManagerName`: the profile holding the owner's own sign-in on this device, else
  `managed_by.display_name`, else the username; never `managed_by.username` directly.
- **Signing a member in here**: `addMemberHere` (a new member, or "They'll also use this phone"),
  `renewMemberHere` (their session here ended) and `signInMemberHere` (`use-sign-in-here.ts`).
  They store the session with `setSession(..., { makeDefault: false })` and give the member a
  profile with `placeConnection(id, { newProfile, keepActive, name })`: the owner stays the
  person listening, so never `switchProfile`. A member's session on this device is marked "This
  device" on their card; signed out from there it takes the dead-token path (`markNeedsReconnect`).
- **Kids**: a kid's account starts in kids mode (`kidsOnForKidAccount`), even with no grown-up on
  the device (the `mayTurnOnKids` exception, `isKidsAccount`). Its shelf is the collections its
  owner shares with it (`kidsShelfMode`; none, or an older server: one library, as before), and
  it plays at 1x by default (`listenerSettings`). The connect gate above keeps the flow out.
- **The Household page**: the You hub's Household segment (a phone's, and the wide sub-nav's since
  v2.5.1), and `/household` through `openHousehold()` elsewhere (the profile menu, Settings, Home's
  house row); `/settings?section=household` redirects there. It holds the people
  on this device, a card per member (access with Change, the Kids switch, their devices, "Set up
  their own device", Rename, Delete twice confirmed, apart from "Remove from this device"), the
  add dialog, then Listening in the house. My devices offers "Also sign out <names>" for a device
  holding member sign-ins, and the collection share sheet notes which members can listen to it.

**The Bridge (Bridge Phase 1a, capability `bridge`, admin only, `src/components/bridge/`).** The
player's first admin-only UI (Bridge decision 9) and its Bridge kinds, `sidecars.generate`
("Generate characters and recaps") and (Phase 3c) `readalong.align` ("Make read-along", see
Read-along); the console covers everything else.
- **Wire** (`types.ts`): `Capabilities.bridge` (a Bridge paired and online) and
  `ServerInfo.bridge {version, features}`; `BridgeJob` (state `queued | claimed | running |
  needs_attention | done | failed | cancelled`; `path` is the book's own `rel_path`; `error` is a
  failure or, while parked, the park message), `BridgeJobList`, `BridgeJobRequest`,
  `SidecarsGenerateParams` (`source` auto/audio/ebook, `contribute` local/issue, `work_id`),
  `SidecarsGenerateProgress` (step, message, done/total, stage, `eta_seconds`, `cost_usd`,
  source, `park {code, hint, retry_at}`), `SidecarsGenerateResult` (with Phase 1c's
  `description` and `description_error?`), `BridgeEstimate` (source, ebook, duration,
  `asr_hours` (0 = not known for audio), `agent_cost_usd` (null = no history),
  `subscription`, `agent_ready`, `can_contribute?`, `figures` (without them readiness and
  costs are only defaults), `writable`, `can_describe?` (Phase 1c; the player queues no
  description), `can_carryover?` (server#638: the Bridge builds on an earlier book's community
  recaps), `has {community, local, files?, community_unknown?}` (each `{characters, recaps,
  description?}`; `files`, server#616, every generated file, a summary-only `recaps.json`
  included), `earlier` (up to 10 earlier series books still missing recaps, each costed: the
  fallback for a server without `series`), `series?` (server#638, null for no numbered series:
  `{name, more_before, more_after, books}`, each `BridgeSeriesBook` an `earlier` book plus
  `current?`, `state` (done, queued, generating, waiting, busy, missing, unknown; open for a
  newer one), `recaps_from?`, `job_id?`, `description?`); pinned by the
  `admin-bridge-estimate(-outage)` goldens, `readalong_follows` UNMIRRORED,
  `open_job`: the book's open generate job, else (Phase 1d) the open job of another kind that
  refuses one now, a queued or working `chapters.detect` or (Phase 2b) `sidecars.contribute`;
  its `kind` says which). `client.ts`:
  `bridgeJobs(lib, path)` (`GET /admin/bridge/jobs`, first page), `queueBridgeJob` (201 new, 200
  the open one already queued), `cancelBridgeJob`, `bridgeEstimate` (the upstream budget,
  `UPSTREAM_TIMEOUT_MS`); refusals `library_not_writable`, `kind_unavailable`, (Phase 1d)
  `detect_open` and (Phase 2b) `contribute_open` are `API_ERROR_CODES` (`bridgeRefusalKey`
  words them, its `REFUSAL_KEY` checked against `ApiErrorCode`; never `ApiError.message`; an
  open-job refusal for an earlier book of the series, queued first, reads as the plain
  failure, never as this book's).
- **Hooks** (`hooks.ts`, `qk.bridgeJobs` / `qk.bridgeEstimate`): `useBridgeJobs(lib, path,
  {enabled, active, select})` asks only a server with the flag and only while `enabled` (a
  non-admin would get a 403), `retry: false`; it POLLS (`bridgePollInterval`,
  `src/lib/bridge-jobs.ts`) only while a `sidecars.generate`, (Phase 1d) `chapters.detect` or
  (Phase 3c) `readalong.align` job of the book is open and the surface is `active` with the app foregrounded: `BRIDGE_POLL_MS` (10 s) while claimed or
  running, `BRIDGE_IDLE_POLL_MS` (60 s) while queued or parked, never otherwise (the answer
  that sees the job end stops it). When a read first sees the newest job that wrote the book
  `done` (`latestDone`: a generate job, the console's `sidecars.describe` or
  `chapters.detect`, or a `readalong.align`), `refreshAfterFinish` invalidates the book's `/meta` (every variant), its
  item and its chapters (under any path that names them) and WAITS for them before the answer
  lands, once per finish per cache (`finishesActedOn`), so the tabs, `generated` and the
  chapters a Bridge found are in before the status goes and the offer never flashes back.
  Mid-run (Phase 1d: a generate run saves the chapters it found long before its end),
  `refreshMidRun` reads the book's chapters again once per step a running generate job
  reports past chapter detection (`midRunCheckpoint`), only while the cached answer has no
  chapters of its own (at most one, no `chapters_source`).
  `useBridgeEstimate` (`staleTime: 0`, read afresh each time the
  confirmation opens; Phase 2b: polled while its `open_job` is a share holding Generate back,
  `estimatePollInterval`, 10 s while claimed or running, 60 s while queued, so the hold lifts
  once it ends; a detection is not waited for), `useQueueBridgeJob` / `useCancelBridgeJob`
  (`CapabilityError` without the flag; the answer goes into the book's job list, a cancel's 409
  reads it again, a refused queue reads the book's estimate again, and `useGenerate` the
  confirmation's own too when another book of its series was refused).
  `useCapabilityQuery` gained `retry`, `select` and a query-aware `refetchInterval` for them.
- **The gate** (`bridge-model.ts`, pure and tested): `mayGenerate(user, server)` = an admin
  (never a household member, a kid's or a demo account, whatever the role says), the `bridge`
  flag, `features` including `sidecars`, AND `metadata` (generated content is served through
  `/meta`). Nothing renders, and no job is asked for, without it. `generateOffer` (Phase 1e,
  one rule with the console's `generate-model.ts`): a dimension is the community's when it is
  present and not `work.generated[dim]` (`communityCoverage`; the server's merge is fill-only).
  The community has both: `covered` (no action; `useGenerate` splits it out as `covered`, and
  the book page's `GenerateCovered` says so, admin-only, with "See characters" opening the
  Characters tab; the companion never shows it). Else
  `regenerate` (the book menu) when generated content shows (`generatedShown`:
  `generated.characters`, or `generated.recaps` with a non-empty `recaps` list; a masked file never
  reaches `/meta` and a generated summary alone is no recaps), else `generate`: the one rule the
  console reads from its estimate as `has.local[d] && !has.community[d]` (server#218, pinned on
  the server by `TestGeneratedShownAgrees`). Nothing until the book's `/meta` answer
  (`metaAnswered`) and its jobs are known, or while a job shows its status (`statusJob`: the
  newest generate job while open or once failed; a failed one gives way to the covered line once
  the community has both, `communityCovers`, by the book's state now, not the job's time: nothing
  is left to try again, server#218). The player always sends `GENERATE_PARAMS`
  (`source: auto`, `contribute: local`): it never offers to contribute.
- **Surfaces**: `useGenerate` (one book's model: allowed, offer, the confirmation, the queue
  and cancel writes; its own job read is `active: false` with a `select`, so progress polls
  re-render only the status), `GenerateDialog` (the confirmation: source, transcription time
  and agent cost of every run it queues, `runEstimate`, a subscription's note, where the
  results appear, the replace warning (`replaceWarning`: generated files, or a summary-only
  `recaps.json` from `has.files`, server#616), and the series list (server#638, one rule with
  the console's `generate-model.ts`, its vectors copied into `bridge-model.test.ts`): each
  book's state, the choice `seriesChoices` (Up to here, the default; The whole series; Just
  this book; only when one changes something), `seriesChoiceBooks` (only `missing` books, a
  `busy` one counted apart), one sentence `seriesSentence` (the community-only one only while
  `can_carryover` is off), queued in reading order by `queueOrder` / `queueInOrder`, stopping
  at the first refusal (once this book is queued, a later book's refusal closes it:
  `queuedLaterFailed`); from a server without `series`, a switch, on by default, to queue
  `earlier` first; the player writes no descriptions (the console's describe offer); Generate held
  back with `blockedReason` while the library isn't writable, the estimate's `open_job` is a
  `chapters.detect` (Phase 1d: the server would answer 409 `detect_open`) or a
  `sidecars.contribute` (Phase 2b, a console share: 409 `contribute_open`), or the agent is
  KNOWN not ready),
  `GenerateStatus` (polls while its screen is focused: phase, stage words `bridge.stage.*`
  from `stageOf` (Phase 1d adds `chapter_detecting` and the park `chapters_not_detected`;
  a `writing`/`rescanning` step sent with an engine stage before `ready`, the early chapters
  save, reads as that stage),
  counts, ETA, a park's reason `parkReason` and when it resumes, a failure,
  Cancel, or "Try again", re-queueing, once it failed; its body is `BridgeJobStatus`, shared
  with Make read-along, which takes the job model and its words) and `GenerateOffer` (button or status under the companion's empty Who's
  who / Story so far). The book page wires `useGenerate` into `HeroActions` with
  `GenerateStatus` under the actions. Costs format with `formatUsd` (`src/lib/format.ts`).
  Strings under `bridge.*` in all 6 locales; fixtures in `src/testing/bridge-fixtures.ts`.

**Find on LibriVox (LibriVox L6, `src/components/librivox/`; admin only).** An admin searches
the community metadata's LibriVox works (never librivox.org) and adds a recording to a books
library; the server's Bridge (`librivox.fetch`) downloads it from archive.org, places and
rescans it, and the server records the book as that recording. The console's Library >
LibriVox (audiosilo-server `admin-ui/src/features/librivox/`) is the same page; keep the rules
in step.
- **The gate**: `librivoxAccess(user, server)` (`librivox-model.ts`) = an admin
  (`isBridgeAdmin`), the `bridge` flag AND `bridge.features` including `librivox`, AND
  `metadata`; `mayAddLibrivox` is its `allowed`. There is no `/server` flag of its own (owner
  decision): the feature is the only sign a server has the routes, and `/server` names the
  Bridge's features only while it is online, so unlike the console (which queues for an offline
  Bridge, the job waits) the player offers nothing while the Bridge is offline. The page shows a
  sentence (`notAdmin`, `unavailable`, `metadataOff`) and sends nothing without `allowed`: the
  search and everything under it mount only then, and the hooks are called nowhere else (they do
  not check the gate themselves) but in the fetch watcher below, which reads only jobs the page
  queued or saw open. Once `allowed` for a connection, the page stays when a `/server` read again
  finds the Bridge away (`unavailable`: its heartbeat lapsed and `/server` dropped its features):
  the search and the followed fetches are kept, a caption says so (`librivox.access.away`) and
  Add and Cancel are held back (`bridgeAway`: a cancel is `bridge`-gated, never sent) until it is
  back; `notAdmin` and `metadataOff` still close it. While away the page asks `/server` again
  every `BRIDGE_IDLE_POLL_MS` with the app in the foreground (its answer is fresh for minutes and
  nothing else reads it on an open page), so Add and the followed fetches' reads come back.
  A `/server` read that failed with nothing kept says so with Retry (`librivox.access.readFailed`),
  never a skeleton for ever. A link without `?connection=` is the default connection's (`useCid`,
  as Find shows).
- **Wire** (`client.ts`, hand-mirrored from `handlers_librivox.go`): `librivoxSearch(q)` (`GET
  /admin/librivox/search`; the server's `lang` and `limit` are never sent), `librivoxWork(id)` (`GET /admin/librivox/work`:
  recordings with `in_library` and the open `job`, null for none), `librivoxFetch(lib, id)`
  (`POST /admin/librivox/fetch`, 202 `{job}`), `bridgeJob(id)` (`GET /admin/bridge/jobs/{id}`).
  Refusal codes `in_library` (409, the recording is on this server in any library; the work
  read again shows where, the body's `library_id`/`path` are not read), `not_book_library`,
  `kind_unavailable` (no Bridge paired, or one without the kind), `library_not_writable`,
  `metadata_off` (404); `addRefusalKey` / `readErrorKey` word them.
- **Hooks** (`hooks.ts`): `useLibrivoxSearch` and `useLibrivoxWork` are `metadata` reads
  (`retry: false`), `useAddLibrivox` a `metadata` write that seeds the job's own read and asks
  the connection's works again whatever the answer; `useLibrivoxJob` is `bridge`, and Cancel is
  `useCancelBridgeJob` (`storeJob` puts a job about no book at its own read, `qk.bridgeJob`). A
  `librivox.fetch` has no book path, so it is followed by its id (not `useBridgeJobs` /
  `useBridgeJobSurface`, which are keyed on a book), polled while open and `active`
  (`librivoxJobPollInterval`: 5 s while a recording row reads it too, 30 s with only the
  watcher asking, 60 s parked, doubling per failed read in a row up to 60 s; a row reads it
  only while its page is focused, `useLibrivoxJob`'s `shown` from `useIsFocused`, React
  Query's `subscribed`, so a page left under another tab drops the pace to 30 s), never after a 404
  nor a refusal. A first read that failed
  with no answer or a server error is asked again every 60 s (nothing else would: its row has no
  status, Cancel or Add until one gets through); a refusal (400, 401, 403) is not, but a 401 or 403
  from a proxy in front of the server (`ApiError.fromProxy`, `isProxyRefusal`) is a read that
  failed, asked again.
- **The fetch watcher** (`fetch-watcher.tsx`, fe#293): every open job a row follows is handed to
  `watchLibrivoxFetch(cid, id)` (a zustand list saved under `audiosilo.librivoxWatches`,
  `LIBRIVOX_WATCHES_KEY`, and read again by the watcher's first mount, so a fetch on its way when
  the app closed is followed at the next launch, fe#299; an Add's job as it answers, row or no row by then, and
  never one the row already reads as ended, whose end the watcher handled), and
  `LibrivoxFetchWatcher` (a root listener,
  `RootListeners`) is its ONE poller: one `useLibrivoxJob(id, true, cid)` per watch, whatever
  page is open, while the app is in the foreground. A row reads the same query with `active`
  false (no poll of its own, so never two). When a job ends the watcher calls
  `librivoxFetchEnded` (the works asked again; a `done` one also `invalidateLibraryLists` and the
  works once more after `DONE_RECHECK_MS`, on a module timer that fires whatever is mounted by
  then) and drops the watch; it also drops one that is gone (404, the works asked again) or
  refused by the server (its own 400 or 403: nothing read again; `followedRead`'s `refused`, which
  also drops the job from the row, so it offers Add again rather than an "Adding" nothing polls),
  judged only once `/server` has
  answered (until then the gate lays that read's own failure over the job's,
  `useCapabilityQuery`). A proxy's 401 or 403 (`ApiError.fromProxy`: its session lapsed, the
  server never saw the request) is no refusal: the watch is kept and the poll asks again, backing off
  as after any failed read. A connection signed
  out (gone, or `needsReconnect` after a 401) holds its watches unread; once signed in again they are read, and a fetch that
  ended meanwhile is handled then. One whose connection is not back `WATCH_TTL_MS` (7 days) after
  it was first watched is dropped, judged only once the session has read its connections; a
  signed-in connection's watch is kept however old, across launches too (a fetch parked in
  `needs_attention` for longer is still followed). A row still open hands its fetch over again with each answer
  that reads it open (a no-op while watched). A failed read (no answer, a 5xx) keeps the watch:
  the poll asks again, backing off. The watcher keeps the hooks' own gate (`bridge`, which
  `/server` sends true only while the Bridge is online) and does not ask `librivoxAccess`: a
  lapsed heartbeat pauses its reads (the query is skipped) and keeps the watch, and while it is
  away the watcher asks each signed-in watched connection's `/server` again every
  `BRIDGE_IDLE_POLL_MS` in the foreground (`BridgeAwayWaker`; nothing else would with no page
  open), so it reads again once the flag is back. Not for ever: a watch saves when `/server`
  first found its Bridge away (`awaySince`, the answer's `dataUpdatedAt`, never before the
  watch; cleared once it is online again), and is dropped at the first answer still away
  `WATCH_TTL_MS` later, so with the connection's last watch the asking stops. Nothing shows
  the drop (no surface shows a watch, and Find on LibriVox opens closed while the Bridge is
  away); a row that reads the fetch open once it is back watches it again. The watcher renders
  again as a recording row starts or stops reading a job (`useReadElsewhere`), so the poll takes the row's pace at once.
- **The page**: `/find-librivox?connection=&library=` (`findLibrivoxHref`, `openFindLibrivox`),
  the Library tab's own page like Find shows (a browse page too, `BROWSE_PATHS`: opening it
  keeps the Library's scroll memory), opened from the Books mode's ... menu (`LibrivoxMenu`,
  beside sort and layout; nothing for anyone else). One scroller: the search (on submit only),
  the works found (those in the app's language first, a stable ranking and never a filter,
  `rankByLanguage`; each with its authors and its language by name, no date: server#676), the
  opened work's recordings under it. A read with nothing to show and no
  network (`/server`, the search, a work) is `OfflineState` (`useUnreadQuery`), and a search or
  a work read again that failed keeps what it shows (the foreground refresh reads both again;
  the rows under them hold the fetches they follow). Add goes to the library the page was opened
  from, or the one picked when the server has several books libraries (podcast libraries are
  never offered), and only after a confirm naming that library and the recording's length and
  sections (`ConfirmDialog`, server#667; the console asks the same). A row follows the last job it queued or saw open on the work
  (`useFollowedFetch`, handed to the watcher), kept after the work stops naming it so a failure
  still says why
  (`fetchView`: steps `manifest|download|cover|place|rescan`, codes in `librivox.fetch.code.*`;
  the Bridge's English is never shown). The work's job is taken only when the work comes to name
  another one: an answer that still names the job before never takes the row back from the one
  it just queued. A job's end is the watcher's (above), page or no page. The status is
  `JobStatusLayout` (`src/components/bridge/job-status-layout.tsx`, shared with Generate's
  `JobStatus`) with Cancel under it (its `children`, where Add sits: the row is the page's width,
  so an end-aligned Cancel floated mid-row). The
  recording's `cover_url` is never loaded (a third-party host, no server proxy). Strings under
  `librivox.*` in all 6 locales (waiting, stopping, the count and a failed cancel are
  `bridge.status.*`'s); fixtures in `src/testing/librivox-fixtures.ts`.

**Player modules (Bridge Phase 2a, `src/modules/`; NOT the repo-root `modules/`, the native
Expo modules).** A server module (off by default, turned on in the console's Settings >
Modules) brings an optional player feature; its capability flag is its id and reads true only
while it is on AND its Bridge requirement is met (`contributions` is the first,
`Capabilities.contributions`, sent false while off).
- **Player modules registry**: `PLAYER_MODULES` (`registry.ts`) is EMPTY in 2a: the slots
  are open and exercised only by tests, so nothing in the player changes. A `PlayerModule` is
  `{id, homeRails?, youSections?, bookActions?}`. `useActiveModules(list)` keeps the modules
  some server of the person listening has on (`anyCapability` over `useCapabilitiesAll`);
  `useModulesOn(cid, list)` one server's (a book's actions go to its own server).
- **Module flags are mirrored**: a module's `id` is a `ModuleFlag` (`registry.ts`), a flag
  added to `Capabilities` (`types.ts`) like any other and named in `ModuleFlag` too, never a
  core flag such as `queue` (the server refuses a module named after one); the capability
  hooks keep their closed key (a typo in a flag name stays a type error).
- **Slots** take an optional `modules` prop (default the registry; tests pass a fake) and
  read flags through `WithActiveModules` (`active-modules.tsx`), which asks nothing with an
  empty list, so a slot renders exactly as before: Home's `ModuleRails` (after Next in your
  series; each rail over only the connections whose server has its module on), the You hub
  (which reads its flags from `useUpcomingEligibility`, the same `/server` reads Upcoming
  waits on, through `activeModules`; `youSections` after Account on a phone, after Journal in
  the wide sub-nav; `parseYouSection(raw, moduleKeys)` opens an active module's key, a key of the
  hub's own is ignored, an off module's link opens Stats, once every server's flags answered (until then the hub
  shows a spinner, so a module's link is not lost to Stats while they load); a module section is a column the
  hub scrolls; a section's `label` is a function of `t`, so it follows the language) and
  `HeroActions` (`bookActions` after Regenerate in the book menu, keyed `<id>:<key>` so they
  never meet the menu's own keys). A slot returns elements (its hooks live in the components
  it returns; the slots still call `homeRails` and `render` behind a component of their own,
  so a hook reached through one never joins the slot's as the active list changes);
  `bookActions` is a plain function, never a hook. A link (`youHref`, `openYou`) takes the
  hub's own sections only (`CoreYouSection`). `BookTab`, `BookActionKey` and `SettingsSection` stay
  closed until a module needs them (Phase 2d).

**Podcasts (Bridge Phase 2d-1, `src/components/podcasts/`, `src/playback/episode-fetch.ts`).**
The server lists a podcast library (`Library.kind === 'podcasts'`) only to a player of 2.2.0 or
later, or a client that lists `podcasts` ("Client identification"; dev cross-origin needs
`EXPO_PUBLIC_IDENTIFY_CROSS_ORIGIN=1`, `client-id.ts`). An episode is an ordinary item at `/book` with `Book.episode` set (only `GET
/item` sends it; list shapes leave it out, so a framework-free reader tells an episode by its
library: `cachedPodcastLibrary`, `useIsPodcastLibrary`).
- **Reads are core, writes are the module's**: shows, episodes and `/me/podcasts` are never
  gated on a flag; Follow and Unfollow are `useCapabilityMutation('podcasts', ...)` (the module
  on AND its Bridge online), shown only to a listener who may (not a kid's account, not the
  demo); otherwise a followed show is a read-only "Following" badge. The fetch status is
  `podcast_fetch`'s.
- **The fetch has one choke point**: `startBookInPlace` (and the player route's auto-start)
  hand an episode not on its server (`needsEpisodeFetch`: `!episode.downloaded` and
  `podcast_fetch === true`) to `requestEpisodeFetch`, never to `playBook`. The controller probes
  `/stream` once (`prepareEpisodeStream`: `Range: bytes=0-0`, the token in the header), follows
  `GET .../podcasts/fetch` every `max(2, Retry-After)` s (paused in the background, asked at once
  on the way back), and at `ready` reads the item and chapters again and starts it in place with
  `{fetched: true}`. It never POSTs by itself: only Try again does (`retryEpisodeFetch`). Any
  other start (and one that plays the episode itself, on its server by then), a profile switch
  or a removed connection ends it; there is no client time cap. The server's 409
  `show_unreadable` (v2.7.0: it can't read the show's folder) ends it `unavailable` with the
  reason and no Try again, and `usePodcastFetchStatus` reads that 409 as an `unavailable` status,
  so the episode page says why instead of failing its read. A start overtaken while it
  looked its episode up hands nothing on (`overtaken`), and the `fetched` start plays only
  while the fetch is still `starting` (`isEpisodeFetchStarting`: a Cancel or another start wins).
  While it is on its way the full player shows `EpisodeFetchPanel` and the dock / mini player an
  `EpisodeFetchStrip`; the book playing meanwhile plays on (decision 6.4).
- **What episodes never do**: open the end credits (`startBookEndWatch` leaves Up next and, with
  auto-play, starts Up next's head only, never the series or folder), cast (`castButtonModel`'s
  `episode`), Send to watch (the tile menu leaves it out), or keep-ahead (it plans books only;
  "Keep the latest episodes" is the episodes' own planner, see the Downloads page below).
  Kids mode shows no podcast library (decision 6.2) and lists no downloaded episode
  (`kidsDownloads`).
- **Episodes download (v2.7.0, fe#166)**: Download / Remove download on the episode page
  (`DownloadControl`, disabled while nothing can fetch it) and in the row's ... menu
  (`offersDownload`: an episode on its server, or one `podcast_fetch` is not `false` for; a list
  shape is looked up once the menu opens, and the live fetch status the episode page and the
  player's fetch keep in the cache, `qk.podcastFetch`, read over the row's own then). The downloads store downloads an episode like a book (its
  item and chapters read first when the caller held a list shape of one on its server, the show's
  title kept in `manifest.showTitle`). One not on its server (`isAbsentEpisode`, or a last failure
  `serverFetch` or a server 503) first waits in `downloads/episode-ready.ts`, OUTSIDE the
  one-at-a-time queue (D2): the entry stays `queued` with `serverFetch: {percent}`, the waiter
  probes the stream once (the listener's Retry POSTs; an automatic download's own retry never does),
  follows the status every max(2, Retry-After) s in the foreground only, at most three asking each
  server at once (counted by `serverIdOf`, so two profiles on one server share them; the rest
  wait their turn, leaving room under the server's five), and on `ready` reads the
  item and chapters (again, when it had them; `fetchFailFast`; none is read before the wait, on web either),
  marks it on its server in the show's cached episode lists with its item's size and length
  (`markEpisodeOnServer`, no list read again and each list keeping its date; an item whose read failed marks nothing, the lists are read again; the player's fetch does the same) and joins the queue. The wait can be
  long, so `episodeWaitEnded` decides again what `queueBook` decided before it: an `auto` download
  the network rule no longer lets start is dropped with no decline mark (`canAutoDownload`), and so
  is one this browser turns out to play transcoded. The fetch limit, 429 and blips ask again
  (`blipDelay`); a failed or impossible fetch ends as a `serverFetch` failure with the server's code
  (`failureText` reads it through `fetchReasonKey`; `identity_changed` also reads the item and the
  library's episode lists again). A refusal of the listener (`accessRefusal`: the server's own
  401, or its own 403 naming no code) is its own failure, `signedOut` or `noAccess`, and the
  player's fetch says it as the reasons `signed_out` / `no_access`; a proxy's 401 or 403
  (`ApiError.fromProxy`) is a failed fetch with the app's reason `proxy_refused` (both places,
  `REFUSAL_CODES`), worded as the proxy headers. The listener's Retry of a failed fetch POSTs
  (past the server's cool-down); until the server answers that POST the waiting entry saves it
  (`serverFetch.refetch`), so a launch asks it again, and a wait that ends signed out, with no
  access or cut short by a launch keeps it on its failure (`failure.refetch`), so the Retry after
  a sign-in POSTs too. The mark stays through every status until one says the fetch is on its
  way, through a launch that finds files of the waiting entry gone (`reviveEntry`), and it goes
  with whoever starts the entry again first: an automatic download that gets there before the
  listener's next Retry sends the POST they asked for (`begin`). Each status a wait reads is written where the episode page and an open
  row menu read it (`qk.podcastFetch`, as the player's fetch does); a row menu follows it only
  while it is open. A wait outlives a reload or restart: `reviveEntry` keeps
  the waiting entry and `resumeEpisodeWaits` asks again once the session has read its connections
  (one with no client then, or in a browser the launch's check finds can't play a download offline, is a download cut short). A cancel or remove stops the wait (`stopWaiting`); the server's
  fetch carries on. The fetch rules the player and the waiter share live in
  `playback/episode-fetch-rules.ts` (import-light: the downloads store must not pull in the start
  path). The row says "On this device" (`episode-on-device`) and the download's state; an episode on
  the device plays from it, with no fetch (`player.tsx` checks `useIsDownloaded`, `startBookInPlace`
  `downloadedEntryOf`: a downloaded item's start source is its server's own when it answers, with no
  `local`), and the hot-swap moves a streaming episode onto its download. Remove-when-finished
  deletes a finished episode like a book. Starting an episode downloads it only when
  `autoDownloadEpisodes` is on (default off, D4b), under the books' network rule.
- **Surfaces**: the Library's `shows` mode (a podcast library offers Shows and Folders only, a
  book mode's link lands on Shows, its book lists are never asked), the show page
  `/podcast?connection=&library=&show=[&order=]` (the server orders the episodes; a serial show
  defaults to oldest first), the episode page (`EpisodePage`, the book page's branch for an
  episode or any item of a podcast library), and Home's "New episodes" rail (followed shows'
  recent episodes with no progress, after Next in your series). Never "Bridge" in listener
  copy, never the server's English: refusals read through `fetchReasonKey` and the follow errors.
  Only the words an admin alone is shown name it (`podcasts.find.admin.*`,
  `podcasts.requests.reason.localAddressAdmin`; `locales.test.ts` holds both rules).
- **Finding shows (Phase 2d-2)**: `/find-shows?connection=&library=[&section=]`
  (`findShowsHref`, `openFindShows`), opened from the Shows mode's Add shows (`ShowsActions`: in
  the sub-nav row on tablet and desktop, above the grid on a phone) and its empty state. Every
  section ends in a follow, so the page is only for a listener who may (`useAddShowsAccess`);
  while the server can't (`podcasts` false: the module off, or its Bridge), its admin
  (`useAdminServerUrl`) is told which, with the console page that fixes it
  (`AddShowsUnavailable`, its `FIX` table over `GET /admin/modules`, `useAdminModules`, read
  again every `BRIDGE_IDLE_POLL_MS` while the page is focused, after a failed read too, never
  after a refusal; once nothing is wrong `/server` is read again and the page opens).
  Everyone else, an older server and a failed read get the general sentence, and
  only an admin's player asks (fe#608). Both ways in go by `useOffersAddShows`: a listener who
  may add, and that admin while nobody can, never on a server with no `podcasts` flag at all;
  the sections follow the flags (`availableSections`: `search` needs `podcast_discovery`,
  `import` needs `podcast_opml`, the feed address is always there). The directory searches only
  on submit (never while typing), Apple Podcasts unless the server offers Podcast Index too
  (only then a picker), the device region for Apple only. Artwork loads only through the
  server's proxy with the media token (`discoveryArtworkUrl` refuses any other URL), and a
  failed load asks the proxy why (`probeDiscoveryArtwork`, a GET) before it mounts again:
  ready at once, showing the bytes the probe brought as a `data:` URI (each ask spends one of
  the caller's artwork tokens, fe#466), a 4xx never, anything else on `artworkRetryDelay`'s schedule, a 429 / 503
  after its `Retry-After` when that is longer (at most 60 s; never shorter, so a busy server's
  1 s can't spend the four tries in a burst) (`artwork-retry.ts`). All copy for refusals lives in
  `find-shows-model.ts`; a code it does not know reads as the general line. A search read
  again that failed keeps its results under "Showing the last results" with the failure and
  Search again (fe#299), hidden while it is asked again.
- **Follow requests poll only while open and seen**: `useFollowRequests(lib, {active})` reads
  `/me/podcasts` every 5 s only while one of the library's requests is open (`queued`,
  `claimed`, `running`, `needs_attention`), `active` (its screen focused: the Shows mode stays
  mounted under a pushed Find shows) and the app in the foreground. A request ending `done`
  reads its library's show list again (`myPodcastsQuery`). A row is named by `requestLabel`
  (the added show's title, else the request's `title`, sent with a directory result's follow
  and an import row's Try again, never kept for a private feed, else its redacted address).
  **`title` goes only to a server with `podcast_request_dismiss`** (`useFollowPodcastByUrl`):
  the server's decoder refuses unknown fields, so an older one answers a follow carrying it
  400 and follows nothing. A failed or cancelled row has Dismiss
  (`useDismissPodcastRequest`, capability `podcast_request_dismiss`, `DELETE
  /podcasts/requests/{id}`; a server 404 dismisses it too). A follow by address keeps its
  request id and turns "Adding" into Following, failed (with the reason) or cancelled once the
  request ends (`requestEnd`), and says nothing more once the list no longer holds it (a
  dismissed request), never "Adding" again; the next Follow clears it, whatever the new
  address comes to. **Shows being added has one row per feed** (`requestsByFeed`, fe#608),
  though the form and an import can each make a request for it; Dismiss clears all of the
  feed's ended ones. The wire's `feed` is redacted to its host, which two shows can share, so
  feeds are told apart only by the addresses this app followed (`src/lib/request-feeds.ts`, in
  memory: after a restart each request has its own row again). A local network's feed
  (`blocked_address`) has no Try again (`canRetryImportRow`, an import's `recently_failed` row
  read as what its request failed with), and `RequestReason` names the Bridge's
  `podcasts.allow_networks` and links its guide for an admin.
- **The OPML import is `OpmlWaves`**, a framework-free controller (its own timers, tested with
  fake timers; `useOpmlImport` wraps it at page level so it survives a section switch and ends
  with the page). It re-uploads the same bytes in waves (the server keeps nothing): after the
  last upload's own requests have ended, fewer than five are open and 30 s have passed;
  `Retry-After` on 429 / 503 `opml_busy`; a wave that moves no `limited` row is `stalled`; five
  busy answers in a row stop it; `mayActFor` before each upload; held in the background. A file
  over 1 MiB is refused before any upload. An upload waits `OPML_IMPORT_TIMEOUT_MS` (330 s,
  past the server's 5 min bound); no answer (a timeout, a network failure, a gateway's 502 /
  504) is `no_answer`, which never claims the list failed (the server may still be following
  it) and reads the shows and requests again, and a server 503 without a code is
  `server_timeout`. The rows are named from the bytes the page holds (`outlineTitles`): the
  server's answer never echoes the list. A name's web addresses are redacted as it is read, as the
  server redacts a follow's title, before it is put on one line (`redactUrls` in
  `feed-redact.ts`, a hand port of Go 1.26's `url.Parse`: keep it in step), cut to the
  server's 1,000 UTF-8 bytes (`MAX_TITLE_BYTES`, as `textclean.Line` cuts), and a name that
  is only an address gives way to the show's folder or the row's redacted `feed`
  (`importRowLabel`). A queued row is read live from the follow requests
  (`liveImportRows`), and `useOpmlImport` remembers each request it saw end, whichever
  section shows (`rememberEnded`, off the shared cache entry): one dismissed since (the
  requests list, another device) keeps its row as it ended (`withEndedRequests`), never
  queued again.
- **Export my shows** (`useExportShows`, capability `podcast_opml`, works with the module off,
  never the demo) reads `GET /podcasts/opml/export` with the Authorization header (never
  `?token=`), saves it the Journal's way (`saveExport`) and toasts the `X-OPML-*` counts; a
  count the browser cannot read (cross-origin without `Expose-Headers`) reads as unknown, and
  the toast always says private feeds are never exported. Check for new episodes
  (`CheckEpisodesButton`) is for a followed show only: it reads the show every 3 s until its
  `last_checked` moves (two minutes at most), then says what it found: the server's
  `status.new_episodes` (fe#466), else (an older server) the episode count's gain ("2 new
  episodes", "No new episodes"; a failed check is the show page's line), and before that
  when the feed was last checked. While the show holds fewer new episodes than the check
  found (the server indexes them later), it reads the show and its episodes every 3 s until
  they are there, two minutes at most.

**The ebook reader (Bridge Phase 3b-1 web, 3b-2 app; `src/reader/`, the route `/read`).** On
every platform (`canRead`: capability `ebooks` and `Book.ebook`; a download holding the EPUB
reads while `ebooks` is unknown, offline, never when it is `false`). The route is `read.tsx`, never `reader.tsx`: the static export would write
`dist/reader.html` over the reader document, and the server answers `/web/reader` with it.
- **An ebook written from the narration** (Bridge Phase 3d): for a book with no ebook of its
  own, a Bridge may write one from the transcript (`.audiosilo/readalong.epub`), sent as
  `Book.ebook` with `source: 'transcript'`. It reads, downloads and follows like any ebook;
  every label reads the one predicate `isNarrationEbook` (`can-read.ts`, the console's name):
  Read says "Read · From the narration" (its accessibility label starts with the visible words:
  "Read from the narration: an ebook written from the audio"; with the place read to,
  "Read from the narration, 42%: ..."), About gets an "Ebook: Written from the narration" row (`aboutContent`; a
  real ebook gets none, Read says it), the full-screen reader's caption leads with "From the
  narration · " and both reader frames are titled `reader.frameTitleNarration`. The 2.8.0
  gate is the server's (`auth.Credential.Sees`; "Client identification"): an older player
  gets no `ebook`, no `readalong` and a 404 on `/ebook`, `/readalong`, `/reading-progress` for
  that book, so there is no client gate; `expo.version` is bumped only by a release commit.
- **The reader is its own document**: `reader/src/` (foliate-js vendored unmodified at the
  commit in `reader/vendor/FOLIATE_PIN.txt`, hashes checked) built by `npm run reader:build`
  into `public/reader.html`, ONE inline script whose sha256 is in its meta CSP
  (`connect-src 'none'`; the server hashes the same script), and the app's variant into
  `src/reader/reader-html.native.ts` (generated, prettier- and eslint-ignored; the same CSP).
  The variants differ only by esbuild's `__NATIVE__` define, used bare at each site (a const
  alias does not fold, and the other variant's code would ship). `npm test` runs
  `reader:check`, so a stale build fails the gate: rebuild and commit both with any change
  under `reader/`. `public/sw.js` never answers it with the app shell. `reader/src/polyfills.js`
  is imported first: foliate calls `Object.groupBy` and `Map.groupBy` on every open, which came
  only with Safari 17.4 and Chrome 117 (the app's iOS floor is 16.4). A foliate bug is fixed
  on our side, never in the vendored copy: `reader/src/render-guard.js` skips the paginator's
  relayout (its ResizeObserver's `render()`) while the section it shows has no root or body
  yet, which threw in `columnize` when the frame resized during a section load (fe#239), or is
  still the frame's `about:blank`, which relocated to a place in no section (fe#257);
  `render-guard-paginator.test.mjs` runs it on the vendored paginator itself, so a re-vendor
  that leaves the guard dead fails. Its
  `watchRelayouts` reads each relocate where the paginator dispatches it (foliate's view
  drops the reason): a relayout (a resize, a rotation, a new text size, fonts loaded) goes to
  the host as `progress` with `relayout: true`, which the host shows and never saves, since
  its page can start a little before the place (fe#172). A relayout is reason `anchor` in the
  section the last relocate was in AND a layout that changed since (the paginator's box, the
  section's `viewSize`, its text size), never the reason alone: foliate says `anchor` for
  real moves too (focus going to a link on another page, a keyboard selection crossing a
  page) and for a section it just loaded, laid out first on the last one's place. Flagged,
  those were never saved: the reader says each page once, so the move that follows onto the
  same page (a contents jump after a contents jump) says nothing. The app's host reopens a
  dead WebView at the last place that was no relayout's.
- **The host** (`reader-host.web.tsx`): a same-origin iframe sandboxed to `allow-scripts
  allow-same-origin` (foliate cannot run in an opaque origin). The host fetches `/ebook` with
  the Authorization header (`client.ebook`, never `?token=`) and posts the bytes as a
  transferable; the reader never sees a token or an API URL. Messages are parsed field by field
  and taken only from that frame on our origin (`protocol.ts`); host messages wait for `ready`.
  A frame that never says it within `READER_START_MS` (a proxy's policy, an old browser) is a
  `ReaderStartError`, its own notice with Try again, never an endless spinner. The download's
  timeout restarts with every piece of the file, so only a stalled one fails. A downloaded book
  is read from its saved copy (`manifest.ebookUri`, `engine.readFile`), fetching nothing.
- **The app's host** (`reader-host.native.tsx`, react-native-webview): the reader loads as
  `source={{html, baseUrl: 'https://reader.audiosilo.invalid/'}}` (a reserved name nothing
  answers; without a base URL Android's foliate makes `blob:null` URLs and the renderer dies).
  Never a `file://` load: no file access flag is on, so the WebView reads no file of the app's
  (the 3b-2 proof: a file load could not be confined to the book). The host reads the EPUB
  natively and posts it in 256 KB base64 chunks (`book-chunks.ts`: `open {size, chunks}`, then
  `chunk {seq, data}`, one read held at a time); the reader (`reader/src/chunks.js`) refuses a
  bad size or count, a chunk out of order, repeated or extra, data that is not base64, and a
  book larger or smaller than announced, as `unreadable`. `originWhitelist={['*']}` with
  `onShouldStartLoadWithRequest` (`allowNavigation`: the base URL, `about:blank`, our blobs
  only): a whitelist miss would go to `Linking.openURL`, so the whitelist admits all and the
  handler refuses. The bridge object is injected into every frame on Android, so every message
  is parsed field by field (`readNativeMessage`); the reader takes only `source === null`
  string events (WebView's own). A content or render process that dies ends that WebView's
  session at once and reopens a new WebView at the last place, `MAX_RELOADS` times in a row,
  then `ReaderStartError`. A death `STABLE_MS` (60 s) or more after that WebView's `opened`
  starts the count again (the system took a book that stayed open); never `opened` alone (a
  book that dies on its first page would reload for good), never Android's `didCrash`. A death
  off screen makes the new WebView only once the app is back (`whenOnScreen`: Android's
  activity visibility, as `quietOffScreen` below reads it, so a reader seen in split screen
  reloads at once, and one behind a permission dialog as the dialog closes, when Android draws
  it, fe#468; `AppState` elsewhere): made away, it may
  get no running process and its start timeout would run out. Each new document is told to the screen (`onReopen`; the web host too, when its frame
  says `ready` after an open reached it): the screen clears `opened`, so the edges, toolbar and
  Jump offer wait for the next `opened`. A `drm` or `unreadable` after the book showed once on
  the screen is said as `start` (the same file opened before), and Try again reopens where the
  reader was (`resumeAt`), not at the screen's first place. In the app the `start` body is
  `reader.failure.start.bodyNative` (no browser to name). `/read` keys the screen by the book:
  a deep link to another book reuses the route with new params.
- **react-native-webview 14.0.1** (exact pin, the Expo SDK 58 pin; bump it only with
  `npx expo install` and a device run of the reader on both platforms). Why
  it: the one maintained WebView for RN, with Fabric support and the process-death callbacks
  the host relies on (`onContentProcessDidTerminate` iOS, `onRenderProcessGone` Android). Its
  sharp edges: a whitelist miss opens the URL in the system (above) and
  `window.ReactNativeWebView` reaches every frame on Android, both handled and tested in
  `reader-host.native.tsx` (`allowNavigation`, `readNativeMessage`); messages to the page
  arrive as a `MessageEvent` on `window` (iOS) or `document` (Android) with `source === null`,
  which `reader/src/reader.js` listens for on both (no test runs the app's document: only a
  device run shows that one). The file access props are set off explicitly
  (`allowFileAccess`, `...FromFileURLs`, `allowUniversalAccess...`), never left to defaults.
- **The EPUB's file in the app** (`ebook-file.native.ts`): the download's copy when it is on
  the device (the host passes `manifest.ebookUri` as `saved`: this module never imports the
  downloads store, which would close a native import cycle through `@/api/hooks` and
  `reading-progress`), else a per-book cache file
  `Paths.cache/reader/<cid>/<lib>/<pathSlug>/book-<size>.epub`, named by the server's
  `ebook.size` it was fetched for. That size is the server's last scan's, while `/ebook` serves
  the file as it is now, so the copy is the book while it is there and not empty, whatever its
  length; its own length (never `ebook.size`) is what the chunks announce, and a new size (a
  scan saw the ebook change) fetches again. Each fetch downloads to a `.part` of its own (two
  readers of one book never share one) in a foreground session (iOS's default background one
  waits days for a connection, so an offline open would spin), then moves it over the cache
  file (`overwrite: true`) and drops the folder's other files except live parts. A server
  refusal becomes its `ApiError` status (`classifyDownloadError`); a failed or aborted fetch
  leaves no part. Sizes and storage have their own failures (fe#172, `ebook-errors.ts`): a book
  over `MAX_EBOOK_BYTES` (512 MB, the reader document's `MAX_BOOK_BYTES`, which a test keeps in
  step) is `EbookTooLargeError`, by the server's size before any fetch and by the copy's own
  length (a downloaded `book.epub` included, never checked against `ebook.size`); the reader
  document says the same (`tooLarge`) for a buffer it could not allocate. No room for the
  server's size (`engine.storageEstimate`), a fetch the disk refused (`storage`), or a cache
  folder or move that failed is `EbookStorageError`, leaving no part (short of room, the reader's
  own copies fetched longest ago are dropped first, as many as make it). The reader screen says
  each in its own words (`tooLarge`, no Try again; `storage`, with Try again), never the
  `fetch` notice. After each fetch the whole cache, every connection's, is held to
  `MAX_EBOOK_BYTES` (512 MB): the copies fetched longest ago (`modificationTime`) go
  first, never the one just fetched or a live part. A removed connection drops its cache
  (`clearEbookCache`, from `reading-progress`'s `onConnectionRemoved`). Downloads save the EPUB as `book.epub` beside
  the audio when the book has one, after the audio: an attempt that fails on the audio never
  fetches it, so a retry fetches it once. Optional: a failure keeps the audio, a cancel cancels
  the book.
- **The place** (`reading-progress.ts`) is `progress-sync`'s pattern (offline queue, latest per
  book, durable mirror, 4xx dropped but a 408 or a 429, which is queued (`isRefusedForGood`),
  replay through each save's connection; a 429 stops the replay and queues the connection's
  saves until its `Retry-After` is over, then replays that connection's only (`src/api/rate-limit.ts`,
  held per connection under its id now, `resolveConnectionId`, so a save naming the id the
  identity migration moved it from waits too; never per `ApiClient`: `resolveClient` builds
  one per call; `routeOnly` in `progress-sync.ts`), as `progress-sync`'s
  legacy queue does (its live saves are queued meanwhile too, and a 429 one gets sets the
  hold) and the listening outbox (a flush sends nothing meanwhile, a 429 on a batch or an
  event sent alone sets it, and its end flushes the connection, the events of an id it moved
  from too); a sign-out's last flush of
  the queues still tries them, the outbox's too, and counts what is left unsent) plus `base_version`:
  the last version this device acknowledged, always sent (0 only when no row was ever seen).
  Every send of a book, the queue's replays and the open reader's saves alike, goes one at a
  time in the tab (`withSendTurn`, fe#173), per book: a request that hangs (up to the client's
  timeout) holds only its own book's saves, and of the saves held behind it only the latest is
  sent. A replay takes the turn per save (replays themselves one at a time, `withReplayTurn`).
  A save on its way replaces an older queued one of its book before the request goes, and a
  sent or refused one drops it. One held behind a save of its book still on its way is queued
  as it starts to wait (the app closed under the hung request replays it). On the web that copy
  is claimed by its own wait (`heldForTurn`, `CLAIM_MS`, not renewed, and live while the
  tab holds the claim's Web Lock through the wait and its send, `holdWaitClaim`; a claim per
  wait, so one that ended holds nothing while another book's save still waits): sent by another
  tab while the save ahead was still out, it went on 0 too and the server kept the further
  place, so a move back was lost. This tab's replays leave it too, so a sign-out's last flush
  (`flushReadingConnection`) first waits for its connection's saves on their way
  (`latestAsked`), then replays what they left queued. A sign-out in another tab (`lastChance`,
  `ReplayQueue.takeOver`) waits for that claim while its lock is held (30 s at most), then
  takes over whatever is still queued: left to the claim, it was purged unsent. In its turn it is sent only while that copy is still queued
  and no other tab's replay claimed it (one did only once the wait's claim ran out): that
  replay sends it (on the version its own earlier save's answer acknowledged, `onOwnVersion`,
  as the reader's send would), and one that left the queue went from another tab or gave way
  to a newer save. One this tab's replay claimed still goes in its own turn (`replayingHere`),
  and the replay finds it settled: left to the replay, it went behind the other books' saves
  of its connection, and not at all once one of them stopped the replay. On the web a tab's
  replay drops a connection's saves as gone only once it is gone from the stored connections
  too (`storedRoute` in `progress-sync.ts`, `storedConnectionIds`; the legacy queue and the
  waiting bookmarks by the same rule; storage that can't be read drops nothing; a save naming
  the id the identity migration moved its connection from is kept by the id it has now, and a
  flush of one connection, `onlyConnection`, a sign-out's last one too, takes it as that
  connection's, `routeOnly`): one signed in
  to in another tab is not in this tab's session, and its saves (a live one waiting for its
  turn too) are that tab's to send. Each save goes through its connection as it is when it is
  sent (`liveClient`), the open reader's waiting one and a replay's: a turn waited for can be a
  request's timeout, and a re-pair meanwhile changed the token.
  A book's captures in a tab are a millisecond apart at least (`lastCaptured`): the queue and
  `settledUntil` tell its saves apart by time. One a replay had claimed is never sent after it
  (`settledUntil`), nor once it has left the queue or another replay claimed it (the replay's
  `ClaimCheck`: a newer save of its book queued in its place, another tab's sent one dropped
  it, or took it over). The queue keeps
  the newest save per book by `updated_at`, whatever order the writes land in.
  The mirror and the stored queue are every tab's: their read-modify-writes take `tabLock`
  (storage only), and a replay claims what it sends (`replayQueue`, as the legacy queue; a
  queued place whose drop storage refused after a newer one was sent is remembered,
  `sentUnsettled`, and never replayed after it). The open reader's saves go one at a time (`saveReaderPlace`): one captured on 0 is
  sent on the version an answer to this device's own save acknowledged meanwhile, since two on 0
  would diverge from each other; never on one adopted meanwhile (the mirror's `own`), so a page
  captured before a Jump never applies on the place jumped to. An
  answer that kept this very save (this device, the same cfi and progression; not its time,
  which the server may replace) is acknowledged at once; one that kept a place this device
  never saw (another device's, or its own at a version it never acknowledged: the device id
  outlives the places kept here) only once the open reader
  has shown it (`adoptServerPlace`: Jump, Stay, or the reader is already there), so a save
  that never saw it stays diverged and never moves it back. Stay then saves the page on screen
  at once, once the acknowledgement has landed (fe#321): left to the next page turn, the other
  device's place stood on the server meanwhile. Before any move since the reader opened, that
  is the place it opened at, never the start of the page it landed on (fe#172). An
  acknowledgement and the reader's captures run one after another in the order asked
  (`withReaderPlaceLock`), so the save a Jump's move makes, or a page turned as the reader
  finds itself already there, is made on the acknowledged version, never on the one read
  while the acknowledgement was still being written. The answer's
  `seen` says which;
  the offer "Jump there?" (`jumpOffer`) is judged against the page on screen. **Which place is the
  newest is told on one clock, this device's** (`newer`, `readingSavedAt`, fe#683), in the lookup,
  in the mirror and on the book page alike: a capture made here as it stands; a row of the
  server's (its `row_version` kept in the mirror) by the server's clock (`knownSkew`, measured
  from the row's own answer too) when an e-reader or another device saved it, since the server
  orders the saves by its own clock and it is the one usually kept right; this device's own row as
  it stands, unless this clock is more than 5 minutes ahead, when the server put its own time on
  it. That time is when the save arrived, so it never beats a page captured here (the mirror
  keeps its own save as it was captured). One order needs no clock (`madeSince`): a page turned here
  on the version of the server's row, whoever saved it, or a later one, is the newer, whatever the
  stamps, since the skew can be unknown or out of date (offline), this clock set back since and
  another's a little fast. Nor does the order of a row stored since a place the server held (its row kept
  here, or this device's acknowledged save: `saved_version`) and no further on (`storedSince`) need one:
  `ResolvePlace` keeps a save that never saw the stored place only from further on, so that row
  is the newer, whatever the stamps (the server's own clock wrong: the phone's page back was
  opened over here, then replaced). A row further on may be a diverged save, however old: the
  clocks decide, and it is offered. A page whose version is past the one acknowledged has none to go by (the
  server's versions started again, a backup restored: `onItsVersions`). One stamped later than
  this clock says now was captured before the clock was set back, so when is not known, which is
  not the oldest: what the versions leave open, it stands against a row of the server's (`unordered`),
  and a row further on is offered. Once the open reader has shown that row (`shown`), over 1% away, the page gives
  way to it: a Jump whose own save was never made reopened at the page, nothing offered. Its queued
  copy does too, once the mirror holds a row in its place (`gaveWay`). Taken as the oldest, it gave way to another device's place 30
  minutes older, with nothing offered. Read raw, a
  clock 10 minutes off opened the book at the older of two places. Two places this clock stamped
  (the queue's saves, and this device's own row with its time as sent) go by their own times, but one
  from before the clock was set back is earlier than any
  made since (`captureOrder`): by time alone it was replayed over the page read since. A queued save
  counts as settled (`settledHere`) only when its time says so too: a page read on the fast clock
  after one was sent on the right clock was never sent. The lookup opens at
  the newest place, or at a queued save the server will keep (diverged and further on);
  opening at a local place, a server row this device never saw comes back as `unseen` (no save
  of the book queued; only a row further on than that place; the local places read once a
  save of the book in flight is answered), which the screen takes as the first answer, so
  Jump shows at the open after a replay from Home (fe#173). A row older than the version this
  device acknowledged (read before the open's own replay was answered) counts as no row: the
  server no longer holds it, so the reader neither opens there nor offers it. One older than the
  version known before the request went out (acknowledged, or that of a row kept here and not
  shown yet: `knownVersion`) is no late answer: the server's versions
  started again (a backup restored, the row deleted), so the acknowledgement is void, in the
  mirror too (`startedAgain`: version 0, or the row's when it is this device's own), and the
  clocks decide (a row kept from before counts as no later than now, so the next page turned here
  is the newer). The answer's `seen` also counts the very version this
  device acknowledged (one version is one write). The open reader marks that version seen
  as soon as it is acknowledged, so a late save cannot show its offer again while the mirror
  write is pending. A newer unseen version can still offer. With no answer from the server
  and no place on this device it fails (the
  fetch notice; Try again looks again): never a guessed start, whose save would replace a place read elsewhere.
  Except offline with the EPUB on this device (the download's copy or the app's cache file,
  `hasLocalEbook`): a request that never reached the server opens at the start, its saves on
  `base_version: 0`, which the server takes as diverged from any row, this device's own too
  (signed out and back in, its places here cleared): it keeps a place further on, and its
  answer offers Jump. A server's answer (`ApiError`) still fails it, and so does a timeout
  while the reachability check still finds the server up (a slow server may hold a place
  further on, fe#173); one whose check timed out too is down, and opens at the start.
  A 401 always fails it: a lookup that succeeded on local places would clear the reconnect
  flag the same request raised (`noteQuerySuccess`). It is asked whatever the browser's online
  flag says (`readingPlaceQuery`, `networkMode: 'always'`): held offline, it would leave the
  reader on a spinner.
- **Keys**: the reader root is `aria-modal` with `data-layer="reader"`, so the player's global
  shortcuts stand back; its own Escape and arrows use `useGlobalShortcut(..., 'reader')`. A key
  pressed in the book stays in the frame: the reader turns pages itself and sends Escape back
  (`escape`). An RTL book (`opened.rtl`) turns forward from the left edge and ArrowLeft. Only a
  bare arrow turns a page: with Cmd, Ctrl or Alt it is the browser's (Back, Forward).
- **Contents** (`TocList` in `reader-screen.tsx`): every entry is drawn, its label on up to
  two lines, and the list scrolls to the current one once it is laid out. From
  `TOC_VIRTUAL_FROM` entries (fe#165) it is a virtual `FlatList` of rows of one height
  (`getItemLayout`, the height following the text scale, labels one line) opened with
  `initialScrollIndex` (`openingIndex`, `src/lib/list-opening.ts`, the player's Chapters list's
  too). Never a virtual list without `getItemLayout` here: opened in its
  middle on rows of unknown height it draws them at offset 0 and goes back to the first
  entries at the first scroll.
- **Appearance** (`use-reader-appearance.ts`, `reader-settings.ts`): the text size and the page
  colours (fe#246: like the app, light, dark, black) are per device, never synced, and both
  surfaces (the reader, the companion's Text tab) read them before the host opens; a theme
  chosen shows at once on every surface mounted (`themeWatchers`). The host
  only ever gets hex colours and a scheme (`ReaderTheme`, `readerThemeOf`): black is the dark
  scheme on `#000000`, so the reader's dark rules and read-along highlight apply unchanged.
- **Immersive mode** (fe#246, `reader-chrome.ts`): the full-screen reader's top bar hides
  `CHROME_HIDE_MS` (4 s) after it shows or was last pressed, or at the first page turn the
  reader made (never the narration's while it follows); a tap in the middle half of the page
  shows it again, and a second hides it. The rules are pure (`mayHide`, `nextChrome`,
  `settleChrome`) under `useReaderChrome`. It never hides with the setting off (the reader
  menu's "Hide while reading", `loadAutoHide`, per device, default on), a screen reader on
  (`useScreenReader`, `src/lib/screen-reader.ts`), no book on the page, or the reader menu,
  the contents or (web) the keyboard's focus on the screen's own controls (the bar, the page
  edges, the cards; never the book's frame), so a keyboard user tabbing out of the book
  brings the hidden bar back. While it can hide, the bar lies over the page (in the apps an
  `Animated.View`, a slide that reduce motion drops), so showing it never lays the book out
  again. The page moves down under it meanwhile, clear of the first line (`pageShift`, fe#601):
  a transform of the bar's measured height less the page's own 32 px margin (`PAGE_MARGIN`,
  the document's `margin`, which a test keeps in step), never more than that margin, so only
  blank page goes out of sight at the foot. The web starts it 300 ms late (`delay-300`, with reduced
  motion too), after a double click that selects a word: its first click shows the bar. On the web,
  which cannot tell a screen reader is on, the hidden bar stays mounted, only slid off the top (a
  CSS transform, never `display:none`, `aria-hidden` or `inert`): a virtual cursor still reaches
  Close and Contents, any focus arriving in it shows and holds it (`focusHoldsBar`), and it
  comes before the book in the DOM, so Close is the first Tab
  stop and Shift+Tab out of the book lands on it. The room above the page is the page's
  colour and holds its largest top inset per window size (`useHeldTopInset`, each size its
  own, keyed by the insets' own
  `useSafeAreaFrame`, which comes with them), since the status bar (hidden with the bar in
  the apps, expo-status-bar, and only while the reader is the screen on top: Reconnect's
  sign-in opens over it) going would shrink it on Android. The Android navigation bar stays (no
  `expo-navigation-bar`). The centre tap is the reader document's `centreTap`
  (`reader/src/taps.js`): a click in the page's middle half (a section's click placed by its
  frame, which scrolls sideways under the page), never one a link took (foliate prevents it;
  it is judged a tick later), a selection, a swipe or a modified click. A read-along sentence
  tap counts too (it seeks and leaves the click alone): with a map in, nearly every tap lands
  on a sentence. It is a `click` on the section's document, the path the read-along's
  sentence tap proved on iOS. In the apps, until a centre tap has arrived in this run of the
  app (`centreTapArrived`), a page turn shows the bar for the wait instead of hiding it
  (`turnShows`), so a WebView that never delivers one cannot strand the reader without it.
  The companion's Text tab has no top bar and ignores it.
- **One session setup** (fe#172, `reader-session.ts`): both hosts start each document's
  session with `startReaderSession` (the channel, the `READER_START_MS` timeout, and where each
  message goes: `ready` runs the host's `onReady`, sends what waited, then the read-along side's
  `documentReady`; `csp` is logged; `seek`, `following`, `readalong` go to the read-along side;
  the rest to the host's `observe`, then `onMessage`). A host keeps only what is its own: the
  web's reopen of a reloaded frame and its fetch, the app's chunked transfer, crash reloads and
  last place. A new message type goes through the session, never into one host.
- **The bytes and the place together** (fe#164): both hosts start the EPUB's fetch (or its
  local read) as soon as they mount, while the screen still looks the place up, and send the
  book only once `placeKnown` is true (`usePlaceGate`), so the open is never the fetch after
  the lookup. The offline lookup's "EPUB on this device" counts the app's cache file only while
  this screen's host did not fetch it: `localEbook` calls `onFetch` as a fetch starts, before
  any file of it exists, and the host passes it on (`ReaderHostProps.onFetch`, fe#193), so a
  copy this screen fetched never opens a guessed start, and a copy that was there is asked
  about as it is. The page edges are narrow (`w-6`) by the reader's MEASURED width
  (`narrowPageEdges`: under `TABLET_MIN_WIDTH`, so the companion's column too), clear of the
  text a tap lands on (fe#165).

**Read-along (Bridge Phase 3c; `reader/src/readalong.js`, `src/reader/`).** A Bridge aligns a
book's ebook with its narration (`readalong.align`) and writes `.audiosilo/readalong.json`; the
reader follows the narration in the book with it.
- **Gating** (`readalong-gating.ts`): `readalongReady` (capability `readalong`, `Book.readalong`
  `ready` with its `generated_at`, the book reads): a stale or absent map is invisible to a
  listener; a surface still waits for the reader's `readalong {state: 'ok'}`. `mayMakeReadalong`
  (an admin, `bridge` and `readalong` on, the Bridge's `readalong` feature);
  `mayMakeFromNarration` (Phase 3d: that, and the Bridge's `readalong_narration` feature).
  Make's hold-back is `readalongBlockKey` (`components/bridge/readalong-model.ts`: from the
  estimate, `no_ebook`, `library_not_writable`, an open generate, detect or read-along job;
  Phase 3d's rule: no ebook, or a narration EPUB, and not `from_narration` is held, the
  narration EPUB in its own words, `bridge.readalong.narrationOff`, as is the server's 409
  `no_ebook` for it, `readalongRefusalKey`'s `narrationEbook`; those words only while the
  Bridge offers `readalong_narration` (`MakeReadalongModel.narrationBridge`): without it the
  server refuses the same way with the switch on, so it reads as `no_ebook`). Generate is
  held back on an open read-along job (`readalong_open`, `bridge-model.ts`).
- **The map** (`client.readalong`, `useReadalong`): header auth only (never `?token=`), its
  timeout restarted by every piece of the answer where it streams (the web: only a stalled map
  fails), three minutes for a whole answer where it does not (the app's fetch), keyed by
  the map's `generated_at` (`qk.readalong`), no retry (404 `no_readalong`, 409
  `readalong_stale` are final). `parseReadalongMap` checks every span (the server checks only the
  head): a CFI starting `epubcfi(` of at most 1024 UTF-8 bytes, finite `0 <= start <= end`; a bad
  span is dropped and counted (`dropped`), never the map; `gaps`/`audio_gaps` are not kept. A
  done `readalong.align` job reads the book's item again (`refreshAfterFinish`), which names the
  map made: a map is one `generated_at`, so no copy is ever read again (a later launch's first
  read of the jobs costs nothing); its list polls while one is open. The estimate
  (`readalongEstimate`) gets `bridgeEstimate`'s budget: the server may hash the ebook first.
- **Protocol**, both ways field by field (`protocol.ts`, `reader.js`). Host -> reader:
  `readalong {map}` (`readerMapOf`: sections' hrefs and spans only; null: none), in the app a
  map over 256 KB of JSON as `readalong {length, chunks}` + `readalongChunk {seq, data}` pieces
  of its text (`readalongMessages`, never cutting a surrogate pair; `createTextAssembly` refuses
  any wrong piece, and a wrong map is `none`), `position {t, rate, playing}`, `follow`. Reader ->
  host: `seek {t}`, `following {value}`, `readalong {state: 'ok' | 'none', unresolved}`.
- **The host API** (`useReaderReadalong`, both hosts): props `readalongMap` (memoise it: a new
  identity is sent again), `readalongPosition()` (read every `POSITION_MS` while a map is in, and
  on the handle's `syncPosition()`), `followNarration` (follow as soon as the map is in), and
  `onSeek`, `onFollowing`, `onReadalongState`; the handle's `follow()` is Back to narration.
  Nothing is held for a document that is not ready: each `ready` gets the map, then the place,
  then `follow` when the last document last said it followed (else `followNarration`). A
  document that never had a map is sent none.
  **The map waits for its EPUB** (`holds`, one rule for both hosts, fe#235): with `onEbook` a
  host calls `opening()` as it starts on a document's file (before that document's `ready`
  reaches the hook) and `identify` once it has the bytes; until their SHA-256 is
  `readalongEbookSha256` nothing at all is said of the map (never `map: null`: the reader would
  answer `none`, a Text tab would take it as a map naming nothing, and following would stop).
  **The file is hashed only when a map could apply** (fe#234): `readalongPossible`
  (`BookReadalong.possible`: a map ready, stale or kept) false opens it unhashed, and `identify`
  puts the naming off until that turns or a map comes, then names the bytes that were opened
  before the map goes: the web from a Blob kept as the bytes were handed over (never a second
  fetch, which could be another edition), the app from the file while its `ebookStamp` (size,
  time written) is the one it opened, else no map. The app then reads one byte first, so a
  download that does not read still gives way to the server's file. The web hashes with
  `crypto.subtle`, in JS where a plain-HTTP page has none.
- **The core** (`reader/src/readalong.js`, ported from the spike's `readalong-core.js`): the map
  is indexed only once the book shows its first place (`attach` after `opened`: a follow `goTo`
  racing the opening one would supersede it); spans sort by time (`indexMap`, a section by the
  CFI's `/6/N` step against the sections' own CFIs, else `view.resolveCFI`); a span in no section
  is `unresolved`. A 50 ms tick reads `PositionClock` (1 Hz samples, moved on at the speed while
  playing, never over 3 s past the last) and finds the sentence by binary search (`spanAt`, held
  2 s across a short gap; a sentence counts as started `START_SLACK`, 0.05 s, before its time: a
  player sought to its start reports up to a millisecond or an audio frame less, and the sentence
  before was lit for as long as it stayed paused, fe#732; `START_SLACK_S` in
  `src/reader/readalong-map.ts` is the same, held by a test). Ranges resolve lazily per section
  document; a CFI naming nothing is skipped (`bad`), never breaking the loop. A tap finds its sentence by CFI order (`findInOrder`
  on the caret's CFI), seeks to its start and follows; samples far from the tap are ignored for
  `SEEK_GRACE_MS`. A person's move (page, scroll, snap, navigation; never a relayout's `anchor`,
  nor one that stays on the page shown, such as a tap's snap) that takes the sentence (between
  two, the next one: `spanAfter`) off the page stops following, and one back onto it follows
  again, both only once the reader has followed; a seek in the player (a sample `JUMP` from the
  clock and from where it would have played on to, so a late sample is no seek) follows again
  once the reader has followed (never one that never did). Moves are made one at a time
  (`inTurn`: the tick's, `follow`'s and the host's page turns wait for each other, each given up
  after `MOVE_MS`, since foliate never settles a `goTo` whose view a later one replaced), and the
  tick lets go of a sentence whose map changed while it waited. A sentence over the page end
  turns the page once the narration passes its shown share. The highlight is foliate's
  annotation drawn with `Overlayer.highlight`. Tests: `reader/test/readalong.test.mjs` (core),
  `readalong-cfi.test.mjs` (the Bridge's Alice map and EPUB, `reader/test/fixtures`, byte copies
  of audiosilo-bridge testdata, through the vendored `epubcfi.js` on jsdom, a devDependency
  pinned to jest's own 20.0.3).
- **Following the narration in the player** (3c-2). `useNarration(target, hostRef)`
  (`narration.ts`): the reader follows only while the playing book is this book
  (`selectPlacedBookKey`); its `readalongPosition()` reads the whole-book place, rate and
  playing, and the host is told at once (`syncPosition()`) on play, pause, a rate change or a
  jump (`narrationMoved`: past `NARRATION_JUMP_S` of where the clock would be); a tap's
  `onSeek` is the store's `seekBook`, only while placed. The full-screen reader's toolbar
  has Play/Pause while this book is placed, using the shared store's `toggle`; its press
  rechecks the target, so a book that changed meanwhile is never controlled accidentally.
  Pausing leaves Follow narration active and saves no reading place.
  `useBookReadalong(ref, book, readable)`
  (`use-book-readalong.ts`) picks the map's source (`readalongSource`): the download's copy
  while the server's book names it, names none (a list row, offline) or calls its map stale,
  else the server's (`useReadalong`). A stale server map online keeps the copy shown (fe#202
  D4: it was made for the download's EPUB, the one read, and is still checked against the
  EPUB actually opened; with the server's EPUB opened instead, none), while the background
  refresh takes a map made again; a stale map with no copy shows nothing. A copy that can't be
  read falls back to the server's. Only a map with a sentence (`hasSpans`) reaches the reader. A read that fails for
  any reason but the server's none (404 `no_readalong`, 409 `readalong_stale`: `readalongNone`)
  is a `failure`, never "no read-along" (`readalongFailure`, fe#192): `retry` (offline, a 5xx, a
  copy that won't read) with a "couldn't load" notice and Try again; `signedOut` (401, and any
  failure while the connection needs signing in again: the sign-in state), `denied` (403),
  `missing` (404 without the code) each with their own words and no Try again; none offers Make
  (a needless multi-hour job). Before the host selects a file, download metadata
  (`useDownloadedEbookSha`, else `useDownloadedEbookSize`) checks the map's fit (fe#193) by
  `fitsDownload`, the download refresh's own rule (a size unknown on either side fits).
  Both hosts then report the actual selected EPUB's source, byte length and SHA-256 through
  `onEbook`; maps remain withheld until `readalongEbookSha256` matches those bytes (F35).
  A download that cannot be read falls back to the server file, whose identity supersedes
  the unreadable download's record. Both local and server maps must fit that selected
  EPUB, including a replacement of the same size; a mismatched map is `ebookChanged`.
  The Text tab can mount its host without a map (`selectingEbook`) while only download
  metadata rejected one, so it learns which EPUB actually reads before settling that failure.
  Its host keys itself by `ebookSelectionKey` (the book and its kept-map/digest/size
  metadata), so a new download of the same target selects a fresh file before using the
  new map. The full-screen reader keeps its already-selected file until it reopens.
  A replacement native WebView selects and identifies the file again before taking a map;
  its document generation cannot reuse the previous document's EPUB digest.
  A map is read once per book (fe#202): the query last shown is held in the cache by an
  observer that never fetches (`pinMap`, one map per client; another book's map, or one made
  again, lets the last go), and its reader form is kept per map object (`readerMapOfOnce`), so
  the phone's Text chip, mounted with each full-player open, neither reads up to 16 MiB again
  nor walks it again.
  **The map's times are put on the book's own files** (`mapOnAudio`, `readalong-map.ts`,
  fe#725): they are whole-book seconds on the file lengths in its `audio.files`, and another
  ffprobe measures an MP3 a few hundredths of a second shorter, which adds up to seconds over a
  book of many files. Each sentence moves with the file it starts in, by the difference between
  that file's two starts, and never leaves it (one read on into the next file ends there); files
  are matched by path, in one Unicode spelling (`pathKey`). The book's side is
  `useBookAudio`: the player's queue while the book is loaded (the place followed is on its
  starts), else the item's `files`. When every start is within 0.05 s only a file's first
  sentence is touched: rounded to 0.01 s it can come just before its file, and a tap on it went
  to the end of the file before (fe#732), so it starts with the file. The map as it is when it has
  no lengths, its files are not the book's (a Cast queue or a download short of the last), or two
  of the book's files share a start (a length unknown). Shifted once per map and audio (a `WeakMap`),
  before the map leaves `useBookReadalong`, so the Text tab, Follow narration and a tapped
  sentence agree, and the reader document knows nothing of it. Whatever else reads a map's times
  goes through it too ("Listen from where you read").
  Withholding a map during identification preserves the reader's last Follow narration choice
  and sends the document nothing (a null map would be answered `readalong: none`).
  A local map read uses `meta: { local: true }`, so a disk success neither clears
  `needsReconnect` nor probes a server marked down (frontend#206).
  A server map waiting for the connection (`paused`, no copy here), or whose read failed
  without a server's answer while the device has no network (a reload offline: `offlineState`,
  fe#142), is `offline` (a map already shown stays meanwhile): neither pending nor
  failed, and the Text tab hides for everyone, an admin too (no spinner, no Make, no "couldn't
  load"); a refusal the server did send (401, 403, 404) still says so. While another copy of the
  map shown is on its way (the download took it, it was made again), the one shown stays (not
  `pending`): a tab or a reader with a map never loses it in between.
  - **The companion's Text tab** (`companion/use-text-tab.ts`, `text-panel.tsx`), right after
    Story: shown once the map is in (a stale or absent map: no tab for a listener), and always
    for an admin who may make one (`mayMakeReadalong`): a spinner while the map is on its way,
    the Make offer when there is none to follow ("again" for a stale map). Never the tab the
    companion opens on unasked (`activeCompanionTab`). Phase 3d: a loaded
    book with no ebook shows an admin the tab (`fromNarration`, the narration hint
    `player.companion.textNarrationHint`, Make) only once its read-along estimate says
    `from_narration` (the library's switch, which the player never sees: `catalog.Library`
    hides it); the estimate (`useReadalongEstimate`'s `enabled`) is asked only for an admin
    with `mayMakeFromNarration` and a loaded book with no ebook, never for a listener, a book
    with one or a podcast episode (a podcast library answers 409 `not_book_library`), and the
    confirmation reuses its cache (one key, `staleTime: 0`). One reader per book
    (keyed by it): the playing book changing under an open tab gets its own, and what a reader
    made of a map (`none`) holds only for that map. It opens at the sentence being read (`cfiAt`)
    with `followNarration`; Back to narration (`FollowPill`) once the listener turned away (the
    page then ends `FOLLOW_PILL_ROOM` above the foot, so the pill never covers the last line,
    here and in the full-screen reader: fe#192); the
    page edges only once the reader answered `ok`; a reader `none` (the map names nothing in
    this ebook) is its own notice with Make again; a section that didn't load (fe#164), a start
    failure or a fetch failure each say so with Try again (a new host). **It never saves the
    reading place**: the companion follows the narration, the full-screen reader is where a
    reading place is made.
  - **The full-screen reader** (`reader-screen.tsx`) gets the map only while its book is the
    playing one, and never `followNarration`: "Follow narration" (the foot pill, once the
    reader said `ok`) calls `follow()`, which shows "Back to narration" once the listener
    turned away; a seek in the player re-follows only after a first follow (the core's rule).
    **No reading-place save while following** (`onFollowing(true)` drops the timer and the
    pending save); leaving following schedules a save of the page on screen at once. A map that
    goes away, or Try again (a new host, which has followed nothing), ends following here too.
  - **Make read-along** (`src/components/bridge/`: `use-make-readalong.ts`,
    `make-readalong.tsx`, rules in `readalong-model.ts`) is Generate's pattern: offered
    (`readalongOffer`) to an admin once the book's jobs are known and none shows its status
    (`readalongStatusJob`: the newest `readalong.align` while open or once failed, shown by the
    shared `BridgeJobStatus`, stage `readalong_aligning`); its confirmation quotes the source,
    the transcription (`readalongTranscriptKey`, the console's `readalongDialogView`: Phase
    3d's `transcripts` held is "None: it uses the transcript it kept (until D)", not held
    "Transcribes: up to N" ("Transcribes again" only with a read-along or a narration ebook
    made before, server#705), unknown (null, or an older server) "Up to" `asr_hours`; "no
    estimate" without `figures`), no agent, and where the text appears (from the narration:
    the lead and the source say the Bridge writes the ebook from the transcript), held back
    (`readalongBlockKey`) on `no_ebook`,
    `library_not_writable`, an open generate or detect job, or the book's own open read-along
    job (`readalong_open`); a refusal reads in the app's words (`readalongRefusalKey`). An open
    confirmation is the book's (`useBridgeJobSurface`): it closes when the playing book changes.
    The job's finish reads the book again (`refreshAfterFinish`); its map follows under the new
    `generated_at`.

**The book page** (`src/components/book/`, the route `book/[libraryId].tsx` only names
`BookScreen`; rules in `book-page-model.ts` and `book-details-model.ts`, both tested) is the
Stacks book page, laid out by its MEASURED width (`bookPageLayout`: the cover beside the text
from 600, the aside as a right-hand column from 900, between the hero and the tabs below it;
the Up next drawer can leave a desktop page phone-narrow). **Hero** (`book-hero.tsx`):
`CoverWash` from `cover_color` (a neutral wash without one), quiet folder crumbs, the eyebrow
(series + "Book N", opening the series page - every series in `series_list` for a book in
several, apart by " / "; else library and server), the title (one size
smaller past 48 characters), the server's `subtitle` under it unless the title already says it
(`heroSubtitle`), the byline (author and narrator pages; the narrator is plain text
where `browse_people` is off), the facts (`bookFacts`), then the place of a book in progress
(percent, "Chapter N of M", time left at the book's own speed, the progress bar: the page's one
pink thing) or the finished badge (`finished_at`) and the stars (`ratings`, `useBookRating`
keeps the note). **Actions** (`hero-actions.tsx`): the primary (`primaryAction`: Pause while
this book plays, Resume chapter N, Start listening, Listen again; through `usePlayBook` with
`toggle`, so it never restarts the loaded book), `DownloadControl` (`short` on a stacked hero), Up next (Play
next / Add to the end, `queue`), favourite (ink, never pink), Add to collection
(`collections`) and `BookActionsMenu` with `omit` (the items the hero already has), and for an
admin the Bridge's `generate` (below: "Generate characters and recaps" as an outline button
after the others, its own row on a phone; "Regenerate" quieter, in the book menu's `extra`).
Labels that count a chapter by its place ("Resume chapter N" here, on Home and the series page,
"Ch. N of M") go through `contradictedTitle` / `resumeChapterLabel` (`src/lib/chapter-label.ts`):
when the chapter's title carries another number (a book that opens with a Prologue), the label
says the title.
`DownloadProgress` and the transcode note sit under them. Chapter rows, timeline taps and pins
go through `usePlayBook` with `at` (below): a phone opens the player on the place, a tablet or
desktop jumps the loaded book there and plays on, or starts this one there. **Tabs** (`bookTabs()`, `src/components/library/book-tabs.ts`):
Chapters (label Chapters / Parts / Files; the default tab) · Recaps · Characters · Bookmarks ·
History · Notes · Series · **Details**, with counts where already in hand (chapters, bookmarks,
notes, characters met; the counts and the pins read `useBookAnnotations` under the route's path,
the same entries the Bookmarks and Notes tabs write). The active tab's panel is `BookTabPanel`
(`book-tab-panel.tsx`; the tab row is the page's). Chapters (`book-chapters-tab.tsx`) is "The whole book" (the player's
`BookTimeline` for ANY book, pins from `useBookAnnotations`, which `usePlayingPins` reads for
the playing book; the rows' place is `rowAt`, previous/next for a book not playing the player's
own `nextSegmentStart`/`previousSegmentStart`) then the rows (`chapterList`: the real chapters at their corrected starts, a
long chapterless file's 30-minute parts as the player makes them, else the files), ending with a
quiet globe caption ("Chapters from the AudioSilo community database") only when the chapters
answer says `chapters_source: "community"` and the rows are those chapters (not parts or files),
or a server-glyph caption ("Chapters found in the narration on this server") for
`chapters_source: "generated"` (Bridge Phase 1d: a Bridge found them in a chapterless book's
narration; same rule), or a pen caption ("Chapters edited on this server") for
`chapters_source: "edited"` (server#240: an admin edited the list in the console, and the edit
applies to the files the book has now; a dormant edit, its files changed, sends the next
source's chapters and caption; same rule), or a list caption ("Chapters from the episode file")
for `chapters_source: "id3_chap"` (a podcast episode's own ID3 CHAP marks, Bridge Phase 2c-2;
same rule), a list caption ("Chapters from the show's chapter list") for
`chapters_source: "podcast_chapters"` (the feed's `<podcast:chapters>` JSON, bridge#186; same
rule), or a notes caption ("Chapters from the show notes") for `chapters_source: "show_notes"`
(the timestamps in the episode's show notes, bridge#186; same rule). An episode never reads
"edited": a podcast library offers no chapter edit (409 `not_book_library`, server#471).
`knownChaptersSource` (`book-page-model.ts`) reads the answer's open
`chapters_source` (an own-key lookup: a source this build does not know is none, so no
caption); the tab keeps the rule that a caption goes only under real chapters, and one
`SOURCE_CAPTION` table (`satisfies Record<ChaptersSource, ...>`) picks the words and glyph.
Bookmarks and Notes are the shared `AnnotationSection` (below), History is `HistorySection` over the shared
listening sessions. Details (`book-details-tab.tsx`): a `Notice` (`ui/notice.tsx`) saying direct
play / converted for this browser (web, `useNeedsWebTranscode`) / plays from this device, the files table ("about N kbps" = size * 8 / duration, folded past 6),
and the path progress keys on. The **aside** (`book-aside.tsx`): About (`BookAbout`, its words
from the pure `aboutContent` in `book-details-model.ts`: `community_description` with the server's
attribution and "Improve this", else the server's `description`, else the work's core
description, else the description a Bridge generated on this server (`aboutContent`'s `work`, the
`bookMetaWork` value, so an unmatched book has it too, and the one source of every work-level
field, the credit included; `BookAbout` takes it as a required prop; the order is picked once,
into `source`, and a `generated` text wears `GeneratedChip` (`testID` `about-generated-mark`)
under the eyebrow, never the credit or "Improve this"), else a sentence naming the author and
narrator; then the production facts known ("Released" is `bookReleased`, the recording's
`release_date` before the server's `published` (a match fills that with the year the work
was first published), the one order the credits' Released row reads too, both through
`formatReleaseDate`, as their Publisher rows both read `bookPublisher`; "First published"
only when it is not the "Released" date, fe#291), the server's own `publisher` / `language` (named via
`Intl.DisplayNames` where the platform has it) /
`abridged` (absent = unknown, no row; the community only ever says true) before the community's; then the book's `genres` and `tags`
as chips (`chipClass`, the filter chips' pill), each opening the Library's Books mode on it in the
book's library, `openLabelBooks`; the publisher rule is `bookPublisher`, shared with the hero's facts; under the
other links out, a LibriVox recording's quiet "Also free on LibriVox" link, `librivoxUrl`: the matched recording's
`librivox.url`, only an absolute http(s) URL, its scheme lower-cased, on `librivox.org` or
`archive.org` (or a subdomain) with no user before the host, LibriVox L5 and fe#291; every link
out goes through `openExternalUrl`, which opens only an absolute http(s) URL, `httpUrl`),
Other versions
(`BookVersions`), Other recordings in your library (`OtherRecordings`, server#241: the item's
`other_recordings`, only when present, each a `RecordingRow` with its own saved progress), Your listening (`listeningFigures`: started, finished, speed, and the time
listened summed from this book's history spans, `listeningSummary`). The panels render inside the page's own ScrollView (never a nested
vertical scroller). Which tabs exist: chapters when there's a list, the three metadata
tabs only when that data is non-empty (so nothing regresses on an older server; an unmatched
book shows Characters and Recaps only for what a Bridge generated on its server, `bookMetaWork`), bookmarks/history/notes always (they're user-creatable, so they must be reachable from
empty - hence the `emptyLabel`), Details always. `tab` is held as an *intent* (`?tab=`); render
falls back to the first existing tab when data changes under it. Labels come from
`TAB_LABEL_KEY` (same module), which deliberately **reuses** the existing strings
(`library.{bookmarks,history,notes}.title`, `book.meta.characters`).

**Enriched book metadata.** One `useBookMeta` fetch at the screen level feeds
`matchedMeta()` and the placeable blocks exported from
`src/components/library/book-meta.tsx` (and the book page's About card, above):
`BookMetaRecapsTab`, `BookMetaCharactersTab`,
`BookMetaSeriesTab` (the rails' pure rules are `series-rails.ts`). Those take **plain data, not a query**, so a sibling block can be
appended without another restructure - which is how the **"catch up on previous books"**
block lands: `previousWorks(rails)` (pure, tested - earlier positions only, from each
rail's shown reading order, deduped, position-DESCENDING, unparsable positions dropped)
feeds one shared accordion into both the Recaps and Characters tabs, and each row
lazily fetches its own work with `useMetaWork(workId, open)` (`client.metaWork` →
`GET /meta/work?id=`, key `qk.metaWork(cid, workId)`, 1h/`retry:false`) - a closed row never fetches, and any
failure (an older server 404s, since it lacks the route) is a quiet caption + the
entry's `web_url` link, never an error. Bodies: the work's `recap_summary.in_short`
(else its furthest book-scope recap via `lastBookRecap`), and its `CharacterCard`s.
`recap_summary.ending` is a **full spoiler** - always behind its own extra tap
(`How it ends` + chip), and for the CURRENT book only offered once `progress.finished`.
`in_short` is **not** spoiler-free either: it is the whole book in one paragraph,
ending included. A previous book (whose row the reader opened deliberately) and a
finished current book show it inline under "In short"; an UNFINISHED current book
heads its Recaps tab with a collapsed `Whole-book summary` + chip row instead
(the shared `SpoilerAccordion`, which mounts its text only once opened). ONE exported
predicate, `summaryIsVisible(summary, finished)` (`in_short` - inline or as that tap
row - or an `ending` once the ending is in play), is called by the screen (feeding
both `bookTabs` and `BookMetaRecapsTab`), by `RecapSummaryBlock`'s own null-guard
and by the render tests - so a Recaps tab can never open onto a panel that withholds
everything; `bookTabs` likewise opens the Recaps/Characters tabs on `hasPreviousBooks`
alone, and counts Chapters as present while `useChapters` is still in flight (so the
row can't start on Bookmarks - firing its GET - and then snap over).
**Reading-order families** (rules in `src/lib/series-orderings.ts`, pick in
`src/stores/series-orderings.ts`): the server collapses a primary series and its
`ordering_of` variants into ONE rail (`BookMetaSeries` = main view + additive
`orderings[]`; an older server sends neither, so every series is its own family). The
reader's pick is remembered PER FAMILY, device-wide (not a scoped key). `seriesRails`
shows the picked order and `previousWorks` reads those same rails, so "previous books"
always follows the pick; a view without the current book contributes nothing (the
Narnia regression test). The collapse is server-side too so an unaware client still
gets one rail per family rather than a duplicate per reading order. Stores persisted as
one JSON document share `persistedDocument` (`@/lib/storage`): a change made before
hydration wins and never clobbers the stored rest. The settings document carries a `version`
(`SETTINGS_VERSION`, `src/stores/settings.ts`), written with every save and kept out of the
store: to change a stored value once, bump it and add the step to `migrateSettings`.
`migrateOnce` runs the steps before the store's first read and records the version it ran
under its own key (`audiosilo.settingsMigrated`), since an older bundle still open in a
browser tab saves the document without `version` (fe#196).
Characters/recaps are the CC BY-SA layer under `work.characters`/`work.recaps`
(`BookMetaCharacter`/`BookMetaRecap`/`BookMetaPosition` in `types.ts`); pure helpers
(`roleLabelKey`/`revealFromStart`/`recapDescriptor`/`sortRecaps`/`seriesRails`/
`previousWorks`) are unit-tested. **Community covers** (rail entries, previous-book rows)
never load from their own host on web: a server with `meta_covers` serves them
(`client.communityCoverUrl(lib, path, cover_url, {size})` -> `GET /libraries/{id}/meta/cover`,
`?token=` like every media URL; the server only serves a `cover_url` that book's envelope
hands out, so pass the same `libraryId`/`path` as `useBookMeta`). `BookTabPanel` builds the
resolver with `useCommunityCover(cid, lib, path)` and passes it to the tabs as `coverFor`
(rails and previous rows both at 320, so a cover is fetched and cached once); the rules are `communityCoverSource` (`community-cover.ts`):
proxied when the flag is on, else the direct `cover_url` on native and the placeholder on
web (the player's CSP takes images only from the server), nothing while `/server` is
unknown (an unreachable `/server` counts as no flag). A tab without `coverFor` shows placeholders. Progressive enhancement - **capability-gated** on
server `metadata` (`!!server.capabilities.metadata`, absent on older servers) and nothing renders while
loading/error/`matched:false`. `client.bookMeta` hits `/libraries/{id}/meta`;
`useBookMeta` keys on `qk.bookMeta(cid, lib, path)` (1h `staleTime`, `retry:false` so
a 502 from a down meta service doesn't spin). Strings under `book.meta.*` (plus the
two `book.tabs.*` keys) in all 6 locales. The wire envelope (`BookMeta` discriminated
union in `types.ts`) is hand-mirrored from the server.
**Generated characters and recaps (Bridge Phase 1a).** A book whose `.audiosilo/` holds
characters, recaps or (Phase 1c) a description a Bridge generated on its server carries
`Book.generated: true` (list, search, item, recent and the next book's `book`), and `/meta`
serves them: for an UNMATCHED book
as `{ matched: false, work }` (`work.id`, `authors` and `language` empty, `title` the book's
own), for a matched one in the dimension the community lacks (community content wins per
dimension); `work.generated` (`BookMetaGenerated {characters?, recaps?, description?,
generated_at?}`) says which. **A generated description (Bridge Phase 1c)** rides in its own
additive field, `work.generated_description` (`{ text }`), never in `community_description` (the
shipped 2.0 app shows that one first, as CC BY-SA): the server fills it only when the community
work has no `community_description`, and the player orders it below the book's own description
and the work's core one in About (above). It is spoiler-free by contract, so `spoilers=hide`
keeps it. Every `sidecars.generate` run writes one as it saves (its progress step
`describing`, its result `description` / `description_error?`), the player's Generate
included; the player has no description-only action (the console's "Write a description"
queues `sidecars.describe`, whose finish `latestDone` also counts, so the book's `/meta` is
read again). **The `/meta` gate is `metaEnabledFor(metadata, book)` (`meta-gating.ts`)**:
the server's `metadata` flag and a loaded book that is not an episode, ids or not, since a newer
server answers a book with neither from its console match (a LibriVox download, LibriVox L5) or
with what a Bridge generated, and an older one answers `matched:false` without asking upstream.
The book page, the companion and reveal toast, Home's Now card and Previously on and the end
credits go through it (fe#290: a console-matched book without ids shows its community content in
the player too, and the companion offers no Generate for a book the community covers). **The
offline copy alone keeps a narrower rule, `canMatch`** (`offline-meta.ts`: `matchableById`, an
ASIN, an ISBN, **`generated`** or a `work_id`, which the server sends since server#484 for a
console match without ids too; never an episode, by the download's book or its cached item: a
list row never says one is): it runs for every download, so a book with none
of them reads as unmatched offline, as an id-less match does from an older server. The series page's anchor (`metadataAnchor`, an
ASIN or ISBN) and Search's characters (`characterBooksToLoad`, the started books, capped,
ids or not) pick their books by their own rules. Two readers of the envelope, and each
field is read through one of them, never both:
`matchedMeta` (the matched half only: the series rails, the AudioSilo Meta links, the end
credits and About's recording facts need a real community match) and `bookMetaWork` (the
matched work or an unmatched book's generated one: About's text and every work-level field,
the Characters and Recaps tabs and their counts, the companion's Who's who and Story so far,
Home's Now card and Previously on, the search's characters). `metaAnswered(enabled, book, meta)` is "the answer is in" for the Generate offer
(a failed lookup is no answer). An unmatched answer WITH a `work` is fresh for only
`META_GENERATED_ONLY_STALE_MS` (2 min, `metaStaleTime`), because the server answers the same
way when the community lookup failed for a book it would otherwise match. Generated content
wears the quiet "Generated on this server" chip (`GeneratedChip`, `bridge.generate.mark`:
`GeneratedMark` puts it at the head of a Characters panel and the Previously On card's list
recap, by `work.generated`'s dimension, a Recaps panel places it per part (`recapMarks`, below),
and the About card under its eyebrow for a generated description) and never the community's
CC BY-SA credit:
**`communityCredit(work, dimension)`** is the work's `attribution` unless that dimension was
generated, and every `Attribution` beside characters (or a lone list recap) reads through it.
The book page's earlier books (`PreviousBooksSection`) are other works: each opened row credits
its own work's `attribution` (its `source_url` is that work's page), never the current work's,
which is absent when the current work's content was all generated (server#218).
Every rendered credit links its `source_url` (CC BY-SA asks the material be linked) and its
licence the deed: `Attribution` and Search's `CharacterCredits` draw both with `CaptionLink`
(companion-pieces.tsx), plain text when the URL is missing or not http(s). Search credits the
character rows on screen (`characterCredits(hits)`, each hit carrying its book's
`attribution`), one line per credit, licence and source page, naming the book when there are
several.
A Recaps panel reads
**`recapMarks(generated, shown)`** instead (Bridge 1e): the whole-book summary's source is
`generated.recap_summary` (absent on an older server, whose `recaps` then stands for both),
the list's `generated.recaps` (the wire sets it for either part, but the server takes a generated
summary only with its generated list, so a shown list it flags is generated), so a community
summary beside a generated list keeps its credit and each part wears its own chip when they
differ (one chip heads the panel when every shown part was generated; a part's chip sits under
the list's heading or above the summary). The book page passes `shown.previous` (its previous
books, the community's): its generated parts then take their own chips instead of one heading
the panel, and its `credit` stays this work's own parts' (server#218).

**Player-redesign data API (Phase 1a, the wire).** `src/api` mirrors the
server's additive redesign endpoints, each gated on its own capability flag (absent on
older servers = false). `useCapability(flag, connectionId?)` reads a flag as `undefined`
(not known yet) / `true` / `false`, and the gated hooks give a server without the flag
no query function at all (`skipToken`), so it is never asked, not even by a manual
`refetch`: `client.authors`/`narrators` (normalised to `PeopleList {people, unknown}`)
and `seriesList` with `useAuthors`/`useNarrators`/`useSeriesList` (`browse_people`), and
`client.listBooks` with `useLibraryBooks` (a `narrator` filter waits for
`browse_people`; a `series` filter waits for `/server`, then asks with `memberships=1` on
`series_memberships`, as `useSeriesList` does: a book in several series, `Book.series_list`,
is matched and counted in each; with the `batch` option (series cards only) on `series_books`
a plain series list (`isPlainSeriesQuery`: `series` with `memberships`, no other key) fetches its
first page through `client.seriesBooksPage`, a per-(library, page size) `createBatchLoader`
(`src/lib/batch-loader.ts`) that collects every series asked for within 10 ms into one
`GET /libraries/{id}/series/books?name=...` per 50 names (fewer when long names would pass 4000 query bytes), under the same `qk.libraryBooks` key,
later pages staying on `/books`; that branch never reads react-query's `signal`, so a card
scrolled off still caches its page from the shared request, which nobody cancels, until a
later page of that query has read it: react-query then cancels the refetch, keeping the old
pages); `client.nextBook` + `useNextBook` (`next_book`, server-resolved: community when it
places its next work, else series -> folder -> none, `source` naming who produced
`next`; a `work` without `local` is the rail's next work left unplaced; a community
`next` can be in another library);
`coverUrl(lib, path, {size, version})` (`cover_sizes`; `size` bounds the longer side;
`version` is the book's `cover_version`, sent as `v=` purely as a cache buster; a
`/me/progress` row, a `Favourite`, an `FsEntry` and a `HouseListeningRow` carry their book's
too (server#215; the `FsEntry`'s is mirrored only, folder rows draw no cover); a progress
row's cover (Home's tiles, Now and Previously on cards, See all, Up next's suggestions, the
palette, the car) takes the row's own before its `/item`'s, so the URL does not change as
the book loads (the Finish what you started shelf reads no `/item`: the row's alone), and a
progress edit's echo (which carries none) keeps the listed row's; a favourite's cover (Home's
rail, the Favourites page, the Collections mode's Favourites card) and a household row's
take theirs);
`bookMeta(..., {includePrevious, hideSpoilers})` and `useBookMeta(..., opts)`
(`meta_bundle`; each variant has its own `qk.bookMeta` key; `nextBook` and an
`includePrevious` request get the server's 30 s budget, not 15 s). `Book` gains
`published`, `description` (item only), `cover_color`, `cover_version`; `BookMetaWork`
gains `community_description` + `attribution` (render the server's text beside CC BY-SA
content), rail entries `local`, the recording `chapter_count` and, on a LibriVox recording only, `librivox`
(`BookMetaLibrivox` `{id, url?, zip_url?}`, LibriVox L5). Phase 2's browse screens
(below) consume the browse lists, `next_book`, the thumbnails and the cover colours; the book
screen and the player still gate spoilers and pick the next book on the device.

**Player-redesign user state (Phase 1b, the wire; Phase 2 uses `queue`, `collections`,
`progress_edit` and `user_stats`).** Same pattern, six more
flags: `queue` (`useQueue` + set/add/remove), `collections` (`useCollections`,
`useCollection(id)`, `useShareTargets(enabled)` - pass false for demo accounts, which
get a 403 - and the collection/items/shares mutations; read-only sharing, a viewer's
`shared_with` is absent), `ratings` (`useRating`, `useMyRatings`, set/delete; a PUT
replaces the whole rating, so an omitted `note` clears it; PUT resolves a part path to
its book but GET/DELETE are exact, so key rating UI on the book's path; list adds resolve
too and list removes are exact, so remove with the entry's own path), `progress_edit`
(`useEditProgress`: PATCH dates / mark unfinished; it does NOT touch the local progress
mirror or offline queue, decision 7; to mark unfinished a book finished at its end, send
a `position` too, or the player resumes it at the end and it finishes again), `user_stats`
(`useMyStats(range)`, `useMyListening(range)`, `useListeningGoal` + set/clear; server
time) and `my_devices` (`useMyDevices`, `useRevokeMyDevice`: NOT for the `current: true`
row - revoking it kills the token before `teardownBeforeTokenRevoke` can save the final
position and the queued progress, so that row signs out through `useSignOut`). A
whole-list PUT (`useSetQueue`, `useSetCollectionItems`) deletes the caller's hidden
(out-of-access) rows too; move one book with an add and a `position` (an index in the
visible order) instead. **Mutations check their flag at call time** and reject with
`CapabilityError` without sending anything when the flag is false or `/server` hasn't
answered yet (no request, so no 401 and no reconnect flag, and never a network failure for
reachability). Each mutation stores its answer
through `storeAnswer` (cancels a read of the same key in flight, which would land over
it, and reads again), is keyed by connection (`mutationKey`, so a pending write keeps
its own connection) and runs one at a time per capability and connection (`scope`).
Gating tests live in `hooks-capability.test.tsx`; each was checked to fail with its gate
removed.

**Player-redesign annotations (Phase 4, the wire).** One more flag, `annotations`: bookmark
labels, edits, and the across-books lists. A bookmark's `label` is a machine key, never display
text (`''` for none; the player's keys and `isBookmarkLabel` are `src/api/bookmark-labels.ts`:
the five `PICKABLE_BOOKMARK_LABELS` and `FELL_ASLEEP_LABEL`; a newer client may store others,
so name a label only once the guard knows it). `client.updateBookmark` / `updateNote` PATCH
(`BookmarkPatch {note?, label?}`, `''` clears the label; `NotePatch {body?, position?}`) and send
only the patch's own fields; `myBookmarks` / `myNotes` / `allHistory` return one `Page {items,
next_cursor?}` (`allHistory` works on every server: an older one ignores the cursor and answers
one page without each row's `book`). The across-books lists are infinite-query option factories
in `hooks.ts`, `myHistoryQuery` / `myBookmarksQuery` / `myNotesQuery` (one `PAGE_SIZE` and stale
time; the two gated ones take `supported` and get `skipToken` without it), read with
`keepFirstPage` on release so a list read 20 pages deep doesn't refetch all 20 next time.
`useUpdateBookmark` / `useUpdateNote` are capability mutations (`CapabilityError`, nothing sent,
as above). **`label` is sent ONLY to a server known to have `annotations`**, because the server's
decoder refuses unknown fields (a 400, and the bookmark is lost): the one owner of that gate is
`postBookmark` in `hooks.ts` (`useAddBookmark` on `useCapability`, the framework-free
`addBookmark` on `cachedCapability`; not known yet counts as no, and the bookmark is still made
without its label). Never call `client.addBookmark` with a label directly. The same gate holds
`client_id` (`AddBookmarkVars.clientId`, the device's UUID for a bookmark) to a server known to
have `bookmark_client_id`, which makes a bookmark at most once per user and `client_id`: the same
one posted again answers 200 with the bookmark it holds, and `Bookmark.client_id` carries it. The
server answers fixed-width UTC timestamps with milliseconds (so they compare as strings) and `[]`
for an empty per-book list (the client still reads an older server's `null` as none).

**Bookmarks made offline wait on the device (fe#356).** The one-tap bookmark (`addBookmarkHere`)
goes through `addBookmarkOrQueue` (`src/playback/annotation-outbox.ts`): straight to the server
when none of its book waits and the server reads as reachable, else (or after no answer, a 5xx,
408, 429 or 401) into `audiosilo.annotationOutbox`, oldest first within a book, a new one always
behind its book's waiting ones. A refusal for good (any other 4xx) or a write storage refuses is
still the caller's error ("Couldn't add the bookmark"). The sleep timer's "Fell asleep" is stored
first (`queueNewBookmark`) and sent only from the outbox: nobody is awake to retry it, and an app
killed while a direct POST was out (up to its 15 s timeout) would lose it; it shows as waiting
until a replay sends it. Only when storage refuses it is it posted straight away, once (its
label on flags read first). The one-tap keeps the direct send: its "Bookmark added" toast and Add
note need the server's bookmark, and the listener is there to see a failure. To a server known to
take a `client_id` (`bookmark_client_id`) it is stored first too, `fresh` with its id, then
posted with that id and taken out once that works or is refused for good (its book's ones stored
behind it meanwhile, held back for it, go then), so a kill mid-POST leaves it to a replay, whose
POST with the same id makes it once at most; a 400 whose server can't be asked why keeps it, as a
replay would, and a sign-out while the POST is out drops it. While that POST is out
it is not waiting: no row, pin or count shows it and no replay from that tab sends it (`posting`,
memory only, so after a kill it shows and replays at the next launch); it shows once the POST has
failed. Another tab knows nothing of that POST: it may show or send it meanwhile, which its id
keeps to one bookmark. On an older server, or flags not read yet, nothing is stored before the
POST (a resend there could make it twice), and a storage write refused leaves the add direct as
before. The outbox is sent
at launch and on reconnect (`startBookmarkSync`, a root service; also once a connection a 401
flagged is signed in again (`onSignedInAgain`), with no backoff meanwhile, and once the wait a 429 asked of its
server is over, `onRateLimitOver`; a 429 on a bookmark's own send, the tap's or a replay's, sets
that wait, `noteRateLimit`: a replay stops there and a tap made meanwhile is stored unsent,
`rateLimited`; and once a proxy's refusals of it end, the server answering itself again,
`onProxyRefusalsOver`, as the stored queues are), with the stored queues in the
foreground and on the web's focus and `online` (`startQueueReplays`), and on a backoff (30 s
doubling to 10 min) while a reachable server keeps failing, through `replayQueue` routed by
`storedRoute` (claims, so two tabs never send one twice; a connection another tab is signed in
to keeps its bookmarks; a sign-out's last send takes another tab's claim over, `takeOver`). A replay of every connection asked
for while one is out joins it (`flushBookmarks`: the web's `online` and focus fire together),
so those two count a failure once; a connection's own replay (its reconnect, a sign-in, a new
bookmark) is never joined and queues behind it. **Sent once (FE-BOOKMARK-IDEMPOTENCY):** every
entry gets a `client_id` (a UUID) when it is stored, or before the one-tap's direct add, and keeps
it across replays and a delete's Undo. To a server with `bookmark_client_id` (flags read first
when not known, `readFlags`) a replay just posts again with it, no read first: a 200 is the
bookmark already held and settles the entry like a 201 (`addBookmark` shows it). An older
server's POST has no idempotency key, so there (and for an entry an older build stored with no
`client_id`, or while the flags can't be read) a replay reads the book's bookmarks first and
takes one with its `client_id` (never one made under another), else one made with no id at the
same second with the same note, as already sent: one the replay did not see there before its
first send of it without the id (`othersHeld`, stored right before that send), else, for one a
send may have reached before it was stored (a direct add whose answer was lost; not one a 401 or
429 turned away), one made at most a day before. One no send without its `client_id` has reached
(`fresh`: the Fell asleep, a one-tap kept without trying the server, any sent only with its id)
is never taken for one at its place, so the night before's at the same second never stands in
for tonight's, and two made in the same second never settle on one; a send with its id leaves
`fresh` alone (nothing is written before it), so it goes with its id only on flags that still
say so right before the POST (else it waits for the next replay). When the read fails, whatever
the status (a 403 or 404 too), the bookmarks wait, and only the POST's own refusal for good drops
one (a 409 `client_id_conflict` too: that id landed, and its book moved since, so a fresh id
would make it twice; not a 400 to one sent with its id while the server, asked again, no longer
takes one: `whyRefused` asks `/server` itself and keeps the answer (`keepServerAnswer`), never
the cached flags, which stay fresh for minutes after a server is rolled back, and one whose
server can't be asked waits; the one-tap's direct add is kept the same way). A send
puts the new bookmark in the book's cached list at once (`addBookmark`), and a replay that finds
one already there puts the server's in it the same way (`showServerBookmark`), so its waiting row
and pin give way to it with no gap before the list is read again. Order holds within a book only: a
bookmark that can't be sent yet holds back the rest of its book for that replay and the other
books' go past it, so one that keeps failing never blocks the connection's queue; a replay stops
only at a failure that is the connection's (no answer, a gateway's 502/504/52x, a 401). One still
failing 7 days after its first failure against a server that answered, and after 10 such
failures (`failedSince`, `failures`, `GIVE_UP_MS`, `GIVE_UP_TRIES`), is dropped with a log line,
never on its first failures; a 503 or 429, a server that is away and a 401 do not count. At most
one failure counts per entry per `RETRY_MIN_MS` (stored `lastFailure`: a connection's own replay
right behind a sweep meets the same failure), and a try that gets past the step its failures came
to (`failingStep`: `flags`, `read`, `post`) starts the count again, as does a gap of more than a
day since the last counted failure (`RUN_GAP_MS`: the app closed, its server away; an older
build's entry with no `lastFailure` goes by `failedSince`), so one old failure and, a week on, an
hour of 500s are not a week of failing, while a POST that fails on every day it is tried still
gives up (a stored step
a build does not know, a later build's in the queue two tabs share, starts the count again too:
`isQueued` takes any name, since an entry it turned down would be left out of the next write). A
labelled one (Fell asleep) is sent only once its server's flags are known (`readFlags` reads
`/server` when they are not) and waits, label and all, while that read fails: here "not known
yet" never sends it bare. That wait is for the flags, not its turn: it holds back none of its
book's unlabelled ones (order holds within a book only among those that can be sent), and it
counts toward giving up on it like a failed send. Signing out or removing a server gives it a last send in
`flushConnectionSaves` (`sendBookmarksBeforeRemoval`) and the removal purges what is left,
after its confirm names them beside the unsynced listens (`unsentBeforeSignOut`,
`src/components/account/unsent.ts`: the sign-out, remove-server and remove-person confirms); a replay
drops the entries of a connection gone once the session has loaded. Waiting ones are listed
among the book's bookmarks (`useQueuedBookmarks`, `QueuedBookmarkRow`: "Waiting to sync", Delete
takes one out unsent, with an Undo that puts it back through the outbox (`discardQueuedBookmark`
resolves the stored entry, `requeueBookmark` stores it again with its `client_id`, `fresh` and
`othersHeld`; never a direct POST: a replay may have sent it just before the Delete), and a
replay skips one taken out after it claimed it) and
pinned on the seek bar, never beside the listed one the server already holds. The outbox is
an `ID_DOCUMENTS` document of the identity migration. The editor's add and the delete's
Undo still post directly (the listener sees the failure there); the car keeps its own
retry list (`CAR_BOOKMARKS_KEY`).

**Upcoming releases (Track U2; the wire is U1's, CROSS-REPO §8).** One flag, `upcoming` (false
while community metadata or the server's job is off), and one read, `client.upcoming()` ->
`GET /me/upcoming` (`UpcomingResponse {status, generated_at?, window_days, items}`, `items` never
null), plus the additive `release_date?` on a `/meta` series work (`BookMetaSeriesWork`).
`useUpcomingAll()` (`hooks.ts`) is ONE query per connection (`qk.upcoming(cid)`, 15 min stale)
in `useApis()` order, and a connection is asked only when its server advertises the flag AND its
user is not a kid (`isKidAccount`; the route answers a kid 403): every other connection has no
query function (`skipToken`), so it is never asked, not even by a manual `refetch`. The pure
rules are `src/lib/upcoming.ts`: `upcomingEligibility` (who may be asked, and `available`:
true / false / undefined while a server's flags load; a non-kid server whose `/server` read
failed, from `useCapabilitiesAllRead` (`useCapabilitiesAll` plus `failed` ids and `retry`, the
same shared reads), is `unreadable`, settled and not loading, so a cold link never waits on it
forever; the You hub reads module flags and Upcoming eligibility from this same result; a failed read asked again stays
`failed` while it is, `failedRead`, since a fetch with no data clears the query's error and
only its `errorUpdateCount` still says it failed, so a Retry stays on screen, busy, rather
than the section vanishing or a skeleton taking its place),
`mergeUpcoming` (tags each item with its connection, keeps the FIRST connection's row of a work
id, then `compareUpcoming`, the server's order across servers: preorders soonest first, releases
newest first, then missing by series name and numeric position) and `isNewUpcoming`
(`first_seen_at` within 7 days for preorders and just-released items: the "New" badge, never for
back-catalogue gaps); a date's own rules are `src/lib/release-date.ts`
(`parseReleaseDate`, and `releaseIsFuture`: a date at its own precision against the UTC day,
"2026" or "2026-10" is ahead only while the whole period is), so `format.ts` and the series model
never import the feature. A failed server adds no items but is named in `failed` (no answer: it
failed or waits for the network, or its flags could not be read; `retry` asks it again, flags
included, and `retrying` keeps the Retry busy while those reads are on their way; a server is
named by `serverDisplayName`), so the page shows "Couldn't load" with a
Retry when no server answered and a note when some did, never "Nothing coming up" for a failure;
`statuses` carries each answered server's `ok|pending|stale` (its notes show over the list or the
empty state). A note naming servers joins them with `joinNames` ("Home and Maya", `common.and`)
and passes `count`, so its verb is plural (`_one`/`_other`). Dates show through
`formatReleaseDate` (`src/lib/format.ts`: "2027", "Nov 2026", "12 Nov 2026" ("Nov 12, 2026" in en-US: `getLocale()` is the UI language with the device's region for it, fe#204), read in UTC; any
other text as it came) and `upcomingDateLabel` by kind: "Out", "Released", "First released"
(the metadata's one date is a work's FIRST release), no line without a date. Surfaces
(`src/components/upcoming/`): Home's rail (without the works Home's Next in your series shows as
a ghost just above, `skipWorks`), the `/upcoming` page (`upcomingHref`) and the You
hub's Upcoming section (below). Their "New" badges count from `useUpcomingClock`, read again
on screen focus and when the app comes to the front (and the stale lists read again then: the
app does not refetch on window focus), steady in between. Every item is `UpcomingCover` (`upcoming-cover.tsx`, Track U3): a
`GhostCover` with the work's real cover drawn over it only when the item's OWN connection (the one
whose row won the merge) advertises `upcoming_covers === true` (never while unknown) and the item
has a `cover_url`; the absence note says "Not on <server>", only about that source server
(the list does not discover holdings across connected servers). The image is `client.upcomingCoverUrl(work.id, { size, version })` ->
`GET /me/upcoming/cover?work=&size=&v=` with the media token (the server serves only a cover the
caller's own list hands out right now; anything else is a 404; `v` is the caller's `fnv1a(cover_url)`, a
cache buster the server ignores: it caches the image for a day and its job can change a work's
`cover_url` in place), never the `cover_url` itself (the
device never contacts the cover's host, and the web player's CSP refuses another host). The ghost
stays underneath, so it shows while the image loads, and alone without the flag or once the image
fails (`failed` is keyed by URI). A tap opens `seriesHref(connectionId, local.library_id,
{ name: local.series, work: work.id })`. Kids see none of it (no request, rail, section or list).

**The upcoming calendar (Track U3; CROSS-REPO §8).** Flag `upcoming_calendar` (true exactly when
`upcoming` is). `client.upcomingCalendar()` -> `GET /me/upcoming/calendar`
(`UpcomingCalendarStatus {active, created_at?}`: the link itself is never returned again),
`mintUpcomingCalendar()` -> `POST` (201 `UpcomingCalendarLink {path, created_at}`; revokes the
previous link; session only, 403 `kid_account` / `demo_account`), `deleteUpcomingCalendar()` ->
`DELETE` (204). `path` is server-relative: `serverLinkUrl` (`src/lib/server-address.ts`) puts
it on the server's away address when it has one, else the address in use (a calendar app may fetch
from anywhere). **The full URL is a credential**: this device keeps its copy per connection in the
secure store (`calendarLinkKey`, `{url, created_at}` JSON; the keychain/keystore, localStorage on
the web, like the session token), never AsyncStorage or the startup cache (its query,
`qk.upcomingCalendarLink`, reads the secure store and is not a startup query; it is `meta.local`, so
the provider takes its success as saying nothing about the server: no reconnect flag cleared, no
reachability check). It is forgotten with the connection (`removeConnection`, a retired stale identity
and the auth reset, in `src/stores/session.ts`: so it goes on sign-out even if Upcoming never
mounted; and `onConnectionRemoved`, after the list changes, with a mint that lands after its
connection signed out forgotten rather than kept), moved by the identity migration
(`moveCalendarLink`), forgotten on Turn off, and replaced on Reset (the mutation stores it before it
resolves; a failed storage write still shows it for the session). The card (`UpcomingCalendarCard`, under the Upcoming page's list while
`available`) has one row per connection from `calendarConnections` (flag on, not a kid: a kid is
never asked; a demo account's row explains and asks nothing) in states from `calendarRowState`:
loading, error (Retry), none ("Get calendar link"), shown (the URL, Copy everywhere, Subscribe as
`webcal://` only where `canSubscribeWebcal`: the iOS app and a browser on an Apple device; Reset and
Turn off, each confirmed), elsewhere (active, no copy here: the link is shown only on the creating device; Reset replaces it
and stops existing subscriptions from updating until they use the new link). A copy whose
`created_at` is not the server's, or of an inactive link, is stale and forgotten, but never while the
row's own mint or delete is pending. A write sets the copy and the status in one step, after
cancelling any read of either in flight (sent before the write, its answer would land over it and the
row would forget the new copy).

**E-readers (KOReader) (v2.8.0 B3; CROSS-REPO §24, §22).** Flags `kosync` (KOReader sync and the
e-reader tokens) and `opds` (the catalog). `client.readerTokens()` -> `GET /me/reader-tokens`
(`ReaderTokensResponse {username, kosync_path, opds_path, readers}`), `createReaderToken(name)` ->
`POST` (201 `ReaderTokenCreated`, the `secret` once; 409 `reader_limit` at 10), `revokeReaderToken(id)`
-> `DELETE` (204); an owner's view of a member's: `memberReaderTokens(id)` / `revokeMemberReaderToken(id,
tokenId)` on `/me/household/members/{id}/reader-tokens[/{token_id}]`. Hooks (`hooks.ts`, all on
`kosync`): `useReaderTokens`, `useCreateReaderToken`, `useRevokeReaderToken`, `useMemberReaderTokens`,
`useRevokeMemberReaderToken`; every write reads again, on each connection here on that server, its own
list and its card of the person whose token changed (`rereadReaderTokens`: a member signed in on this
device and their owner see each other's changes), an End takes its row off at once, and deleting a
member forgets their list. A member's sign-ins ending (`invalidateHousehold`) reads their lists
again too: a token made on a device ends with the sign-ins made there (the server's `madeOn`).
- **The card** (`EreadersCard`, Account page after Listening sync, before API keys; the page mounts it
  on `ereadersShown`: `kosync` and not a demo account; a kid keeps it, its tokens reach only its books):
  rows with "Made {date} · Last synced {ago}" / "Not used yet" and End (confirmed; each End's own
  promise says its failure, even with a second End after it); offline and loading states as API
  keys, a list it could not read with Retry; "Connect an e-reader" asks a name (1 to 100 characters, code points,
  `validEreaderName`) and opens `EreaderMadeDialog`: username, token, sync server and (with `opds`)
  the catalog, each with Copy, the three KOReader steps and "Shown once". State in
  `useEreadersManager` (a ref guards a second submit before `isPending` re-renders).
- **The secret is never stored**: it lives in the manager's state until the dialog is dismissed (not
  the secure store, not the query cache; the manager resets the create mutation once the answer is in
  `made`, and its `gcTime: 0` drops it from the mutation cache; `Dialog` lets go of the content it
  kept for the closing commit).
  Plain monospace, never grouped: KOReader takes it typed exactly, all lower case.
- **Addresses**: `ereaderUrls` puts `kosync_path` / `opds_path` on `serverLinkUrl`
  (`src/lib/server-address.ts`, shared with the calendar link): the away address, else the one this
  device uses now. The card's refusals through `ereaderErrorKind` (`limit`, `gone`, `tooMany`, `failed`),
  a member's End through the household card's `writeError`: never the server's words; an End answered
  404 is already ended and says nothing.
- **A member's** (`MemberReaders` on their card, under Devices): only with `kosync` and once the list has
  a row (the members list carries no count), or to say it could not be read (Retry); End is confirmed
  ("End Evie's e-reader Kobo Clara?") and toasted. The owner makes none here (B3 owner answer Q3).
  Strings under `account.ereaders.*` and `household.ereaders.*` (`locales.test.ts` holds every
  language to English's keys and placeholders).
- **The two reading offers (B3b; client-only, no wire)**. The reader's Jump card names a place
  KOReader pushed as the e-reader's (`JumpOffer.source` from the kept row's `source`:
  `reader.offer.ereader` / `ereaderUnnamed`). The book page's "Listen from where you read"
  (`listen-from-reading.tsx`, owner answer Q2: that page only, no player toast, nothing in
  `store.ts`) is one line under the actions; `PlaceOfferLine` shows Track W's
  `ListeningOfferLine` when `useListeningOffer` has an offer (answered or not), else this one.
  Both buttons' names start with the words they show ("Listen from there: Chapter 2, 4:10").
  Gates (decision 15): the place Resume plays from known (not still on its way), `readalongReady`,
  no Track W offer (nor one still being worked out: `useListeningOffer` is `undefined` while it
  reads this device's id and mirror), the book not playing and not finished; then the server's
  reading row (`useServerReadingProgress`, `qk.readingProgress`, 30 s fresh, set from this
  device's reader saves through `onReadingSaved`; the Read button's query too, which shows its
  percent, "Read the ebook · 42%", never 0%: fe#470); the map only once
  `readingNewer` holds (the row newer than the listening place; never a test of its
  `progression` against the share of audio heard: front and back matter and audio of part of
  the book skew one against the other, so only the map's time says which is further). **The two
  stamps are compared on this device's clock** (fe#643, `readingSavedAt`, `listeningSideOf`,
  `knownSkew`): a listening row and a KOReader push carry the server's clock, this device's own
  reading save its own (the server's once the server re-stamped one over 5 minutes ahead), and
  another device's is read on the server's too (fe#683; the rule is the reader's, "The place"
  above). **The map is asked once per place** (`useTimeAtReading`), and only while the
  page's screen is focused (it stays mounted under the reader, where every page read is a new
  place, and the map let go between two was read again for each): the download's
  copy when it is the map the book names (`readalongSource`), else the server's; `useMapNotes`
  (one per book, the last 64, dropped with the connection) keeps the time of the place last
  put on it, so a place behind is read off the map once, or that the map could not be read
  (asked again by a visit ten minutes on, once made again, or once its server was down and
  answers again, `onReconnect`); then the query cache lets it go
  (`subscribed`, 30 s of `gcTime`), since a map runs to 16 MiB. Then `timeAtCfi` must land more
  than `MOVE_THRESHOLD_S` past where Resume plays from (never back, never within 30 s). The
  press plays there (`play({ at: { position } })`, a `jump` span); listening is then the
  newer, so no answered key is stored; `PlaceOfferLine` holds the pressed keys of both lines
  for the page's life (a line unmounts while the book plays). A place this device saved itself
  reads "You read further here", never its own name. `timeAtCfi` (`readalong-map.ts`), over the
  map on the book's own files (`mapOnAudio`; the note names those files too, `BookAudio.key`),
  is the start of the last sentence at or before the CFI in `cfi-order.ts`'s order (spine
  step, path steps, offset, a text step with none at `:0`; a range is its parent and start;
  assertions and side bias read past; an element's start is at its first sentence), the map's
  spans sorted once per map (a `WeakMap`).

**Spoiler gating by listening progress** (`src/components/library/meta-gating.ts`,
all pure + tested). The listener's position is a 1-based chapter NUMBER derived
from **ONE whole-book POSITION** (`useBookPlace`'s `listening`, also Search's and the series
page's) - the player's live position when this book is loaded (never below the saved one;
and only once its engine load has landed, `selectPlacedBookKey`: until then the snapshot is
still the PREVIOUS book's place, the store's `loadingBook`),
else `useBookProgress` (`qk.progress(cid, lib, path)`) - walked through `chapterNumberAt` against the
screen's *corrected*, memoized chapter offsets (`chapterStarts`, recomputed from the
cumulative file durations, not the server's `book_offset`); no position → 0. **Never
the player's chapter identity**: a chapterless single-file book gets *synthetic*
30-minute chapters (`synthesizeChapters`) whose indexes are wall-clock slices, so
reading them as logical chapter numbers revealed the whole cast an hour in. The
consequence is that a chapterless book gates to 0 whether playing or not (accepted -
"Show anyway" is the escape hatch). The live position is sampled in coarse buckets
(`LIVE_POSITION_BUCKET_S`, exported by `meta-gating.ts` for the book page and Search's
characters; Previously on reads the saved place, never the live one) so the screen re-renders at chapter-ish granularity
rather than per tick; rounding DOWN can only delay a reveal, never reveal early. The player's
companion needs no bucket: `useListeningChapter` selects the chapter NUMBER on the exact live
place (`selectLivePosition`), so it re-renders only when the chapter changes and turns over at
the boundary itself.
That progress query rides the SAME gate as the metadata itself
(the screen passes `bookMetaEnabled`, so there's no wasted GET where nothing is
gated). Its answer is the place Resume plays from (`bookPlace` in `progress-sync.ts`,
fe#211: the resume lookup's pick of the server's row and this device's own records, with the
file place a resume plays), so the page
never shows another device's older row while Resume starts at this device's newer place.
`useBookProgress` itself hands every caller (the book and episode pages, the end credits,
the companion, the reveal listener, `usePlaceIn`) its `position` as that file place read on
the chapters the cache holds (`positionOn` in its `select`, never asking for them; the
cached entry keeps the record's own seconds), so after a server reorder with an old-order
download they all show the same place; read `.position`, never the record's raw one.
A record of this device's reads as version 0 and carries none of the row's own fields, so
when it is the pick the server's row goes with it (`PlacedProgress.server`, read through
`serverRowOf`): the book's dates, another device's place to offer (`ListeningOfferLine`) and
the version an explicit start acknowledges (`knownProgress`) come from that row. A sync
answer's rows reach this cache the same way (`applyAnswer` stores `bookPlace` of each row),
never the row alone.
The profile's progress lists and lookups share this overlay (`useAllProgressAll`,
`useProgressLookup`, `useWithLocalPlaces`). List changes and bursts of outbox changes
share one storage read. **A saved place has one percent**: those lists come on each book's own
timeline (`savedTimeline`: the cached chapters' files and total, `useOnSavedTimelines`, never
asking for them), so Up next, Home's tiles, Downloads and the palette say what the Now card
says; never divide a row's raw `position` by another length. The chapters a launch seeds from a
download that ends before its book does (`isPartChapters`) count only while the book's server can't
be reached (`useOutOfReach`), as on the book's page and in the queue played then: online they said
94% of a book 75% heard until the server's chapters came. A screen that reads the chapters
itself (the Now card, the "Your library is ready" place) holds its figures until they are in
(`useHoldFigures`), so no other percent shows first, but for `FIGURES_WAIT_MS` at most, on a
server slow to answer. A cover tile's and a recording row's own place (`useSavedProgress`) comes
the same way. The Now card reads a loaded book on the player's own
queue (its chapters and total; never its synthetic slices), so Home's percent is the
player's after an offline run and after a server reorder. With
no server answer it reads this device's records alone (the mirror and the offline queue)
**only when the API never answered** (`isServerAnswer` false: offline/unreachable, the start
gate's 503 or a gateway's 502/504/52x for the server down, fe#610, and
it has the server checked with `noteFailure`, like every request: marking it down at once
would have the mirror's success find it up and read every query again, round and round,
frontend#131) - the server's own `ApiError` means
the server ANSWERED and is rethrown, because resolving a 401 as a query *success*
on `qk.progress` would have `provider.tsx`'s `QueryCache.onSuccess` immediately
`clearNeedsReconnect()` the banner that same request just raised. A character shows when `reveal.chapter <= max(current, 1)` (an
unstarted book still shows the from-the-start cast); a recap when
`through.chapter === 0` or `through.chapter < current` (a chapter is only "done"
once you're past it); `finished` reveals everything. `/meta` answers the numbers on this
book's chapters when the book splits finer than the work's `position_scale` (the server's
`meta.OnRecording`, CROSS-REPO section 17), so two recaps can share a chapter when a long track
holds the end of two units (keys carry an index), a label names this book's chapter, and a reveal
can be one past the last chapter when its unit starts inside a long last track: no place reaches
it, so it waits for the finish, and its label reads "Near the end" (`revealIsPastEnd`), since
"From chapter 7" would name a chapter a 6-track book lacks. A book
no finer, a work with no scale, or an older server sends the *work's* logical chapters, which
needn't match the local edition: there the comparison is deliberately approximate. Starts that
say nothing about a place (every chapter at offset 0) read as chapter 0, never the last chapter, and a run of starts alike at the end reads as its first. Not-yet-reached entries are **not rendered**; each tab
footers a quiet "N hidden to avoid spoilers" + **Show anyway** toggle that renders
them marked with a `Spoiler` chip. The reveal is ONE piece of state held by the
**screen** and passed to both tabs (`showSpoilers`/`onToggleSpoilers`) - revealing in
Characters and switching to Recaps must not re-hide what the reader just chose to
see. Descriptions/recap text stay behind their own per-card accordions either way.

**Media auth rides in the URL on every platform** (`src/api/client.ts`
`mediaTokenQuery`): cover/stream URLs embed `?token=` everywhere (`<img>`/
`<audio>` can't set headers on web, and native image/player components don't
reliably forward custom headers); native *additionally* sends the
`Authorization` header belt-and-braces. **This depends on the server's**
`internal/api/middleware.go` - `bearerToken` accepts a `token` query param for
media GETs only.

**Playback (`src/playback/`)** - the fiddly part:
- `PlaybackService` interface (`types.ts`). Metro resolves the engine per platform:
  `service.web.ts` (HTML5 + Media Session) / `service.native.ts`, which is a thin
  bridge to the **custom native module** `modules/audiosilo-player` (AVQueuePlayer on
  iOS, Media3/ExoPlayer on Android - that module owns the audio session, background
  audio, lock-screen/remote commands, gapless multi-file playback, pitch-corrected
  speed, the audio effects and the car). `service.ts` is a throwing fallback for tsc only.
  (There is **no** `register.native.ts` and no react-native-track-player - both are gone; the
  native module registers its own background service.)
- **The module's surface** (`modules/audiosilo-player/src/AudiosiloPlayer.types.ts` +
  `AudiosiloPlayerModule.ts`): the transport, `load(tracks, startIndex, position, chapters?,
  book?)` (the chapter clips drive both lock screens; `book`, a `BookRef`, names the queue so an
  engine that outlives the JS can say later which book it holds), `setConfig` (auto-rewind, skip
  lengths, `smartSpeed`, `voiceBoost`, `headphoneKeys`), `setCarSnapshot(json)`, `getLoadedBook()` (Android; iOS
  null) and `consumePendingBookmarks()` (Android; iOS `[]`), `endCarPlay(id)` (Android),
  `tickIn(ms)` (Android) and `holdPlayAtEnd(held)`, all optional (an older binary has none);
  events `onRemoteMove`, `onRateChange`, `onRemotePause` (iOS only at a held end), `onPlayAtEnd`, `onTick`
  (Android), `onRemoteBookmark`, `onCarConnection`, `onCarPlayRequest`, `onCarPlayCancel` and `onCarPlayLoaded` (Android), `onProgress.silenceSaved` and `onProgress.trackIndex` (the file
  the tick is in, both platforms: Media3 reports a new item's place before its item change, so
  `TimelineMap.sample` names the file, and the service takes the tick under it, never the old
  file's place or length). `onProgress.duration` is the engine's own measure of the FILE
  wherever the item tells it (the store stops a move past it, `pastMeasure`): a whole-file
  item's, and on Android a chapter clip's start plus its length when the clip runs to its
  file's end (a book with a chapter per file, so most multi-file MP3 books, plays as such
  clips) or came out shorter than its bounds; from any other clip, or with no duration yet, the
  server's (`TimelineMap.measureOf`). The transport reports (`onState`,
  `onProgress`, `onTrackChange`, `onRemoteMove`, `onRateChange`) name the book they are of
  (`book`, the module's `BookReport`: Android the current item's, iOS `load`'s; on Android a
  remote move, a speed and a failure are the service's own item's, passed through
  `PlayerBridge`, since the module's controller hears of an item change a message late, and a
  remote move held for the controller to catch up keeps the book it was made in); the service
  keeps it (`reportedBook`, set before its listeners hear the report, and `load`'s own book
  once the load lands). A report of the book a `load` replaced, sent before the load and heard
  after it landed (the events and the load's answer are two channels), is dropped whole in the
  service until a report names another book (`name`), so it is never read as the car's book
  (a Pause or a place of the loaded book); a reload of the same book before then keeps it
  dropped. Every load is also tagged (FE-ANDROID-5): `load`'s `book` carries `load`, a number
  of this JS run's (past the time the service was made), which Android keeps on the queue's
  items (`MediaItems.KEY_LOAD`) and iOS beside the book, and every report of that queue carries
  it back (`BookReport.load`). A tagged report of a load a later one superseded is dropped
  whole, whatever book it names (A, then B, then A again: B's late reports, which the one slot
  above lets through); a report of the latest load ends the watch. A `reset` takes a number of
  its own and stands as a load does, so a tagged report of the queue it unloaded, heard after
  it, is dropped too (the engine's own word after a reset names no book and carries no tag).
  A tag an earlier run of the JS gave (Android: the service played on, and this run adopted
  its queue) is below every one of this run's: its reports are taken until this run loads or
  resets, and dropped after (the adopted book loaded again names the same book, so the rule
  above lets its old queue's late tick through).
  A report with no tag (an
  older binary, a queue the Android service loaded itself) keeps the rule above, and an older
  binary ignores the record field. The store drops a report of a book it does not hold
  (`reportedOtherBook`: one the car or a resumption started, or the one its own load
  replaces while that load holds the store), telling the car sync instead (`onOtherBookReported`, which adopts it on
  Android). Every Android queue names its book, so a report there that names none once one
  named a book is of an emptied engine (Car below), held too.
  Any other report that names none (iOS, the web, a Cast receiver) is taken as before.
  **Feature-detect every function added after the first shipped
  builds**: the JS bundle can be newer than the installed binary (a store build lags), and an
  Expo function called with more arguments than it declares throws. So `load`'s 5th `book` is
  passed only when the binary also has `getLoadedBook` (`moduleTakesBook` in
  `service.native.ts`; the two ship together), the way `setVolume` is detected, and the car seam
  (`src/car/car-native*.ts`) answers null / `[]` and never fires on an older binary. Events need
  no detection (an older binary never sends them). The app has no `expo-updates`, so in practice
  a JS bundle only runs on the binary it shipped in: the checks above stay, but a change to how
  an existing call settles (fe#351's moves resolving once the engine took them) needs no marker
  and no JS fallback for an older binary.
- **Remote moves vs the resume floor.** The `resumeFloor` save guard (below) lowers only for a
  deliberate move, and the lock screen, a headset, CarPlay and Android Auto (their chapter lists
  too) move the engine without the JS asking. The module reports those as `onRemoteMove
  {trackIndex, position, duration?}`, in file coordinates, **before anything publishes the
  destination**: the move, then its `onTrackChange`, then its `onProgress`. iOS tells a move that
  rebuilds the queue (another file, or an item not ready) at once, at the chosen file and target
  (so a stream that never readies, a download hot-swap or a kill during the wait keeps the chosen
  place); its deferred start seek's landing is progress only, never a second move. A remote seek
  in the ready item is told at once too (fe#724: told as it landed, a kill or a pause while a slow
  link still sought kept the place before a skip): iOS holds the progress timer and the file
  change meanwhile (`seekOut`; the latest seek only, `seekGeneration`), and the landing is
  progress only. Unless it landed elsewhere (`TransportReports.landed`: the seek failed, or ran
  into another file): then the place it landed at is a second `onRemoteMove`, since a mere tick
  from the place a move left is dropped as one sent before the move (`staleSinceSeek`). An item
  that failed meanwhile keeps the place told: the queue never goes on past it (fe#753). As the
  move can be told while a `seekTo` or
  `skipToTrack` of the app's own is still out (it replaced it), on iOS that call's place is not
  taken as it resolves (`ownMove`). Nor is one a later move, load or reset of the app's own replaced,
  on any platform: AVPlayer completes a seek whose queue was replaced after the call that replaced it
  has answered. A JS `seekTo(position, fileIndex)` carries the file the scrubber
  showed. iOS rebuilds if the player has moved to another file. Android maps that file and
  position to a chapter item, even if the controller has already published a remote move.
  Older JS can omit the index. On older binaries without `supportsIndexedSeek`, JS uses
  `skipToTrack` for an indexed seek. Android holds controller samples until the remote
  discontinuity confirms the move or 300 ms elapse. A newer JS seek supersedes a held move.
  On iOS a remote seek that exhausts the queue sends the final file and its end before
  `ended`, unless that is the place it told already. A rebuild waiting to play at its start seek reports `loading`; cancelling that
  play reports `paused`. `service.native.ts` tells the store of the
  move before its listeners take the landed place (fe#211). For a binary that sends the place
  first, a tick that jumped while playing (in one file, past what playing explains, or a second
  back; never a play's first tick, a resume's auto-rewind) is held up to 600 ms for its move,
  which replaces it, and is taken after that when none comes (the engine's own move). So no save,
  15 s cut or 5 s keep ends the listening span at the landed place before the move is heard. A
  pause or the book's end leaves a held tick held (taken then, it would end the span at the landed
  place): the save made as playing stops has the place before the jump, the move's own save
  follows, and a held tick no move replaces is told once taken (`onLanded`), which saves again. A
  tick naming another file (`onProgress.trackIndex`) is held the same way unless playing explains
  it (a run on from the file's end); paused, it is the new file's at once. A tick while the app's
  own `seekTo` or `skipToTrack` is out (for up to 10 s: a call that never settles holds nothing
  off for good) is never held (no `onRemoteMove` follows it): held, the call's place would replace
  it as the call resolved, so a seek the engine took clamped at a short measure read as landed
  while playing (fe#351). The store's handler (`userMoved`) lowers the floor to it, counts it in
  `localMoves` (a place reconcile in flight stands back) and persists once the landed place is in
  the snapshot (a microtask later). Without it a lock-screen scrub back past the 60 s tolerance
  never saved. Never sent for JS-asked moves (`seekTo`, `skipToTrack`, `load`), auto-rewind, Smart
  speed's skips or a file running on into the next. `onRateChange` (iOS's rate command, CarPlay's
  rate button, an Android controller; already applied) sets `rate` (clamped; only an out-of-range
  speed goes back to the engine) and persists. The web has neither: its Media Session seeks go
  through the store (`onRemoteSeek`) before the element moves, its Back and Forward as seconds to
  skip by (`skipSeconds`), so they cross file edges as the app's buttons do.
- **The iOS engine is split into files** (`modules/audiosilo-player/ios/`, read their comments
  before touching them): `AudiosiloPlayerModule.swift` is only the Expo module definition;
  `AudioEngine.swift` is the engine (one per module, `AudioEngine.shared` for CarPlay);
  `ChapterClips.swift` the pure chapter-clip maths; `VoiceBoostTap.swift` + `VoiceBoostDSP.swift`
  Voice boost; `AudioEngine+CarPlay.swift` what the CarPlay templates read (the loaded book from
  `load`'s `book`, the chapters, the rate); the scene and CarPlay files are under Car below. A
  native change needs a full rebuild; only the pure parts (`ChapterClips`, `TransportReports`,
  `TrackKeys`, `VoiceBoostDSP` and the like) have a host check (Tests below). Known iOS gotchas
  handled in `AudioEngine.swift`:
  - **A file that fails stops the book there** (fe#753), as on Android and the web. AVQueuePlayer
    drops a failed item and plays the one behind it before the failure is told, so a whole file
    went by unheard with the place past it. The player is therefore never given more than the
    file it plays and the one after, that one once the playing one is ready (`feedQueue`; it loads
    only one ahead anyway, so the hand-over stays gapless): with nothing behind a file that never
    loaded, it runs out instead, and `goOn` decides by `TransportReports.runOut`. A file that failed
    while the one before it still played is told to nobody and loaded once more as it is reached;
    one that fails as it is reached or played is a dead stream, `loading` until the stall
    watchdog's `error`, at that file's start (the end of the one heard). A damaged file fails
    part-way with its item still ready (`failedToPlayToEndTime`), the next file waiting:
    `stopAtFailedFile` takes that one back. That file plays on, in silence past its damage, so a
    failed item is never told as `playing`: told after the failure, that ended the stall watchdog
    and no error came. An item that failed never plays again, so a play from
    outside the app or a seek there loads its file afresh, as Retry does (a skip or a scrub on the
    lock screen too, though the player holds no item by then). Now Playing stands still there and a
    press plays (`standsStill`), though the player goes on wanting to: a play from the lock
    screen that fails again is told to a store already in `error`, which pauses nothing, and the
    clock ran on in silence until a press that only paused. A play asked while its item
    is not ready stays `loading` (`wantsPlay`): AVQueuePlayer drops to paused by itself for some
    ms then, and told, that ended the store's wish to play, so a skip to a broken file's start
    stood paused with no error. It can read `playing` for some ms then too (a skip off a stalled
    stream), which ends the wish only once the item is ready and no start seek waits.
  - **Whether it is to play is the player's `rate`** (`wantsToPlay`; fe#753), which a play or a
    pause changes at once. `timeControlStatus` can lag it by some ms: `playing` right after a
    pause, `paused` right after a play. A skip that read the status in that moment started a book
    just paused, or left a playing one paused, and JS was told the wrong one. `reportState` reads
    both, on a change of either (`TransportReports.playerState`).
  - **Seek before ready.** Seeking a freshly-created `AVPlayerItem` before it reaches
    `.readyToPlay` is silently dropped (esp. streaming) - this made resume start from
    0. The resume/skip start position is **deferred** until `.readyToPlay`
    (`pendingSeek`/`applyPendingSeek`), with play gated (`wantsPlay`) so audio never
    briefly starts at 0. Android doesn't have this - Media3's `setMediaItems(items,
    startIndex, startPositionMs)` honors the start natively.
  - **Single earbud press / "pause needs two presses".** A device ignores
    `MPNowPlayingInfoCenter.playbackState` for third-party apps, so iOS infers our play state
    itself and can get stuck (sending Play while we're already playing, so the press no-ops).
    Fix: route the play, pause AND toggle remote commands all through one
    real-transport-state `togglePlayback()` (`isPlaying`), so a single
    press always flips playback. The engine still sets `playbackState` (`syncPlaybackState`,
    on every change of the player's state, whole-info rewrite and `reset`) because the
    **Simulator** honours it: without it CarPlay's Simulator window reads the app as paused. It
    is not the earbud fix; don't lean on it on a device.
  - **Auto-rewind never replaces a seek still landing** (fe#724): a play soon after a pause steps
    back only with no seek out, the app's own or a remote one (`seekOut`, `pendingSeek`;
    `TransportReports.resumeRewind`). The player can still read the place before the seek, and a
    rewind from there would replace it.
  - **Interruption auto-resume.** It says so (`onState.resumed`), as nobody pressed play. Only
    resume on interruption `.ended` if we were actually playing when it began, otherwise the
    charging chime (a brief interruption) resumes a paused book, and only while the call is still
    what paused it (`InterruptionResume` in `TransportReports.swift`, fe#753): any pause since
    (Play then Pause during the call, the sleep timer), a stop or a load of another book ends
    that. Not a load of the same book: its download can finish during the call. Nor headphones
    gone (`oldDeviceUnavailable`): a call that takes AirPods over may be told the same way. Instead
    a book that was on headphones resumes only onto some, by the route read once the session is
    active again, and never out of the phone's own speaker. That route may lag a Bluetooth
    headset's way back from the call, so a route change in the 5 s after the end is asked too.
  - **Chapter Now Playing (parity with Android).** `load` keeps the chapter clips (the same
    clips Android plays as items; one naming a file outside the tracks drops back to file
    mode, as `buildChapterClips` does). With 2+ clips Now Playing shows the chapter: its title,
    the book as album, a chapter-relative duration and elapsed, chapter number and count. The
    1 s tick updates only elapsed and rate unless the playhead crossed into another clip. The
    scrubber's time is chapter-relative (clamped into the shown clip); a chapter
    step forward = the next clip (across files through `skip(to:position:)`), back restarts the
    clip past 3 s (`ChapterClips.restartThreshold`, Media3's rule), else goes to the previous
    one. Whether a next / previous track command steps or skips is "Next / previous track"
    below. 0 or 1 clips:
    whole-file info and next/previous file. Which of the skip or track buttons the lock screen
    draws is iOS's choice; headsets and CarPlay send the track commands.
    `changePlaybackRateCommand` lists `supportedPlaybackRates` 0.75-2 (CarPlay's rate button
    needs it), and Now Playing always carries `DefaultPlaybackRate`, so CarPlay doesn't read 0x
    while paused.
- **Android: a `MediaLibraryService` with chapter controls (Audible parity)**
  (`AudiosiloPlayerService.kt` + `AudiosiloPlayerModule.kt` and helpers). The service is a
  Media3 `MediaLibraryService` (Android Auto browses it too, Car below) whose session player is
  `AudiobookPlayer`; the module drives it through a `MediaController`. **Media3 is 1.9.0, and the
  module's `media3Version` must be what the APP resolves**: Gradle takes the highest Media3 any
  dependency asks for (expo-camera's CameraX 1.6 pulls 1.9.0) while the module compiles against
  its own declaration, so a lower one compiles and then breaks at run time (on 1.5.1 our
  `ResumptionReceiver` override was never called and resumption crashed the app). The module's
  `strictly` constraints make the app graph fail to resolve when anything asks for another
  Media3: bump `media3Version` with it and adapt the code. Each **chapter is a
  clipped `MediaItem`** (`MediaItem.ClippingConfiguration`, built from the `chapters` arg to
  `load`), so the system scrubber is **chapter-relative** and `COMMAND_SEEK_TO_*_MEDIA_ITEM`
  give **prev/next chapter**. The **skip buttons** seek by the listener's skip lengths
  (`PlayerConfig`) and wear the nearest of Media3's **predefined** `CommandButton` icons
  (`ICON_SKIP_BACK_5/10/15/30`, `ICON_SKIP_FORWARD_*`, since Media3 **1.5.0** - no app-shipped
  drawable, not icon-less, so the old "Android 16 drops icon-less actions" problem is gone),
  wired as **custom session commands** (`setSessionCommand` +
  `MediaSession.Callback.onCustomCommand` → `player.seekBack()/seekForward()`), **NOT**
  `COMMAND_SEEK_BACK/FORWARD` - those map to the legacy `ACTION_REWIND`/`FAST_FORWARD` that
  the modern Android media UI silently ignores (`dumpsys media_session` showed
  `custom actions=[]` and no buttons). **Register them with `setCustomLayout`, NOT
  `setMediaButtonPreferences`**: the slot-based preferences API capped the notification (on
  1.5.1) at 3 actions (drops the secondary slots - `dumpsys notification` showed `actions=3`),
  whereas `setCustomLayout` makes the provider emit standard `[prev, play, next]` (auto, when
  the seek-to-prev/next commands are available) **+** the custom skip buttons = all 5
  actions, alongside the draggable chapter scrubber → the full lock-screen row
  `[prev-ch] [scrubber] [next-ch] [back] [fwd]` (`dumpsys`: `actions=5`, device-verified on a
  Pixel). A third custom button, the bookmark (`audiosilo.BOOKMARK`), is left out of the
  notification's own actions by our `NotificationProvider` (so the phone keeps its five) and
  shows in Android Auto's overflow. The **app logo** is the notification small icon
  (`DefaultMediaNotificationProvider.setSmallIcon` +
  `android/.../res/drawable/ic_notification.xml`). `AudiobookPlayer` (a `ForwardingPlayer`)
  still applies auto-rewind on every `play()` and hides prev/next **only when there's a
  single item** (a chapterless single-file book, so "previous" can't restart it).
  **A failed engine reads as stopped, never as a fatal error** (fe#157): idle with an error
  and a queue loaded, `AudiobookPlayer`'s getters read ready with no error, and the service
  clears its playWhenReady as it fails (`onEngineFailed`), so the platform session (built from
  the getters) says paused with play available (a fatal error there is Android's error state,
  in which Android Auto drops its controls). Media3 controllers hear the engine's own idle,
  with no error (the session copies a state change's argument). A play prepares it again
  first (`prepareIfFailed`); the app hears of the failure from the service
  (`PlayerEventSink.playerFailed`), and the car shows `labels.playbackError` as a non-fatal
  session error. Every `onState` carries the engine's `playWhenReady`, so JS hears a play
  asked from outside the app (`onPlayAsked`) and follows one made after playback stopped in
  `error` as a press (`playAskedFromOutside`: `loading`, the stall watchdog, "Playback
  stopped"); its `loading` alone is held by the error.
  - **A long MP4-family file plays as one whole-file item** (fe#194, `ClipBudget` in
    `MediaItems.kt`): Media3's `Mp4Extractor` keeps the file's whole sample table on the Java
    heap (about 33 bytes per AAC frame: ~120 MB for a 23.5 h m4b), and every clip is its own
    extractor, two of them alive at each boundary (the next is prepared while the current
    plays). A file whose two tables plus 64 MB don't fit `Runtime.maxMemory()` drops its
    clips (no lock-screen chapter scrubber or prev/next chapter for it; the app's chapters
    are unchanged); other files keep theirs. A file of unknown duration counts as long as its
    clips reach (the last, "to end", as long as its longest). The module's manifest sets
    `android:largeHeap="true"`, so books up to about 41 h keep their clips. **A queue
    replaced by `load` is released first** (fe#202): the module `stop`s a prepared player
    before setting the new items, so the old queue's extractors (two at a chapter boundary)
    are not alive while the new ones load; the events of that stop (an idle, the old place)
    are the old queue's and never reach JS (`replacing`). The controller masks that stop as
    an idle only (no `onIsPlayingChanged(false)` for a queue that was playing, then or once
    the new one buffers), so `load` stops the 1 s progress loop itself; the new queue's
    `playing`, or its buffering on the way to playing, starts it again (`ProgressTicks`: the
    loop also runs while a stream buffers to play, the stall watchdog's heartbeat with the
    screen off, fe#158). A direct car or resumption replacement goes through
    `AudiobookPlayer.replaceQueue`, which stops and prepares a previously prepared engine.
    An identical car queue that the service marked for reuse plays on at its place. Not covered: two adjacent long
    files that both play whole (each over half the budget) still hold both tables where they
    meet, since Media3 prepares the next item before the current ends; only a queue of one
    file at a time would avoid it.
  - **An MP3 with no seek header is held to the server's length** (`KnownDurations.kt`): with
    no Xing, VBRI or MLLT header Media3 1.9.0's `Mp3Extractor` guesses a constant bitrate from
    the FIRST frame, so a VBR file read as a fraction of its length (a 139 s file as 29.9 s).
    `KnownDurationMediaSourceFactory` notes each item's server length (its
    `KEY_FILE_DURATION` extra) by uri, and `KnownDurationExtractorsFactory` wraps the MP3
    extractor so a disagreeing constant-bitrate seek map is stretched onto that length and the
    sample times after a seek follow (`Retimer`; played from the start the times are the frame
    count, exact). Seeks are then as close as the file's average bitrate, as in a browser.
    Disagreeing is more than 2 % apart (`Retimer.AGREES`): a real CBR file with a tag after its
    audio reads long by the tag's bytes, and stretched its seeks would land that much off.
    `FLAG_ENABLE_INDEX_SEEKING` is no fix: in 1.9.0 it replaces only an unseekable seeker, and
    the guess is seekable whenever the length is known; where it applies (no length) a seek
    reads every byte from the last indexed frame on. Tested on synthetic frames
    (`KnownDurationsTest`).
  - **The JS store + iOS stay file-based**: the Android module translates between its chapter
    clips and the file-relative `(trackIndex, position)` the bridge reports through
    `TimelineMap` (in `MediaItems.kt`: `fileToItem`/`itemToFile`), built from each item's own
    `MediaMetadata.extras` (`fileIndex`, `startInFile`, the file's duration, plus the
    `BookRef`), so it is right for a queue the module loaded AND for one the service loaded
    itself (the car). Items are built by one `MediaItems.buildQueue` / `toClipItem`.
    `buildChapterClips` (`book-queue.ts`) returns `[]` for 0/1 chapters → one item per file. A
    `SimpleCache`/`CacheDataSource` keeps clipped single-file **streaming** gapless (clips
    re-open the same URL) - device-verified on a Pixel; the safety fallback if a future device
    regresses is to make `buildChapterClips` return `[]` for single-file books.
  - **Who moved the player.** The module's controller connects with the hint
    `audiosilo.app=true`; `PlayerBridge.isAppController` requires the hint **and**
    `controller.uid == Process.myUid()` (any app can send the hint; Media3's own notification
    controller shares the uid but not the hint). `AudiobookPlayer` reports a seek, skip or
    speed change from any other controller (`isRemoteRequest`; the custom skip commands, which
    the session doesn't attribute, pass their origin through `withOrigin`). The service's own
    moves (auto-rewind, a car play spec's rate) run inside `internal { }` and never count: **a
    new service-made seek or speed change must go through `internal { }`**, or JS reads it as
    the listener's and lowers the resume floor. The module emits `onRateChange` at once and
    `onRemoteMove` once its own controller has caught up (its next position discontinuity, or
    300 ms).
  - **The exported service is a security boundary.** Auto and the system bind to it, and
    Media3's default would accept any item carrying a URI and fetch it with the session's auth
    header. So `onAddMediaItems` refuses every controller but the app's, `onSetMediaItems` from
    another controller takes only car item ids and voice queries, and `AuthHolder` adds the
    bearer token **only to requests to the origin of the loaded book's tracks** (never to
    another host an item or artwork URI names). Keep all three when touching the service.
  - **`PlayerConfig` persists** (auto-rewind, the skip lengths and `trackKeysSkip`, in the
    `audiosilo.player` SharedPreferences, beside the effects switches) whenever `setConfig` changes it, and the
    service restores it in `onCreate`, so a book the car starts with no JS honours the
    listener's Settings.
- **Next / previous track** (fe#247, `headphoneKeys` in `src/stores/settings.ts`: `skip`, the
  default, or `chapter`; one row in Settings > Playback; no wire change). A press that arrives
  as next / previous track (a double or triple press on headphones, a keyboard's media keys, a
  car on plain Bluetooth) skips by the skip lengths or steps by chapter. CarPlay's and Android
  Auto's own next / previous, and the ones Android draws, always step by chapter. The choice
  reaches each engine through `configure`, at once and at every launch, and a press is always a
  remote move. The seek lock (below) never holds it.
  - **A native skip crosses the start of its chapter or file** (`SkipPlace.kt`;
    `TransportReports.skipPlace` on iOS, by file), as the app's own does: headphones, the lock
    screen's and notification's skip buttons, the car's. It is one seek straight to the place, so
    JS hears one `onRemoteMove`, and quick presses add up. The length of the item before is the
    engine's own reading, else the load's. Unknown, a skip back stops at the item's start, and one
    pressed within a second of that start goes to the start of the item before. A skip forward
    crosses too, but from an earlier item it only ever lands inside the last one, else at its
    start: only a skip made in the last item can end the book. The resume rewind stays in its item.
  - **iOS** (`AudioEngine.trackKey`, the pure rule in `TrackKeys.swift`): the car is told by
    the audio route (`.carAudio`, CarPlay), since its buttons and its wheel send the same
    command as headphones; a car on plain Bluetooth can't be told apart and follows the choice.
  - **Android**: a KEY follows the choice, at one door, `LibraryCallback.onMediaButtonEvent`
    (`TrackKeys.press` says which keys; `AudiobookPlayer.trackKey` skips, also in a book of one
    item and the last chapter, where Media3 drops a next key). A transport COMMAND steps by
    chapter: System UI's drawn previous / next (they sit beside the two skip buttons), Android
    Auto, the app; not an LE Audio headset's (below). Below Android 13 the drawn buttons send
    keys too, told by the session uri in Media3's own intents (`intent.data`). A headset's
    double tap of play/pause follows the choice: Media3 turns it into a next, which arrives as
    the same controller as System UI's, so `playPauseKeyInProgress` marks it while that key's
    message runs. Classic Bluetooth (AVRCP) and wired headsets send keys; **LE Audio** ones (the
    media control service in Android's Bluetooth) send transport commands, told by the
    controller's package (`TrackKeys.fromHeadphones`), so they follow the choice too
    (`AudiobookPlayer.commandSkips`; read in AOSP and Media3, not tried on a device). With no
    next item (the last chapter, a book of one item) Media3 drops both the double tap and an LE
    Audio next, whatever the choice.
  - **Web**: `nexttrack` / `previoustrack` in `mediaSession` go through `onTrackKey` to the
    store, which skips or steps with the app's own `skipSeconds` / `stepSegment`
    (`runTrackKey`, `src/playback/track-keys.ts`).
- **Smart speed and Voice boost** (two device-wide settings, `smartSpeed` / `voiceBoost` in
  `src/stores/settings.ts`, off by default, reaching the engine through `configure`; the pure
  platform rules in `src/playback/effects.ts`; ONE `EffectsSettings` component in both the
  speed sheet and Settings > Playback; no wire change). **Voice boost** runs everywhere it can,
  with one native preset (80 Hz high-pass, -20 dBFS, 3:1, 6 dB soft knee, +12 dB make-up,
  -1 dBFS limiter: the per-sample peak detector puts the unity point at -2 dBFS, above
  narration's peaks, so the make-up is never taken back): Android a `VoiceBoostProcessor` after
  Sonic (always active; the switch ramps dry/wet over ~20 ms, since toggling `isActive` would
  flush the sink: a gap and a position jump); iOS an `MTAudioProcessingTap` per item running
  `VoiceBoostDSP` (no allocation, locks or Swift refcounting on the render thread; every item
  gets its tap before it plays, switch on or off, for the current item and two ahead, because
  setting `audioMix` on a playing item is a ~1 s dropout); the web a Web Audio
  compressor/trim/limiter, never in WebKit-only browsers (choppy, ignores `playbackRate`,
  suspends when locked) and only for a source Web Audio can hear: same-origin, or another
  origin's loaded in CORS mode (see "Server media loads in CORS mode on web"; a cross-origin
  element WITHOUT CORS routed through Web Audio plays zeroes). **Smart speed is Android only**: `NarrationSilenceProcessor` (a
  vendored port of Media3 1.11.1's silence skipper; 1.9.0's still keeps a quarter of the padding)
  heads `AudiosiloAudioChain` (silence → Sonic → boost, so skipped frames are book time and the
  boost's attack and release are real time). The switches reach the service as
  `audiosilo.SET_EFFECTS` and persist in SharedPreferences, so a service started without JS
  applies them. **Not on iOS** (withdrawn after a device test): a tap can't drop frames, and
  changing AVPlayer's rate while it plays is an audible dropout, so it stuttered at every
  pause; a real version needs an `AVAudioEngine` path for downloaded books. iOS ignores
  `config.smartSpeed` and sends no `silenceSaved`, and the switch says why. **Time saved**
  (`src/playback/time-saved.ts`): `silenceSaved` is Android's process-wide, monotonic total;
  `silenceDelta` counts only its growth (the first total this JS sees is a base, since the
  service can outlive the JS), per book (`contentKey`) and lifetime, in
  `persistedDocument('audiosilo.timeSaved')`, flushed on a halt, on leaving the foreground and
  every 30 s (an `engineTicker`), purged per connection; read through `useTimeSaved` /
  `useBookTimeSaved`.
- **The download hot-swap plays on from intent, not from `playing`** (`switchCurrentBookSource`:
  `wasPlaying` is `playing` or `wantsPlayback`). A short book's automatic download
  (`autoDownloadNext`, `'wifi'` in the apps) can land while its start is still `loading`, or just
  after the engine began playing but before its `playing` reached JS; iOS's `load` pauses the
  player (Android keeps `playWhenReady`), so a swap that didn't play left a kid's first story
  stopped on Play, or on a watchdog error (8b-1). It **keeps the engine's file order**: a
  download made in another order (a pre-2.4.0 download retried while the new order streams)
  takes the chapters the book was started from (`adoptStartedChapters`, as that start's own load
  would have), so the swap changes only the files' urls, and the track index, the in-file place
  and the whole-book seconds stay what the saves, the resume floor, the sleep timer, jump undo,
  the spoiler gates and a Cast receiver read. One that can't take that order (a start given no
  chapters) leaves the book streaming. Only a download holding other files moves the listener:
  to the same file (by path-keyed track id) when it has it, else to the same whole-book place,
  the resume floor moving with it. While the two file orders differ (`swapHold`, which holds
  the download's queue), the engine's reports at the download's index are read back onto the
  stream's queue by file (`throughSwap`, in the snapshot intake; a file the stream lacks keeps
  the store's place), so a stop, the sleep timer and jump undo read the playing file's place.
  Only once the engine is on the download: a load from its call, a gapless swap from its
  switch (`swapTo`'s `onSwitch`; while the copy buffers the web engine goes on reporting the
  stream, in the stream's order). A remote move tagged with the current native load commits
  the download's queue before the move lowers the resume floor. An untagged move at another
  index keeps the existing hold until commit. The commit moves the store's snapshot onto
  the download's index by file too (a stream in `error` holds back the engine's own report). So does a move to another tab's place still out (`moveLateTabSeek`): its saves stay held and its deadline still holds the book at the shared place for Retry. One that commits inside that move's 5 s wait takes the ask with it (`moveAsk`), and the wait's end reads the book, the place and the floor before the move from the ask (`tabPlaceOnto`, `floorOnto`, fe#463). A download
  landing while a load holds the store (`loadingBook`: a start, an adoption's reload) or a
  start is on its way (`startsInFlight`: one of the book already loaded holds nothing, and
  one that has not made its book the store's yet is seen by nothing) swaps once they are
  over (`swapDue`, `runDueSwap`), from the place that start put the book at, and not at all
  when it placed nothing (a failed load or resume lookup; the next start uses the download).
  One landing while the engine plays another book (the car's, not adopted:
  `engineHoldsOtherBook`) waits too, never loading over that book, and runs once the engine
  reports the store's book again (a Retry or a press reloads from the download itself).
  The native load runs as a play attempt when it plays on, which is the intent
  (`wantsPlayback`), never the engine's `playing` alone: a pause or a stop the engine has
  not reported yet stands (`beginPlaybackAttempt`, so iOS's pause at `load` reads as the
  load's; one that never leaves `playing` ends at the stall watchdog), then sets the store's
  speed as it is then and plays while the intent stands: a pause, a speed set or a play
  asked for during the load stands. A paused Android adoption applies its pause before a
  waiting download can reload the engine.
  While casting, a copy in receiver order is remembered for hand-back. A copy with other
  files waits for the local hand-back load, then the store maps the returned file and place
  onto the download. A Cast start that interrupts web buffering rechecks the download on
  the current route, including when the session has already ended. A refused handover can
  return the download too.
  The web copy follows the live playhead while it buffers, including same-file seeks and
  auto-rewind. It takes the current speed, volume and play intent when it switches.
  A file change retries with the new file. An unplayable copy, stop or replacement book
  ends the attempt. A stream in `error` refuses a gapless swap, so **Retry
  takes a download that landed meanwhile** (fe#278, `retry`): its reload moves the store
  onto the download's queue first (`localSwapOf`, `commitSourceSwap`, the swap's own plan and
  commit), at the same file and place in it, in whatever order the download plays (nothing
  is playing for a new order to cut into). It stays the reload it was, never a fresh
  `playBook`: no place is saved or looked up first (this device's old place, dated now, would
  be the newest one), and the resume floor, the place another tab left and the pick-up check
  of a long stop all stand.
  Removing the loaded download replaces its files and cover with the streams for its
  connection. The file order, chapter clips, place, speed and play intent stay with the
  book. Web uses a regular load here since the old source is being deleted. Cast keeps
  the streams for hand-back. An unreachable stream leaves the place in the player's
  error state for Retry. With no signed-in connection the player saves and closes.
  A paused book's reload saves no place until it plays or the listener moves it
  (`quietAdopted`). A book at its end keeps its end: the stream is committed with no load,
  the book faulted so the next press reloads it. A playing book reloads at a seek still on
  its way (`pendingSeek`), not the place it left.
  Retry checks the selected local file on disk or in the browser cache before using it; a
  book still streaming (the gone copy was only the one it would have moved onto) reloads
  its own streams.
- **Native counts go through `nativeNumber`** (`src/lib/native-number.ts`): since SDK 58 the iOS
  bridge sends a Swift `Int64`/`UInt64` as a JS `bigint` (typed `number`), and a bigint throws
  where it meets a number. expo-file-system's `File.size`, `Paths.totalDiskSpace` /
  `availableDiskSpace` and a download task's progress are `Int64`; Android sends a `Long` as a
  number. Read such a value through it at the call into the module (and keep our own modules'
  Swift on `Int`/`Double`, which arrive as numbers).
- **Downloads store absolute file URIs**; the iOS document-container path can change
  between installs (notably dev rebuilds), so `src/downloads/store.ts` (downloads is
  a top-level dir, a sibling of `src/playback`) `relocateEntry`
  re-resolves each file's URI against the live root on hydrate (via `engine.localUri`)
  - without it a stale path fails the existence check and the book is dropped *and
  deleted*. Keep the on-disk filename scheme (`fileName(i, relPath)` + `cover.jpg` + `book.epub`) and
  `engine.localUri` in agreement. On iOS only, `fileName` saves a `.mka` as `<i>.mp3`
  (the server streams MP3-in-MKA as MP3 and AVFoundation types a local file by its
  extension; Android's Media3 sniffs, the web goes by Content-Type, so both keep `.mka`).
  `relocateEntry` keeps each saved file's own name (`storedName`, from its stored uri),
  except that on iOS an old `<i>.mka` is renamed on disk to `<i>.mp3` (`playableName`,
  `engine.renameFile`; a rename that fails keeps whichever name the file is under after
  it; with both names on disk the listed file wins, fe#153), and a new download removes the
  `<i>.mka` an older app left beside the `<i>.mp3` it saves. A finished download's
  `totalBytes` is the bytes its files came to (the engine's last progress report is the
  whole file), not the sizes the book lists: a remuxed MP3 is smaller. While hydrate reads
  the registry (`hydrating`, its entries read up to eight at once; a read that fails starts no
  further one, and those under way end before it is thrown on), `download`, `remove` and
  `cancel` wait for it and `persist` holds off, so a saved book is never fetched over, put
  back after a remove or cancel, or saved over by the live entries. **The web's tabs share one registry** (fe#258's
  follow-up): `persist` writes only the entries this tab changed since it last wrote or read
  them (`known`, compared by object; the launch's read knows an entry it kept as stored by
  its live copy, so a reload never writes back what another tab changed meanwhile), into the
  stored registry read again under `tabLock` (a tab that wrote all its entries lost every
  download another tab made meanwhile; native, one runtime, reads it once and then merges into
  the copy it last wrote, `storedCopy`, until the next launch's read). A save storage refused
  (its read or its write) keeps its changes and drops (a removed connection's) and is tried
  again with backoff, 1 s doubling to 30 s, until one lands (`saveFailed`); meanwhile the
  store's `saveFailing` shows a warning on the Downloads page. The web's page going
  (`pagehide`, or hidden) writes this tab's changes at once, synchronously into `localStorage`
  read in the same moment (`saveRegistryOnPageHide`: a save waiting on the lock never finished
  in a closed tab), and a tab follows the others' finished downloads and
  removals through the `storage` event, and once after its launch's read
  (`followStoredRegistry`; never a book it is running or changed since, a removal waiting to
  be saved included; a finished download is compared whole, not by `savedAt`, which a
  chapters or read-along change keeps, and a removal followed releases the book's kept
  queries as `remove` does). **A download on its way is its tab's** (`tab-owner.ts`, Web
  Locks only): the tab running it holds the lock `audiosilo-download:<key>` from queued until
  its end is saved (kept while storage refuses that save), and the browser frees it when the
  tab goes. A tab that finds the lock held by another, at its launch's read or on a `storage`
  event, keeps the entry as stored and lists it in `elsewhere` (shown "In another tab", with
  the progress that tab saves): never revived as Interrupted, its folder never emptied, never
  saved from here, and `cancel` / `remove` leave it to the running tab, told on a tab channel
  as every tab is of each one (`tellTabs`: all of them mark it declined). A held lock wins over the stored state: an entry stored as failed whose
  lock another tab holds is a retry starting there, shown queued and that tab's
  (`runningElsewhere`, `heldAs`), never a Retry here; the lock let go with nothing saved shows
  the stored failure again. It waits on the lock (`watchOwner`): let go with the entry still on its
  way means the tab closed, and the waiting tab revives it as a launch does (`ownerLeft`).
  The launch reads the registry again after looking at the locks (`readStoredWithOwners`):
  an entry is nobody's only when it reads the same on both sides of a look that found no
  holder. Without Web Locks (plain http) a tab cannot tell, and a download on its way reads
  as cut short on reload, as before. A removed connection's purge takes
  the other tabs' finished downloads of it from the stored registry too, then their files. One
  another tab is running (its lock held) is that tab's: its folder is never touched from here;
  that tab, told of the removal by the session, runs the purge itself (so its downloads of
  the connection go, files too, whatever their state: on their way, ended first, failed; and
  the removing tab may be gone by then), and once it let each go (removed, ended first, or
  the tab closed) what the registry still holds of it goes here too (`purgeWhenLeft`).
  Meanwhile its saves are not followed here, its end's either (`removals`, by key `purging`),
  unless one shows it started again since (signed in again, a retry): then it is that
  download's, not purged. Without Web Locks every tab is told all the same. A removed
  connection downloads nothing until it is signed in again (`removedConnection`: `download`
  answers `declined`, no entry). **Files are stored
  per-connection**: native `downloads/<connectionId>/<libraryId>/<slug>/`, web Cache API
  `/_offline/<connectionId>/<libraryId>/<slug>/`; the registry keys on
  `downloadKey(connectionId, libraryId, path)`. Pre-scoping downloads (from before the
  `server_id` id scheme) can't be re-keyed, so the one-time `resetStaleStorage()` bump
  clears the registry and `engine.clearAll()` wipes the whole downloads root once (run
  by `bootstrapPlayback` before the stores hydrate). The Phase 8 identity migration moves the
  native folders to the new ids; the web keeps them under the legacy id (`legacyIdOf`).
  `onConnectionRemoved` deletes a removed server's downloaded files. **Each surface lists only
  the person listening's downloads** through `visibleDownloads(entries, ids)`
  (`src/downloads/downloads-view.ts`: the Downloads page, the car's Downloads tab, kids mode's
  offline stories); the device keeps everyone's, and they keep playing for their owner.
  Downloads no connection in the session holds (a connection that left without its purge) are
  `orphanDownloads`: the Downloads page lists them under "Not signed in", to remove only.
- **Stream the file, not the book.** A track URL must be a real audio file
  (a chapter's `file_path` or a `BookFile.rel_path`) - **never** a folder/book path.
  `book-queue.ts` builds tracks from `files`, else derives distinct files from the
  chapters' `file_path`, else a single-file book path.
- **Whole-book timeline.** The engine works per-track; `store.ts` maps
  `(trackIndex, position)` ↔ whole-book position via cumulative `offsets`, and
  overlays chapters by `book_offset`. The full player's seek bar is **chapter-relative**.
  When starts tie, a whole-book place picks the first marker in file play order, then
  chapter list order within that file, except that a marker of no length yields to the
  chapter starting with it (`tiedMarkerWins`; alone at its start it is still the chapter
  there). A tap, a file-backed resume and a playing file use their own file and seconds;
  a seek with no file named stays in the playing file among files sharing its start (the
  watch ports too, `locate(position, prefer:)`). Unknown lengths can put another file's
  markers between equal starts. So in a book whose files share a start, previous and next
  step in file order from the playing file's place (`stepInFileOrder` in `transport.ts`,
  `ChapterNav.step` on both watches) and seek to a file place; with every length known they
  keep whole-book seconds. Previous and next step from a seek still landing (the store's
  `landingPlace`, as a skip does), so a second quick press moves on from the first's target.
  A chapter that maps to no file steps where a seek to its
  whole-book start lands (`locate`, the playing file among files sharing it). A skip goes in
  play order too (`skipPlace`, the watches' `Timeline.skipPlace`): never over a file of
  unknown length, forward it stays in it, back it stops at the start of the file after it. A
  skip back made within a second of that start goes on to the start of the file before
  (fe#724, the native skip's rule below; not the watches' yet).
  A move behind in play order is `moved_back` (`placeBehind`, the watches' too). On the
  watches Now Playing's chapter length in such a book runs to the next chapter in its own
  file, else its own end, else its file's known end, else it shows none
  (`NowPlayingTimes.of`'s `offsets`). The phone, watch-core (XCTest) and wear-core (JUnit)
  read the same cases in `watch-core/Tests/WatchCoreTests/Fixtures/timeline-ties.json`
  (fe#348): steps, skips, and a chapter that maps to no file (marker file -1); the watches
  also read its `playsOn` cases (`Timeline.playsOnBehind`; the phone's is private to `store.ts`). The save
  floor (`resumeFloor`) is a whole-book place with its file, compared in
  play order (`placeBehind`): across a file of unknown length a later file is ahead and an
  earlier one behind, whatever the seconds. Raised into such a later file, it takes that
  file's start, since a report naming the new file can carry the old one's seconds until its
  first tick. The sleep timer's end of chapter (`endsReachableFrom`, the tile, a shake, the stop
  after rows) stops only at an end it can tell by whole-book seconds: in a book whose files
  share a start, a chapter with a length of its own in the playing file or in a later one
  with every length up to it known; else no chapter target (a duration instead). The watches'
  End of chapter follows it (`SleepTimer.arm` over the timeline and the playing file,
  `Timeline.endsReachable`, fe#662), and the shared `sleep` cases say where it stops.
  **The book's end is judged from a file place, never from whole-book seconds alone**
  (`bookEndReachable`, the watches' too; fe#663, fe#664): only where the server lists a length
  for every file from that place's to the last, whether or not files share a start. A file of
  unknown length plays on past the next file's start and the book's total, and with the last
  file's unknown the total is that file's start, or a chapter end inside it (which is no length
  of the file: `timelineLength`, the watches' `lengthOf`). So a save, the tab claim, the credits'
  Play now and the sleep timer's end of the book all ask it (`queueEndsBook`), and the stored
  open span says when it can't be told (`OpenSpan.endUnknown`, for a kill's recovery, which has
  no queue). Such a book finishes by the engine's own end (`playedOut`, which every save
  there reads whatever the engine's state, until the place moves back, the book plays or is
  loaded again; never from a seek back the end overtook; `finishBook`, the watches' end event),
  saved with a stamp after its pause's (`stampOfFinish`: the server keeps the first of two saves
  of one stamp). Shared `resume` and `sleep` cases. A same-book
  queue swap
  that reorders the files or moves their offsets (a reordered Retry, a download measuring
  other lengths) resets the jump-undo baseline and drops a live chip.
- **An engine's file length is not the book's** (`fileDurationOf`, `engineFault` in
  `store.ts`). The snapshot's `duration` is the server's for a file whose engine length is
  unknown or more than `FINISHED_TOLERANCE` shorter (the seek clamp, "left in the file").
  Every engine move the store asks for (a load, a seek, a track jump, a tab's place, the
  download hot-swap's load on the native engines; not the web's gapless `swapTo`, which only
  switches to a copy it has seen at the place) goes through `askEngineTo`, its engine call
  through `engineTakes`. So does a load the Cast route switch makes on the phone by itself, as
  a session ends or a book can't be cast (`onOwnLoad`). The ask (`askedPlace`, one record per
  ask) has landed once that call resolves
  (reports from then on are from after the move: the native module resolves `load`, `seekTo`
  and `skipToTrack` once the engine took the move, iOS in AVPlayer's seek completion, Android
  at the seek discontinuity its own call reported (`MoveLandings`); a seek the controller
  never reported within a second rejects, as a refused one does, and so does one that threw
  (logged, never rethrown on the main thread) or one made while the controller is not
  connected (`ERR_NO_CONTROLLER`; a `load` connects first, also after the service went
  (`onDisconnected` drops the controller; a `reset` asked meanwhile takes its turn behind it, or the
  load would land after it and stay), and is refused when it can't, `connectedOrRefuse`: a
  `retry` shows its error at once then, and the emptied engine's reports stay held,
  `namedQueue`, fe#717), so a press that
  fires a move or a play (`toggle`, `retry`) and forgets it wraps it in `quietly`
  (`src/lib/quietly.ts`) instead, leaving no unhandled rejection. No old-binary fallback: the
  app has no `expo-updates`, so a JS bundle only ever runs on the binary it shipped with, and a
  native change to how a call settles needs no feature marker), and a call that
  rejects withdraws it, a fault it called off standing again (`calledOff`: one record for the
  book, the fault and the number of the ask that called it off, `EngineAsk.seq`, while every ask
  since is of the book; a refusal of the store's last ask
  brings the fault back, any ask of the book from the one that called it off on taken, the
  asks ending otherwise, or an ask made after one given up on (`withdrawAsk`, none standing),
  clears it). The ask
  stands until the engine has played on `PLAYED_ON` seconds from it in its file (counted only
  once landed: a tick sent before a seek back took is past the asked place), moved on into a
  later file from within the tolerance of the asked file's end, or the listener moved
  (`onRemoteMove`). While it stands, an engine that goes where the book is not stops as an
  `error` at the asked place, its later reports dropped: a move on to a later file from a
  place inside the asked one before the engine reported that file `PLAYING_PAST` beyond it (a
  resume past a short measure ran into the next file; once past, a later file is the
  listener's next from the lock screen, whose file change Android reports before
  `onRemoteMove`), and an `ended` short of the book's end (`endsShortOfBook`), which otherwise
  reads as the book finished (the credits, `finishBook`'s `finished: true`, Sync v2's
  `finish`): a Retry or a seek past the engine's end never finishes a book. So is a report in
  the asked file at the end of the engine's own measure of it (its `duration`) with the asked
  place past that measure, the server's length going on (`pastMeasure`): the engine took the
  move clamped there (Media3 on a VBR MP3 whose seek header measures it short), landed or not
  (Android tells a paused seek's clamped place once, inside the call, a move into another file
  under that file, `onProgress.trackIndex`; the native service takes every tick while the call
  is out at once), at once, paused or
  playing, so the clamped place never shows and nothing plays on into the next file; the move's
  own `listenerMove` then shows nothing more (`EngineAsk.faultShown`). An end while a
  start shows its spinner is one too, from an ask inside its file, at once (not the stall
  watchdog's error later). On the native engines the later file waits `FAULT_HOLD_MS` first,
  its reports held back: a headset or car next soon after a paused scrub or while buffering
  reaches the store the same way, and Android tells its `onRemoteMove` up to 300 ms after the
  file change (iOS tells the move first, which ends the ask before its file comes); that move,
  or a report back in the asked file, calls the fault off (a pause meanwhile does not). The web waits for nothing
  (`faultHoldMs`): only the store's own asks change the file there. Before
  the ask lands, neither is a report still in the file the store last showed (a progress tick
  or a Cast status from before a move back landed) or in the file of an ask this one replaced
  before the engine reported it; once landed, a later file is the engine's own (a move back
  past a short measure runs on into the file the store showed). Nor is an `ended` the store
  already showed (a seek or a track jump on a book that ended re-reports it, the services
  keeping their last state). A seek or a track jump on a faulted book puts the engine in the
  target's file by its index (`skipToTrack`). An ask the engine never took stands no longer:
  one whose move it refused (`engineTakes`; never to bring back the fault of a book no longer
  loaded), one the store gave up on (`withdrawAsk`, a move to another tab's place past
  `TAB_MOVE_MAX_MS`: a refusal that comes later still brings its fault back, `calledOff`,
  while nothing was asked since), and one whose engine has moved
  `PLAYED_ON` seconds in the other file since (left standing, its next file, minutes on, read
  as a run off the asked one). Nor does one whose call has not settled `ASK_SETTLE_MAX_MS`
  on once its engine has played `PLAYED_ON` on in its file. A faulted book, or any book in
  error: a press reloads it, as Retry does (`toggle`, so Play from Up next or the command
  palette too), at the place of a move whose call is still out (`reloadPlace`: Android takes
  up to a second to rebuild the engine for a move on a book in error), else at the place shown.
  Not at a place past the engine's own measure of its file (`stuckPastMeasure`, the length it
  last reported for the file in a report not the first of a file change (the native service
  tells a new file with no length, 0, until the file's own tick, never the old file's; iOS
  sends no periodic tick of a new file before its `onTrackChange`), nor one sent while a move of the
  store's is out (a load is told with the
  server's length), or the clamp a fault was read from (`pastMeasure`, its file's measure),
  `engineLengths`, kept per `NowPlaying` and per route, the phone's
  engine or a Cast receiver, each measuring a file its own way, `castRouted`): the
  engine would clamp and play into the next file before its fault stopped it, so nothing is
  reloaded or played, the book stays faulted in its error at the place, and the listener moves
  it back to play; not where a download landed meanwhile (the reload is of its files) or
  another tab played the book on. A faulted book's play the engine goes on with until the fault's pause lands is
  paused again, and one after it is the listener's (the lock screen, a headset, the car), which
  reloads like a press. The pause has landed once its call resolved and the engine told `paused` or `ended`
  (`faultPause`): the call alone does not say so, since a native one resolves before its engine
  has paused, and the web's pause tells the place once more first, each report still a `playing`
  one. A move on a faulted book, or on any book in error (`reportsUnheard`: the error hold
  keeps the engine's reports off the snapshot), is the place it shows, saves and reloads at
  (`showPlace`): the listener's from the lock screen at once, and an in-app seek, skip or
  track jump once the engine took it (`listenerMove`, read as it lands: an error the stall
  watchdog surfaced while it was out counts; not a refused one, nor one the listener moved on
  from meanwhile), even one the engine took clamped at its short measure. The book is faulted
  from then on, as the engine may not be where it shows: a play the engine makes reloads there
  (a late one from before the fault's pause landed is paused again), and a move on it, as on
  any book in error, rebuilds the engine at the place (`skipToTrack`: a failed iOS item may never
  settle a seek). The file's length shown is the server's, the engine's where the server has
  none. Jump undo samples such an `error` as a settled place (`showsFaultPlace`; no other
  `error`), so a jump from a fault's place offers the way back to it. A Cast checkpoint
  (`onRemoteMove`'s `checkpoint`, as iOS suspends the app) never is, nor calls off a held run. A
  fault outlives a source swap's new `NowPlaying` (the download hot-swap, or a removal back onto the stream: `commitSourceSwap`, `moveAsk`): a
  press still reloads. So does a fault an ask called off, and an ask still standing, in the same file of the download's queue (`moveAsk`),
  a run held for the listener's move with it (`EngineAsk.held`, its report the engine's own,
  read through the swap when its wait ends). A start whose load rejects shows the place it
  asked for in its error state at once (Retry loads there), never the snapshot it had. A start
  whose place could not be looked up at all has none to load: the snapshot stays at 0 (so nothing
  is saved), and the screens show the place this device last knew of the book
  (`NowPlaying.unreadPlace`), read through `atShownPlace` (`src/playback/shown-place.ts`, fe#729).
  A component that shows the live place or chapter reads it with `useShownPlayer`, never
  `usePlayer` (the iOS widgets with `atShownPlace`, fe#734); a bookmark or a note made then lands
  there too. A move relative to the place (a skip, Previous/Next, the media keys) has nothing to count from there: it does nothing (`placeUnread`),
  its buttons disabled, until Retry has read the place or the listener chose one (a chapter, the
  seek bar), so it never saves over a newer place of another device's. Nor is a download that lands
  then swapped in (`switchCurrentBookSource`): Retry plays it. After a choice Retry finds it as this
  device's newest save, but for the start of the book, which no save holds: that one it loads itself
  (fe#734). A chapter sleep timer and a reader's
  followed place count from the shown place too. Once the
  engine has played on, its moves and its end are the book's, as for any book: a server length
  can overestimate the audio (ffprobe's bitrate estimate for a header-less VBR file), and the
  listener who played to the real end has finished.
- **Start playback only after chapters/files have loaded** (the player gates on
  `useChapters` settling) - starting early made multi-file books stream the folder
  path (MediaToolbox `-12864`) and lose chapter info.
- **The listener's last press wins over a start still being looked up** (fe#716,
  `src/playback/latest-press.ts`). A start takes its press when it is asked for (`startPressed`;
  a phone's at the tap, `rememberRouteStart` / `takeRouteStart`, as the player route mounts later; an
  episode's Try again in `requestEpisodeFetch`) and
  hands it on (`StartHow.press`, `playBook`'s `press`), and `startBookInPlace`, the player route
  and `playBook` ask it after each read. **A play of the loaded book since** (`playedAfter`)
  ends the start: it loads nothing, saves nothing, shows no error, and `startBookInPlace`
  resolves `false`, so a caller that says why a start failed asks `overtaken` first. **A start of
  another book since** ends it the same way, whichever reads faster; once both
  are in `playBook`, the later press that got there has the player (`playerTakenAfter`: one only
  asked for can still fail its own reads). The player route waits for the start that won over its
  own (`startsSettled`), and with nothing loaded then it says the book couldn't start, with a
  Retry and a Close; with another book loaded the route drops its params (it is that book's player
  now), at once for a play of that book (`onOvertaken`), so the same link opened again is a new
  start. A start the player makes by itself (the next book
  after an end, `followPlayingBook`, a fetched episode, a retry) takes no press (`noPress`): it
  ends no start, a press after it ends it, and the next book and the address move stand back
  while a start is on its way (`startUnderWay`; the credits don't open over one, nor does an
  episode's end close the full player on it, until that start came to nothing: `unlessStarted`,
  as a player left open with nothing loaded is a spinner). **The player route's start counts from
  its press** (`RouteStart` in `start-book.ts`, fe#731: a book tapped as another ended lost to the
  auto-play next, or to the credits): the route reads its book itself, so it says when its start is over
  (`end`), on every way out: handed on and answered by the store, handed to the episode's fetch,
  pressed over, its book unreadable (said in a toast when another book was loaded, whose player
  shows), the player closed. A tap no route takes, and a wait for a server's flags, end after
  `ROUTE_START_WAIT_MS`, and a start still reading its book after `READ_WAIT_MS` (from
  `read` on, the store its place: as long again), the route's or one in place (`startBookInPlace`),
  timed by `engineTimeout` (Android stops plain timers with the screen
  off, the client's own request timeout among them; with the loaded book over its engine sends no
  event either, so the native side ticks for the earliest limit, below). A book read later still starts, unless
  something else was started or played since.
  An address move ended by a press is
  made at a later report. The credits' countdown, and Up next's lookup before a next book that starts
  with no credits shown (`playNextInPlace`), end for any press since they began, a pause too, and
  for another book loaded since (one Android's service started tells of no press): `mayPlayOn` in
  `end-of-book.ts`. The play-on past a partial download (`playOnNow`) ends only for a stop
  (`playOnDue`) or a start of another book: a play of its own book asks for the same, and it starts again. **A pause
  since** (`pausedAfter`) wins too: the book loads paused, as one pressed off while it loads
  (`pressDuringStart`), and an episode still to fetch is not fetched. Counted: the store's
  `toggle` and `retry`, a play of the loaded book while it plays already (a chapter row, the
  car's tap Android's service answered itself, `onCarPlayLoaded`, a story, an Up next entry whose old path is the loaded book: `playPressed`), Android's `onPlayAsked`, the web's Media Session, and on iOS and
  a Cast receiver, which never say who asked, a `playing` the store did not ask for (but the one
  iOS says it resumed by itself, `onState.resumed` as a call or Siri ends, `reportedByItself`, fe#723:
  a call that began before the start read as a press, and dropped it). Not
  counted: Android's focus back after a moment (its engine never stopped wanting to play), an
  iOS or Cast play after a pause reported since the start (it can be a call ending), the sleep
  timer's shake (`playedOnByItself`; a `toggle` or `retry` given `askedAt` counts nothing, its
  caller told of the press or it is none; of the car's book, `resumeOtherBook`, whose play Android
  tells of too), a rejoin's adoption, a Cast session that begins (the
  route switch pauses the book here and plays it on there: `pausedByItself`). The sleep timer running out is a
  pause. Android's audio taken for good by another app reads as one too: its engine says only
  that it stopped wanting to play. A start whose book is on its way into the engine is past
  this ("a press during a start's load", `startOnItsWay`), and so is an episode's fetch, under
  which the loaded book plays on. **The loaded book stays whole until the new one takes its
  place** (fe#723): `playBook` only claims the player as it begins (`claimPlayer`,
  `claimedStart`), and takes the old book down (`leaveLoaded`: its last save, its span, its save
  loop, `switchBook`) in the turn that swaps `nowPlaying`, so its place and its listening are kept
  up to where its sound stops, and a start that comes to nothing (its reads fail, a press on the
  loaded book) leaves it playing and saved. `lastPlayRequest` is the loaded book's start,
  `claimedStart` the latest one asked. No await between `leaveLoaded` and that swap, and nothing
  of the new book set before it. A start whose place can't be read
  shows its error before it empties the engine, whose reports are not heard meanwhile, nor its
  book named as another one the engine plays (`emptiedFor`, `ownLoadHoldsEngine`): a press from
  there is that book's. A Retry of a failed lookup is a start like
  any other: `resumeLookupFailed` stands until `leaveLoaded`, so a second press looks the place up
  again. A `stop` unloads the book it stops also while another one is still looked up.
- **Never navigate while the app is in the background.** `/player` and `/finished` are
  root `fullScreenModal`s and iOS cannot present one from the background (a book that
  ended locked with auto-play on came back to a black screen until a relaunch). Code
  that playback drives (`startBookEndWatch`, the end-credits Play now and countdown)
  moves on with `advanceTo` (`src/components/player/end-of-book.ts`: start the next book
  in place with `startBookInPlace`, item + chapters through the query cache then
  `playBook`, and take it off Up next with `dropFromQueue`; the finished book leaves Up next
  where it is finished, whether or not the next one starts) and
  defers any screen with `whenActive` / `navigateWhenActive` (`src/lib/when-active.ts`).
  The `/player` route only shows a book started that way; it never starts it. A book that ends
  while a sleep timer runs for it does not move on by itself (`useAutoPlayHold` in
  `end-of-book.ts`): the background start in place is skipped and the credits hold their
  countdown (Play now still plays), since the listener asked the timer to end the night. So does
  a book that ends just as it is paused (the store's `pausedSincePlay`, fe#681). The
  framework-free reads this flow (and the play path's capability read) wait on go through
  `fetchFailFast` (`api/hooks.ts`), which TanStack can't hold for the browser's online flag or
  a hidden tab's focus; the credits' countdown counts only the time its ticks saw, so a
  suspended app doesn't wake to a countdown that already ran out.
- Progress: `progress-sync.ts` saves last-write-wins (`version: 0` + `updated_at`,
  server reconciles) with an offline replay queue; `store.ts` saves periodically while
  playing (the pace is the next entry) and on pause/seek/rate/stop/ended. Android pauses
  every JS timer with the screen
  off, so the periodic work that must run while a book plays there (the periodic save, the sleep
  timer's countdown and fade, auto sleep's poll) is an `engineTicker` (`engine-ticks.ts`):
  its interval OR the engine's own events (the store calls `engineTick` on every snapshot),
  whichever comes first, at most once per period. A one-shot limit is an `engineTimeout`
  (`withTimeout` too), which Android ticks for itself also when the engine sends nothing (the book
  over or paused, the screen off: fe#723): JS asks for one tick at the earliest limit
  (`tickNatively`, the module's `tickIn`, its `onTick`), and `OneTick.kt` keeps the phone awake
  until it, never for a wait over a minute. A later limit asks for nothing while an earlier tick is
  still to come. A new periodic job that must survive the
  screen being off uses it rather than a bare `setInterval`/`ticker`.
- **The periodic save's pace** (perf P4; `saveIntervalMs` in `store.ts`). The save loop
  (`saveLoop`: what the save sends, which is the legacy PUT, or on the sync path Sync v2's
  span cut and its send) runs
  every **15 s** while the app is in front AND the playing file streams from the server, and
  every **60 s** otherwise: the app away (`isAway` in `src/lib/app-activity.ts`: `AppState`
  `background` or `inactive`, which on the web is the tab hidden), or the playing file one
  this device holds (`PlaybackTrack.local`, set by `buildBookQueue` for a download's file;
  owner decision D5: in front too). Streaming in front the radio is up anyway; in every
  other case each save would wake it for itself (240 requests an hour). A Cast receiver
  streams whatever the phone holds, so a downloaded book cast with the app in front keeps
  15 s (away, casting is 60 s like everything else).
  - **The pace is the network's alone; this device's own record never slows.** Three
    loops run while a book plays, each an `engineTicker`: `saveLoop` (15 s or 60 s, what
    uses the network), `placeLoop` (**15 s, fixed**: the mirror, `persist({ local: true })`)
    and `spanKeeper` (5 s: the open span). On the sync path `persist` only ever writes the
    mirror, so slowing it saved no radio and left a kill up to a minute of playing behind
    for a start with only the mirror to go by (a downloaded book, offline), enough at more
    than 1x to end the resumed span over the server's 60 book seconds `resume_behind`
    backstop behind the span the kill left open. On the legacy PUT path the `local` capture
    writes the mirror and sends nothing; while the server is known to be away it goes
    through `saveProgress` whole, which sends nothing either and queues the save, so the
    queue holds the place the mirror does. A save writes the mirror itself and re-bases
    `placeLoop` (`rebase`), and a save due at the moment `placeLoop` is goes in its place
    (`check`), so the two never write it twice for one tick, and at the 15 s pace
    `placeLoop` never writes. Every guard of `persist` holds for the local capture
    too (a tab `behindOtherTab` writes nothing of its place at either pace). Not on the 5 s
    keeper: the mirror is ONE document of every book's record, read and written whole
    (synchronously on the web's `localStorage`), and 15 s is what it was always written at.
    A new periodic job asks the same question: a request goes on `saveLoop`, a storage
    write does not.
  - **What a kill leaves behind** (the worst moment, in playing time; times the speed
    for book seconds, the range is 0.5x to 2x). On this device, any server, online or
    not: the mirror, **15 s**. On the sync path the open span is nearer, **5 s**: the
    next launch closes it into the outbox (`recoverOpenSpan`) and brings the mirror's
    record of its book up to its end (`mirrorSpanEnd` in `progress-sync.ts`). The readers
    of the place a play starts from (`playBook`, for a resume's lookup and for an explicit
    place's speed and finish, Previously on's `resumeWithOverlap`, the book page's
    `fetchBookProgress`, the car's play specs) wait for that local recovery, including
    when the server is offline, for 2 s at most from the first reader's wait, shared by
    them all (`spanRecovered`): past it, they read the places as they are and the
    recovery lands later. A book with no record gets its first one from
    a span that says something (`spanSaysSomething`), with its last file, offset, speed and
    capture time, never finished (the span's length is the audio's, not the book's); an
    existing one moves only when it is older than the span's end, only forward, and never
    when it is finished, so a place written since stands. A record is never stamped later
    than now (a keep's time ahead of the clock, set back since). The mirror's changes read
    it strictly, once more before they give up (`readMirrorMapStrict`). While a reconcile
    holds saves, the keeper leaves the span at its previous place and time, and the save
    loop, the background, a reconnect and the web's `hidden` leave it uncut (`savesHeld`):
    the hold ending with no move makes the cut they asked for (`holdSaves`), a move cuts it
    itself, and a sign-out takes it at once. On the web it runs for a span another tab left
    behind too, dated when that tab kept it, never now. The legacy path has no span:
    15 s here, and the server (so every other device) holds the last PUT, up to 60 s back,
    until this device saves again.
  - The pace is **read at every check**, not set by an event (`engineTicker`'s `period`):
    the next save is due that long after the LAST one, so a change mid-play (the hot-swap
    onto a download, the next file being of the other kind, the app leaving or coming back)
    drops no save and doubles none. Two edges do act (`onAwayChange`, on `onAppStateEdge`,
    which tells a change of the reading once: iOS's `inactive` then `background` is one
    leaving): **leaving**, the place is saved now and the loop re-based, so the save the
    15 s pace owed never waits a minute; **coming back**, a save the 15 s pace already owes
    goes at once. Neither does anything while nothing plays. Nothing else re-bases a
    running loop: `loading` does not stop it, so a play back from a buffer (or the web's
    next file) leaves the next save due from the last one (`startSaveLoop`), or a book that
    buffers more often than the period would never save.
  - **Only the periodic save slows.** A pause, a move, a rate change, a stop, the end, a
    tab giving way and the app leaving still save at once, and the open span is still stored
    every 5 s (`OPEN_SPAN_KEEP_MS`), so a kill loses no more listening than before
    (`recoverOpenSpan`). What waits up to a minute is what other devices see: the server's
    place, on the legacy PUT path (a server without `listening_sync`) and on the sync path
    alike. Do not move an immediate save onto the loop.
  - The server reads a session as *playing* for 60 s after its last save or span
    (`livePlaying`, CROSS-REPO section 20), which the slower pace sits on: a book played in
    a pocket can read as paused in the console and in Listening in the house for the moment
    before its next cut lands. Its `resume_behind` backstop (60 **book** seconds, section
    25) is not touched by the pace: a second device resumes from a server row (a base
    version above 0), and a span behind another device's newer row is then resolved as a
    divergence (the further place kept, the other offered), never refused as behind.
- **Off screen, a tick is not redrawn** (perf P4; `quietOffScreen` in
  `src/lib/visible-store.ts`). The player store's snapshot moves about once a second while a
  book plays, and a mounted screen stays mounted with the phone locked or the tab hidden: a
  full player left open redrew its seek bar, times and chapter list every second for nobody.
  So `usePlayer(selector)` and `useSleepTimer(selector)`, the HOOKS, read what is **shown**,
  separately from the live store. In front the two are the same object. Android uses the
  React activity's start and stop events for redraws (`AudiosiloActivityVisibility`).
  A permission dialog or split screen can leave the activity visible while paused.
  iOS, web and older Android binaries use `AppState` background. Off screen, a change
  that is only a **tick** waits. Coming back shows the live state at once.
  - A tick is one field moving and nothing else: the player's `snapshot` with the same
    `state`, `trackIndex` and `rate` (so the place and the file's length; a seek counts), the
    sleep timer's `remaining`. **Every other change is shown at once and whole**, the held
    field with it: a play, a pause, the end, the next file, another book, a load, an error,
    the timer's phase. That is what lets a component act in the background on what the hook
    gives it (`startBookEndWatch` starts the next book from `selectIsEnded`,
    `useShakeToExtend` arms from the timer's phase, the hidden tab's title follows play and
    pause).
  - `getState()`, `setState()` and `subscribe()` on both stores are **live as ever**: the
    store's own logic (the saves, the spans, the tab rules), the car, the widgets and the
    Live Activity, Cast, the reader's narration, the reveal toast and the sleep timer's
    tickers read those. The lock screen, Now Playing, the web Media Session, Android Auto's
    session and the watch are fed by the native engine or `service.web.ts`, never by a
    React render.
  - **The rule this leaves:** nothing that must happen in the background may depend on a
    component re-rendering for the place, the current chapter or the countdown's seconds.
    Read `getState()` or subscribe (as the reveal toast and the narration do). A selector
    that derives from the place (`selectBookPosition`, `selectCurrentChapter`,
    `selectLivePosition`) is for drawing.
  - A new store that ticks while a book plays gets its hook from `quietOffScreen` too,
    naming its ticking field. In a test, `driveAppState()` (`src/testing/app-state.ts`) sets
    the app's state; React Native's jest `AppState` is otherwise never `background`, so
    every other suite sees the hook show everything.
- **Never restart an in-progress book from 0.** `loadInitialProgress` returns a
  discriminated `ResumeLookup` (`progress`/`empty`/`failed`) reconciling the server, a
  **durable local mirror** (`writeMirror`, never pruned on sync - survives a flaky resume
  fetch), and the offline queue by `updated_at` (shared by the web's tabs: its changes take
  `tabLock`, and a replay claims the saves it sends under it and sends them with it released,
  `replayQueue` in `src/lib/queue-claims.ts`: a plain-http lease runs out in 5 s, a replay can
  take longer; a replay still sending stamps its claims again every 30 s, and one not stamped
  for two of those ran out, its tab gone; a hidden tab's timers are throttled to a minute or
  more, so where the browser has Web Locks a replay also holds one named for its claim
  (`claimLockName`) and a claim stands while it is held (`claimLive`), and before each entry
  goes the replay checks the claim is still its own, stamping it there when near its end
  (`ClaimCheck`); a sign-out's last send (`flushConnection`'s `lastChance`, web only) waits up
  to 30 s for another tab's live claim on its connection's saves, then takes them over, and
  within those 30 s waits again for one another tab's last send took from it meanwhile,
  `ReplayQueue.takeOver`; off the web the app is one process, so a last send takes as free
  any claim no replay of this launch is still sending (`sending`: its replay ended, killed
  mid-replay or with its settle not stored); on every platform a last send also sends an
  entry whose claim storage would not let it read or stamp, `ReplayQueue.readStrict`, where a
  replay keeps it for the next one: kept there, it went with the purge unsent; the queues are
  replayed on the foreground, the window's focus and `online` too, `startQueueReplays`, so
  such saves do not wait for the next save; storage that refuses the claim's write sends nothing (a last send sends them
  unclaimed: it has no next replay; not one whose claim's Web Lock a tab holds, which that
  tab sends, so a bookmark is not posted twice), and entries sent whose
  removal it refused are remembered in the tab, `ReplayQueue.sent`, and never sent again from
  it; a tab's own replays go
  one at a time, `withReplayTurn`, so a sign-out's or a reconnect's flush waits for one out). `playBook` resumes from `progress`; on
  `failed` for a **streaming** book it sets an `error` (retry re-runs the lookup) instead
  of silently starting at 0; `empty`/downloaded-`failed` start at 0 (genuinely new). A
  **save guard** (`resumeFloor` in `store.ts`) refuses to persist a position far below
  where we resumed unless a deliberate seek lowered the floor - so a slipped restart can't
  overwrite real progress (the server is last-write-wins). This fixed the beta "book
  restarted from the beginning" report. A **downloaded** book's mirror also takes its
  server's place as the download starts (`keepServerPlace` in `downloads/store.ts`) and on
  every server answer of `fetchBookProgress` (the registry check reaches the hooks through
  `downloads/kept-offline.ts`, which has no imports), and from Home's progress list
  (`allProgressQuery` returns the rows while one `writeMirrors` keeps the downloads, fe#198): offline it
  opens there, never at 0 with its first save over the server's place (v2.5.1 PLAYER-01).
  Keep-newest, so a newer save of this device's own stays. A server's row in the mirror is
  marked `server_clock` (`progressToSave`) and compared by this device's clock, its stamp moved
  back by the connection's known skew (`localTimeOf`, fe#259): with the server's clock ahead,
  a row read back once hid this device's own captures for that long. The resume lookup and
  the loaded book's place check compare server and local records on that same clock. The
  skew is a sync answer's (`server_time`), stored with the outbox; until one measures the
  connection this launch, a place read's answer tells it by its `Date` header
  (`readServerPlace`, `noteAnswerClock`, fe#463): that reading replaces the known skew (stored,
  else 0) only when further from it than the header's second plus half the round trip, and
  the resume lookup waits for it. A cross-origin web page cannot read the header (CORS), and
  it is read only once the answer reads as the server's (a proxy's sign-in page is another
  host's clock). Not on a server of the PUT path (`rowsOnServerClock`, registered by the
  outbox as `usesListeningSync`): it keeps each device's own `updated_at`, so its clock is not
  the one its rows are on, and they are read with no skew as before.
  `mirrorSpanEnd`, a
  tab's `otherTabsPlace` and an explicit start's read of the book's speed and finish
  (`knownProgress`, against the cached place: `mirrorIsNewest`) compare through it too.
- **The replay guard (legacy PUT path, fe#198).** The PUT is last-write-wins by
  `updated_at`, so a session that began at a place this device never checked against its
  server must not move another device's further place back. `resumeLookupOf` marks such a
  place `unchecked` (the server was not reached, or this device's newer record resumes more
  than 30 s behind the server's unfinished row); a downloaded book's `failed` start counts
  too, and so does an adopted book (`adoptLoadedBook`: the engine's place, never looked up,
  e.g. one the car started from an old snapshot). The store then puts `guard` on that
  session's PUT saves (`placeGuard`; not on an explicit place or a finish) until one is PUT:
  `saveProgress` answers `saved`, or a queued one is replayed later (each guarded save carries
  its session's `guard_session` id, a PUT settles it, and the store's next save asks
  `guardSettled`). The guard checks the server for an unfinished place another device saved
  more than `GUARD_SLACK_S` (30 s) further on. If that row holds the save, the latest capture
  stays queued. The same session can reuse the held row for two minutes. Reaching its place or
  answering it prompts a fresh read before a guarded PUT. Jump and Stay on the offer both lift
  the active session's guard. Stay saves this device's place at once. A timeout leaves the
  choice open for the next play or move. At sign-out the outbox finishes transferring any
  rollback saves first, then the final legacy flush checks each guarded save as any replay
  does, on a fresh read (a hold read over 5 s before, still reused by a tick, may predate
  the other device going back below it): one the server's row lets through is PUT with its original capture time before the
  token is revoked, one still held is dropped with the mirror, never PUT unguarded (it would
  move the other device's further place back). A Sync v2 server never sees one: its listens
  go as events, which `ResolvePlace` and the `resume_behind` backstop resolve against the
  further place. Queue writes check the connection's sign-in
  after an outstanding guard read or PUT, so a late response cannot recreate purged saves.
- **A loaded book picks up another device's place** (`src/playback/place-reconcile.ts`,
  started from the root layout). When the app comes back to the front, the book's server comes
  back, or the book plays again after `LONG_PAUSE_MS` (60 s) of pause from any source (the
  store's `onPickedUpAgain`, called before that play's first save; a play reported while a load
  holds the store, `loadingBook`, is told once that hold is released, `pickUpDue`; a Play press
  in the foreground tells it before the engine starts and waits up to `PICK_UP_WAIT_MS`, 1.5 s,
  for the answer, so a move lands before any of the old place sounds: `pickUpBeforePlay`,
  fe#158; one check is out at a time, and a press waits for the one already out, as when the
  app coming to the front started it), the loaded book asks its server for its progress, and meanwhile the store holds its saves (`holdSaves`: 5 s at most,
  then it saves the held place). It moves only when the record is from another `device_id`
  (a record with no device id, a progress edit, an import or a `PUT` that named none, is no
  device's: it counts only for a late place, `byAnotherDevice`, which stands in for the
  start's own lookup, where the newest record wins; it is then moved to as an unknown
  device's when it is newer than any record the start read, a read one too, and never
  offered, an older one neither: `offerOf`),
  newer than this device's own last save in its mirror (a newer unsynced save here wins; a record
  it only read, which a downloaded book's page and its download keep there, does not), not
  finished, and more than 30 s away, and stands back if the listener moved meanwhile
  (`localMoveCount`). **Past the end of a partial download** (`holdsPlace`, fe#750) it neither moves
  nor offers (the book page's line neither, `useListeningOffer`), acknowledges nothing and saves
  nothing (`past-download`; a place played on to or a speed set meanwhile is saved): the seek or a
  Jump would land at that end on the row's version, and the play going on from there moved the other
  device's place back. On the PUT path the book's saves are guarded from there (`guardPlace`, the
  replay guard above), or a play inside the download would move it back. The play-on past that end is
  checked again, over the whole book. Past the start of a file of unknown length no place counts as
  held. Nor does a start (`playBook`) acknowledge a row for a place its queue can't land on, a file past
  its last by index too: it is guarded as an unchecked resume is, chosen or not. A move
  lifts the replay guard (`placeChecked`), so its Undo is saved. The move goes
  through `seekBook` and a toast offers Undo. Answers for the book that come in the same tick
  (a late place and a check's) are decided once, on the newest row (`moveOrOffer`): each was
  weighed against the place before the other's move, so both moved and both said so. The
  same row from both is decided as the late place weighs it (`replaces`: against this
  device's record as the start read it, whichever of the two came first). The
  others resolve as that one does (a check that read no move would let its held saves go
  with the place before the move); one that comes while another is applied waits for it. On a `listening_sync` server, when that rule finds
  nothing to move to, the check offers another device's place instead (`offerOf`, `offerLoadedPlace`:
  a row of another device at a version this device has not acknowledged, or the row's
  `other_place`; a toast with Jump and Stay, see Listening sync below), and an auto-move
  acknowledges the row it moved to. This module is the only place that reconciles a
  loaded book: `toggle()` only tells it, through `onPickedUpAgain`, and never looks anything up
  itself.
- **Listening sync** (Sync v2, Track W1, capability `listening_sync`; CROSS-REPO section 25).
  - *The path.* `usesListeningSync(cid)` (`listening-outbox.ts`): the cached `/server`'s flag
    (`cachedCapability`; an offline cold launch knows it from the kept answer seeded at launch,
    *The kept `/server` answer*, fe#211: the outbox keeps no copy of its own), else unknown,
    which records events (a 404 that a fresh `/server` confirms turns them into PUTs, and that
    answer is kept: `keepServerAnswer`, only for the connection's current address and own
    server identity); never after a rollback this session, until a send the server takes. A
    send the server took while the cached flag says off sets it on the held answer
    (`keepServerFlag`, kept too) and has the cache ask `/server` again (fe#270). False: the
    PUT save loop and `POST /history`, unchanged. On the sync path `persist` only writes the
    mirror (with the file place `file`/`file_pos`, fe#188) and the place reaches the server as
    listen spans; `POST /history` is not sent (the server writes history from spans).
  - *Spans* (`store.ts`). One opens on the move to `playing` and closes on a pause, a move (the
    next opens at the target with `jump`, or `moved_back` when it is behind), stop, a book switch
    and the end (then one `finish`). It is cut (closed, a `continue` span opening where it ended)
    on the save loop's tick (15 s, or 60 s: *The periodic save's pace*) while its server is
    reachable, a rate change, a reconnect, backgrounding
    (`listening-sync.ts`) and the web page hiding; offline the tick leaves it open (the 5 s keep
    below stores it), and either way a span is cut after an hour of wall clock (`MAX_SPAN_MS`;
    the server refuses one over 24 h). A move while paused is sent at once as a span that moved nowhere
    (a remote one, the lock screen's Rewind 15, is `moved_back` by the place the book showed
    before it, read before the move reaches the snapshot, fe#585). A
    deliberate move nothing was heard after (`spanIsBareMove`, a pause or a cut under a second
    behind a seek) gives the next span its reason, as a paused move does: its event can come back
    `not_applied`/`older` when sent apart from the span before it (a reason asked for, Stay's
    `stay` or `jump`, still wins). A move to where the place already is, in the same file (`movesNowhere`,
    Previous at the book's start; a book with unknown file lengths starts every file at 0) is no
    move: the span goes on and no event says it. Play going on from a file of unknown length
    into a later one whose whole-book seconds are behind the span's (that file ran past the
    next one's start, `playsOnBehind`) ends the span in the file it covered, and the book's
    next span opens as a `jump` (after a buffer or a pause there too, `lastSpanEnd`): as a
    `continue` the server's `resume_behind` backstop refused it until the place caught up
    (fe#463). Not after a start (`switchBook`) or another tab's place taken (`adoptTabPlace`):
    that place is no play gone on from the span before, and stays a `resume`. While a seek is still landing, the player
    compares the next move with its pending target and closes the span there. A move from 30
    back to 0 therefore sends `moved_back` even while the engine still reports 0. Until the
    seek lands no periodic save or cut runs, but a stop or a Mark as finished saves its target,
    where the span closed. A call still out 10 s on (`ASK_SETTLE_MAX_MS`) while the engine plays
    on away from its target was never taken: the engine's place is the book's again (the span
    opened at the target ends there, and one from a `jump` goes on from the engine's place). If
    that call lands after all, with no ask since, it is the listener's move (`landGivenUpSeek`:
    the span moves to the target and the floor is lowered to it). A paused
    lock-screen move with no prior place (`from: null`) still counts. The watches share the
    bare-move and same-place rules
    (`Spans`). A
    finished book started again sends `unfinish` first, then a `restart` span; an explicit 0 is
    `restart`, another explicit place `jump`. Stay on an offer (`standByPlace`, row 9c-2,
    CROSS-REPO section 25 "Stay wins") makes the next span a `stay` when the connection's
    `/server` said `listening_stay` (`usesListeningStay`; unknown is no, unlike
    `usesListeningSync`: a server without it refuses the start as `invalid`), else a `jump`:
    sent at once, playing or paused, as a span that moved nowhere (a paused move's,
    `sendStill`, on the version the answer acknowledged), so the other device's sync answers
    stop offering this device's place from before it; playing, the span ends there and the
    next begins there as a `jump`. A bare
    `stay` (`spanSaysSomething` counts it as a deliberate move) gives the next play a `jump`,
    not a second `stay` (`carriedStart`, the watches' `Spans.carried`), as does a paused Stay
    with no place to send: that play may come hours later, and the server measures a Stay's
    slack from its span's end (`staysWin`), so a `stay` then would beat what another device
    chose since the first (Jump on its offer, then listening on). For the same reason a Stay
    made while the book plays with no place to send (a load holds it) goes in the span cut
    then, else, with none open, waits for the span that opens (`openMissingSpan`) only while
    that play goes on: a close with none open
    (`takeSpan`: the pause, the end) leaves the next play a `jump`, and a cut with none open
    leaves it waiting. The outbox sends a queued `stay` as a `jump` when the flag is gone by then
    (`eventsForServer`, every send path: the batch, one by one, the page's keepalive); the
    stored event keeps its `stay` and id. A move's span (`jump`, `moved_back`, `restart`, `stay`) is
    stored as it opens, queued behind the close of the span before it, so a kill in the next 5 s
    still sends the move (fe#321). The open span is stored every 5 s online or offline (`OPEN_SPAN_KEEP_MS`),
    so a kill loses at most that, and takes its event id when it opens (`OpenSpan.id`): closed
    twice it is one event. A book playing with none open (its play's own could not open: a
    load, the hot-swap or an adoption's reload held the place) gets one at that same 5 s keep
    (`openMissingSpan`), not only at the save loop's tick, which may be a minute away: what
    plays before a span opens is in no listening event. A remote move closes the span at the last trusted playing tick,
    including listening since its last keep. After a rewind, keeps and cuts refuse an old
    forward tick beyond the time played at the span's speed plus reported skipped silence
    and the position tolerance, all counted from the rewind's own time and place (an end taken
    since can have arrived late). They retain the last trusted file and seconds. The guard ends
    at the first keep that takes a forward end (`keepOpenSpan`: the engine plays on from the
    rewind; a rewind told late would otherwise have every end after it refused, and a cut or a
    close the next file of one with no known length, which reads as backward; a keep refuses any
    backward end), else `ASK_SETTLE_MAX_MS` from the rewind (`rewindGuard`), the time a report
    from before a seek can still come: kept to a pause, a file the engine measured short froze
    the span's end at the place before it. A report from before a move (the store's seek, one
    given up on that lands after all, or the listener's from outside the app, `onRemoteMove`),
    or from before a move it followed within `ASK_SETTLE_MAX_MS` (from that move's target too
    when its seek was still out), that comes after the move settled never gets that far: within
    `ASK_SETTLE_MAX_MS` of the move, one in a file a move left, near the place left, not play on
    from the snapshot's place and not a place play from the last target explains (with the
    engine's own auto-rewind on a play from a pause, noted on the play's own report, whatever
    place it tells), keeps the snapshot's place
    (`staleSinceSeek`, `seekLeft`, moved onto the download's queue with the book; fe#543), so no
    span, keep, save or kill's resume takes it. The end's `finish` goes into the outbox behind the last span's close
    (`finishAfter`, server#359: a 12 s book's finish went first and found no session to mark),
    and behind a close already on its way (the web's `paused` before `ended`): the order is
    the outbox's (`appendInTurn`: in its turn behind every close queued before it, the same
    turn `closeSpan` takes, so a paused move's still span (`sendStill`) goes behind its close
    too), and from the call both wait there in memory (`queued`), where the page's keepalive
    carries them; the store holds nothing back meanwhile (fe#258: a finish waiting in the
    store for its close to land was lost to a kill or a page going). The copy waiting takes
    the acknowledged version read at the call when that is past the base it was made with
    (a move made paused with no span open was made with none, and on base 0 the server keeps
    the further place over a move back or a Stay; the copy appended after is then a
    `duplicate`). A sign-out sends the outbox only once the close of its stop has had its
    turn (`teardownBeforeTokenRevoke`: sent at once, the last span landed after the token
    was revoked and went with the purge), as a last send (`flushOutbox`'s `lastChance`, also
    `unsentListens`'): it goes during a 429's wait too, since the purge drops what is left,
    and takes the events under an id the identity migration moved the connection from
    (`sameConnection`), which the purge and the unsent count take too. A close or an event made
    for a connection and appended after an await is dropped once that connection was removed
    meanwhile (`connectionGeneration`, `connection-generation.ts`, bumped on removal before the purges: the
    same account signing in again has the same connection id, and an orphan appended after the
    purge was sent then); the store's mirror writes for a finish and its Undo check it too. The book page's Mark as finished is a `finish` event too on such a
    server (`finish-route.ts`, which the store registers: the hooks can't import it; the loaded
    book stops and unloads first on every route, as its own end does (`leaveFinishedBook`,
    fe#258: its place saved and its span closed ahead of the finish. If a seek is still
    landing, the span closes at the target with the seek's reason. Finish consumes that
    reason. If the book started again while the Mark was on its way, its next span starts with
    `resume` immediately at the close.
    Listen again sends `unfinish` and starts a `restart` span. Left loaded it went on
    recording past the finish, a later save of its place put the device record back in progress,
    and its page read "Resume"; the place it saved is the one the Undo goes back to, since the
    page's progress was read before that listening), the mirror records it finished, offline it
    waits in the outbox,
    so `useMarkFinished` runs whatever the online flag says, `networkMode: 'always'`.
    A waiting finish from the event outbox or legacy PUT queue also shows in its
    connection's lists and tiles, including a book the server has never listed.
    A sync reply or successful PUT refreshes the affected books, lists, stats and goal
    once the server has the finish, including after reconnect. Other tabs read the book
    and their lists again on the same book-identity message that Undo sends.
    Undo is a progress edit, sent only after `undoFinish` took the book's waiting finish
    back out of the outbox (`withdrawFinish`; one whose request is out is waited for, the
    page's keepalive request included (`sendingNow`: a page only hidden comes back from the
    back-forward cache with it still out), and a failed edit puts it back where it was,
    ahead of what was appended after it: put back at the end it finished the book again over
    a later unfinish and restart): sent after the edit it would finish the book again. A
    withdrawal storage would not keep (`writeOutbox` says) takes nothing and fails the Undo,
    with no edit: the finish would be sent after a restart. A finish
    taken back that never reached the server (an offline Mark as finished) needs no edit:
    the Undo is done here, the mirror back to its record before the finish as it was, its own
    stamp (`restorePlaceBefore`: the finish's record carries it, `ProgressSave.before`,
    written by `writeFinishedMirror`, only over a place: over a finished record only that
    same finish written again keeps the place it carried, `placeBeforeFinish`, so the Undo of
    a book marked finished twice never goes back to a place from before the first; decided by the record under the mirror's lock, so a
    reload and another tab see it, another tab's finish or a place saved since is never undone
    from an earlier look, and a place another device saved after it, read next, is newer and
    wins; a finished record without it, the server's row read back since, goes to the place
    its Undo toast kept from that Mark, file place included if it is within a second of the edit's position, else to the
    Undo's own place). One a request carried with no answer while its server looked
    reachable (`gotNoAnswer`: a timeout, a dropped connection, a gateway that lost the
    server (502, 504, Cloudflare's 520 and 524), a 2xx that could not be read; and the
    page's keepalive send) may be on the server, its answer lost: while the server looks
    reachable as it is taken it is not `unsent` (`carried`), so the Undo takes the edit, which
    unfinishes the book either way, and a failed edit puts the finish back. With the server
    down no edit can be made: nothing is taken back and the Undo fails with a toast
    (`Withdrawal.unreachable`, `undoFinish`'s `'unreachable'`; fe#258: done on this device
    alone, a finish the server did hold won on reconnect), which offers Retry (the Undo run
    again); so does an edit that found the server away (`isServerAwayError` in `client.ts`:
    no answer, a timeout, a proxy's 502 or 504 or Cloudflare's 520 to 524, or the server's
    start gate, its 503 `server_starting` (`isServerStartingError`); the first edit
    after the server died, before reachability noticed), the finish put back; the server's
    own other 503, busy, is an answer: the edit fails and says the server is busy, to try again in a
    moment (`failureTitle` in `src/lib/failure-title.ts`, `isServerBusyError`,
    `common.serverBusy`; a Mark as finished's edit too, and a rating, a book action or a listening goal saved;
    a proxy's 503 reads busy as well; at the start gate they say the server is starting,
    `common.serverStarting`, fe#610). Mark as not finished takes the same route at its own place (`unfinish` in
    `book-actions.tsx`, through `undoFinish`): a finish still waiting is taken back before its
    edit, and with the server down it fails the same way. One taken back unsent is undone
    here as an Undo is, the mirror back to its record before the finish, not at its own place:
    the server never got the finish and keeps that place, and no edit put it at the other
    (the two disagreed until the next read). Only while the mirror's finished record carries
    that place (`restorePlaceBefore` resolves whether it did). A book still playing through an
    Undo captures the extra listening immediately, only when it advances the restored place.
    Without that record Mark as not finished takes the edit at its
    own place, as for a finish
    the server has, and an edit that fails (offline) puts the finish back. On a server
    without `listening_sync` nothing waits to be taken back and both take the edit, then
    the same mirror change and hold below. After an edit that went
    through the mirror takes the edit's position (`unrecordFinish`), keeping the prior file
    place when its seconds agree within a second, under the mirror's lock (`updateMirror`). The edit's
    answer only reaches the query caches, and the finished record would start the book again at 0 on the next
    offline Play; the record put back is stamped as the finished one it replaces, which for
    a downloaded book may be the server's row for the finish, newer than the finish's own
    time, and for a minute the mirror takes no finished record of the book stamped before the
    Undo, `noteUndoneFinish`: the finish's own refresh, landing after it with the server's
    later stamp, finished it again; in every tab of the web player, through storage, as the
    tabs write one mirror, under one lock across them, `tabLock`: a lock per tab let one tab
    write its read of the whole mirror over another tab's change; the writes asked while one
    waits for that lock join it, `waitingWrites`, one read and one write for them all: on
    plain http each job pays the lease's wait. The other tabs' pages read the book again
    once the undoing tab's mirror record went back, told on a tab channel
    (`tellFinishChangedElsewhere`, heard by `onFinishChangedElsewhere`, `startFinishChangesElsewhere` among
    the root's services): they showed "Listen again" until clicked; fe#208). The loaded book is left before any route
    records the finish (`leaveFinishedBook`), and a start of it still on its way is called off
    (a load that lands after the unload is reset, `stop()`'s race too); a finish or a
    progress edit that then fails loads it again, paused where it was (`reloadLeftBook`), and
    the page shows a toast while a slow one waits on its server. A slow Undo or Mark as not
    finished also names the book after 600 ms, including while another tab's send settles.
    The notice clears when the operation settles. A `finish` event that could
    not be queued puts the mirror back to its record before the finish first, or removes the
    finish's own record when the book had none (`updateMirror` changing it to null)
    (`recordFinish`: read finished, the book loaded again started over at 0). Undo of Mark as not
    finished leaves a book started since the same way, then finishes it again by the route
    Mark as finished takes (`recordFinished` in `book-actions.tsx`): a `finish` event where
    the server takes one, behind the close of the span the book was left with, never a
    progress edit there (sent over HTTP beside the outbox, it reached the server before that
    span did); the edit on an older server with `progress_edit`. An event never claims more than 23 h of wall clock
    (`MAX_EVENT_SPAN_MS`, timers that stood still). Each end carries whole-book seconds and its file and in-file seconds;
    `duration` is the audio's own length (`BookQueue.audio`, never a timeline a chapter
    overhangs: the server refuses a span more than 10 s off, `duration_mismatch`); a place that
    is not a finite number never reaches a span or an event (`finiteEnd`, `eventIsFinite`).
    `base_version` is the base the span's own tab has seen (`seenBase`), at every close (the
    15 s cut, a pause, a move, `pagehide`, the copy waiting its turn in `closeSpan`) and every
    keep (`keptBase`, under the span lock): the one it opened with, raised by what that tab
    acknowledged since (`ackedHere` in `acked-here.ts`, noted by `ackVersion` and
    `answerOffer`: its resume from a server row, the place reconcile, an offer answered, its own
    sync answers (`keptMine`); forgotten with a removed sign-in's mirror records under the
    mirror's lock), never a version another tab acknowledged (fe#689): tab B resuming without
    playing acknowledges an old app's newer place, and tab A's next cut on that version had the
    server take A's span as made after that place and replace it, with no offer. A span its tab
    opens after one of its own (a cut, a move or a Stay while playing: `openListeningSpan`'s
    `after`) opens on that one's `seenBase`, not on a read of the mirror. Any other open reads
    the mirror's `ack_version` (0 when none: a cold start). With none in memory (a span opened on
    none, or a keep before the open's read came back) it goes on the one it opened on
    (`readBase`): the open's read (`noteOpeningBase`), else the mirror read once as the open
    reads it (`mirrorBase`; a keep notes that read, so a move's span stored as it opens is
    never below its open). Its later keeps and its close take that, also under the new id it
    goes on under when another tab took its copy (`goingOnFrom`), and the mirror stays off the
    5 s keeper. A close takes the one it opened on as `closeSpan` is called, not at its turn:
    by then the span opened after it has noted its own. In the app (one process) this is the mirror's `ack_version`, as before: every
    acknowledgement there was read at the open or is this launch's since. A span a kill left
    goes on its stored base (`closeLeftBehind`), never on the mirror's at the recovery. A span
    an older build stored carries the base it opened with (0 when kept before that
    read came back) and goes on that: a lower base can only make the server keep the further
    place and offer the other, never replace a place this device did not see. An
    offer answered by a move (the toast's Jump, the book page's Play from there), and a move to
    another device's newer row (`decide` in `place-reconcile.ts`), cuts that
    book's open span first and acknowledges the row in the outbox's turn after its close
    (`answerAfterSpan`, `afterInTurn`; in turn with no span open too, behind a close already
    on its way), so what was heard before the answer never goes on the row's version (the
    place left behind would replace the other device's newer one, sent alone after a kill;
    fe#285); the span the cut opens begins again where the engine is once the answer is in
    (what it heard meanwhile would close on the row's at the old place, a keep's copy too
    after a kill); the move (`answerAfterSpan`'s `move`) is made right then, and that span is
    stored only when no move took it: a copy at the old place stamped after the answer,
    recovered after a kill before the move's own span was stored, moved this device's record
    back there over the row just answered. The move goes on the row's (`decide` makes it only
    if the book and the listener's moves are as they were). Both watches use the same order in
    `SpanRecorder.move` (close, acknowledge in memory, then the move's span or event) and keep
    the target as the place in the same order: paused, before the move's event; playing, once
    the move's span is stored. Jump writes the acknowledgement after the move has recorded its
    place.
  - *Storage* (all connection-scoped, in `SCOPED_STORAGE_KEYS` and the identity migration, purged
    with the connection): `audiosilo.listeningOutbox` (closed events with their `connectionId`,
    immutable once there; a `finish` entry also carries its sends' marks, see *Across tabs*),
    `audiosilo.listeningOpenSpan` (a list, one span per web tab
    playing, each with its `owner` and `keptAt`; a bare span is the pre-W2 form; a kill's
    leftover is closed into the outbox at the next launch, `recoverOpenSpan` (the mirror's
    record brought up to its end, `mirrorSpanEnd`: *The periodic save's pace*), and on the web
    a reload recovers its previous document's span immediately. `audiosilo.openSpanOwner`
    in sessionStorage names that document. Its Web Lock protects a live tab when another
    inherits its sessionStorage. Without Web Locks the early sweep requires a reload.
    Other tabs' spans stay live for 30 s either side of now (a tab on an
    older build, no `owner`, while its `endedAt` is under 45 s old); a tab whose last copy
    another tab took that way plays on under a new id from where the copy ended,
    `takenFrom`/`goingOnFrom`, so what it played since is not a `duplicate`),
    `audiosilo.listeningSync` (per
    connection: `lastSyncAt`, the couldn't-sync list, 30 days, at most 100, `clockSkewMs` from the
    answers' `server_time`; the outbox is its one reader:
    `progress-sync` asks for the stored skews through `stored-skews.ts`, fe#211). The three documents' read-modify-writes run
    under `tabLock` (`src/lib/tab-lock.ts`: Web Locks, else a `localStorage` lease on plain
    http, fe#208); on the web they re-read storage, and a tab's outbox copy follows the
    `storage` event.
  - *Sending* (`flushOutbox`). One request in flight per connection, chunks of 200, `sent_at` set
    at each attempt. A 413 or `too_many_events` halves the number of events actually sent after withdrawals (one event alone still 413:
    `too_large`); another 400 resends that chunk one event at a time once (a `stay` refused alone,
    a server rolled back under a stale cached `listening_stay`, goes once more as a `jump`, and the
    cached `/server` is asked again, fe#321), and an event still
    refused alone goes to the couldn't-sync list (`invalid`); a network error or 5xx keeps
    everything (no answer from the API, the start gate's 503 or a gateway's 502/504/52x for the
    server down, has the server checked). While the server is marked down nothing is sent,
    whatever the trigger: the events wait for `onReconnect`, never sent into the gateway's error
    (fe#610), and each held trigger has the server checked instead (`recheckReachability`: the
    probe's timer stops while the OS holds the app's JS in the background, so a mark gone stale
    there would hold a pause's span until the next foreground); a sign-out's or a removal's last
    chance (`lastChance`) still tries them. An event older than 90 days goes to the list as `too_old` unsent (the server's
    own bound, `syncRejectAge`, so the list's wording is true of both), so none holds its
    book pending forever. Every status but `rejected` removes
    the event; `rejected` moves it to the list. **One refused `duration_mismatch`** goes back to
    the outbox on every `flushAllOutboxes` (`resendMismatched`), as it was made, once the server
    is 2.8.0 or later (it lets a book of many files be off by more, server#776) or the book's
    chapters were read again since with another length (fe#737). Once for each server version and
    each length: the entry keeps what it was refused by (`by`), and carries it through the outbox
    when it is sent again. Never at the new length, which would pass another edition's places for
    this one's (only a download that ends early is, below). It leaves the list only once storage
    holds it in the outbox, and not for a connection removed meanwhile. Triggers: the launch (after `recoverOpenSpan`),
    a reconnect, the foreground, a server's `/server` naming another version (`onServerUpdated` in
    `listening-sync.ts`: a web tab left open through an update), each closed span, the connection signed in again
    (`onSignedInAgain` in `connection-clients.ts`: a new token, or its reconnect flag cleared; a
    session revoked during an outage kept its events waiting, fe#602); the web `pagehide` sends what waits (up to
    ~60 KB, the closes still queued behind a lock too: a lease's timer never fires on a page
    going) with `keepalive`. When a fresh `/server` confirms a rollback after 404/405, the
    outbox converts each book's remaining events to one legacy save (`legacySaveOf`).
    Deliberate moves and finishes go straight through. A finish without a listen takes its
    position and duration from its finished mirror record (`withFinishedPlace`). Each book's
    send marks and rechecks its own finishes so another tab can Undo a later book while an
    earlier PUT is in flight. A held or unreachable save goes into the legacy queue before
    its events leave the outbox.
  - *Across tabs* (web, fe#123, fe#211). The tabs of a browser are one device: they share the
    three documents and the device id, but not each other's memory. So what a tab's Undo must
    know of another tab's sends is written in the stored outbox, which every tab reads under
    its lock, never announced on a channel (a message can arrive after the send it was meant
    to stop; the lock gives the two one order): a send that carries a `finish` first marks it
    as out there (`markOut`, `OutboxEntry.out`: one time per tab, `OUT_MARK_MS` past the
    request's timeout, and live while the tab holds its Web Lock, `holdOutMark`: a hidden tab's
    throttled timeout can keep a request out past its time) and drops the finishes no longer stored (taken back by an Undo in
    another tab, or answered there), and when it ends takes its own mark off and marks what
    it carried with no answer (`maybeReached`, in the same write). `withdrawFinish` waits for
    a live mark (the other tab's answer shows as a change of the stored outbox, else it looks
    again every 200 ms) and reads `maybeReached`, or a mark left standing past its time (its
    tab went with the request), as "the server may hold it": the Undo then takes its edit. A
    page that is going marks the finishes its keepalive request carries for
    `PAGE_HIDE_MARK_MS` (written to `localStorage` at once, outside the lock: a page that is
    going cannot wait) and leaves out one another tab took back. A send rechecks its own
    queue for withdrawn finishes before sending. An acknowledged finish leaves with its
    mark, so settling takes the lock again only if a mark could remain. The memory marks
    (`sendingNow`, `maybeReached`) belong to pending events. A failed edit restores the
    finish with the mark it had when withdrawn. A tab that closes the span another tab left (`sweepLeftBehind`)
    sends it at once: the tab that would have is gone. In a test, two tabs are two copies of
    the modules (`jest.isolateModules`) over `src/testing/fake-browser.ts`, with
    `@/lib/storage` mocked per tab (`tabStorage`), not the AsyncStorage package: Babel
    requires that one lazily, after `isolateModules` has returned, so every copy would share
    the first tab's. Load the copies through `freshModules` (`src/testing/fresh-modules.ts`):
    it builds the graph once in `beforeAll` (`COLD_MODULE_LOAD_MS`), so a cold first load
    under a loaded coverage run is not timed against a test's 5 s (fe#591).
  - *The ack rule* (`ackVersion` in `progress-sync.ts`, never lowered): a sync answer's row that
    is this device's own after a non-rejected event of the batch for that book (`keptMine`), a
    resume from a server row (version > 0), the reconcile's auto-move, and an answered offer
    (Jump, Stay, the book page's "Play from there"; `answerOffer` also notes the
    `device_id|updated_at` key, the newest 20 kept). An offer toast that times out notes its key
    in `ignored` (`ignoreOffer`, no acknowledgement). Older mirrors retain their previously
    recorded `answered` keys.
  - *Offers.* `offerOf` (above) feeds the player's toast (on the reconcile check and on each sync
    answer, `onSyncAnswer`) and the book page's line (`listening-offer.tsx`). The page reads the
    row of the book loaded and paused here again on opening (`useBookProgress`'s `reread`,
    `staleTime` 0, fe#644): this device's own sync answer left that entry fresh, so another
    device's newer place was never read and never offered. Throttles: a key is
    shown once a launch (`shownOffers`), a device's places at most once in 10 minutes per book
    (`OFFER_REPEAT_MS`: a device that plays on sends a new key every span), and an answered key
    never again. If a sync answer kept the other device's row over a listen from here
    (`diverged`, `kept: stored`), or held a resume behind it (`not_applied`,
    `resume_behind`), a new play or move here allows the toast to offer that row again,
    including after a timeout. Periodic saves alone keep the usual throttle. A held
    `stay` can also offer a new kept place immediately. The watches port both rules
    (`AckRules.heldListens`, `OfferThrottle.offer` with the engine's `LocalMoves`; a closed
    offer's key is kept apart from the answered ones in `BookAck.ignored`, fe#463).
  - *Resume.* `resumeLookupOf` takes a file place for the same position, or one from the same
    device and finish state that falls within the 5 s age allowance (`holdsFilePlace`).
    Both records are compared on the device's clock, using the connection's known skew
    for server timestamps. A mirror that lost writes cannot override a newer position with
    an old file offset. A finished server
    row beats this device's newer unfinished mirror record when the finish is newer than it or is a version this device never
    acknowledged, unless the book has events waiting (`LocalPlaces.pending`): Listen again then
    starts the book again.
  - *Reachability.* The client turns every fetch rejection that is not a caller's cancel into a
    `NetworkError` (a `TypeError`): the app's fetch is Expo's, which rejects with a plain `Error`,
    so an offline phone was never marked unreachable and its spans were cut, not kept (W2 F1).
    No answer from the API is that, the start gate's 503 or a gateway's (a proxy's 502 or 504,
    Cloudflare's 520 to 524) for a server behind it that is down (`isNoAnswerError`; never a 502
    or 504 in the server's own envelope, `fromServer`, which it writes when an upstream it asks
    is down; fe#610): a server down behind a proxy shows offline, and what waits to sync waits
    for it. Such an answer, and a 503's whose body never arrived, is not counted as one
    (`onAnswer`); any request through a connection's client that gets the gate's or a
    gateway's answer has the server checked (`onApiAway`), a write alone included.
    Native reachability follows the system network (`deviceNetworkChanged` in reachability.ts,
    a change of connected, type or internet-reachable only: Android repeats capability changes):
    losing it checks every server at once, getting it back asks the ones down at once and 4 s
    later (`recheckReachability`, so a check still out from the old network runs again as it
    ends), and the outbox goes out with the app idle in the foreground (F2).
  - *Surfaces.* Home's pill counts listens waiting (`pendingSaves`, listen events only; the
    removal warnings count every event, a finish too, after a last send that first cuts the
    span playing through the connection into the outbox (`unsentListens`, `cutPlayingSpan` in
    `span-cut.ts`)), the account's Listening sync
    card (`listening-sync-card.tsx`: waiting, last sync, the couldn't-sync list with Discard),
    the unsent-listens warning on sign-out, removing a server and removing a person, and the
    waiting sessions in book History and the Journal's Diary (`useWaitingListens`).
    Both apply `waitingSessions` from `listening-sessions.ts` to their scoped rows.
    A matching server span replaces the waiting row. On web, the views can preview an
    offline span during the ownership grace period. A held owner lock excludes a live
    tab. Only recovery closes a stored span into the outbox.
- **One tab plays at a time (web)** (`src/playback/playing-claim.ts`, fe#123; owner decision:
  the newest tab wins). A tab reaching `playing` for a requested play claims the connection
  before its span opens (`claimPlaying` in `store.ts`). A tab on the same connection that
  is playing or loading an older play gives way (`giveWayTo`). Its span closes at the claim
  time, it pauses its engine and it shows "Playback started in another tab" when the listener
  looks there, unless playback has started again here (`other-tab-notice.ts`). The book
  stays loaded. A press in that tab can take it back.
  A tab with a failed stream also pauses its engine when another tab takes over. A Cast
  receiver's `playing` sent before a give-way pause reached it is paused again, never read as
  the receiver's own Play, until the receiver reports the pause (`CAST_GIVE_WAY_FENCE_MS`).
  A rejected Cast pause tells the listener to use the receiver's controls. Its old playing
  reports continue asking it to pause until it stops or the listener asks for a new play.
  `playAskedAt` dates a book start from the press, before its metadata and place lookups.
  The web player carries it through the player route, a seek before resuming a paused book,
  and a podcast episode waiting to be fetched. A web Media
  Session Play signals `onRemotePlay` before the engine starts. A completion or recovery
  report alone cannot claim the connection. Each new transition to playing during the same
  requested play uses its original timestamp. `givesWayTo` breaks ties by tab id.
  A book start or Retry that yields while loading stays paused (`yieldedAttempt`).
  The channel is
  `tabChannel` (`src/lib/tab-channel.ts`): `BroadcastChannel` (no secure context needed, so
  plain http has it), else `storage` events (the message written to `localStorage` under
  `audiosilo-tab:<name>` and removed at once); null off the web, where none of this runs.
  A tab on a build before the rule neither claims nor gives way. What the tabs share of the
  listening outbox is under Listening sync, *Across tabs*.
  - *The tabs are never at two places of one book* (owner decision). A tab with a book of
    the claim's connection loaded that gave way, or was not playing (paused by hand, a dead
    stream), notes the earliest such claim (`otherTabPlayed`: its place may be behind from
    then). Before it plays again it takes the place the tabs share (`otherTabsPlace`): the
    mirror's record of the loaded book (what a fresh load resumes from, by its file when the
    queue holds it, fe#188; for a connection another tab's identity migration renamed, the
    latest under either id, as the claim, its answer and the give-way match either,
    `sameConnection`), when this browser's `device_id` saved it at or after that
    claim and it is more than `SAME_PLACE_S` (2 s) from the engine's place, **earlier or
    later** (the other tab is the latest listening). Another book played there leaves this
    book's record as it was, so nothing moves; another device's record is the place
    reconcile's. `toggle` reads it before the engine starts and `retry` reloads there; a
    play that began by itself (the OS media controls, `!wantsPlayback` at `playing`) moves
    as it plays (`catchUpPlaying`), and no span or history opens until it has
    (`catchingUp`). The move is the engine's seek, **not** `seekBook`: `adoptTabPlace` sets
    the resume floor and the next span begins there as a `resume`, so no `jump` or
    `moved_back` event tells the server the listener chose the place the tab was at. The
    Undo jump chip still offers the way back after a move of more than a minute, even after
    the paused tab was suspended. That Undo is the listener's own `seekBook`. Taking the
    shared place clears the web engine's local pause age for auto-rewind. A seek the engine
    refuses holds the book in error at the shared place, where Retry reloads it. A move
    still unanswered after 5 s (`TAB_MOVE_MAX_MS`) releases the play to follow a new
    answer or a late landing. The old place produces no save, listening span or handoff
    answer. A landing starts the listening at the shared place (`landTabPlaceLate`).
    With no landing within 10 s of the ask (`ASK_SETTLE_MAX_MS`), the engine pauses
    and Retry holds the shared place. A confirmed move (its call resolved) whose book plays
    on ahead of the place, by no more than it could have played since the ask, landed there
    (`playedOnFromLateTabPlace`: sparse reports can skip the two seconds around it). The landing report opens the span before that
    report's save tick can cut it. A Cast status can confirm
    the same landing before the receiver publishes its position, while the call could still
    land (`ASK_SETTLE_MAX_MS` from the ask): a Cast move there later is the listener's own. This
    applies unless the listener
    moved or another book started meanwhile (Stay on a place offer is no move here: the engine
    still goes where the move lands, `chooseLoadedPlace`): left alone, a landing far behind the
    floor put back refused every save, and one further on ran the open span over audio nobody
    heard. A book switch drops a move still out (`switchBook` clears
    `catchingUp`), so it holds none of the next book's saves or spans. A book
    the other tab **finished** starts again from 0 as a `restart` with the `unfinish` owed,
    as a fresh load of a finished book does (not when this tab is at the end itself).
  - While the note stands the tab **saves nothing of its own** (`behindOtherTab` in
    `persist`; a finish still saves): a paused tab's save dated now (a speed change, the
    place reconcile's flush on the foreground) would be the newest record in the shared
    mirror, over the other tab's, and a PUT of it would move the server's place back. The
    place a tab gives way at is saved first (`giveWayTo`). The note is cleared when the tab
    plays (`claimPlaying`) and by a move of the listener's own there (`userMoved`: a seek
    in the paused tab stands, and so does every book switch).
  - A play is noted **once** (`notedPlay` in `giveWayTo`: the claim's tab and `askedAt`).
    A tab claims on every move into `playing`, so a play that goes on claims again (the
    next file of a multi-file book, a stall it came back from, a transcoded stream
    requested again at `&t=`) with the `askedAt` it began with; only a new play (a press,
    the OS media controls) has another. A tab that already noted that play leaves its note
    as it stands, so a seek the listener made there since is the place it plays from, for
    a book of one file or of many (owner decision). `switchBook` forgets the play: a book
    loaded after the claim (its place is the shared one as of its load) notes the play's
    next claim and follows it. A new play is noted as before, over a seek made since. A tab
    that gave way still reads as playing until its engine reports the pause, and the play
    claims again within milliseconds: to a tab that has asked for no play since it noted
    that one (`notedPlay.own`, its `playAskedAt` then) the claim is nothing at all, not a
    second give-way (a second pause and toast, and a note over a seek made in between).
  - A visible paused tab follows another tab's mirror writes (`showOtherTabsPlace`).
    Returning from a hidden tab reads the mirror again. The next play also reads again.
    A book finished elsewhere stays where it was while paused.
  - *The tab that gives way says where it stopped.* The mirror is the other tab's last
    **save** (every 15 s, hidden or playing a download too: `placeLoop`, *The periodic
    save's pace*), so a tab that takes over
    from one still playing starts up to that far behind it, and a press is never kept waiting
    for more. A tab that is paused saved as it paused, so its record is its exact place. So the tab
    that gives way answers on the same channel (`GaveWay` in `playing-claim.ts`,
    told from a claim by its `kind`; `tabClaims().answer`, both transports): connection,
    book (library and path), the place its span ended at (whole-book seconds and the file
    place), whether that is the book's end, its tab and the play it answers (`to`,
    `askedAt`). **An answer is to a play, not to one claim message**: a tab claims on every
    move into `playing`, and a web element buffers a moment after it starts, so the tab that
    takes over has claimed twice (5 to 23 ms apart, each with a new `sentAt`) before the
    answer to its first claim crosses back, always so over `storage` events. So the answer
    names the play by what every claim of it carries (the claiming tab and `askedAt`), and
    the claiming tab keeps the play it claimed (`ownPlay`: `askedAt`, when it was first
    claimed, the place it began at), untouched by a later claim of the same play; never
    match an answer on `sentAt`. Only a tab that was playing (a buffer mid-play counts) and up to date when it
    gave way answers. A tab whose start was loading, or still catching up with the shared place, stays silent. A play
    is answered **once**: a claim of a play the tab noted before (`notedPlay`) gets no
    second answer, which would name a later place. The
    claiming tab (`onGaveWayAnswer`) moves there by `moveToTabPlace`, the same path as the
    mirror's: the listening it began at the older place is dropped (`dropListening`: the
    open span, stored or not, and the history's start, with no event) and begins again at
    the place taken as a `resume`, then the place is saved at once. So the spans are one
    chain (one tab's begins where the other's ended) and the saved place never goes back.
    The answer is read against the place the play **began** at (`ownPlay.pos`, moved with
    each tab place taken), not where it has played to since. Ignored: an answer to an
    older play than the tab last claimed (an answer with no `askedAt` matches
    none), or later than `GAVE_WAY_ANSWER_MS` (5 s) after the play's first claim;
    another connection or book; while a book loads; a place the listener chose here
    (`placeChosen`: an explicit start, a seek
    or Stay on a place offer, until another tab plays); when yet another
    tab plays by now; and a finished one (a book is not started again under a listener
    hearing it; the next resume reads the save). If a download is changing the file indexes
    (`swapHold`), a handoff waits up to ten seconds and maps the file against the settled
    queue. A new seek or play during the wait takes precedence. A play that began by itself is still
    moving to the mirror's place when the answer comes: the answer waits for that
    (`catchingUp`). A `playing` that arrives while such a move is out (the play buffered
    during it) begins no history either (`beginHistory` reads `catchingUp` itself, as
    `openListeningSpan` does): the listening begins where the move lands. The
    web engine places a seek made before its metadata where the load
    starts (`placeAt`), so an answer during a load lands there.
- **Stall → error watchdog lives in shared JS** (`store.ts`), not per-engine, and is
  **armed by the play/retry action, not by interpreting engine events** - this is the key
  to robustness, because the native bridge's resume/retry event stream is noisy and
  out-of-order (see below). `beginPlaybackAttempt()` (called from `playBook`/`retry`/
  `toggle`-play and a playing adoption's reload, `reloadAdopted`) sets `wantsPlayback` +
  `startingPlayback` and starts a `STALL_GRACE_MS`
  (3s) timer; if the engine hasn't reached `playing` when it fires, the store synthesizes
  an `error` so the player can offer a retry. Only reaching `playing` (or a user
  pause/stop) cancels it; a mid-playback stall (`playing`→`loading`) re-arms it. The fire
  test is simply "not playing", so no transient state can prevent it. It keeps a deadline
  too, checked on every engine event (`checkStallDeadline`), since Android pauses JS timers
  with the screen off while the engine's events still arrive (see `engineTicker`).
- **Why not interpret engine events:** `service.native.ts` keeps ONE merged snapshot and
  re-emits it on every event, and iOS delivers `timeControlStatus`/status KVO
  asynchronously - so on a resume/retry the store sees a jumble of `ready`, frozen
  `onProgress` ticks carrying `loading`, and a spurious `paused` (an async `.paused` from
  the queue rebuild that escapes the native `rebuilding` guard). Trying to drive the
  spinner/watchdog by reacting to those individually failed three different ways (error
  flashed then reverted; stuck at a dead `ready` play button; spinner that never armed the
  watchdog because the spurious `paused` cleared intent). So instead: while
  `startingPlayback`, `subscribe` **collapses every non-`playing`/non-`error` state to
  `loading`** (spinner), and the action-armed watchdog guarantees resolution. A press on that
  spinner calls the start off (`toggle`), so every play/pause button is named by
  `selectIsTransportLive` (Pause), never Play (fe#729). A genuine
  user/lock-screen pause arrives AFTER `playing` (startingPlayback already false), so it
  still reads as `paused`.
- The synthesized `error` is also **held** against the engine's continued re-reports:
  `subscribe` drops EVERY incoming state except `playing` while `prev` is `error` and no
  retry is in flight (nor a `playing` within `STALL_PAUSE_FENCE_MS` of the watchdog's own
  pause: sent before the pause reached the engine, it is older, and the engine is paused
  again; on iOS and the web the fence ends once the engine reports itself `paused`, on
  Android once its playWhenReady turns off (`onPauseAsked`: a buffering engine's pause reads
  `loading` there), so a car or headset play right after the stop plays). This is suppress-all-but-`playing`, not an allow-list - enumerating
  the noisy states bit us repeatedly (iOS frozen `onProgress` ticks carrying `loading`;
  Android `onPlayerError` → `STATE_IDLE` → `idle` plus its own ticks → a flash→spinner
  loop). It's released by a retry (`wantsPlayback` true) or a genuine `playing`. The
  engines only report raw transport state - iOS reports `loading` on a `.waiting`/`.failed`/stall
  (it does **not** decide `error` itself); web/Android may emit a real `error` directly
  (the watchdog is then a backstop for a buffer that never resolves). Recovery is
  `retry()` (reloads the track - a dead source can't resume via `play()` alone). Keep this
  one place; don't re-add a native timer.
- **After "Playback stopped" nothing resumes by itself, on every platform** (fe#158): the
  watchdog pauses the engine as it surfaces the `error`, on iOS and the web too, so a stream
  that comes back after a short outage stays paused and the listener presses Play (or Retry,
  the car, a headset). Left buffering, the engine started on its own whenever the server
  answered again, with the listener told playback had stopped. A deliberate call: do not
  make the pause Android-only. A play asked from outside after the stop (Android tells it,
  `onPlayAsked`) is followed as a press of the store's book; when the service started
  another book with it (the car, a resumption), the car sync adopts that book at once (the
  `error` to `loading` turn of a followed outside play, `mayBeServiceChange` with
  `followsOutsidePlay`; the store's own Retry makes the same turn and asks nothing), the
  attempt's watchdog never stops it while the adoption is under way, and the adoption takes
  it as that book's asked play (`loading` and the watchdog from there, when the engine's
  last report is `loading`). From the moment that adoption begins, or a report names the
  other book (`reportedOtherBook`), the engine's reports are held (`engineIsAnothers`, and
  every report naming another book, adopted or not): they are the other book's, so the
  store shows none of them (nor reads one as a run off a stalled ask, `engineFault`),
  opens no listening span, starts no save loop, runs no pick-up check and saves nothing for
  its own book, and the adopted book begins its own from the engine's place and state when
  the adoption lands. A store book that was playing ends there, its listening closed and its
  place saved once where it was last heard, its save loop stopped (`otherBookReported`), and
  when that book is not adopted within `OTHER_BOOK_ADOPT_MS` (6 s) it shows paused there,
  its intent over, nothing saved and the other book left playing (`otherBookNotAdopted`; a
  report of its own book in between ends that deadline, and a play press then reloads it, as
  Retry does, from its download when one landed meanwhile; the deadline is the book's, so a
  `NowPlaying` replaced for the same book in the window still shows paused, and the download
  hot swap never loads the store's book over the other one: `switchCurrentBookSource`; nor
  does the place reconcile move or offer anything while the engine holds another book,
  `engineHoldsOtherBook`, a late place included: its seek would land in that book; nor do
  the app's own seek, skip and chapter jump ask the engine then: the store's book shows the
  place, saved even while an adoption is under way (`persist`: the listener's own move since
  the outside play), the play press reloads it there, `listenerMove`, and the car sync reads
  no engine change from it, `mayBeServiceChange`; nor does the app's speed set, which is the
  store's book's, saved with it the same way and taken by the engine at that book's next
  load, `setRate`, a change counted as a move is, `localSpeedSets`; a start's load takes the
  store's speed as it stands when the load lands, `playBook`). The app's Pause press
  (`toggle`) always reaches the engine (FE-ANDROID-4): whatever plays stops, the other book
  too, since a report naming the wrong book (the one a load replaced, late) would otherwise
  leave the sound playing under a paused button. While the reports are the other book's
  (`pausesAnother`: a report names it, or it is being adopted from a Cast receiver, whose
  queue has no name until the route rebuilt it, `adoptionHoldsEngine`), the store's book shows
  paused where it was last heard, its intent over, nothing saved (`pauseOwnBook`, the
  store's `pause` too); not while a load of the store's holds the engine (`loadingBook`,
  `startsInFlight`): the book named then is the one that load replaces. A play press then
  reloads the store's book (`toggle`, `retry`). While a start's load is on its way (`playBook`,
  from its play attempt until it plays: `startOnItsWay`) the press is that start's (fe#546,
  `pressDuringStart`), which would otherwise play over it once loaded: it turns its play off
  (shown paused at once and paused from then, `pausedAt`, so a play after a long pause is a
  pick-up; the book paused as its load lands; the phone's engine paused at once too, as above)
  or on again (its spinner and stall watchdog; played once loaded, no engine asked). On, too,
  when the start's attempt ended meanwhile with its play still due (a Cast hand-back, another
  tab's play, the stall watchdog: the book shown paused or in error), so a Play press there is
  never a pause. A Cast receiver is never paused then: the pause would reach the media the queue
  replaces (the queue, sent paused, stops it, and a failed load hands the book back). Turned
  off, the engine's reports until the load lands show paused (`onReport`: the receiver's
  `playing` of the media it replaces, its queue's send included, never reads as the book
  playing), and the start ends as one that played (its flush and auto-download), paused. The
  store's `pause` (the sleep timer) turns that start's play off too, as before pausing the
  engine, and shows it paused at once (a receiver says nothing until the queue lands), so a
  press after it turns it on again. Only the latest start's of the book the store holds
  (`pressableStart`; not once a `stop` took the book): a start of the same book made while one
  loads (the car's Play of it once the stall watchdog showed its error) keeps its own press as the
  earlier one lands, and once that later start reached its play attempt (`attemptedStart`) the
  earlier one never plays the engine, nor after the later one ended (played, pressed off, failed):
  the later start decides once its own load lands; the earlier one still flushes and auto-downloads. A chapter or bookmark row's Play on
  the book loaded or loading is no second start but a move that plays on (`usePlayBook`'s `playOn`),
  which a Cast receiver answers only once it took the file: a pause pressed (or the sleep timer's)
  meanwhile ends the play it asked (`playOnDue`, `stopPlayOnThroughStall`, fe#558), as it does a
  Retry's while its load is out, and so does another book loaded since. While an adoption of another book is under
  way, a move or a speed that names no book (that receiver's) is held as that book's
  (`engineHoldsOtherBook`), even once a Pause ended the followed outside play, and, when the
  adoption of a receiver's book gave up, until the session the app then leaves has ended
  (`receiverKeeps`); not once a load
  of the store's book took the engine (`ownLoadTakesEngine` in `playBook` and `retry`: the adoption reads a book the engine no
  longer holds and gives up, also when its read of the engine came before that load landed,
  and the reports are the store's book's, its start heard), nor while the store holds no
  book (a Cast session resumed with none loaded, the web's too: taken as before).
  **Every Android queue names its book** (fe#458): the app's loads (`load`'s `book`), and the
  service's own from a play spec, which always has one. The JS runs only on the binary it
  shipped in, whose reports carry that name, so a car start is told by name from its first
  report. An Android report that names none after one named a book while the store held
  its own (that book or another, `namedQueue`; over with a load or a switch of the store's) is of
  an engine emptied under it (the car sync stopping another person's book, `stop`'s own reset):
  held (`noQueue`), its place never the store's book's, and a play press reloads the book.
  The previous book's listening ends at its own place.
  These holds come before a faulted book's stop (`loadedFaulted`), as a named other book's
  report does: a faulted store's book never pauses the other book's play nor reloads over it.
  The route switch's own load of the store's book (`onOwnLoad`: a cast that ended or failed)
  takes the engine as the store's own load does (`ownLoadTakesEngine`).
  A Cast session that begins while the engine holds another book hands the
  store's book over from the place and speed the store shows, paused (`onLoadedPlace`, asked
  by `RoutedPlaybackService.beginCast`: the router's own snapshot is the other book's, and is
  the store's place from then, so a session that ends mid-switch hands that place back; a
  store's book with no place to hand over, ended, still unloads the phone's engine), and
  the receiver's reports name the book loaded there (the router's `reportedBook`, the
  receiver's own `loadedBook`, null only while a load is on its way to the receiver or
  nothing is loaded), which ends the hold.
  The store's `pause` is "stop the sound" (the sleep timer): while the store's book shows
  playing or loading, the engine pauses whatever it plays, the other book too, and the
  store's book shows paused; while it shows paused and the engine plays the other book
  (`engineOtherBookPlays`, told to `onOtherBookPlays` as it turns; its pause during a start
  of the store's that then gives up is kept, `otherBookReported`), the engine is paused all
  the same. The sleep timer's duration countdown runs while either plays (`soundPlays` in
  `sleep-timer.ts`), freezes and thaws on `onOtherBookPlays` too, and a shake in the grace
  after it stopped the other book plays that book again (`resumeOtherBook`, nothing once the
  engine no longer holds it), never a reload of the store's book; no drift-off is told of
  the store's book then (it was not heard). A shake after it stopped the store's own book
  resumes nothing once the other book plays (`resumePlayback`). An end-of-chapter timer
  counts the store's book's position, which the other book never moves, and fires only on
  the store's book's own play: its target crossed by a move while that book shows paused
  stops nothing, the other book playing on. The lock screen, a headset and audio
  focus pause the engine natively, never through the store. A resumption
  meanwhile plays the other book, the one heard (`engineOtherBook`, the car snapshot's
  `resume`, whether the store's book shows paused or finished): the car sync writes the
  snapshot when that book begins playing (`onOtherBookReported`'s `playing`, adopted or
  not) and again once it played to its end (`ended`), naming the loaded book then; one
  that still loaded or stalled, with no outside play followed, ends in `error` at its
  watchdog without the engine being paused (that book plays on, the car's play, for the car
  sync to adopt). An adoption that gave up leaves the play to the watchdog (its whole
  grace again), which stops the engine and says playback stopped with the store's book
  where it stood when the play was asked and no place written. The engine changing again
  while a check runs has it read once more when the check ends (`checkServiceChange`), and
  so does an adoption that gave up on a book the engine no longer holds, since no change of
  the store's can say so while it holds the reports.
- **A browser autoplay refusal is a pause, not an error.** A cold `/player` deep link has
  no user gesture, so `audio.play()` rejects with `NotAllowedError`. `service.web.ts`
  reports exactly that as `AutoplayBlockedError` (`types.ts`) with its snapshot `paused`;
  `startEngine` in `store.ts` (the play step of `playBook`/`toggle`/`retry`) catches only
  that, clears the intent (so the watchdog can't synthesize `error`) and settles on
  `paused`. Every other `play()` failure still propagates.
- **A failed start says why (`PlaybackStartError`).** `service.web.ts` reports a source that
  failed (`NotSupportedError`, or an `AbortError` from an errored element) as
  `PlaybackStartError('audio')` with its snapshot `error`; an `AbortError` from a healthy
  element is a superseded `play()` (a pause or the next source), not a failure. `startEngine`
  turns every other failure into one (`offline` when the book streams from a server known
  unreachable, not for a downloaded book, else the engine's reason, else `unknown`). `playBook` rejects with it, and every start's
  caller toasts through `playFailedToast` (`components/player/play-failed.ts`, the reason as
  the description). `toggle` and `retry` never reject: the error state already shows Retry.
- **A web load ignores its own first `timeupdate`.** Setting `src` queues a `timeupdate` at
  `currentTime` 0 before any metadata; `service.web.ts` marks the element `placing` until
  `loadedmetadata` has made the seek (or `seeked`), so the snapshot keeps the load's position
  (a failed source keeps it too, the place Retry starts from).
- **Server media loads in CORS mode on web** (server#201). Every cover, artwork or backdrop
  image from a server is a `CoverImage` (`components/ui/cover-image.tsx`: expo-image on native,
  unchanged; `cover-image.web.tsx` a plain `<img>`, since expo-image's web image takes no
  `crossOrigin`), and the `<audio>` element sets `crossOrigin` before every `src`
  (`service.web.ts`, a load, a skip, the download swap); the Media Session artwork from another
  origin is fetched in CORS mode and handed over as an object URL, revoked when the cover
  changes (`artworkFor`, fe#155). All ask `corsModeFor`
  (`src/lib/cors-mode.ts`): `'anonymous'` for an http(s) URL on another origin than the page,
  nothing for the page's own origin (the player at `/web`), the service worker's `_offline/`
  copies, `blob:` and `data:`, and always nothing on native. The server answers CORS for its
  `cors_origins` on media too (401s and 206s included), and CORS mode ignores
  `Cross-Origin-Resource-Policy`, so a player on another site works against older servers and
  survives the server narrowing CORP. Voice Boost routes a CORS-mode stream (Web Audio hears
  it). The web sends no `source.headers` for an image (its URL carries `?token=`; an `<img>`
  can't send headers). A new image from a server on the web goes through `CoverImage`, never
  expo-image directly.
- **The web engine's file advance is not a pause.** The element fires `pause` just before
  `ended` at a file's natural end; when another file follows, `service.web.ts` ignores it
  (the store keeps its intent through the next file's load, under the same 3 s watchdog as
  a transcoded seek), so a chapter sleep timer aimed at that boundary finds the book live and
  pauses it. Whether the next file plays is `wantsPlay`'s to say, never the element's state: one
  that has ended takes no `pause()`, so a pause landing at a file's end (a press, the sleep
  timer) would be lost and the next file play (fe#681). It is the one wish every load goes by
  (the next file, a skip, a transcoded seek, the download swap): set by a play, cleared by a
  pause, read again at `loadedmetadata` (a `pause()` inside the load clears it and settles the
  snapshot on `paused`). Held at a file's end, the next file loads paused at its start, the
  place saved there. A pause the element makes itself (an OS interruption) clears it too, in
  the start window as well, so a later transcoded seek or skip never starts the book; a 'pause'
  event while the current load awaits its metadata (the browser's own around a src change) or
  one landing after a play went out is not that pause. A transcoded stream is never requested
  inside its last second (`transcodeStartAt`): at the very end there is nothing to encode and
  the element errors instead of ending. A transcode left unread more than
  `TRANSCODE_STALE_PAUSE_MS` (30 s) (`unreadSince`: stamped by every load and by a pause,
  cleared only by 'playing', so a play that never started leaves it running) is asked again at
  the place on the next `play()`: the server (or a proxy) may have dropped it, and reading a
  dead connection would only stall into the watchdog.

**Car (CarPlay and Android Auto)** (`src/car/`, the native side in `modules/audiosilo-player`;
the full write-up is the docs' `docs-developers/frontend/native-integrations.md`). No wire change.
- **JS decides what the car lists.** Native has no strings, no session and no server, so
  `car-model.ts` (pure, `buildCarSnapshot`) builds ONE JSON snapshot and hands it over with
  `setCarSnapshot`; native keeps the last one on disk, so a car shows its lists at once, before
  or without JS. It holds the localized labels and up to four tabs: Continue listening (Home's
  rule, the loaded book first), Up next (the queue the app shows, `queueConnectionId`; left out
  when that server lacks `queue`), Downloads, and the Library tab's library. An item's id is
  `carItemId` (`book:` + the URI-encoded connection id, library id and path: never a DB id),
  and it carries its `BookRef` so native compares fields instead of decoding the id. Covers are
  files the app wrote (`car-artwork.ts`), never URLs. **Play specs are Android only**: a
  downloaded book's item carries `file://` tracks with NO headers, its chapter clips, its start
  (`resumeStart`) and rate, and `endsEarly` when the download lacks the book's last file, so the
  service can start it with no JS; no session token ever
  leaves expo-secure-store for the car.
- **`car-controller.ts`** (`startCarSync`, from the root layout and the car task; a no-op on the
  web and on a binary without the car functions) **builds the full snapshot only once a car has
  connected on this device** (`audiosilo.carSeen`), so a phone that never meets a car never
  reads lists for it or fetches car covers. Then: at start, on a car connect, a language
  change, a book starting or pausing in the car, and 2 s after the lists, queue, downloads,
  connections, library selection or default speed change; never two writes within 2 s while
  a car is connected. On Android a pause, a stop, a paused book's move (a seek, a chapter
  skip, another device's place picked up: `pausedMove`) or another book is what a resumption
  plays: with no car connected the full snapshot is written for it at once
  (`writeForResumption`), on no timer and from the query cache (`ReadMode` `cached`: a server is
  asked only for a list the cache never held), so a pause in the background, where Android
  holds the JS timers and a request's timeout is one, still writes it.
  **Before any car, Android writes a minimal resumable snapshot** (`buildResumable`, fe#251)
  on those same changes, and when the person, their servers or the downloads change: the
  loaded book at its live place and the downloaded books, no server read, no cover fetched or
  pruned, and no timer, so Bluetooth or a headset's play after a kill resumes the book with no
  car ever met. **The book a resumption starts is the one the snapshot names** (`resume`, an
  item id; `resumableBook`, the full snapshot's too), never just the first Continue listening
  row, which after a stop is the newest book in progress: the book the engine plays that the
  store has not adopted (the car's, whether the loaded one shows paused or finished:
  `engineOtherBook`) while it has not played to its end (its start and its end each rewrite
  the snapshot, with no change of the store's to say so: `onOtherBookReported`), else the
  loaded book while it is neither stopped nor finished; until a book is loaded in this runtime,
  the book offered last (`audiosilo.carResumable`, kept with whether kids mode was on, and dropped when that
  changed), so opening the app after a kill without playing keeps it; once one was stopped or
  finished here, none. Native reads it in `CarSnapshot.resumable` (a snapshot kept from before
  the field still answers with its first Continue row), after the engine's own live place
  (Android Auto below), which wins when the snapshot lists its book. The minimal snapshot
  waits for the start's read of the car-seen mark.
  Both writes go through one queue (`snapshotWrites`), and the minimal one never lands once a
  car was seen. It is not the snapshot an unreadable build leaves alone (it sets no
  `audiosilo.carSnapshotWritten`), so the first car's build replaces it away from every
  server too; and a resumption's write no car saw does not start the 2 s gap for the build of
  a car that connects right after. A paused loaded book's play spec starts where it was
  paused (`pausedPlaceOf`), not at the device save the pause may not have written yet. It
  never overwrites
  native's snapshot with a worse one (not while `sessionHydrateFailed()`, not with unreadable
  lists once one was written). Every write, play request, adoption and bookmark drain waits for
  `bootstrapPlayback()`. It answers `onCarPlayRequest` (`handleCarPlayRequest`: the loaded book
  plays on, never restarted; any other starts through `startBookInPlace` from its saved place,
  a downloaded one from its download; **while casting it ends the cast first**, `endCastForCar`:
  the receiver's place comes home, then the book plays in the car, never on a TV the driver
  can't hear; **a request native gave up on never plays** (Android's `onCarPlayCancel`, sent
  when the service's 10 s wait for the load runs out or another play takes its place: a media
  button start's foreground service is released by then, and a start a frozen server held
  played on in the background with no notification or controls; `cancelledPlays` makes
  `StartHow.wanted` false, so the start stops before its load, or `playBook` loads it paused,
  or loads nothing once another start took the player (`replaced`) or native played another
  play in its place (`replaced: true` on the event, `StartHow.superseded`, fe#350: the last
  tap wins; the engine's book, when it is not the store's, is read once no start keeps every
  adoption off it: the store tells of it then, `tellUnadopted`; the service's `giveWayTo` also says so, late, for a play whose wait
  had run out when the next play is made before its load, and never calls a play off for a
  second tap on its own row, whose request joins the start under way); an episode's fetch it
  was handed to ends with it, starting nothing (`requestEpisodeFetch`'s `wanted`); natively
  its late load never completes the play that took its place (`PlayerBridge.completesCarPlay`);
  a new request for the item takes the mark off; the other way round, a later press here that ends
  the start (`onOvertaken`) ends native's wait at once, `endCarPlay`, or the car said "unavailable"
  over the book it was pressed for, fe#723) and **bookmarks**: `carNative.onBookmark` (the module's
  `onRemoteBookmark`, carrying the engine's own book) adds one through the framework-free
  `addBookmark` (no label, so the `annotations` gate has nothing to hold back) at the engine's
  place on the book the engine names, else the loaded one; Android's bookmarks pressed with no
  JS (`consumePendingBookmarks`) drain at start and on every foreground, and one that can't
  reach its server waits under `audiosilo.carBookmarks`, kept by its file (`trackId`,
  path-keyed) and the seconds in it, read on its first try, plus the whole-book place read on
  its latest (fe#146). Each later try reads it in the order the book's files are in now
  (`trackIndexById`, shared with `adoptLoaded`), on the device only (the loaded queue, else
  the download's; never a request before its send), so a download that took the server's
  order since still puts it in its file; the whole-book seconds stand only for a book that no
  longer holds that file, or that is neither loaded nor downloaded. A kept one of the older
  form (whole-book seconds alone) is still read; only one whose place could not be read yet
  stays in file coordinates. **A press names its file by path** (fe#185): the Android service's
  pending list and `onRemoteBookmark` (Android and iOS) carry `relPath` (the file's `rel_path`,
  from the item's extras, `MediaItems.KEY_REL_PATH`) beside the engine's index and the seconds in that file, and JS
  reads the press in that file (`engineIndexOn`, by `trackIndexById`), so a press made before
  an adoption reloaded the engine in the download's order still lands in its file. A press an
  older binary made (no `relPath`) is read by its index, as before; a press kept in engine
  coordinates keeps its `trackId`.
- **`src/playback/book-source.ts`** is the one rule for how a book starts: `bookSourceOf` (the
  item, chapters and local files: the download's copy, else through the query cache),
  `resumeStart` (a finished book starts at 0) and `localFromManifest`. `playBook`,
  `startBookInPlace`, `adoptLoaded` and the car's play specs share it, so the car and the
  phone start a book at the same place. A downloaded book's start asks its server first
  (`startSourceOf`, up to `FRESH_SOURCE_WAIT_MS`) only when there is someone to ask: with no
  network on the device (`isDeviceOnline`) or its server marked unreachable it starts from
  the download's copy at once (a Play offline spun for the whole wait). Its resume lookup
  follows the same rule (`DOWNLOADED_PLACE_WAIT_MS`, `loadInitialProgress`'s `waitMs`): no
  server asked when there is none to ask, else 3 s at most, then this device's records with
  its saves guarded. The place is read beside the item and chapters (`readPlaceEarly`, from
  the saved place only; kept by connection, library and path, for the address it went to and
  15 s at most, and dropped with its connection) and the lookup takes that read, its wait
  counted from when it began,
  so a frozen server holds the start for one wait, not one after the other (about 6 s in a
  car run, FE-ANDROID-3). A frozen server otherwise held a car's start for the whole request
  timeout, past the car's 10 s wait. The read goes on (`InitialPlace.late`): a server that
  answers after the wait gets the place reconcile's rule once the book is loaded
  (`onLatePlace`, `applyLatePlace`: moved to another device's newer place with Undo, or offered
  it on Sync v2), weighed against this device's record as the start read it, and a seek of the
  listener's own made meanwhile wins, as does an offer of the same row shown or answered
  since (`answeredSince`), and a book played to its end stays there. A late answer says its
  server is up (`noteSuccess`, when the connection still uses the address that answered; a
  late failure asks for no second check) and writes its row to
  the mirror, and the start's saves go unguarded from there (`placeChecked`, the replay guard)
  unless it holds a further place the book stayed short of.
- **Auto sleep stays off in the car**: `car-connection.ts` (`isCarConnected`, written by the
  car sync and, on iOS, by the car start in `register-car-task.ios.ts`) is read by
  `auto-sleep-controller.ts`, so the nightly timer never pauses a driver. It is its own module
  so no reader imports the car sync.
- **Android Auto.** `LibraryCallback` + `CarBrowseTree` answer browsing from the snapshot;
  `ArtworkProvider` serves only covers inside the app's data directory that the current
  snapshot names or the loaded queue's items name (`art/<key>`, the same key for the same
  file). A downloaded book's cover goes on its loaded items as that content URI
  (`ArtworkProvider.itemArtwork`, `LocalArtwork`), granted to each connected car and System UI
  (`grantPlayingArtwork`) and to whoever asks for the resumption card (`recentItems`): they load
  the item's artwork URI themselves (the car always; System UI when it has no bitmap, which a
  browse item never carries) and could not read the `file://` URI. A book with no cover, or whose cover file is gone (`browseArtworkKey`), shows the bundled
  `audiosilo_car_cover` in the browse lists, served by the provider too (`art/placeholder`,
  `PLACEHOLDER_KEY`, a copy of the drawable in the cache, granted per reader like a cover; an
  `android.resource` URI named the drawable only by its name; with no artwork, or with a URI
  the provider cannot open, the car drew a warning triangle). A streamed book's cover URL carries the media token, so a loaded
  item names it as `audiosilo-artwork://remote/<key>` (a hash of the URL, `RemoteArtwork`,
  fe#349): only the service's own bitmap loader turns it back into the URL. Its scheme is
  the app's own, never `content`: the provider does not serve it, and the car and the lock
  screen show the session's bitmap, as they did with the https URL. An item never carries a
  server URL as its artwork, whoever built it (`MediaItems.artworkUriOf`).
  `playFromCar`: the book already loaded plays on, and JS is told of the tap (`onCarPlayLoaded`: a
  book that played already changes nothing in the player, so a start still looked up there went on
  and took the car's book away, fe#723); a downloaded book starts from its
  spec **only when no JS runtime exists** (with JS running, JS may hold another book as
  `nowPlaying`, and swapping the engine under it would save one book's place as another's);
  anything else emits `onCarPlayRequest` and completes with the module's next `load` (10 s, then
  `labels.unavailable`). A play answered with the queue the player already holds makes Media3 set
  that queue again: that one set is skipped (`AudiobookPlayer.absorbedQueue`), told by the queue
  the answer held (its item ids and load tag), never by what the player holds by then, so a
  `load` that comes first (another book, or the same one under a new tag) goes in and stays
  (fe#458). Voice ("play X on AudioSilo") goes through `playFromSearch`; there is
  no search button. `ResumptionReceiver` refuses to start the foreground service when nothing
  is resumable (one that doesn't reach `startForeground` within seconds crashes the app,
  `ForegroundServiceDidNotStartInTimeException`); a media button start that does go ahead goes
  into the foreground AT ONCE with a placeholder under Media3's notification id (Media3's own
  replaces it when the book plays; a JS-routed resumption can take 10 s), and a failed
  resumption removes it and stops the service (`onStartCommand`, `watchResumption`; every
  play `playFromCar` leaves pending is watched, so a car play that superseded the resumption
  and then failed, by its timeout or a load that left nothing loaded, ends it too, fe#252).
  **The engine's live place** (`LivePlace.kt`, FE-13): the service keeps where the engine is
  (the book, the file by path and index, the seconds in it) in a prefs file of its own
  (`audiosilo.liveplace`), every 10 s while it plays and at once on a play, a pause and a seek
  (`LivePlaceRecorder`); the end of the book, an emptied player (JS's `reset`: a stop, a
  finish) and the app's own `load` drop it, and the end of a partial download the service
  started keeps it there ("Played out before JS took over", below). A resumption (`CarSnapshot.resumable(live)`, read
  by `ResumptionReceiver`, `onPlaybackResumption` and the placeholder's title) starts that book
  when the snapshot lists it with a play spec, else the book `resume` names. On that book the
  later place wins: the live place is stamped when saved (`savedAt`, the device's clock) and
  each spec carries when JS saved its place (`placeSavedAt`: a paused book's when first
  written, else the resume lookup's row by this device's clock, `placeSavedAt` in
  `progress-sync.ts`), a spec with none counting as older; so a place a dead process left
  never beats a newer one JS read since (another device's listen). Across books too: when
  `resume` names another book whose `placeSavedAt` is later than the live place's `savedAt`,
  that book resumes at its own place; with either time missing the live place's book wins. A
  `resume` of null (JS named none: kids mode changed, another person's book) resumes nothing,
  whatever the engine last held. A car tap that `playFromCar` starts natively starts at it too
  when it is that book's and newer (`CarPlaySpec.at`). So a crash or kill mid-play, a pause in a cold
  runtime away from every server (which writes no snapshot) and a resumption write still
  queued behind a build lose at most 10 s.
  **Remote buttons are logged on demand** (`MediaKeyLog`, fe#301): `adb shell setprop
  log.tag.AudiosiloKeys DEBUG`, then `adb logcat -s AudiosiloKeys` shows each media key (the
  receiver, the service start, `onMediaButtonEvent` with the sender, the notification
  controller and the next/previous commands), each controller's connect and what the
  player then does (play, pause, a move, and who asked). A book is named by a short hash of
  its item id (`MediaKeyLog.ref`), never the id: it holds the connection, library and path.
  `onPlaybackResumption(…, isForPlayback = false)` (System UI's card after a reboot: Media3
  answers System UI's recent-media root itself and asks this for its child) answers with the
  resumable book's browse item (`recentItems`, `CarBrowseTree.recentChildren`: title, author,
  cover, and flagged playable, which System UI requires of the card's item; the play spec's
  own items carry no such flag, so the card never appeared) with no side effect. Another
  browser asking for recent media (`LibraryParams.isRecent`) gets `RECENT_ROOT`, whose one
  child is that item (one subscribed to it is told when a snapshot makes it another,
  `recentChanged`); `CarConnectionMonitor` reads the Auto host's
  connection provider (Media3 only notices a legacy controller leaving by timeout).
  - **Headless JS.** When the service needs JS (a car play, a book playing with no JS that
    must save, a pending bookmark, Auto connecting), `JsRuntime.ensure` starts the app's
    `ReactHost` in-process (not a `HeadlessJsTaskService`: Android 12+ forbids starting a
    service from the background, and we already run inside one) and then the headless task
    `AudiosiloCar`, even in an already running runtime (React Native fires JS timers with no
    activity resumed only while a task runs, and the snapshot writes are timers). `index.ts`
    (`package.json` `main`) imports `src/car/register-car-task` (empty on the web; iOS: see CarPlay below)
    **before** `expo-router/entry`. `runCarTask` (`car-task.ts`) runs `bootstrapPlayback()`,
    starts address routing, the place reconcile and the car sync, and resolves once no car is
    connected and the player has been idle `CAR_TASK_IDLE_MS` (30 s).
  - **Adopting.** `getLoadedBook()` names a book the service loaded without JS (the car
    started it, or it kept playing while JS restarted). The controller calls the store's
    `adoptLoaded(book, reread)` (at start, on a car connect, on the foreground, and when the
    engine moves file or starts playing on its own), which builds the queue from
    `bookSourceOf`, reads the service's book again (`reread`: the engine played on meanwhile,
    so a pause, a move or a speed change made then stands; it gives up when the engine plays
    another book or file order now), sets `nowPlaying` and the rate, makes the resume floor
    the engine's place, seeds the bridge (`adoptPlace`, so the next tick maps onto the right
    file) and, if playing, runs the pick-up check before its first save, all **without
    `svc.load`** (a reload would cut the audio) while the engine plays the queue's file order.
    **The engine's order** (fe#134): `LoadedBook.files` names the service's files in its order
    (absent on iOS, Cast and older binaries: then, and when it is the queue's order, nothing
    changes). Every later tick counts in that order, so the queue must be in it: a downloaded
    book asks the server's chapters once (afresh, for 3 s at most, `SERVED_ORDER_WAIT_MS`), and
    when they come back in exactly the engine's order the queue is built from them as the
    start JS lost built it (the download's files, streaming any it lacks) and the download
    takes them when it holds those files (`adoptStartedChapters`), with no reload. Anything
    else (offline, no answer, the server's in another order or with other files than the
    engine's) reloads the engine in the queue's order at the same file (`trackIndexById`) and
    in-file place, or at the same whole-book seconds for a file the queue lacks (short of the
    queue's end; the engine's file index when an earlier file's length is unknown, the place
    kept within that file's length), the resume
    floor at that place and the play state kept (`reloadAdopted`: saves and remote moves held
    by `loadingBook` until the load lands, and its place saves nothing until it plays,
    `quietAdopted`; a paused one is paused again once loaded, and a pause while it loads
    stands). Not while casting (fe#145). **A partial download** (D3, fe#185): online, when the
    engine's files include one the download lacks (the playing one or a later one) and the
    server's chapters hold it in another order, the queue is built from the server's chapters
    (streaming what the download lacks) and the engine reloaded into it: it streams on, and a
    file the server no longer has is gone from the book. Offline (or no answer), a queue built
    from a download that ENDS EARLY (it lacks the book's last file, as the engine's order or
    the server's last answer names it) is partial (`BookQueue.partial`). A download missing only
    an earlier file (an intro) is not: it holds the book's end, and reaching that end
    finishes the book as usual (credits, `finish`, the finished save). The fact is kept on
    the download (`DownloadManifest.endsBefore`: set by every server chapters answer,
    `startChapterRefresh`, the cached ones its first sweep finds included (`withServedChapters`),
    and by an adoption with no answer, `noteDownloadEnd`), so a cold
    start of it with no server to stream from (the device offline, `isDeviceOnline`; no
    client; the server marked unreachable, `isReachable`) is partial too: `playBook` builds
    it from the download's copy whatever chapters it was given (a cold start's cached server
    chapters name the files it lacks, and a stream of them would stall into an error at the
    downloaded part's end); and on each capture of the mirror (`ProgressSave.partial`), so a
    span recovered after a kill in the last seconds (`mirrorSpanEnd`) never makes the record
    finished. `mirrorSpanEnd` also asks the download (`downloadEndsBefore`, registered by the
    downloads store in `kept-offline.ts`; it rejects while the registry is not read, which
    `mirrorSpanEnd` takes as not known and never finishes the book, fe#273), since a server row written into the mirror since
    the capture carries no `partial`: only a span that ended in the book's last file (it
    streamed it) reads that end as finished. A partial queue's end is
    the downloaded part's, so the engine's `ended` there
    reads as a pause, never a finish (no credits, no `finish`, no `finished` save), and the
    listener is told "The rest of this book isn't downloaded" (`onPartialDownloadEnd`,
    `partial-download-notice.ts`, shown once the app is looked at; a stop with no listener
    yet, a car start before the root layout, is told as it registers); a place past that end
    lands short of it and stays paused, with the same notice. A Play pressed at that end
    (`toggle`, while the engine's last word is that `ended`: `atPartialEnd`) starts no
    attempt, since the ended engine reports no `playing` and the stall watchdog would call
    it an error: the notice again. A Play on the web's media controls does the same
    (`onRemotePlay` answers true and the web engine starts nothing, fe#729), and a Pause there
    (`onPauseAsked`) ends the play-on below while it asks the server (on the web only: Android tells
    of the app's own pause too, late enough to end a Play pressed since; it tells of a pause by any
    other controller apart, `onRemotePause`, which the store takes as the app's own pause while it
    plays on, a start loads or a play it asked for is not heard yet: `outside-presses.ts`, fe#723).
    On the phones the store tells the engine that a play at that end is its own to make
    (`holdPlayAtEnd`): a Play by any controller but the app then starts nothing there and comes to the
    store (`onPlayAtEnd`, fe#729: Media3 answered it with the last file again before JS heard, and
    iOS had nothing left to play). iOS tells of any press there, one button toggling, so a second one
    ends the play-on; Android's Play turns off nothing, the next book's start included.
    **A headset's pause and play/pause keys there on Android** (`EndKeys`, from
    `LibraryCallback.onMediaButtonEvent`, fe#748): Media3 takes an ended player for a stopped one, so
    its session offers a play and no pause. Until its notification controller connects (some 0.45 s
    after the service starts) it leaves a pause key to Android, which drops one the session does not
    offer: taken by `EndKeys.takesPause` instead. A play/pause key it makes a play, 0.3 s late (the
    double-tap window): noted as it goes down, it ends a play still asked for, by the service
    (`EndAsk`) or by JS once it holds that end (`onPlayAtEnd` with `toggles`), and asks for one
    otherwise. A stop is not lost. With nothing loaded (the service restarted alone) a play/pause key
    starts nothing at all: Media3 resumes only for a play.
    **How long it stands**: exactly as long as the engine's own word is `ended`, so the native
    bridge re-emits no other state for it (a speed set there, a load's first place): `adoptNow`
    seeds the bridge with `ended` (`adoptPlace`), and `NativePlaybackService.load` takes the end of
    the queue it replaces out of the snapshot, or the new queue's first tick finishes the book. An
    ended Android engine still wants to play, so nothing is loaded there but for a play: removing
    the download commits the stream for the next press (a fault, `switchCurrentBookSource`; a move
    back from there shows its place, `showPlace`), and a new copy is loaded with the engine paused
    first. An ended iOS player still wants to play too, waiting with no item, and says so again at
    each speed or play there: the engine reports nothing of it (`TransportReports.playerState`,
    fe#752), not to JS, CarPlay or Now Playing (`isPlaying`), until a load or a move back into the
    queue, which always tells a state of its own (`skip`). Its place meanwhile is the last file's
    end (`TransportReports.place`), in Now Playing and a CarPlay bookmark too, where the empty
    player itself reads 0:00. No state tells of a pause there either, so a call that begins or
    headphones that go are told apart (`onRemotePause`, `pauseByPhone`): the play-on below, still
    asking its server, would start over the call or out loud. A queue whose last file failed never
    says `ended` (`TransportReports.runOut`): the book would be finished with that file unheard. It
    stops there as at any file that fails (fe#753, "The iOS engine is split into files"). The server
    telling the book's end while a queue built without it plays makes that queue partial in place
    (`markPartial`).
    **Played out before JS took over** (Android, fe#748): with the app ended, a headset's Play
    resumes a book waiting at its download's end in the service alone, which reaches that end before
    the JS it boots listens, so no `ended` ever reaches the store. The service knows such a queue by
    itself (`CarPlaySpec.endsEarly`, on its items as `KEY_ENDS_EARLY`): a Play by any other
    controller starts nothing there from the first press on, the live place stays, and the ask
    is kept for JS for 30 s or until a pause (`EndAsk`). `getLoadedBook` then says `ended` and
    `askedAtEnd`: `adoptNow` stands at `atPartialEnd` and holds the presses, and with a play still
    asked it goes on as a press there does (`playOnAdopted`; offline, the notice). The service never
    streams the rest itself: a spec holds no token. Nothing saves its place before it plays on
    (`quietAdopted`), nor a speed set there, so the start is given the store's. A place this device
    left past that end (it had streamed on) lands there too, in the service as in an offline start,
    so a play-on starts at this device's own record when that is in a later file (`savedPastPart`),
    else at the next file's start. The download gaining that file while the book stands there
    unheard (removed, then downloaded again) takes the book to that record too (`ownPlaceIn` in
    `switchCurrentBookSource`), and a play still asking its server through either change goes on.
    And the live place kept at that end (`LivePlace.atEnd`) never takes the book back from a later
    file a spec has by then.
    **Online again in the same session** it streams on
    (`playOnPastPart`): a Play pressed at that end, or the engine reaching it with the device
    online and the server marked reachable, asks the server's chapters (for
    `SERVED_ORDER_WAIT_MS`; a press asks a server marked down too, as the mark can predate
    the network coming back) and, when they go on past the queue's last file, starts the book
    again (`playBook`) with them, where that file ends; no answer, the notice. That start is no place
    the listener chose, so it is a `resume` (`playBook`'s `goesOn`; past a file of unknown length a
    `jump`, as any play going on there): it acknowledges no other device's row, saves nothing until it
    plays, and its `playing` runs the pick-up check. As a `jump` on the row the lists had read since,
    it moved that device's further place back (fe#750). A press with the app
    away (`isAway`: a headset, the lock screen, the car) that finds no network waits up to 3 s for
    it first (`networkBack`, `NETWORK_BACK_WAIT_MS`): Android blocks the network of an app about ten
    minutes in the background and tells that the press gave it back only a moment later. **A partial
    queue's length**: its own audio is the downloaded part's, more than 10 s off the indexed
    book's whenever a whole file is missing, and the server refused every listen over it
    (`duration_mismatch`). Each partial queue carries the book's length on its server
    (`queue.partial.bookDuration` comes from `DownloadManifest.bookDuration`, kept from the chapters answer
    that set `endsBefore`, else a server answer the start was given naming that end, else 0):
    a span sends it as its `duration` (0 sends none, and the server checks none) and a save
    as its `duration` (`bookLengthOf`), so a percent read from the mirror is of the book. A
    forced finish records that length as both position and duration. Every check of whether
    a place ends the book goes through `placeEndsBook` (`queueEndsBook` for a place in a
    queue, which also asks whether the files' lengths can tell it, "Whole-book timeline"). A
    listen refused
    `duration_mismatch` over such a download goes back to the outbox at that length (or none)
    on every `flushAllOutboxes` (`resendMismatched`, through `downloadBookLength` in
    `kept-offline.ts`), once per length, so one refused again stays on the list. The end
    credits' Play now never finishes such a book by its place (`queueEndsBook`): it
    stops, unfinished. Regression tests: `store-adopt.test.ts`, `store-listening.test.ts`
    (its length, the play going on), `store-partial-end.test.ts` (the store over the real bridge and
    Android's engine as it reports, `src/testing/android-engine.ts`),
    `store-partial-elsewhere.test.ts` (another device's further place meanwhile), `EndAskTest.kt`,
    `EndKeysTest.kt`, `LivePlaceTest.kt`, `end-credits.test.tsx`, `listening-outbox.test.ts`
    (span recovery, the resend), `downloads/store.test.ts` (`endsBefore`, `bookDuration`).
- **CarPlay and the UIScene life cycle** (`plugins/withCarPlay.js`, tested over the SDK 58
  AppDelegate fixture `plugins/__fixtures__/app-delegate-sdk58.ts` by `withCarPlay.test.ts`).
  The SDK 58 template is already a scene app: its AppDelegate only builds the React Native
  factory, and its `SceneDelegate` makes the window and starts React Native. We replace its
  scene delegates with our own in the manifest (a phone scene and a CarPlay scene; the
  template's `SceneDelegate.swift` stays in the project, unused), because a CarPlay-first
  launch must park React Native in an off-screen window and Expo's delegate always starts it
  itself. The plugin adds a stored starter (`AudiosiloScenes.configure`) right after
  `reactNativeFactory = factory`, which the first scene to connect runs (a CarPlay-first
  launch, maybe with the phone locked, into an off-screen parking window the phone scene
  adopts later). **Links**: the phone scene (`AudiosiloPhoneSceneDelegate.swift`) forwards each
  URL and user activity to the app delegate (Expo's subscribers) AND hands it to React Native's
  scene API (`RCTLinkingManager` `scene:openURLContexts:` / `scene:continueUserActivity:`, as
  Expo's own scene delegate does): since RN 0.88 the app-delegate `RCTLinkingManager` methods
  do nothing in an app with a scene manifest, so AppDelegate overrides calling them (the SDK 56
  template's) would leave a link opened while the app runs short of JS. `withCarPlay.test.ts`
  pins those calls in the Swift source. **The template text is matched exactly and any
  other text fails the prebuild** (a silent miss would ship a black screen), so an Expo SDK bump
  updates the plugin and its fixture. **Plugin order**: mods of one kind run in REVERSE
  registration order, so **no plugin that rewrites the AppDelegate may be listed after
  `withCarPlay` in `app.json`** (its edit would run first and break the match). The
  `com.apple.developer.carplay-audio` entitlement is added **by default** (Apple granted it
  2026-10-09; app.audiosilo and app.audiosilo.dev carry the capability); `AUDIOSILO_CARPLAY=0`
  at prebuild leaves it out for a signing identity without the grant, and without it iOS never
  connects the CarPlay scene (the scene code still ships). The phone scene
  delegate rebuilds launch options from `connectionOptions` and re-feeds URLs and user
  activities to the app delegate: **pairing deep links, cold and warm, are the regression to
  check** after any change here. The templates (`AudiosiloCarPlaySceneDelegate.swift`): a tab
  bar of lists from the snapshot; a tap always asks JS (`onCarPlayRequest`: JS has the session,
  the saved place and the queue rules) and pushes Now Playing once the engine reports the book
  (gives up after 10 s); Now Playing reads the engine's chapter info and adds a chapter list, a
  rate button and a bookmark button. Car events wait in `AudiosiloCarEvents` until JS listens.
  - **A CarPlay-first launch never renders the React tree.** React Native runs in the
    parking window, which never gets a layout pass, and expo-router's `ExpoRoot` wraps the app
    in a `SafeAreaProvider` with no initial metrics on native, which renders nothing until the
    native provider reports insets (it needs a layout pass). The bundle and its timers run,
    but the root layout and everything it starts don't, until the phone app opens. So **iOS
    starts the car's work without the tree, like Android's headless task**:
    `register-car-task.ios.ts` (imported first from `index.ts`) listens for the car connection
    and on a connect runs `startCarWork` (`car-task.ts`), which runs `startCarStack` (the
    same start as Android's `runCarTask`: `bootstrapPlayback`, the address pick, the place
    reconcile, the listening sync, the session's work the root layout would do (fe#158: the
    end-of-book flow `startBookEndWatch`, keep-ahead, the chapter and read-along refreshes, the
    iOS widget) and the car sync) once per runtime (the root layout's later starts are shared
    ones, `sharedStart` in `src/lib/shared-start.ts`). Its listener is the first, so it alone gets the connect native queued before JS
    listened; it records it with `setCarConnected` (`car-connection.ts`), and the car sync,
    starting while `isCarConnected()` is true, runs its connect path once itself (the sync's
    own listener registers later and never sees that connect). Play requests and bookmarks are
    the sync's listeners, so a tap queued natively is answered as soon as the sync runs. With
    no `ApiProvider` mounted the reachability probe builds its client from the session
    (`resolveClient`), so a server that dropped out mid-drive comes back (and its queued saves
    flush). **Anything new a car needs must be started from `startCarStack`, never only from a
    screen or the root layout**, as a framework-free controller made a shared start
    (`sharedStart`). The end-of-book flow is one: `startBookEndWatch` watches the store, and the
    root's `BookEndedRoute` only tells it the route on screen; with none (a car-only session)
    an end goes the background way (the next book in place, else the credits once the phone app
    is in front with a route, `whenRouted`).
  - **Covers survive a container move.** The snapshot names covers by absolute `file://` path
    and iOS moves the data container on an update or restore; when a cover can't be read
    where the snapshot names it, `CarArtworkPath` reads the same `Documents/`/`Library/` path in
    the current container (never outside it). Covered by `modules/audiosilo-player/ios/SelfCheck/run.sh`.
- **Tokens on a locked phone** (`src/lib/secure-store.ts`). CarPlay starts books with the phone
  in a pocket, and the default `WHEN_UNLOCKED` keychain item can't be read then. On iOS tokens
  live in their own keychain service, `audiosilo.tokens.afu`, written `AFTER_FIRST_UNLOCK`: a
  separate service because expo-secure-store's re-save of an existing item updates only its
  data, never its accessibility. `getSecure` moves an old item on first read (write the new,
  read it back, and only when it reads back equal delete the old; never delete first);
  `deleteSecure` deletes both; `AUTH_STORAGE_VERSION` is untouched, so nobody re-pairs.
  **A locked hydrate waits** (`session.ts`): a hydrate that fails only on the locked keychain
  (`isLockedKeychainError`, "interaction is not allowed") keeps `status` on `loading` (screens
  show their spinner, never the connect screen) and retries every `LOCKED_RETRY_MS` (5 s) and on
  the foreground; any other failure is `unauthenticated`. While `sessionHydrateFailed()`,
  nothing may treat the empty connection list as real (the offline queue keeps its saves, car
  bookmarks are kept, the car snapshot isn't rewritten as signed out).

**Apple Watch app (Track W3a, `targets/watch/`; the phone's side, W3b, is the last bullets)**: a standalone SwiftUI watchOS 11 app added by
`@bacons/apple-targets` (exact pin, LAST in `app.json` plugins: it edits only the Xcode project, so
`withCarPlay`'s AppDelegate rewrite is untouched). It has its own token, `device_id`, outbox and
downloads and talks to the server directly; the phone only hands it a pairing token and books.

- **The watch is Swift, not JS.** Nothing under `targets/watch/` is bundled by Metro; it is a
  hand port of the rules it shares with the player, so a change to one of these rules changes
  both sides with tests on both: the timeline (`book-queue.ts` -> `Core/Timeline.swift`; the
  watch navigates whole-book chapters, `Core/PlayerRules.swift`, not clips), spans and the outbox (`listening-sync.ts`,
  `listening-outbox.ts` -> `Core/SpanRecorder.swift`, `Core/Outbox.swift`), acks and offers
  (`progress-sync.ts`, `place-reconcile.ts` -> `Core/AckAndOffer.swift`), the address rule,
  `mergeAddresses` and `pairingFallback` (-> `Core/AddressPicker.swift`) and the identity header (`client-id.ts` ->
  `Core/ClientHeader.swift`, `audiosilo-watch/<ver> (watchos)`). The Swift tests carry the TS test
  vectors.
- **Core is Foundation only.** `targets/watch/Core/` imports nothing but Foundation (no SwiftUI,
  WatchKit, AVFoundation, WatchConnectivity), so `watch-core/` (a SwiftPM package whose
  `Sources/WatchCore` is a symlink to it) runs its XCTest on macOS: `npm run test:watch` (skips
  without `swift`), CI `.github/workflows/watch.yml`. The package also links `Net/APIClient.swift`
  (so that file is Foundation only too, and uses nothing but Core), for tests of its real requests,
  and the phone's `modules/audiosilo-watch/ios/RowTransfers.swift`;
  the rest of Net/, Storage/, Phone/, Playback/ and UI/ is the platform shell around it and is only
  compiled by Xcode. No file of Core uses `APIClient`.
- **One WatchConnectivity delegate.** `Phone/PhoneLink.swift` is the only `WCSessionDelegate`,
  activated at launch before anything else; messages are versioned (`v: 1`) and decoded in
  `Core/PhoneMessages.swift`. Every file under `targets/watch/` is compiled into the watch target
  (a synchronized group), so keep notes and fixtures out of it. `watch-state` goes once per launch
  whatever it says (not before what is kept has been read: the first unlock, then the download
  index), then on a change, and counts as sent only when `updateApplicationContext` took it
  (`Core/StatePublication.swift`): a refusal goes again at activation, `becameActive`, a
  reachability or companion change, or with the next changed state, never on a timer. The watch logs
  the error domain and code once per repeated refusal, and logs a new refusal after a successful send. It carries
  a `launch_id`, new at each launch (optional, the phone ignores it): the session drops a context
  identical to the last it took, so a phone app installed again would otherwise hear nothing until
  the state changed (fe#219). An activation that failed is not retried by the system:
  `becameActive` activates again once the delegate has reported one that failed (`.notActivated`
  alone is also one still on its way; `retryState(activating:)`, never from the delegate, where a
  failing one would loop). A book on its way also says how far it has come
  (fe#241, optional fields, still `v: 1`; `DownloadManager.stateBook`): while preparing or
  downloading `files_ready` / `files_total` (files the server has ready: landed, handed to the
  session, or ready in the last renditions answer) and `waiting` (`connection` | `server`,
  `DownloadWait`, the record's message), and while downloading `progress`, the share of its
  audio on the watch (`Core/DownloadProgress.swift`: by duration, each file the same unless every
  file has one, under 100 until every file has landed) in 5% steps, so the phone hears of a
  download about 20 times. The bytes in flight come from the session's `didWriteData` (told per
  1%, a refusal's body left out), only while the app runs: a suspended app hears of a file when it
  lands. The record keeps the last percent across launches (`reached`, saved with the index at
  each step). When a file's transfer begins again at byte zero (taken back from a disproved address,
  refused, broken with nothing to resume from, cancelled for another address or token, or handed over
  again when its resume data was dropped or made for another address or token,
  `DownloadManager.restart`), the percent is worked out again from completed files and the known
  fractions of transfers still running. A wait ends only when the server answers the renditions
  request, or (a connection wait) a file lands while no other file's transfer is broken, never on
  bytes in flight (`DownloadWait.ends`): a transfer the server dropped still
  delivers what was on the wire, and one file's bytes say nothing of another's broken transfer.
  While the app is in front, the books with no run of their own share one tokenless `GET /server`
  (`DownloadProbe`): every 30 s while every file of a book is with the session, so a server gone
  with all of them handed over still shows the wait, and while a book waits on the connection after
  10 s, doubling to every 60 s per check with no answer (`DownloadWait.retryDelay`), at once on
  coming back to the front. It asks the pick as patiently as an address with none left to try
  (`APIClient.patientProbe`), so a link kept busy by those transfers is not cut by a short wait: no
  answer ends that address's proof for new requests and leaves its transfers with the system; another
  server's answer takes them back (fe#568). An answer from the account's own server starts each waiting book's run
  again, which hands over the remaining files and keeps a transfer still usable. Content identical to the session's last
  context returns success and sends nothing (seen in the watchOS 26.5 framework), so it is no error.
- **Before the first unlock** (fe#216, fe#219): every file is
  `completeFileProtectionUntilFirstUserAuthentication` and the token `AfterFirstUnlock`, so a
  launch for a background wake after a reboot reads nothing kept (`Keychain.hasToken()` nil; it is
  read before any store, so an unlock mid-launch never leaves the stores unread with the account
  read). `JSONFile.load` tells a missing file, a value, an unreadable one (read again later, written
  over never) and a corrupt one apart. Such a launch decides and reports nothing: no `watch-state`, a
  `pair` waits in memory (`AccountRules.change` says `.wait` while nothing reads, never a sign-in
  that would forget the account and discard its listening) and signs in at the first wake after the
  unlock, the app opened or not (`catchUp` queues it, `AccountRules.retryWaitingPair`; a live locked
  process looks every 5 s and asks for a background refresh, `waitForUnlock`), read in its inbox
  turn, so a newer pair queued ahead of it stands; an expired one that comes after the unlock does
  not take its place (`AccountRules.endsWait`), a `remove` waits with its ticket, a
  book is held, the open span is not recovered, `HeldBooks` writes nothing over its file (and
  writes again, once it can, what no file could take), and `Files.deviceId` is not read (the outbox
  asks for it only to send; an id there but unreadable is never written over, and the stand-in such
  an ask gets is not kept for the launch: `DeviceIdFile`, fe#323). Once the keychain
  reads (`AppModel.catchUp`: `becameActive`, a phone message, a sign-in, the refresh task, a
  background upload's answer) the account, server, acks, places, Continue listening, held books
  (what came meanwhile joins, every `remove` left over, with or without a file to read again, about
  the row the file kept), the outbox
  (the copy a locked launch set aside joins in the same launch) and the download index are read
  again, the span recovered, then the books released and the state published. A background
  download event reads the index itself first (`DownloadManager.handle`); before the first unlock
  its terminal events wait in memory (`DeferredDownloadEvents`, progress is not kept) and replay in
  order once it reads, only for books the index held: a cleared or corrupt index discards their
  staged audio. While an index set aside is there, each read removes the book folders no record
  names (`DownloadIndexJoin.removeOrphans`). Every book removed while the index is unread (an account left, `removeAll`), what
  it holds is that account's: dropped with its files once it reads, never joined under the account
  signed in now (`DownloadIndexJoin`, fe#323). `removeAll` removes the unread index and every folder
  at once when it can (that flag is in memory only, and a kill before the index read would bring the
  books back), and cancels every transfer of the session: one of a book no record names would land
  under the same book queued by the next account. A download index that does not decode is moved aside
  (`downloads-unread-*.json`, never written over) and the watch starts with no books; until the
  index has been read the phone is told nothing and nothing is written over it. A move aside can
  fail: the file is then still in the way and never written over. The index stays unread and
  `reload` tries again at each `catchUp`; the outbox keeps what waits in memory (`stuck`) and tries
  at each save, joining the file if it reads by then (a discard drops it with the rest). Wear OS is
  not direct-boot aware (no process before the first unlock), reads `watch-state` as a Data Layer
  item (no identical-context drop) and has no activation; it shares only the undecodable index
  (`DownloadIndex` sets an unreadable or corrupt one aside, `JsonFile.load`, the same vectors) and
  the failed move (`DownloadIndex` and `Outbox` write nothing until `JsonFile.setAside` has it out
  of the way).
- **Downloads default to the watch rendition.** Send to watch on iPhone offers original quality
  when the Apple Watch advertises `original_downloads` and the book is AAC in m4b, m4a or mp4
  throughout. A folder book's codec names its first part, so the phone checks multipart audio
  with AVFoundation, each part for at most 10 s (`OriginalAudio.TIMEOUT`, cancelled loading;
  `PART_CHECK_MS` past the bridge) and the whole lookup for at most 30 s (`BOOK_CHECK_MS`): past
  either, or once the listener taps Watch copy in the checking toast, the lookup stops, the
  original is not offered and the watch copy goes. The listener sees both sizes before choosing,
  on the app's AlertDialog (`src/watch/watch-quality-dialog.tsx`, mounted once in the root layout). The optional v1 book field
  `original_files_sha256` binds that choice to the checked paths and sizes in play order. The
  watch compares its fresh timeline, then downloads matching originals directly from the stream
  route with the same Bearer header as the rendition (never `?token=`), keeping each container's
  extension. A changed timeline uses the rendition. Wear OS
  uses the rendition. Existing copies use the local names in their saved records.
  The watch rendition is prepared and polled in the foreground
  (`Core/RenditionPlan.swift`), each ready file fetched by the background `URLSession`
  (`Net/BackgroundDownloads.swift`, the one session, reattached at launch) after a free-space
  check (the files' bytes plus 200 MB, for what is not yet landed or with the session). A
  broken transfer's resume data survives relaunch in the protected downloads directory.
  The watch keeps up to 32 entries of 256 KiB each. It checks the copy, file, expected size,
  URL and token before resuming. A transfer in flight is cancelled and asked for again when the app sees it
  would go on with another token, or at the account's first address (home, else the paired URL)
  after the pick left it (`RenditionPlan.keepsTransfer`). Only evidence takes back a system task, one
  from a previous launch too (fe#568, `DownloadAddressCheck`): its address answered the tokenless check
  as another server or as none (a page, a refusal, a redirect elsewhere), or the watch forgot the address
  (a Send again's old paired URL, an away or home address moved or removed: `AddressPick.forget`, with
  the https it proved; not one still among the account's addresses), so none keeps retrying there with
  the token. No answer (a timeout, HTTP 408, 429 or any 5xx),
  or an address the pick never asked (home in a background pick) ends the proof for new requests
  only. A cancelled ask or one read only after a suspension changes nothing. The book keeps its
  completed files. In the foreground, the next successful pick restarts withdrawn files from byte zero.
  A download's 401, or any other 4xx but a 408 or 429, asks the address who it is with no token
  before it signs out, fails the book or drops its files (`DownloadEvent.settled`):
  another box there, or no
  answer, is a broken transfer that waits on the connection. A suspended watch's
  live task at home can't be reached until then: its request, token and all, went out on the home
  network when it began, and a retry the system makes on a foreign network with the same private
  address would send it there. Accepted (fe#216, owner decision): cancelling home transfers on
  going to the background would lose downloads from a server only reachable at home. A rendition list that does not hold the book's
  files fails the book (the book changed; Try again reads the item afresh), as does an original's
  file the server no longer has (a 404 or 403 drops the copy's file list,
  `RenditionPlan.forgetsFiles`). Try again on a failed original requests the smaller watch copy.
  Send again takes the quality in the new message, defaulting to the watch copy. A change of
  quality drops the previous files and transfers and gives new tasks their own tag. So does a
  change to the server's file list (`DownloadManager.forgetFiles`). A book also fails on an answer the
  watch can't decode ("Your server sent something this watch can't read.", `RenditionPlan.trouble`
  `.unreadable`, fe#320: the server answered, so it is no wait on the connection asking again every
  minute), and a refused
  download waits the server's `Retry-After` before asking again. The server's place is kept when
  a download starts; a passing failure of `/chapters` retries, only a real refusal is "no
  chapters". The token lives in the keychain
  `AfterFirstUnlockThisDeviceOnly`; ATS allows only local networking (no arbitrary loads).
  Query strings are encoded by hand (`Core/QueryString.swift`): `URLComponents` leaves `;` and
  `+` raw, and Go drops a pair holding a raw `;`, so a book path with one would arrive as none.
- **The watch scheme** (`plugins/withWatchScheme.js`, a finalized mod): apple-targets makes no
  scheme, and the one Xcode makes up also builds the iPhone app, so every pod compiled for
  watchOS and failed. The plugin writes a shared `AudioSiloWatch` scheme with only the watch
  target, through `@bacons/xcode`'s `createSchemeForTarget` (a devDependency pinned to the version
  apple-targets uses, with `LastUpgradeVersion` 2600 as Xcode 26 writes it). Build: `npx expo prebuild -p ios --no-install`, then
  `xcodebuild -project ios/AudioSilo.xcodeproj -scheme AudioSiloWatch -destination 'generic/platform=watchOS Simulator' build`
  (the phone scheme takes `-destination` only, never `-sdk iphonesimulator`).
  `targets/watch/Assets.xcassets` is regenerated from the config's `icon` at prebuild (prettier
  ignores it).
- **The player** (`Playback/WatchAudioEngine.swift`): one `AVQueuePlayer` over the book's
  downloaded files from a file index, a seek deferred until the first item is ready and the player
  started only once it landed (so the audio begins at the place), positions whole-book (Timeline).
  The session is `.playback`/`.spokenAudio`/`.longFormAudio` (the route
  picker shows when needed); the built-in speaker plays only after a one-time yes (decision 11,
  `watch.speakerConfirmed` in UserDefaults). Speed, skips (15 / 30), chapter moves, Now Playing
  times, the resume rule and the sleep timer are Core (`PlayerRules.swift`, `SleepTimer.swift`):
  the engine carries them out. A book of one chapter has no chapter buttons or Chapters list
  (`Timeline.hasChapterChoices`), and a chapter's name goes above the book's only when it differs
  from it (`NowPlayingTimes.heading`); Wear OS does the same. Beside the bar both figures are audio time and add up to the
  chapter (`Skips.figures`, the phone's seek bar); away from 1x one more line says the wall-clock
  time left in the phone's phrase (`Skips.wallClockLine`, `formatTimeLeft`), and at 1x nothing does. A book keeps its own speed (`PlaybackSpeed.book`, the phone's
  `bookSpeed`: the row's when its place was taken, else this watch's own, else the speed last
  chosen here), so a span never writes another book's speed onto its row. A pause the system makes
  (suspended, headphones gone) is a pause, its span ending when the audio last moved; the status
  is read when the observation is delivered, not as observed (a rebuild pauses and restarts in
  one go), and not at all while a rebuilt queue settles (`settling`, until its first item is ready
  and at its place). The player starts only as the queue lands, seek or no seek: asked to play an
  item not ready, `AVQueuePlayer` drops to rate 0 by itself for some ms, which read as a stop halted
  a chapter hop across files. The status is read again a second after landing (a pause the system
  made while settling shows nothing), and a queue playing that has not landed after 30 s stops the
  book with retry guidance. On a new play the control shows its starting spinner until the landed
  audio advances. That first advance opens the listening span. A start that stays silent times
  out with retry guidance. The deadline and delayed
  status recheck carry a playback generation (`Core/PlaybackAttempt.swift`): a pause, resume or
  rebuilt queue invalidates them, and each resumed play gets its own full settling interval.
  Audio-session and start refusals also ask for another Play; only confirmed file-format or parse
  failures suggest removing the download and fetching it again. A start refused before the audio
  moved says so only after `StartRefusal.INTERRUPTION_SLACK` (2 s, `Core/StartRefusal.swift`):
  an interruption's `began` (Siri, a call) or headphones gone within it make it the system's pause,
  and nothing shows. The engine's timer is that wait, matched to its refusal by the stamp, so a
  clock set back meanwhile cannot drop the message, and the stamps (`refusedAt`, the system's pause)
  are a monotonic clock's (`StartRefusal.Stamp`, fe#320), so a clock step within the slack can't
  read Siri's pause as a failed start. Headphones gone (`oldDeviceUnavailable`, one
  route-change observer, or an interruption whose reason is `routeDisconnected`) pause a play,
  also one whose queue still settles (it would start on
  whatever route is left when it lands), and nothing resumes it, in either order of the route
  change and the system's pause (`systemPausedAt` is cleared), also while an interruption holds
  the book paused (`InterruptionResume.held`, fe#320). Nested interruptions keep the first one's
  intent: the book plays again once, after the last end, only if every end said `shouldResume`, and
  a hold or a manual Play clears it. In either order of `began` and the
  system's pause, automatic resume needs `shouldResume`, the same external output and no active
  call reported by CallKit. On the speaker the listener taps Play again. The engine checks the
  route again after activation, on a route change while that resume starts (one that no longer
  matches stops it and lets the session go) and when the queue starts. A media services reset
  stops a play where its audio last moved, asks for another Play and makes a new player; that
  Play builds a new queue from the place, in the file the dead queue was playing when files share
  its start. Pausing
  while a play still asks for the session ends that play; headphones gone or an interruption
  beginning then do not: its activation reads the route that is left. When a file fails, Play
  retries that file at its own last known seconds, even if `AVQueuePlayer` has advanced to the
  next item. An interruption closes the span and stamps the place when audio last advanced.
  A place is kept only as
  the book plays or moves, stamped when that happened (`stoppedAt` for a late-noticed stop): a
  later stamp would read as newer than
  another device's real place. A book starts again (an `unfinish`, then a
  `restart` span) only after it played to its end: a queue a failed file emptied plays on from
  the place, since the server applies a `restart` as a move to 0. Moved back after its end, the
  next play sends the `unfinish` too (a listen never unfinishes). A kept place loads as the end
  where it resumes (`Timeline.atEnd`): one in a file of the book only with every length from
  that file on known, so a place in a file of unknown length, whose whole-book seconds run past
  the next file's start and the book's total, resumes in that file (fe#660, both watches; the
  shared `resume` cases in `timeline-ties.json`); one with no file (a server row, which the
  server keeps past the total for such a place, or the total the watch keeps for a book played
  to its end) goes by whole-book seconds, except where it resumes: in a sized file with one of
  unknown length after it (the book goes on past that total), past the total where `locate` puts
  it in an unsized one, or inside an unsized last file short of a total a chapter end raised.
- **Spans and sending** follow the phone's rules exactly (CROSS-REPO section 25): open on play,
  close on pause / move / stop / end (then one `finish`) / sleep, cut every 15 s (the watch
  keeps that pace throughout: the phone's 60 s one is the phone's) while the last
  sync answered (else after an hour), on a rate change and on going to the background; kept every
  5 s; a kill's open span is recovered at launch. Both intervals go by the wall clock. Once it was set
  back the keep is due at once and every 5 s again (`Spans.due`, fe#460, as are `PICKED_UP_AFTER` and
  `Offers.OFFER_REPEAT`), but the 15 s cut, and Wear's stall check with it, waits until the clock
  catches up (`Spans.cutDue` says why): the span stays whole until then, or until something else
  closes it (a pause, a move), as offline. The place recovered from such a span is dated no earlier
  than the span's start (its event's time; on Wear `PlaceStore.recover`), so the watch's own row of
  the cut before it does not read as newer offline. A bare move and a move to nowhere go as on the
  phone (`Spans.isBareMove`, `Spans.movesNowhere`; the phone's `spanIsBareMove`, `movesNowhere`).
  Stay is the phone's too (row 9c-2): `SpanRecorder.standBy(..., stay:)` with `stay` = the
  cached `/server`'s `listening_stay` (`AppModel.takesStay`), a Stay sent at once, playing or
  paused, as a bare `stay` (or `jump`) span (playing, the next span begins there as a `jump`),
  a bare `stay` carried (a close, a kill's recovery) as a `jump` (`Spans.carried`), a Stay made
  while playing with no place to send waiting for the span cut then or, with none open, the one
  that opens only while that play goes on (`close` with none open leaves the next play a `jump`;
  `cut` with none open leaves it waiting), the place a held Stay's answer kept offered at once
  and a held listen's again after a new play or move (`AckRules.heldListens`,
  `OfferThrottle.offer`), the outbox's `asServerTakes` sending a queued `stay` as a
  `jump` while the flag is off, and a `stay` refused alone (a 400) sent once more as a `jump`
  with the server's flag asked again (`onStayRefused`, the phone's `sendOneByOne`). Both
  watches judge the answer by the flag used to build that
  request, including a single-event retry. On Apple Watch the background upload's tag records
  whether the body contained a Stay, so a later wake uses the same decision. A playing Stay,
  cut or move replaces the stored Swift span in a single write. Wear OS ports the offer and send
  rules (`SpanRecorder.kt`, `Outbox.kt`, `PlayerEngine.stay`).
  A span never counts audio the player passed over, and never runs backwards (fe#535, both
  watches, `Spans.passesOver` / `Spans.end`, shared cases in `span-ends.json`): a place further on
  than the wall clock since the span was last seen allows at its speed (plus `SKIP_SLACK`, 3 s;
  a wall clock set back says nothing) ends the span where it was last seen, and a cut or a keep
  opens the next where the player is (AVQueuePlayer skips a failed file before its failure is
  told, so a 15 s cut in that gap would count the failed file's rest as heard); a place behind a
  span's start (a failed file's last tick after a cut moved on, or a file of unknown length, which
  starts where the one before it did) ends it where it was last seen, never before its start, and
  a cut still opens the next where the player is. On Wear a keep that cut so reads as a cut
  (`playingTick`), and a close keeps the player's own place, not the span's end. Play gone on
  from a file of unknown length into a later one whose whole-book seconds are behind the span's
  end (`Timeline.playsOnBehind`, the phone's `playsOnBehind`; `PlayingBook.timeline` carries the
  play order) ends the span at the earlier file's last tick and opens the next as a `jump`
  (`SpanRecorder.playsOn`, every engine tick while playing; on the Apple Watch not past a file
  AVQueuePlayer skipped as failed, whose failure ends the span); a span opened after one closed
  there (a cut first, a Wear stall) is a `jump` too, until the next load (`prepareStart`). As a
  `continue` the server's `resume_behind` refused every span in that file until the listener
  moved (fe#463).
  The watches recover a bare move's reason after a kill: the next span, when it is that
  book's and a resume from this watch's
  own place, takes its reason (`recoveredMove`; not when `Resume.plan` took the server's row,
  `loadsFromRow`). On the Apple Watch the move is stored too until a span opens
  (`open-span-move.json`, `OpenSpanStore.saveMove`, fe#321), so a launch that ends before the book
  plays (a background wake) leaves it to the next; it leaves the store only once that span is
  stored, and leaving the account forgets it. Wear OS
  (`SpanRecorder.kt`) still keeps it in memory, for the launch's first span only. Play pulls the
  book's row first (5 s at most) and
  resumes by `Resume.plan`; with no answer the server's place kept for the book stands in (the
  last Continue listening refresh's, or the one read when its download started: the phone's
  `keepServerPlace`), so an in-progress book never opens at 0 offline. The server's finished row
  beats a newer place here under the phone's `serverFinishWins` (the finish is newer, or at a
  version not seen here, and none of this watch's events wait). An unfinished row from this watch
  is taken when its position differs by more than `REMAP_SLACK` (a server's remap can move it a
  hair, and the place here knows its file), its version is at least the acknowledged version, and
  it is newer than the local place. It is never newer than a place that follows the cut it holds by
  the watch's own order (fe#459, `followsCut`): the place is where the book's last heard event
  still waiting ended (by position: a clock set back dates neither), and that event was made on the
  row's version or later, or the row's own cut still waits (its answer was lost). An event from
  before the row proves nothing (a queue a full disk stopped writing holds old ones), nor does a
  place anywhere else (its later writes can have failed). Else newer is read from the row's `last_span` when the server sends one
  (fe#421): the cut's own `ended_at`, on the watch's clock, more than a millisecond after the local
  place (`Resume.SAME_MOMENT`), so a seek made just before a reload, or a skip back made offline
  before a background upload landed, is not undone by the cut before it, which the server dates on
  arrival. Both watches compare that millisecond in whole microseconds (a Swift `Date` carries
  about 0.1 µs of rounding). A row whose position is not its `last_span.to_pos` (`REMAP_SLACK`,
  0.01 s) was moved onto the server's file order and carries no file, so it never replaces a place
  kept here (with none kept, it is the place to start from, as any row is). A server without
  `last_span` keeps the old rule: the update time, corrected for server clock skew, is later than
  the local place. Taken, the row becomes the watch's place (`LocalPlace.taken`: dated by the
  span's end when it has one, and never after now, or a server ahead of a watch that has measured no
  skew yet would leave a place that beats what is heard next), so a play that saves none still
  leaves it. The shared vectors are `resume-own-row.json` and `own-row-date.json` in
  `watch-core/Tests/WatchCoreTests/Fixtures/`. The outbox keeps
  each book's last heard cut in `sent-places.json`, written atomically as it queues spans, before
  either uploader sends them (the ids, `after` and retirement: the Wear OS section, fe#460). Removing a download, finishing a book or taking a finished row drops
  its cut. While older listening still waits, a marker keeps it from restoring that cut. Signing
  out removes the file, once and not book by book; one that can't be removed is emptied in place
  (`JSONFile.write(nil)`), and one still naming another account counts as none and is written over
  (fe#459).
  On relaunch the outbox recovers the signed-in account's cuts and the last heard cut per book in
  queue order. A newer local place still wins, and one of the same moment does too
  (`LocalPlace.newer`, `SAME_MOMENT`: a cut's time is rounded to the millisecond, and a kill right
  after a speed change gave the old speed back, fe#459). Another device's place is
  offered (Jump / Stay) under `offerOf` and the throttles, only from a live answer, also for a
  loaded book when the app comes to the foreground with it not playing and when it plays again
  after a minute's pause; an offer
  swiped away is noted unacknowledged and not offered again (the phone's `ignoreOffer`). One sheet
  at a time on the root: an offer first, then the speaker question. The outbox is sent at launch, on the foreground, after each closed span and every
  60 s while events wait (the reconnect trigger). `lastFlushFailed` (what the 15 s cut reads) stays
  true from a failed attempt until the server next answers, also while a retry is in flight, or
  offline each attempt would restart the cuts. A flush call while one runs brings its transport
  to the next round, and `discardAll` ends a request's say (`discards`): its answer or failure
  is dropped. An `outbox.json` that can't be read is moved aside, never overwritten, and joins
  once it reads; a discard removes it. The listening needs only Sync v2 (`canSync`): a server
  without the watch rendition (`.tooOld`, ffmpeg gone) still takes it. Going to the background cuts the span and hands
  the outbox's first chunk, with `clock_offset`, to the background upload session
  (`Net/SyncUploader.swift`, decision 10), plus a best-effort `.appRefresh("sync")` flush; an
  upload's answer is applied on wake like a foreground one, only for the account it was sent for.
  The background upload goes to the away (or paired) address, never a home one (it is built on
  `AddressPicker.unattended`, nil when the paired URL is the home address; the home pick, and a
  home probe still in flight, are dropped on backgrounding), so a server with only a home address
  syncs in the foreground. It is built only once that address has answered as the account's server:
  the pick, else asked then (`AddressPick.provenBase`, under `BackgroundSession.keepingAlive` on going to
  the background); the system's own later send or retry cannot be probed. With nothing proven now (offline,
  as after a run without the phone) it is handed over where the server is remembered to answer
  (`uploadClient`, `AddressPicker.remembered`, shared cases in `unattended-upload.json`): the same
  address, only when it is https, not where home is, and answered as the account's server earlier in
  this sign-in. `ProvenAddresses` keeps that on disk (`proven-addresses.json`), written where a pick, an
  upload's ask or the exchange proves an address, and dropped at sign-out, any sign-in, a Send again,
  another away address, and by any answer there that is not this server's: a pick's (`hearing`; a page, a
  refusal or a foreign redirect). A timeout, HTTP 408, 429 or any 5xx ends the live proof while preserving
  the remembered upload address. The watch also drops it when a 401 recheck disproves it or a
  tokenless recheck after a rejected upload finds a different server (`recheck`). An
  upload already handed over to an address disproved, or to an away address or a Send again's old paired
  URL, is taken back (`ProvenAddresses.forgot`, `SyncUploader.cancel`; one whose task is not made yet, the
  session still listing its tasks, never is: `UploadTurn`), and one under the token of a
  sign-in since ended or replaced (signed out, or a Send again that exchanged: `ProvenAddresses.end`,
  `cancelAll`) wherever it was going; its events stay in the outbox until a sign-out discards them. It is the upload's only: no request of the app's own, no download and
  nothing on Wear takes an address from it. Otherwise nothing is handed over. A refresh is scheduled
  for what still waits (`handOverUnsent`), and before a background send too: the wake can end, or the
  app be suspended, during it. watchOS decides when that refresh comes, and gives one only to an app with a complication on the
  active watch face (Apple's "Using background tasks"). Ours has none, so the simulators refuse every one
  (watchOS 26.5 and 27.2; Carousel logs "BAR is no longer supported for apps in the dock", fe#670; no real watch
  checked), though scheduling it reports no error. What waits goes by the system's upload, when a later span closes, or
  when the app is next opened; a wake for a finished download or a book from the phone sends none of it. Never rely on
  the refresh alone. `BGTaskSchedulerPermittedIdentifiers` in `targets/watch/Info.plist` does not
  change this (its comment says what it is for). A launch in the background that
  reads back listening a crash left asks for one as well (`scheduleRecovered`). With no pick yet there is
  no client ("No token to an address not proven" below). `GET /addresses` is read at each foreground under the capability
  (`mergeAddresses`, the phone's `refreshAddresses`; shared cases in `address-merge.json`, read by
  the phone and both watches): the server's `away` is its configuration, so a server that reports
  none drops the kept one (a retired public address never gets the token again), while an answer
  with no `addresses` at all (an exchange on a server with none) keeps the pair's. A launch for a background wake is not in
  the foreground until the scene says so (`inForeground`, `DownloadManager.active`: no polling),
  and a wake for the phone's messages (`.backgroundTask(.watchConnectivity)`) stays up until they
  are delivered and handled, up to the wake's 20 s deadline; a URL-session or refresh wake waits
  for the inbox's turns up to the same 20 s from the wake's start (`finishWake(until:)`, fe#535),
  never without a deadline. The delegate registers each handoff
  before decoding. A background pair's server capability check can release a held book while
  later inbox messages take their turns. Held books are not released while a replace signs in to
  another account; a replace that fails releases them. With time left after delivery and the check, a ready watch asks
  its server to prepare queued books at the unattended address. A pending or ready file in the
  answer changes the queued row to preparing, a failed file reports failure. Metadata reads,
  rendition polling and new transfers use the normal foreground download run.
- **Signing out and replacing the account** (decision 9, `Core/AccountRules.swift`): the player
  stops first (its span closes into the outbox), then both are blocked while events wait, unless
  the listener taps Discard (a confirmation); Sync now is offered beside it. A blocked replace
  stays on Home (or the too-old screen) with the live count and becomes a plain Switch once nothing
  waits; nothing plays while the switch signs in, and an expired or failed switch says why there.
  A replace ends the old token on its server, as Sign out does. On the Apple Watch that is best
  effort, and nothing waits for it or keeps the app awake for it (a suspension can lose it):
  `APIClient.logout` asks the pick while its proof stands, patiently, then the other addresses, home
  included, each with no token, and sends one logout to the first that answers with the account's
  exact, nonempty `server_id` (`AddressPicker.logoutBase`). A session an exchange made that is not
  kept (signed out meanwhile, a Keychain write that failed, one for another server or user than the
  pair's) ends the same way, at the exchange's address alone and only when that address answered
  itself. For another server's or user's, the id asked for is the issuer's, and one outside the
  base64url alphabet is asked for nowhere (`APIClient.endStray`). A `pair` for the account signed in
  (Send again) first asks `GET /me` with the token kept: it stays only when the server answers
  with the pair's own user (`AccountRules.keepsToken`), so a Send again no longer leaves another
  session on the server each time (D6, fe#219). A 401, any other refusal or no answer at all
  exchanges the pair's token as a first sign-in does (with no answer the watch may only be at an
  address it can't reach, and the exchange tries the pair's `base_url`, away and home; the token
  kept is then ended there: on Wear recorded first, `replacedSession`; on the Apple Watch best
  effort, by the same ask and one logout, `AccountRules.endsKeptToken`, fe#322,
  once the transfers and runs still carrying it are cancelled and asked for again
  (`DownloadManager.tokenReplaced`): refused 401 after it ended, one would fail its book as signed
  out; a refusal or break of a request sent with another token changes no book, but ends that
  request's own hand-off so the file is handed over again, `DownloadEvent.applies`). Kept, the
  pair's label, user name and addresses are taken (`keepSignIn`) and its token runs out unused;
  the server gate is asked again unless it stands, so a server that was too old can take the book
  behind the pair.
  Wear OS does the same. A sign-in with no token kept but another account's files
  left behind forgets them first, so they are never sent under the new token. The phone's messages
  are handled one at a time, in order, so a `book` after its `pair` waits for that sign-in. A book
  that can't be taken yet (signing in, a failed sign-in, a too-old server, another account) is held
  on disk the moment it arrives, ahead of any sign-in still running (`Core/HeldBooks.swift`,
  `held-books.json`: 20 books, 7 days; the file also holds the `remove`s not handled yet, and a
  pre-2.7.0 file, the books alone as an array, still reads) and queued through the Download button's path once its account
  is ready and its server has said it serves the watch; its row goes only once a record not failed is
  safely in the download index. Both watches count only books still waiting for an account
  toward the cap. Age and overflow keep a failed row for 7 more days. Keep this account
  removes the refused account's rows immediately. `watch-state` has no
  account per book, so a row goes there (`queued`, then `failed`) only under its own account, and the
  watch's own screens show all of them. Leaving an account (sign-out, a replace that succeeded)
  deletes its rows, given up on or not, so no titles of it stay on the watch's screens; a blocked or
  failed sign-in changes nothing.
- **Whose a 401 is** (fe#499, both watches, `Core/UnauthorizedOrigin.swift` / `UnauthorizedOrigin.kt`,
  the phone's `unauthorizedOrigin` for a request without proxy headers; shared cases in
  `watch-core/Tests/WatchCoreTests/Fixtures/unauthorized-origin.json`, which `client.test.ts` reads
  too): a 401 marked `X-AudioSilo-Unauthorized` is the server's; on a server whose last `/server`
  said `unauthorized_mark` an unmarked one is a sign-in proxy's, whatever its body; else the body
  decides (the server's JSON `error`, or the proxy's). The client carries the flag
  (`APIClient`/`ApiClient` `marksUnauthorized`, from the kept `/server`, which `checkServer` keeps
  only when its `server_id` is the account's: another server now at the paired URL counts as not
  this one and its answer is dropped, as is one that names none (the phone's
  `acceptsServerAnswer`; every server the watch supports sends it), fe#552,
  `AddressPicker.isThisServer`, shared cases in `server-check.json`; a launch drops a kept answer
  the same rule turns down, one an earlier build kept from another server; the Apple Watch's
  background download reads `ServerCache`, and a refused download whose body can't be read (before
  the first unlock) counts as the server's unless it marks its 401s; a sign-in only for the server
  already read) and sets `APIError.fromProxy`. A proxy's 401 never signs out: a book fails with the
  proxy's wording (`RenditionPlan.Refusal.proxy`, `UnauthorizedOrigin.REFUSED`, Try again; not the
  signed-out message a new token resumes), Continue listening says the same, and at sign-in it left
  the pairing token unused (`AddressPicker.tokenUnused`), so the exchange tries the other addresses
  and, when none of them signs in, the setup screen (Home's notice on a replace) says the proxy
  turned the watch away (`SIGN_IN_REFUSED`, the watch can't send proxy headers).
- **No token to an address not proven** (fe#519, fe#560, both watches, `AddressPicker.candidates` /
  `pick` / `tokenBase` / `rechecks`, shared cases in `address-pick.json`): the session's token goes
  only to an address that, asked `GET /server` with no token, answered as the account's server, the
  only address it has included. A pick asks home, then away (else the paired URL); with no home
  address the paired URL, then the away address standing in for it (a sign-in through away, the
  base having given a captive page or a 502/503/504, so stays there, at launch, at each return to
  the foreground, in a Wear worker's own pick and in an Apple Watch background wake). Nothing
  answering is as offline: `provenClient()` is nil, Refresh says it can't reach the server (or that the
  sign-in proxy turned the watch away, when it turns the tokenless ask away with its own 401:
  `serverClient`, `whyNoAnswer`), the
  outbox counts a failed attempt (`NoServer`), a book waits on the connection, a logout waits (Wear)
  or is not sent (Apple Watch), and the foreground asks again every 90 s, as it does with a home
  address or while away stands in. On both watches a fresh proof in the foreground, with no read under
  way and none waiting to be retried, clears Home's "Can't reach your server."
  over the rows it shows and reads Continue listening again; an empty list keeps
  the note until then, as a list never read is not said to hold nothing (`ContinueOrder.problemAfterProof`,
  `ContinueListening.reachedServer`). If that read fails, Home retries while the connection note is
  visible after 10, 20, 40 and then 60 seconds between attempts. Each read gets a client at the time
  it runs. With an expired proof it waits for the regular address recheck or renews the paired URL's
  proof when the timer would skip it. Leaving Home or the foreground ends the wait (on the Apple Watch
  a lowered wrist too, as the scene goes inactive; Wear's waits only while resumed).
  A pick's proof lasts 90 s from the ask, not the answer, which
  a suspended app can read much later (`AddressPick.PROOF`, Wear's `HOME_RECHECK` by `SINCE_BOOT`;
  `ProvenBookServer`, the exchange's own answer and each probe are aged the same way), or until a
  pick asks it in vain, going to the background (a home pick; nothing takes its place unasked) or
  sign-out: a suspended watch can wake on another network, where the paired URL of its home network
  is another box. A client outlives none of these, nor its session: before each request it asks
  whether that is still signed in and its address still proven (`AddressPick.holds`, Wear
  `AddressRouter.holds`), and fails as offline when not. It never asks the server again inside a request, whose `sent_at` is already written. An
  HTTP address that redirects to HTTPS on the same host can prove the HTTPS base, including its port
  and base path. Pairing, foreground requests, workers and logouts use the address that answered
  the tokenless check with the expected nonempty ID. A redirect through another host or back to
  HTTP gives no proof, and the check stops at that hop, asking nothing there (`AddressPicker.probeRedirect`,
  both watches, shared cases in `probe-redirect.json`). The 90 s recheck reads such an HTTPS pick as the
  configured address that proved it (`AddressPick.rechecks`, Wear `AddressRouter.rechecks`). A sign-in
  through the home fallback starts at the proven base and keeps the configured home as its source.
  No word from the tokenless pairing check (no answer, a timeout, 408, 429 or any 5xx,
  `AddressPicker.noWord` as `answerAt`, a page that is not the server's or a late answer: `ProbeNoWord`)
  leaves the token unused: the pair waits and retries, and the same-host, same-port HTTP home
  fallback is still tried. A refusal or another `server_id` at the base's check blocks that fallback
  but still goes on to away, and with no word from away the pair waits for it; at away, a proxy's
  refusal or another `server_id` before the POST goes on, the server's own refusal stops. A pairing
  POST whose answer was lost (a timeout or a 504, a dropped connection, an answer that could not be
  read: `AddressPicker.postMaybeUsed`, Wear's `ApiClient.answerLost`; never a failure that sent
  nothing) blocks home for that token from then on, the pair's retries included (`maybeUsedToken`, in
  memory), since the server may have used it.
  What a person or a wake waits on goes through `provenClient()`, which joins the pick
  in flight or makes one (`Core/AddressPick.swift`, Wear `AddressRouter.proven`), takes one that
  proved nothing for its answer, makes one more when leaving home dropped its own (a background one
  by then; fe#552), and returns at once when given up on. A local start waits no longer
  than the pull before play always did: with nothing proven, or a proof with less than 15 s left
  (each recheck's), and a home address, the address to fall back to is asked beside home and used as
  soon as it answers (not while the pick is home, only its proof too old: it would flip to away and
  back at each recheck). A phone wake asks within its budget (`PhoneBookWake.within`). In the
  background no home address is asked while another is known (a logout's one ask aside), and a
  home-only server's is asked for each request, never kept. A probe has 2.5 s while another address
  is left to try, and the last one 10 s (`patientProbe`: a slow link; also an Apple Watch logout's
  first ask, the pick), less than the 20 s a request there would have had; what waits
  on it in the foreground has its own limit (the pull before play, 5 s).
  **A 401 later** (the address changed hands after it proved itself): the client asks the base again
  with no token, and a 401 that is not the account's server's (`UnauthorizedOrigin.stands`, shared
  cases in `unauthorized-server.json`) is thrown as no answer and ends the pick there (`disproved`),
  an Apple Watch background download's included (`DownloadEvent.settled`): never signed out. On the
  Apple Watch only another box's answer forgets the address and takes back its transfers; no answer,
  or this server's own at its https, ends only its proof (`unreachable`, fe#568). Another
  server's fresh answer to `checkServer` or the download probe ends it the same way. Both watches
  discard a capability check read 90 seconds or more after the request started, including an answer
  from the configured address's HTTPS destination. An answer asked
  for before that proves nothing (a pick in flight). A new sender of the token takes its base from
  one of these, never from the account's addresses (an Apple Watch logout's is
  `AddressPicker.logoutBase`; the Apple Watch's background upload alone may take
  `AddressPicker.remembered`, above).
- **A redirect takes no body or token elsewhere** (fe#568, both watches, `AddressPicker.followsRedirect`,
  shared cases in `redirect-followed.json`): a POST (the exchange, a sync, a rendition, a logout) follows
  a redirect only to its own address, as `answersItself` reads it (the same scheme, host and port, or the
  same host's https from http on the default ports), and only as a POST: a 301, 302 or 303 makes it a GET
  without its body, whose answer is none to it. Otherwise it is no answer, as offline, and nothing is sent
  there: the outbox and the pairing token are kept, the exchange tries the other addresses, a logout
  waits (Wear), and nothing reads as signed out. So is any other 3xx, of any request: a redirect that
  names no place it can go to, a 304 (never an `APIError` of the server's). A GET goes on anywhere (a file's storage, a trailing
  slash), but its token does not leave the scheme, host and port asked: OkHttp drops it itself; the
  system on the Apple Watch drops it on every redirect, so `Core/Redirects.swift` puts it back on one that
  stays there. In the app's own requests a server's 401 to a request whose token a redirect dropped (http
  to the same host's https included) is no answer either, never a sign-out or a logout done. Each of them
  goes through `Redirects.data` (Apple) or `ApiClient.shared`'s interceptor (Wear, also the workers and a
  client bound to a network; it decides as the redirect comes, so nothing is connected to either); a new
  client must too. A background URLSession's redirects can't be
  refused: the system follows them all without asking its delegate, with no token, a 307 or 308 of the
  upload with its body. An answer that came by a redirect the rule refuses is not the batch's
  (`BackgroundSync.outcome`, `itself`): the events wait, and the address is asked again (`recheck`), a 401 of
  that answer not counting as the address's own.
- **The phone's side (Track W3b, `modules/audiosilo-watch`, `src/watch/`)**: a local module, iOS
  first (Android's half is the next bullet). `ios/WatchLink.swift` is the phone's only `WCSessionDelegate` (nothing else may set
  `WCSession.default.delegate`), activated by `AudiosiloWatchAppDelegateSubscriber`
  (`appDelegateSubscribers` in `expo-module.config.json`), never by editing the AppDelegate
  text, so `withCarPlay` stays untouched and a CarPlay-first or background launch activates it
  too. Every session property means something only once activated, so `getSnapshot` and the
  sends wait for it (`whenActivated`, 5 s at most, then "no watch"). The state is the session's
  `receivedApplicationContext`, else a copy for a cold start in `watchDirectoryURL`, the folder
  the system keeps for this very watch (never `UserDefaults`: a watch paired while the app was
  not running would read the last one's sign-in).
  The messages are built and parsed in `src/watch/watch-model.ts`, the other half of
  `Core/PhoneMessages.swift`: a field changed here changes there, with tests on both. Plain
  property lists only (`addresses: {}`, never a null: the native side rejects the rest).
  JS reaches the module only through `src/watch/link.native.ts` (iOS and Android); `link.ts` is
  the no-op for web. `watchLink.supported` is read once at load, so `useSendToWatch` and the
  account card cost a platform without a watch nothing.
  - **Android: the Wear OS phone side (W4b, `modules/audiosilo-watch/android/`).** The same JS
    surface over the Wear Data Layer, plus `openInstallOnWatch` (the card's Install on watch:
    `RemoteActivityHelper` opens Play on every connected watch). `WearLink.kt` is the phone's only
    Data Layer user (nothing else puts or deletes under `/audiosilo/v1/`); its rules are pure in
    `WearRules.kt` (JVM tests: `./gradlew :audiosilo-watch:testDebugUnitTest` after prebuild; `wear.yml` runs them).
    `isSupported` is Play services being there; with no Wear OS app on the phone the snapshot says
    no watch. A Data Layer that fails, or does not answer in 5 s, is not "no watch": `getSnapshot`
    rejects (`ERR_NO_ANSWER`, or the error) and no event is sent, so JS keeps its last answer
    (`refreshWatch`); read as no watch, a slow moment would hide the card and lose a sending
    book's row. The exceptions spell out their codes (R8 renames the classes). Each message is a DataItem of UTF-8 JSON (`pair` at `/audiosilo/v1/to/<node>/pair`,
    `book`/`remove` sharing `/audiosilo/v1/to/<node>/book/<sha256 of server_id.user_id|library_id|path>`),
    every one with `sent_at` (`watch-model.ts`; an identical put sends nothing; a blank `server_id`,
    `path` or `pairing_token`, a user or library id past 2^53 - 1 (JavaScript's exact range; the
    watch read 32 bits until fe#285, its ids are Longs now, `PhoneMessages.id`), an id or `v` that
    is not a JSON number (a string of digits too, on both watches since fe#412; the shared
    `numeric_ids` vector) and a pair with no readable `expires_at` are refused, as the watch
    refuses them). The watch never
    deletes them: it puts a receipt at `/audiosilo/v1/from/<node>/taken/<last segment>`
    (`{v:1,type:"taken",path,sent_at}`), and the phone deletes its own item only when the path and
    the `sent_at` text match what it holds (a newer send stays), from `WearLinkService` (Play
    services wakes the app for receipts) or the running app's listener, plus a
    sweep at start. The running app listens for state changes and reads the retained state on launch.
    Each put or delete waits up to 5 s and a send holds the lock for up to 30 s. If the task
    outlives the wait, later reads allow it up to 10 s in total from issue. After that the
    next read or write proceeds. JSON items allow
    up to 32 nested containers. From the first successful capability lookup that finds a node absent,
    the phone keeps its absence time until it returns. After 30 days absent a sweep drops the
    phone's items for that node and ignores its old state. The same inexact alarm used for pairs
    covers the earliest outstanding book deadline, including a confirmed absence. A receipt or a
    successful sweep recomputes it. For a returning node both ends skip
    book requests at least 7 days old, counting from the Send tap or the legacy send time.
    A Remove counts from its latest send for expiry and its first tap for protecting a newer copy.
    So `outstanding` is the phone's own book items still there, never `failed`
    (the 7-day hold ends one the watch never takes), and "delivered" means the watch app took it.
    Pairs are pruned past `expires_at` at every snapshot, send and start, and at an alarm set for the
    first pair's `expires_at` (`PairPruneReceiver`, inexact and allowed while idle). A boot or the
    app's update drops the alarm: `PairPruneBootReceiver` (BOOT_COMPLETED, MY_PACKAGE_REPLACED;
    `RECEIVE_BOOT_COMPLETED`) runs the sweep again, enabled only while a prune is due (`armPrune`
    and `armRetry` turn it on, a sweep that leaves nothing to prune turns it off, there under the
    link's `lock` where a send arms too, and so do the retries spent, fe#410; `PruneAlarm` sets
    the alarm and the receiver under one
    lock, so the receiver is never off with an alarm set), so a phone with
    no pending deadline is not woken at boot. A sweep that does not get through (the Data Layer failed or
    gave no answer in the receiver's 9 s, or the Wearable API did not answer: Play services not
    ready after a boot or an update, as a prune is due only after a pair was sent or cancelled)
    sets a retry
    alarm, 1, 2, 4 ... 32 minutes
    (`WearRules.pruneRetryDelayMs`, `PRUNE_RETRIES` 6, fe#285). An idle phone holds one past its
    life only after a force stop (no alarm survives it) or the retries spent, until the app next
    starts; a new pair drops any held for another watch. One watch at a time: of the nodes with the app (capability
    `audiosilo_wear_app`, or a `watch-state`), the one whose `watch-state` this phone saw last
    (kept in prefs), else one nearby; `watch_id` is its node id. The phone advertises
    `audiosilo_phone_app` (`res/values/wear.xml`), kept through release resource shrinking by
    `res/raw/audiosilo_watch_keep.xml`: only Play services reads the array, by name, and a
    `tools:keep` on a values file's root is dropped when a library's values are merged, so the keep
    is a raw file of its own. The wording on Android (`watchWording`,
    `watchLink.kind`) says "your watch" or "Wear OS watch", never "Apple Watch", and never asks for the
    watch app to be opened: its listener takes what is sent.
  - **Pair delivery and receipts.** A receipt-aware Apple Watch reads the phone's latest `pair`
    application context at activation, delivery and foreground. The phone clears the context on a
    matching `received_pair_id`, cancellation or expiry. Until it knows the watch reads contexts,
    it also sends the ordinary pair by `sendMessage` or ordered `transferUserInfo` (including the
    10 s reply fallback). The ordinary copy's `pair_in_context` flag tells a new watch to handle
    the context. If the context could not be sent, either watch takes the ordinary pair.
    The iPhone also clears the previous pair. If the session refuses the clear, the running phone
    app retries within 30 seconds or at that pair's expiry, whichever comes first. Each retry
    checks which attempt the session still holds. After relaunch, activation restores its expiry.
    A book arriving ahead of sign-in waits in held books. On either platform, a pair that gets
    no network answer stays pending until the next attempt or expiry. Both watches try again after
    30 s while running. Wear reads the current DataItem again. A successful exchange, confirmed
    existing sign-in, refusal or expiry settles the attempt. Keep this account settles it as refused.
    A watch sends only attempt identifiers and the confirmed password stamp back to the phone.
  - **A token can run out in transit.** Each send mints a new one (`POST /auth/pair
    {"ttl_seconds":600}`), `expires_at` counts from before the request (the server truncates its own to whole
    seconds, so this can run under a second later; only the watch's exchange decides), and a new pair cancels an undelivered older one and moves the queued books
    behind itself. The card says `sent` until the pair's time is up, then `expired` with Send
    again; a book sent while a pair has over a minute left follows it rather than minting another.
    `pairUntil` holds only that last pair: one for another account replaces it, as it does on the
    native side, and the watch saying it signed in ends it (its token is used, so nothing may
    follow it later; matched by account, `pairAfterSignIn`, so a legacy-id connection's pair ends
    too). A password change forgets it (`forgetPair`: a server of 2.6.0 or later, server#281, ends
    the account's open pairing tokens with its other sessions; an older one keeps them, so the pair
    stays), also one still being minted or sent (`pairEpoch`:
    it is not noted when it lands), and so does removing its connection. A password change also
    stamps the account with a random `password_epoch`, kept across restarts (`passwordEpochFor`):
    a watch that echoes another stamp gets a pair ahead of the next book (`signedInCurrently`); an
    older watch, which echoes none, is trusted for the rest of the run once that pair went to it
    (`handedToOlderWatch`). Each pair carries a random `pair_id`, and the watch reports the last
    one it refused (expired, failed, Keep this account) as `rejected_pair_id`, which ends only that
    hold, even before the link answers. A removal or a password change cancels that account's
    undelivered pair on the native link (`cancelPair`, remembered for the token's 600 s across
    watch switches and launches; on Android every read of the phone's items carries it out,
    `WearLink.ownItems`, a retry alarm sweeps when the Data Layer gave no answer, and the account's
    next pair ends it),
    never another account's; one the watch already received can't be recalled.
    While
    another account's pair has time left, a book is refused with "Your watch is being set up for
    {user} on {server}" (`bookPairStep` `busy`, `WatchBusyError`, D5; one still being minted, in
    `inFlight` and not yet in `pairUntil`, counts too): the watch would sign in to that account first
    and only hold the book. Two sends at once for a connection share one pair (`setUpWatch`), and a
    set up for another account waits for a pair still being minted or sent (a book's own), so the one
    asked last is the one the watch keeps (fe#322).
  - **Who sees what** (`watch-model.ts`): the card for a paired watch and an account that can use
    one (not a kid's, 403 `kid_account`; not a demo's), with Install in place of its button until
    the app is on the watch; the book action `'watch'` needs the app installed and `watch` in the
    server's `renditions`, never on an episode; the Downloads section needs the app installed and
    an account that can use one. A client can't tell an API key session (no such
    connection is made by the app): the server's 403 reads as the pairing refusal. The card keeps
    set-up, signed in as and what waits; the books are in Downloads (a link), and the Send to watch
    toast links there too (`openDownloads`, `?watch=<connection id>`: not `?connection=`, which
    scopes content, and this page is every server's; `&at=` tells one link from the next, so each
    scrolls to the section; both are the tab's `rootParams`, or the focus clears them). The
    section takes both off the route as it arrives (`useWatchDownloadLink`, `replaceParams({})`)
    and holds the linked account until the tab's route blurs (another tab, or a page over the
    whole shell; a page pushed on the tab, Open account, comes back to it); the next visit shows
    the default account.
  - **The watch in Downloads (W3c, `src/watch/watch-rows.ts`, `watch-ledger.ts`,
    `components/downloads/watch-section.tsx`).** The watch only says what it holds now, and
    `transferUserInfo` answers nothing, so the phone keeps a ledger (`audiosilo.watchLedger`) by
    watch and then by `<server_id>.<user_id>`, keyed `(library_id, path)`. The watch is named by
    `watch_id`, a UUID in a file in `watchDirectoryURL`, which the system keeps for that watch and
    deletes with it (or with the app), so a row can't show for another watch or survive the app
    leaving this one; with no id there is no ledger, only what the watch lists. `watch-state` wins
    over the ledger and is shown only for the account it names (it has no account per book). The
    snapshot's `outstanding` holds the undelivered `book`s and `remove`s, never a `pair` (it holds a
    token), which tells "not delivered yet" from "delivered, open AudioSilo on your watch" (a
    delivered `remove` still unanswered 10 minutes on, `REMOVE_RETRY_MS`, says it is unconfirmed and
    offers Remove again: `remove-unconfirmed`, a Remove asked again restarts the wait); one the
    system reports failed stays listed (`failed`) for the run, and the ledger row keeps it
    (`send_failed`, `remove_failed`, cleared by the next send or Remove), or after a restart it would
    read as delivered. A transfer the link cancelled itself (a `pair` replaced, a `book` or `remove`
    moved behind a new `pair`) is remembered (a weak hash table) and its error report is no failure.
    Sends and Removes read the ledger before they write a row (`hydrateLedger`): an early write
    replaces the whole watch's entry. Another watch's rows go once every one is over 90 days old.
    A row is written when Send is tapped (`handed_over: false`, so a kill mid-send can't read as
    delivered), put back if the send fails, and stops claiming progress after 7 days (`WATCH_HOLD_MS`,
    the watch's own hold limit) with Send again. Once seen in `watch-state`, a book that leaves it is
    gone, so the row goes (removed by hand on the watch, or the watch left that account). A listed
    book on its way says how far it has come when the watch tells it (`watchRows`' `detail` and
    `waiting`, fe#241): preparing "n of m files ready", downloading "Downloading to your watch ·
    45%" (the watch fetches from the server itself; the phone sends no bytes, so never "sending"),
    and what it waits for on a second line. Wear reports its Wi-Fi wait even while queued.
    A watch omitting the detail fields shows the plain phase.
  - **`asked_at` and `added_at` (fe#219, optional both ways, still `v: 1`).** A `book` carries the
    time Send was tapped (the row's `sent_at`) and a `remove` the time Remove was, a Remove asked
    again the first one's (`removeAskedAt`, the row's `remove_asked_at`). The Apple Watch keeps a
    book's as its record's `addedAt` (a book sent for a copy already there moves it on,
    `DownloadManager.noteAsked`; the Download button and Try again stamp the watch's clock), and a
    `remove` takes only a copy added no later than it was asked (`RemoveMessage.covers`, the held
    row too), so asking again never takes a copy that came back since. Wear OS orders by `asked_at`
    in place of `sent_at` where present (`removeApplies`; Try again counts as queued then,
    `DownloadIndex.enqueue`), and since 2.7.0 sends `added_at` too (the record's `queuedAt`, a
    Send for a copy already there moving it on once saved, `DownloadIndex.noteAsked`; a held row's
    `asked_at`, else `sent_at`, else its arrival). Over a listed copy with no `added_at` (a Wear OS
    watch before 2.7.0) the phone can't learn that a copy came back, so a Remove asked again there
    carries the time of that tap, never the first one's (which would not take a copy queued since,
    with the row left saying "removing"). `watch-state`
    books carry `added_at`: a Remove whose book was added after it is over, and a listed copy from
    before the row's last Send (by over a second: the round trip can lose a millisecond; never on a
    row the watch has listed since that Send, which took its copy as the one sent), or with a
    `remove` still on its way, shows where that Send stands, not "On your watch" (a book sent again
    while it was being removed).
  - **`remove` (phone to watch, `transferUserInfo`, no server or wire change).** The row says
    removing until `watch-state` drops it, surviving a restart, and never claims it finished while
    the message is outstanding. There is no reply: a `remove` delivered while the watch says it is
    signed out or on another account reads as refused (`remove_refused`, the row explains and can be
    dismissed), and this heals itself if that was only a sign-in still running. Delivered, the row
    offers Remove again through the same confirm (`rowActions`): a watch before 2.7.0 kept a `remove`
    not yet handled only in memory, so a kill lost it. The repeat is the same message, with the first
    one's `asked_at`, and restarts the row's hold limit; it does nothing to a book already gone, and
    leaves a copy that came back on the watch since. The watch keeps a `remove` on disk from its
    arrival until its turn (`held-books.json`), and those a kill left are finished at launch once an
    account is signed in (`takeLeftoverRemoves`). A book's sends and
    Removes go one at a time, in the order asked (`send.ts`, `inTurn`), or a Remove tapped while a
    send waits for its pair would overtake that `book`. `sendPair` moves what is still queued when it
    settles (never a snapshot from before its reply: that would send a delivered one twice, and put
    an older one behind a newer) behind itself, in their order. On the watch (`AppModel.receive`,
    `HeldBooks.noteRemove`/`finishRemove`) it is handled in its turn behind any sign-in, by
    `downloads.remove` (the hand path: `willRemove` stops a playing book so its span closes), only
    for the signed-in account. Refused, it changes nothing, so a held book of that account still
    comes if it signs in. Since a `book` is held the moment it arrives, a `remove`'s ticket keeps the
    two apart: it clears only the row it arrived after, and until the record has gone (stopping a
    playing book publishes with it still there) that record settles no row, so a book sent again
    right after a Remove stands.
  - **Home on the watch** lists what is held, queued, preparing or downloading (On the way) above On
    this watch and Continue listening, so a sent book is in plain sight; a book downloading says
    its files and percent ("Downloading 3 of 10 files · 45%", `DownloadManager.percents`). A book shows once: Continue
    listening leaves out what On the way lists, and says so when that leaves it empty
    (`ContinueOrder.status`, ported to Wear). A Continue row keeps the server's row whole
    (`ContinueRow.progress`, the place an offline first play opens at) beside its title, read again
    from `/item` once a day and on Refresh, the reads at once; a failed read keeps the title shown,
    and the item cache and a download's record take only a changed title and author
    (`TitleRefresh.of`, a blank title keeps the shown one; `ItemCache.refreshTitle`,
    `DownloadManager.refreshTitle`, so On this watch, the next play and the phone's list follow a
    retag), never its files, chapters or place. A `continue.json` of flat rows from before 2.7.0 still decodes.
    "Preparing on the server" says the wrist can go
    down because the server's encode runs under its own lifetime (`renditionsOfBook` queues every
    file under `baseCtx`, `FileCache.Queue`), while the watch polls and starts files only in the
    foreground, so the download itself waits for the app.
- **DEBUG launch variables (simulator only, compiled out of release).** The watch simulator has
  no phone and simctl cannot tap, so in DEBUG builds the launch environment stands in:
  `AUDIOSILO_DEBUG_PAIR` (a v1 `pair` message as JSON: sign in; for the account signed in, a Send
  again, which keeps the token while `GET /me` takes it), `AUDIOSILO_DEBUG_BOOK` (a v1
  `book` message: queue a download), `AUDIOSILO_DEBUG_REMOVE` (a v1 `remove` message: as if the
  phone sent it) and `AUDIOSILO_DEBUG_PLAY=1` (play the first book on the watch). A verifier against a scratch server (plain HTTP, reachable from the Mac):
  ```sh
  W=<watch simulator udid>      # xcrun simctl list devices available | grep -A6 watchOS
  APP=<derived data>/Build/Products/Debug-watchsimulator/AudioSiloWatch.app
  xcrun simctl boot $W; xcrun simctl install $W $APP
  PAIR=$(node scripts/watch-debug-pair.mjs http://127.0.0.1:8080 admin '<password>')  # single use
  SIMCTL_CHILD_AUDIOSILO_DEBUG_PAIR="$PAIR" xcrun simctl launch --terminate-running-process $W app.audiosilo.watchkitapp
  BOOK='{"v":1,"type":"book","server_id":"<id>","user_id":1,"library_id":1,"path":"<book rel path>","title":"<title>"}'
  SIMCTL_CHILD_AUDIOSILO_DEBUG_BOOK="$BOOK" xcrun simctl launch --terminate-running-process $W app.audiosilo.watchkitapp
  xcrun simctl spawn $W defaults write app.audiosilo.watchkitapp watch.speakerConfirmed -bool YES  # skip the speaker question
  SIMCTL_CHILD_AUDIOSILO_DEBUG_PLAY=1 xcrun simctl launch --terminate-running-process $W app.audiosilo.watchkitapp
  xcrun simctl io $W screenshot shot.png
  ```
  The server's `listening_events` table shows each span (`start`, `base_version`, `status`); the
  watch's files are under `xcrun simctl get_app_container $W app.audiosilo.watchkitapp data`,
  `Library/Application Support/AudioSilo/`. The simulator may send the app to the background
  after about a minute without input, and then stop its audio (a real watch plays on).

**Wear OS app (Track W4, `wear/` + `wear-core/`; W4a)**: a standalone Kotlin app (Compose
for Wear OS Material 3, minSdk 30), the Apple Watch's twin. Same package as the phone,
`app.audiosilo` (the Data Layer only connects apps with the same package and signing
certificate), versionCode from `:app`'s defaultConfig (EAS takes a fresh one per Wear build).
- **Build wiring**: `plugins/withWearApp.js` adds `include ':wear'` (projectDir `../wear`) and
  `includeBuild('../wear-core')` to the generated `android/settings.gradle`, one tagged block
  after `include ':app'` (prebuild twice is idempotent). Nothing in the root `build.gradle`:
  `wear/build.gradle` puts the Compose compiler plugin on its own buildscript at the root's
  `kotlinVersion`, and applies EAS's `eas-build-inject-android-credentials.gradle` and
  `eas-build-configure-version.gradle` when present. RN's root plugin makes `:app:preBuild`
  depend on `:wear:preBuild`, so a broken `:wear` breaks the phone build: `AUDIOSILO_NO_WEAR=1`
  skips the wiring (and a prebuild with it takes the block out of an `android/` already wired),
  and `wear.yml` builds both. EAS profiles: `production-wear` (AAB,
  `:wear:bundleRelease`, Play's Wear OS track), `production-wear-apk` (signed APK,
  `:wear:assembleRelease`, attached to the GitHub release as `AudioSilo-wear-X.Y.Z.apk`, the
  partner of the phone's `production-apk`: same EAS keystore, so the Data Layer pairs them) and
  `preview-wear` (APK for emulator installs). All three extend `production`, so with
  `appVersionSource: remote` each build, `preview-wear` included, takes the next remote
  versionCode (`autoIncrement`): harmless (codes only have to rise) but it spends one per
  emulator build. No Horologist (its
  alpha needs a newer Kotlin stdlib); Media3 is the phone's strict 1.9.0.
- **The Core boundary**: `wear-core/` is pure Kotlin/JVM (package `app.audiosilo.wear.core`, no
  `android.*`), so `npm run test:wear` runs it on any JDK 17. It ports `targets/watch/Core/*`
  file for file (Timeline, PlayerRules, SleepTimer, SpanRecorder, Outbox, AckAndOffer,
  ClockSkew, AddressPicker, AccountRules, ClientHeader `wearos`, RenditionPlan, PhoneMessages,
  HeldBooks, StatePublication, ContinueOrder with `TitleRefresh` (`needsMetadata` is on the row, in `Downloads.kt`), QueryString,
  JsonFile) with the Swift suites'
  vectors as JUnit tests: a rule changed on one watch changes on both, tests included. Swift's
  `rounded()` is `roundHalfAway` (Kotlin's `round` is half-even). Not ported (Apple-only, W4
  decision 9): `Outbox.backgroundBody`/`applyBackground`, `ClockSkew.clockOffset`,
  `BackgroundSync`, `AddressPicker.unattended`, `RenditionPlan.keepsTransfer`, `StartRefusal`
  (AVFoundation's interruption and route-change timing; Wear reads Media3's reasons, `SystemPause`)
  and the `WatchPause` beside it, `WatchQueuePlaces` in `PlaybackAttempt.swift` (`AVQueuePlayer`
  skips a failed file; Media3 stops on it and Play prepares it again), `PhoneInbox.swift` (the
  WatchConnectivity wake's delivery count, not Wear's `PhoneInbox` sweep of the same name) and
  `DownloadResumeStore` (URLSession resume data);
  Wear's `SyncSchedule` says when a send runs instead. On both watches Refresh asks for item
  titles again. Automatic refresh reuses a successful read for 24 hours. A retag updates
  the downloaded copy's title and author while preserving its chapters, files and saved place. `PlaybackAttempt` is ported with its tests,
  its `PlaybackFailure` read from Media3's error codes (mirrored as constants; `:wear`'s
  PlaybackTest checks them against Media3). Wear's own, also pure: `Downloads.kt` (the account,
  the item cache, the downloads index, Continue listening's rows), `BookDownload` (one book's
  run), `SystemPause` (a pause the system made, from Media3's reasons), `PhoneInbox` (PhoneLink's
  sweep and event plans), `FileSpanStore` and `Labels`. Wear-only additions to ported files, for
  the sync rate below (the Apple Watch writes `places.json` every 5 s, unsynced, so it needs none):
  `SpanRecorder.playingTick`, `recover(carry)`, `keep(heardAt)` and the cut's (`tick`, `cut`), `move`'s `acknowledge`,
  `OpenSpan.fromHeard`, the recorder's `keepPlace` and the stalled-span rule (`Spans.STALL`),
  `PlaceStore.set(save:)` and `PlaceStore.recover`, the `DurableWriter`, and the outbox removing
  its file when empty. Both watches use `Resume.plan`'s `clockSkewMs` for their own newer row
  from a server without `last_span`, another device's row and a finish's `finished_at` (the phone's `serverTimeOf`), and recover the last heard cuts with `PlaceStore.recoverCuts`: Wear's `Outbox.recoverListening`
  and the Apple Watch's `Outbox.restorePlaces` both read the queue and the account's
  `sent-places.json`. A download removal or an accepted finished server row forgets the book's
  cut. A queued finish covers older hearing even when the watch clock went back. The marker
  stays until the queue on disk no longer holds that hearing. A fresh heard cut replaces it.
  The original events still sync. Each record has an id (its event's, or the removal's own), and a
  span keeps the book's newest record as it opens (`OpenSpan.after`, from the outbox's `mark`,
  fe#460; a fixed name for an earlier version's record, which has no id): the launch after a kill
  takes a span that opened after the book's newest record over that record by order, whatever the
  wall clock did since (a book downloaded again or restarted after a finished row, before its first
  cut; a cut or pause that left the queue, then the clock set back); a span that moved nowhere yet
  (a jump or a restart before its first keep) is taken by its move's event the same way; any other
  span is still weighed by the clock. The newest record is the one in `sent-places.json`, which can
  land while the queue's and the span's files are stuck (a full disk): the span they leave is then
  older than the removal, finish or cut kept since. The queue's last cut or finish replaces it, by
  order too, only where it surely came later (`overtakenBy`, `overtaken`): the kept record's own
  event, or the last one a removal covered (`over`), waits in that queue before it. A book still
  marked removed at launch loses its `places.json` place too (a removal a full disk held back),
  before the span that follows the marker puts its own back; an earlier version's marker leaves
  `places.json` as that version did (a span that version opened names no record). A record retires once no heard listening of its book waits and
  `places.json` has caught up with it (a cut's place, a removed book's absence): on Wear in a prune on the normal writer (after every place asked
  before has landed), on the Apple Watch once `PlaceStore.saved` says the last write landed
  (`Outbox.placesSaved`). On Wear the first cut that replaces a removal waits for the sent-places
  writer before the place after it is asked for, and so does the launch's record of a span that
  follows one, before that span leaves its file. Also Wear-only are `SpanRecorder.forgetAccount` and
  `AccountRules.awaitSignOut` in place of the Apple Watch's `signOut` gate, and `HeldBooks`'
  `hasCopy`, `settle(saved)` and `stateBooks` (a Send beside a playable copy, held until the
  index that records its time is saved). `JsonFile(durable = true)`
  syncs the bytes before its rename and the folder after (a battery death never empties the file): only
  `outbox.json`, `open-span.json`, `open-span-move.json`, `places.json` and `sent-places.json`, whose loss
  loses listening, and `account.json`, which names whose listening a launch recovers (the token,
  `session.bin`, is synced too: its emptied form is the sign-out marker); the rest (caches, sync
  status, acks) is rebuilt from the server or the phone, so it skips the sync. The rate while playing (asked on the main looper, written off it): a plain 5 s tick syncs the open
  span only; the 15 s cut syncs the outbox, then the next span over the closed one (no keep, no
  removal first: the event is kept before the span file changes) and the place. In parallel,
  a separate durable writer keeps the latest cut or marker in `noBackupFilesDir/sent-places.json`,
  so a failed write in either directory leaves the other able to keep the place. A POST waits
  for each writer's first attempt and can still send when both directories are full; once both
  have landed, the next chunk waits only if something was recorded since (`Outbox.protect`,
  fe#459). `Outbox.onChange` is never told with the outbox's lock held (its listener takes one of
  its own). Off the main thread too are a play's wait for a finished row's marker
  (`forgetPlaceOffMain`, on the disk before the row is acknowledged) and a change to `account.json`
  (`AppModel.keep`), written only over its own sign-in (`TokenStore.keepAccount`). **The place rule**:
  `places.json` is synced on a pause, seek, stop, rate change, the end, a call's hold, a span
  closed by a cut, going to the background, removing the book and sign-out; on the plain 5 s
  tick it changes in memory only (`PlaceStore.set(save = false)`), because the open span synced
  on that tick carries it: at launch `SpanRecorder.recover(carry)` hands the span a kill left to
  `PlaceStore.recover` before it leaves its file, which takes its newest end: its own event's when
  the outbox already holds it (a kill between a close's append and the span file's change), else
  its last keep's `to` and `endedAt` (the span's start when the clock was set back below it since).
  Only a place heard: one the span moved to (a second or more,
  `Spans.EMPTY_SPAN`), or its start when
  a cut or a playing Stay opened it where the closed span ended, or a move made while playing at
  its target (`fromHeard`); a play's span that never moved carries the loaded place. **The write
  order** (fe#285) is the recorder's, not the engine's: a span closed with nothing to follow it (a
  pause, a hold, a stop, the end) keeps its place (`keepPlace`, `PlaceStore.set`) after its event
  is in the outbox and before it leaves its file, so a kill finds the span again or the place,
  never neither; a move while playing writes the event, then its span over the closed one, then
  the target as the place (a kill before that recovers it from the span); a paused move keeps the
  target before its event, so the watch never resumes behind a move the server is sent. Never by the
  clock: a book's place is saved only as its span opens, so the span a kill left is the newer, and
  a wall clock set back would hide it. The keep, and the span a cut opens (the tick's, a speed
  change's, the background's, whose place is stamped the same), end when the
  audio last moved (`heardAt` = the engine's `lastAdvance`), so buffering never stamps the place
  later than it was heard. A stalled span (the audio still for `Spans.STALL`, 5 s, at the 15 s
  tick) is never cut (fe#285): it closes where and when the audio last moved, and no span opens
  until it moves again (the engine's `onIsPlayingChanged`, or its 500 ms tick seeing the audio
  move while no span is open, for a player that stood still while it said it played), so a stall
  sends no span every 15 s with nothing heard, and none of what is heard after it is lost. A span
  closed with nothing to follow keeps its place stamped when the audio stopped (`stoppedAt`), not
  held to the span's start as its event is. The book's last span and its `finish` go into the outbox in one append
  (`SpanRecorder.finish`): the span's event alone would recover the book's end as the place with
  no `finish` behind it. A move a kill cut short (`recoveredMove`) is kept in `open-span-move.json` until a span
  opens (it takes it or drops it), `loadsFromRow` drops it, and so does sign-out
  (`SpanRecorder.forgetAccount`): a background launch that never plays keeps it. A
  next span that can't be written (a full disk) leaves the closed one in the file: recovered, its
  event goes again under its one id (`duplicate`), and its place is taken over the saved one (the
  write order above, which a place saved while the span's own writes failed would break). An
  outbox with nothing waiting removes `outbox.json` (a folder sync) rather than syncing `[]`; a
  missing file is an empty outbox at launch. **The serial writer** (fe#285): these four files are
  written on one background thread (`DurableWriter`, given to `Outbox`, `PlaceStore` and
  `FileSpanStore`), and with them, unsynced, the two whose order against them matters: `acks.json`
  (`AckStore`: a Jump is acknowledged in memory once the span its move ends is closed, on the
  version that span was heard on, and before the move's own, which goes on the row's version
  (`SpanRecorder.move`'s `acknowledge`), and written after the move, `AppModel.jump`; the
  acknowledgement on the disk without the move would resume at the old place on the other device's
  version) and `sync-state.json` (an event
  moved to the couldn't-sync list lands there one write before it leaves the outbox, so a kill
  between the two sends it again, never loses it); one write at a time in the order asked across the files (each queued under the
  lock that made its change, the value immutable), so the main looper never waits on an fsync and a
  kill leaves a state the in-order writes pass through: the write order above still holds. A write
  that fails (a full disk) stays first and is tried again before anything asked after it, with a
  doubling wait from 0.5 s capped at 30 s, until it lands (`retryDelayMs`,
  `MAX_RETRY_DELAY_MS`); a write asked meanwhile never tries it sooner. While it fails, a write
  asked behind it replaces the last one waiting only when that one writes the same file (the
  open span's 5 s keeps), and is queued after it otherwise: once the disk has room the files catch
  up in the order asked, as the outbox, the span and the place depend on each other's order (the
  latest of each file in another order loses a span's event, or lands a place the span left
  behind after the outbox sent the newer one). The queue so grows by a few writes every 15 s
  while the disk stays full. Nothing waits on a failing write: a `now` behind it
  is told `Stuck` at once (its op not run), and the launch's join of an outbox set aside makes one
  try (`writeNow`, `DurableWriter.attempt`): it deletes what it joined only once that try lands;
  one that fails stays queued and is tried again in the background, the asides kept for the next
  launch. Signing out drops queued account writes with `DurableWriter.forget`, then requests
  removal of both span files, the outbox and its set-aside files, the sync state, the sent-places
  fallback, the saved places and the acks. An answer that lands after the discard writes nothing
  (`Outbox.apply`'s generation).
  An emptied `session.bin` records an interrupted sign-out before cleanup begins; once it is empty
  the sign-out stands, whether or not its sync answered (fe#459). The writer
  retries failed removals, and a launch that finds the marker resumes cleanup, the book folders off
  the main thread and even while the index can't be removed (`removeDownloads`). A signed-out
  launch forgets listening only where a file of it is left (`listeningLeft`). A replacement
  account waits for cleanup before it can sign in. An event that lands as the sign-out's wait ends
  is sent and waited for too (`AccountRules.awaitSignOut`).
- **Downloads (decision 8)**: one WorkManager `BookWorker` per book (unique `book:<safe name>`,
  KEEP; `CONNECTED`; exponential backoff from 1 min) runs `BookDownload`: item + chapters (kept
  in `items/`), `POST .../renditions`, polls at `retry_after_seconds` (15 s at least) for up to
  30 min then hands over to the backoff, the free-space rule (bytes + 200 MB), then each file
  into `books/<folder>/` with Range + `If-Range` on a strong ETag (`.part` + `.etag` beside it),
  so every run is idempotent. It asks for unmetered Wi-Fi (`WifiRequest`) and binds OkHttp to
  it; after 30 s with none the row says "Waiting for Wi-Fi" and offers "Use the phone's
  connection (slow)" (Q3: `slow` on the record, the work replaced). Each run picks its own
  address over its own network (`AddressPicker.pick`, each only after the probe) and, since a
  run can outlast that network, makes it again once it is 90 s old, before the next request
  (`ProvenBookServer`; one that proves nothing ends the run). A
  resume the server answers 416 (a part already whole) starts that file again from 0. A success
  the watch can't decode (another build's format, a proxy's page) fails the book with "Your server
  sent something this watch can't read." (`RenditionPlan.UNREADABLE`, the Apple Watch's words): no
  wait on the connection, and Try again asks afresh. **Remove vs a run** (fe#285): a run makes the
  book's folder, opens each part file, renames it and keeps the item only inside
  `DownloadIndex.whileKept` (the index's lock, while the record is still there in that folder), and
  a removal takes the record, then deletes the files, under the same lock (`remove(ref) { files }`),
  so a run going on never makes the folder again after (an index a full disk refused is written
  again once the files made room). Nor does it ask the server more: the index is read again after
  the item and after the chapters, and before the prepare, and a removed book's run ends there
  (`Gone`, fe#413); a kill between the record and the files
  leaves a folder no record names, which the next launch drops (`dropOrphans`, off the main thread).
  Not at a launch whose index could not be read, and not while one set aside
  (`downloads-unread-*.json`, a corrupt one) is still there: it is never joined back, so the index
  written since reads cleanly without the books that one named, and their folders stay rather than
  go as orphans. Leaving the account removes them and it (`DownloadIndex.removeAll`); nothing else
  does. An index that can't be read is left in place, not set aside: until `DownloadIndex.reload`
  reads it (each change, `becameActive`, a `BookWorker` run, which retries until then) nothing is
  written over it, `watch-state` waits, and what was queued meanwhile joins it with the index's copy
  first (Swift's `DownloadIndexJoin`); an index first read after `removeAll` holds the books of the
  account that left, and is dropped. A by-hand removal then takes only the record queued meanwhile
  and its folder (`removeDownload`: the item and place under its ref may be the index's copy), a
  Remove from the phone waits unacknowledged for the next sweep, and sign-out retries an index it
  could not delete on the durable writer, ahead of the account and session removals, so a launch
  before it lands signs out again. A held Send beside a playable copy keeps the copy's actual
  stage and remains pending until its request time reaches disk. The running process retries an
  unsaved index even when the account cannot release held books.
- **Storage (decision 11)**: `TokenStore` seals the token with a non-exportable Keystore
  AES-GCM key (`audiosilo.session`), ciphertext and `device_id` in `noBackupFilesDir`;
  `allowBackup=false` and `data_extraction_rules.xml` exclude every domain. `device_name` is
  `Settings.Global.DEVICE_NAME`, else `Build.MODEL`. Cleartext is allowed by
  `network_security_config.xml` (the home address after the probe; decision 4).
  When the session or account file is unreadable, the watch waits to restore the account (an
  unreadable `server.json`, a cache of `GET /server`, counts as missing and is checked again).
  The wait (session, account, places, acks, sync state, `open-span.json`, `open-span-move.json` or
  `sent-places.json` unread, `Files.storageGate` and `listeningRead`, fe#540: one read as empty
  would be written over, losing a span or a Removed or Finished marker; `Outbox.recoverListening`
  recovers nothing while the sent places do not read) reads again every 5 s; after
  30 s it offers Start over (`StorageWait`, `AppModel.startOver`), which renames the files that
  still do not read to `<name>.unreadable-<epoch ms>` in their folder (never deleted or written
  over; one that reads by then goes back) and goes on
  as if they were missing; it is offered only while a file does not read. A fresh pair from the
  phone does the same at once and signs in.
  Continue listening retries its cached rows before refresh; `continue.json` is only a cache of
  `/me/progress`, so one that still does not read never holds Refresh back: the answer rebuilds it
  and is written over it, as `server.json` is (fe#540). The listening writer applies edits to
  acknowledgements, places and sync state in order once the original document reads.
- **Sign-in (decision 12)**: `AppModel.receive(PhoneMessage)` (PhoneLink's entry point, and the
  debug sign-in's) handles the phone's messages one at a time in order; a
  pair is exchanged at `base_url`, then away, then home http under `pairingFallback`; past
  `expires_at` it says "Send again from your phone". No typed sign-in. Setup offers "Get
  AudioSilo on your phone" (RemoteActivityHelper) when no node has `audiosilo_phone_app`.
- **Data Layer contract** (W4b sends): items under `/audiosilo/v1/to/<watchnode>/` (`pair`,
  `book/<key>`, key = hex SHA-256 of `<account>|<library_id>|<path>`), every one with `sent_at`;
  the watch never deletes them: it puts a receipt `/audiosilo/v1/from/<watchnode>/taken/<key>`
  `{v:1, type:"taken", path, sent_at}` (the item's `sent_at` echoed as text) and the phone
  deletes its own item on a match; the watch reads all its `/to/` items at each start, skips one
  its receipt names, ignores DELETED there, and drops a receipt once its item is gone. A
  `remove` older than the download it would remove is ignored (by `asked_at` where the phone sent
  one, else `sent_at`; a Send still held beside the copy counts too), and one that comes while the
  download index can't be read gets no receipt, so the next sweep takes it. `watch-state` at
  `/audiosilo/v1/watch-state`. No `state-please`. The app advertises `audiosilo_wear_app`
  (`res/values/wear.xml`), which only Play services reads, by name: `res/raw/audiosilo_wear_keep.xml`
  keeps it through release resource shrinking (a `tools:keep` on a values file's root is dropped at
  the merge), and `wear.yml` fails if the release APK loses it.
- **PhoneLink (`phone/`)**: the only code that reads `/to/<me>/` or puts the watch's items. Two
  ways in, one path: `PhoneLinkService` (the one WearableListenerService, filtered to
  `/audiosilo/v1/to/`, so GMS starts the app for an item even when it was swiped away) and the
  running process's DataClient listener; both freeze the events and call `PhoneLink.onEvents`,
  which handles one at a time under a lock (`PhoneInbox` decides; an item seen by both ways is
  handled once). For each item: `AppModel.receive` keeps its effect, then the receipt goes; an
  unknown message type gets no receipt. `PhoneLink.start` (from `AudioSiloApp`) and every
  return to the foreground read all of `/to/<me>/` and the receipts (a sweep drops settled
  receipts before it takes items: a newer send's receipt goes at the path of the one it
  replaces). Data Layer reads and writes on the watch wait up to 5 s. A timed-out receipt stays
  unacknowledged. A late successful state put triggers another check of `StatePublication.due`.
  The watch puts state under its own lock. `AppModel.publishState` works it out on the main thread only (posted
  from a worker or PhoneLink, never locked: `HeldBooks.finishRemove` publishes under its lock);
  a book's stage moving publishes on its own, and so does the index's `saved` flipping with no
  stage moving (a full disk, or space back; fe#285): `DownloadIndex.news`, bumped once both are
  set, collected once per process.
  `DownloadRecord.stateBook` adds `waiting: "wifi"` while an on-the-way book waits for Wi-Fi.
  Starting the slower transfer or finding Wi-Fi clears the wait and publishes the change.
- **Playback (decision 10, `playback/`)**: `PlayerEngine` (the twin of WatchAudioEngine.swift)
  owns one ExoPlayer, one MediaItem per downloaded file; speech attributes with focus handled,
  noisy handled, `setSuppressPlaybackOnUnsuitableOutput(true)` until the speaker is confirmed
  (prefs `player`/`speakerConfirmed`). Play with the speaker as the only output shows the
  one-time question (`Prompts.kt`): Yes rebuilds the player without suppression and hands it to
  the session (`onPlayerChanged`), No opens `OutputSwitcher` (the media output panel, else the
  Bluetooth picker; Media3 1.9.0 opens neither). Media3's reasons (`SystemPause`): a focus loss,
  noisy, an unsuitable output or suppressed-too-long is a pause whose span ends at
  `lastAdvance`; a transient focus loss closes the span there but keeps the wish to play, and
  the next span opens when the audio moves again. `PlaybackService` (MediaSessionService) holds
  the session over `ChapterPlayer`, a ForwardingPlayer sending every outside command through
  the engine (next / previous = chapters, skips 15 / 30 s, a scrubber = a move); the engine
  starts it before a play. `OngoingNotification` (Media3's default provider) adds the
  OngoingActivity while playing. Spans, ticks (0.5 s; keep 5 s; cut 15 s while reachable), the
  pull before play, the offer and its throttles, Stay, `PICKED_UP_AFTER` are the Apple Watch's.
  Media3 tells its listeners inside `play()`, so `startPlaying` opens the span only if the play
  still stands after it. A book is finished only when it played to its end (`STATE_ENDED` while
  playing); a paused move onto the end sends nothing until `play`, which ends it there. The
  place is saved by the tick only while the audio moves (a hold keeps `lastAdvance`'s time).
  On relaunch, Wear checks the recovered place against the watch's queued cuts and the last
  cut it sent while local writes were failing. A newer row from this watch can also restore its
  place in the pull before play, even if a replayed event has already acknowledged that version.
  When the listening writer fails, Wear keeps a per-account copy of the cuts needed for resume
  in `noBackupFilesDir` before posting. If neither directory can keep the place, the events are
  sent anyway: the server's copy is the one a kill cannot lose.
- **Sync (decision 9)**: `AppModel.schedule(trigger)` runs `SyncSchedule.plan`: in front it
  flushes (launch after `spans.recover()`, foreground, each closed span, the 60 s timer, a
  network coming up); in the background `SyncWorker.expedite` (unique `sync`,
  `APPEND_OR_REPLACE`, CONNECTED, `RUN_AS_NON_EXPEDITED` out of quota) and the 15 min
  `sync-periodic` backstop while events wait. An expedite goes after any run already going, once
  per run (`ExpediteGate`: a run still waiting to start sends everything when it does; KEEP dropped
  the ask of a span closed after a running run's last look, fe#285). Each ask has an id the run
  carries (input data), and only the waiting ask's run opens the gate as it starts: not the
  backstop's run (no id) nor a retry of a run already started (fe#411). So a run with no id (the
  backstop's, or an expedited one an older build enqueued) lets go of the waiting ask when
  WorkManager holds no `sync` run still to finish (`ExpediteGate.lost`): its enqueue was dropped,
  or a run before it failed with no word to the gate, and it would hold every expedite back. A run that throws fails
  every run appended after it, even one appended before WorkManager records the failure, so the
  chain is replaced, never appended to: the next ask enqueues with `REPLACE`, and while events wait
  `AppModel.syncRunFailed` asks at once (`SyncSchedule.replaceFailed`, `MAX_REPLACEMENTS` in a row,
  fe#414); the backstop's own failure leaves the gate alone. A worker run (`AppModel.syncInBackground`) picks its own address with the probe (home
  allowed), flushes up to `WORKER_ROUNDS` while spans close, and retries with backoff only on
  no answer (`SyncSchedule.outcome`). WorkManager opens its database on demand. A full volume
  or a storage error during enqueue or cancellation defers the request for another try in 30 s
  (`WorkRequests`, fe#459). It holds back only its own kind (all of a book's work, `sync`,
  `sync-periodic`), a cancellation goes ahead of the enqueues waiting and on a full volume too once
  WorkManager runs, and one sync request of each kind waits at most. One WorkManager refuses for
  another reason is not tried again; the model then takes neither the ask nor the backstop as
  scheduled and asks again (`AppModel.askSyncAgain`), as `REPLACE` still where the ask let go was to
  replace a failed chain (`ExpediteGate.unscheduled`).
  The configured task executor and initialization handler also catch storage failures during
  job cleanup and launch reconciliation. Sign out stops playback and tries to send the
  final span on the same tap. If listening still waits, the screen shows the count and offers
  sync or confirmed discard. If a retry sends it while the screen is open, the original tap
  completes sign-out. Pending listening also blocks an incoming replacement account. Before
  leaving, the watch seals the former session's logout request under `noBackupFilesDir/pending-revokes`.
  If the request cannot be saved, local sign-out proceeds, and it is saved once the account's files
  are gone if they made room. Not saved then either, the watch probes in the background: the address
  in use first, then the account's other addresses, each without a token (`PendingRevokes.endUnrecorded`).
  It sends one logout to the first address that answers with the issuing server's exact, nonempty
  `server_id`.
  Launch, connectivity changes and a wall clock set (`ClockChangeReceiver`, a manifest receiver for
  `TIME_SET`, not exported, which runs with the app closed too, fe#555) retry saved requests after a tokenless
  check of the issuing server's ID. The receiver is off in the manifest and on only while a request waits
  (`PendingRevokes`'s `waiting`: on before one is sealed, then what each pass, and each exchanged
  session once kept or ended, leaves, under one lock), so a watch with none is not woken for every
  clock set. A pass asked for while another waits to start is that pass (a cold start's launch,
  network and clock-set asks probe once more). While the app stays in front, what a pass leaves is
  tried again (fe#568, `PendingRevokes.retryInFront`, `FRONT_RETRY_MS`: 15 s, doubling, six tries from the
  last ask for a pass, none in the background or with no network): each asks one address, the next
  in turn, and its answer does for every request that has it, for 90 s.
  A successful logout or the server's confirmation that the token has expired removes the request,
  and so does 30 days without either (`PendingRevokes.MAX_AGE_MS`). One that names no server (an
  exchange's empty `server_id`) goes on the first pass. The age is monotonic within
  the boot that wrote the request (fe#540): it carries the boot's identity (the kernel's
  `/proc/sys/kernel/random/boot_id`, else `Settings.Global.BOOT_COUNT`: `PendingRevokes.bootId`)
  and `elapsedRealtime`, so a wall clock behind at the write and set right since never drops it early,
  and each pass in that boot moves the file's write time on to where the wall clock now puts the
  write (never back: a clock set back since would make a later boot drop it early); when the clock
  is set right after the writing boot's last pass, the clock receiver does this at once
  (`PendingRevokes.reanchor`: no network, so the broadcast is held only for it, not for the pass
  that follows). In a later boot (or with no boot identity) the age is the file's write time; one
  ahead of the clock (set back since, or a boot not given the time yet) counts again from now, stamped
  with this boot's identity where there is one, so the clock set right later in that boot never
  drops it untried. A request that does not open on a pass (a read that fails, a Keystore that
  refuses) is tried again on the next and still ages: in the writing boot by the copy of the boot
  stamp its file has in the clear before the sealed bytes (`clearStamp`, which never outweighs a
  sealed one of this boot), else by its write time; one ahead of the clock is stamped into this boot
  in the clear alone (`restamp`). While `session.bin` does not read nothing is sent (any request
  may be for it, and it may be live), but requests age: while it does not read or open, one past 30
  days, or whose logout has landed, is emptied in place, so its token goes and the departure it may
  mark stays (`contains` goes by the name). A kill inside a request's write leaves its sealed bytes
  under `JsonFile.temporary`'s name: the next pass drops them beside a request of that token, else
  takes them as an exchanged session's record (`takeCutShort`). An exchanged session is recorded before
  anything else is done with it (`PendingRevokes.takeExchanged`, fe#555: synchronous, before the token
  is kept or not and before the phone is told), as `<sha256>.exchanged`, the address that answered
  first: never a departure mark, and left alone by a pass while the sign-in has it in hand (in
  memory). Kept, the record goes with no logout; not kept
  (the account changed meanwhile, or the watch could not clear the previous account or keep the new
  token) it is renamed to a sign-out's `.bin`, then logged out once at that address
  (`PendingRevokes.endUnkept`), after the passes' tokenless `server_id` check (`endOnServer`): another box
  can hold it by then. The request goes when that lands, else the retries take it. After a kill in
  between, a pass decides by the session on disk: that token there means kept (the record goes, no
  logout), none or another means logged out, and a session that does not read or open says
  nothing yet. The session a sign-in writes over or empties with no sign-out of its own
  (`replacedSession`: a Send again whose `GET /me` got no word, or a session that did not open at
  launch and does now) is recorded and in hand with it, also as `.exchanged`: whichever of the two is
  the session on disk lives, and the other ends. The replaced one gets the same one try once
  the new one is kept (on the same server only), then the passes (there at the new account's addresses
  too, before its own); a book's run with it ends as offline and is
  retried with the new token, and no request of it reads its 401 as a sign-out (`ApiClient`'s
  `signedIn`). One issued as another server or user than the pair names is recorded and ended the same
  way, at the address that issued it alone (`endStray`).
  Start over's moves hold `TokenStore`'s lock, so a pass never finds a session that goes back as gone,
  and a token opened before the move goes with its file. A pair for the account on disk signs in over
  it only when no sign-out of it is under way (`signsInOverOwner`: no emptied session and no logout
  recorded for the token there, which then marks the sign-out as at launch), so the removals a
  sign-out left queued never land on the new sign-in.
- **Debug sign-in (debug builds only)**: `src/debug/.../debug/DebugSignIn.kt` reads intent
  extras on MainActivity (`debug_pair`, `debug_book`, `debug_remove`: v1 messages as JSON taken
  as if the phone sent them; `--es debug_play 1` plays the first book on the watch).
  `src/release` has an empty stand-in R8 removes: the release dex holds no `DebugSignIn` and no
  `debug_pair` (check with `unzip` + `grep -a`). Mint a pair with
  `node scripts/watch-debug-pair.mjs http://10.0.2.2:8080 <user> <password>` and pass it as
  `adb -s <wear> shell am start -n app.audiosilo/app.audiosilo.wear.MainActivity --es
  debug_pair "'<json>'"`. POST_NOTIFICATIONS is asked once, after the first sign-in.
- **Build and test**: `npm run test:wear` (wear-core); after `npx expo prebuild -p android`,
  from `android/`: `./gradlew :wear:assembleDebug :wear:testDebugUnitTest :app:assembleDebug`
  (`:wear`'s JVM tests: ApiClient on MockWebServer, the router, TokenStore, Continue
  listening, the Media3 constants, the screens' words). Install on a Wear emulator with `adb -s
  <wear> install wear/build/outputs/apk/debug/wear-debug.apk`. Force a background sync with
  `adb shell cmd jobscheduler run -f app.audiosilo <job id>` (`dumpsys jobscheduler | grep
  app.audiosilo` lists them).

**Chromecast (Phase 8, capability `cast`, `src/cast/`)**: react-native-google-cast 4.9.1 on
native (the Default Media Receiver; `plugins/withCast.js`, listed before `withCarPlay`, pins the
Cast framework and keeps the SDK's own notification on Android, whose foreground service keeps the
app saving while Media3 is unloaded), the Cast Web Sender on web (Chromium on https only, loaded
on first need). NOT device-verified (no Cast device yet).
- **A route, not a second player (decision 7).** `createPlaybackService()` returns
  `routed(engine)`: a `RoutedPlaybackService` forwards every call to the phone's engine or,
  while a session is connected, to the `CastPlaybackService` over that session's `CastRemote`,
  and forwards only that route's snapshots, so the store, `book-queue` and `progress-sync` drive
  a cast exactly as they drive the phone. Switching is a pause on one side and a paused load on
  the other: the router emits `paused` at the handed-over place (the store saves it); a cast
  started while playing plays on, and the phone never plays by itself when a cast ends. While
  the phone's engine holds another book than the store's (Android: the car's, not adopted) the
  place handed over is the store's (`onLoadedPlace`), paused, and that other book stops with
  the phone's engine; the receiver's reports name the book loaded there (`reportedBook`, by
  `CastPlaybackService.loadedBook`, never the queue an adoption remembered mid-handover). A
  session that begins while the store's own load is on its way into the phone's engine waits
  for it to land (`localLoad`), so that book goes over from its own place, never the place of
  the book the load replaced; a session ended or replaced meanwhile never becomes the route
  (it is detached), and `endCastForCar` ends one still waiting (`beginningCast`), so the car's
  play never moves to the TV once that load lands. The wait is bounded (`LOCAL_LOAD_WAIT_MS`):
  a load that never lands (or fails) goes over paused from where it was asked to start, the
  latest load's when a second tap replaced it. A play or pause the store asks while a handover
  is on its way (its start plays the book once its load landed, just as such a session hands
  it over) is the receiver's once the book lands there (`handoverAsk`), never the phone
  engine's the handover unloads. A session that ends hands back the book the receiver holds
  (`loadedQueue`, with its chapters; mid-handover the one handed over), at the receiver's
  place, named (`handingBack`) for its report and while the phone loads it: when that is not
  the store's book (an adoption landed mid-handover) the store holds it as another book's and
  is told of no load of its own. The final receiver read ends only the session it belongs
  to. A session that begins waits for the previous receiver's final read and hand-back (one an
  earlier end started included) and checks it still owns the route change before taking over;
  an `ending` whose `ended` never comes is dropped after `ENDING_STALE_MS`, or at the next
  `starting` once its read is done, so it never takes a later session's end for its own; an
  `ended` that still comes after that hands the dropped session back (`endingDropped`).
  `endCastForCar` hands back only the session it read (`endCast(cast)`).
  `startCastSync` (the root's services, `root-services-impl.tsx`) follows the driver's session events; `endCastForCar` and
  `stopCasting` end a session from the app. A user's Stop casting stops the receiver's app (from
  the app, the Cast dialog or the notification), so the TV never plays on while the book comes
  back paused; a network drop never does. iOS: `stopReceiverApplicationWhenEndingSession`
  (`withCast.js`; a Wi-Fi drop suspends the session and the SDK resumes it). Android: not that
  option, since the SDK ends (not suspends) the session when the Wi-Fi drops and MediaRouter
  loses the route, and would stop the TV then too (so `ReconnectionService` has nothing to
  resume either): `patches/react-native-google-cast+4.9.1.patch` gives both Cast buttons (the
  library's `CastButton` and the expanded controller's) a dialog whose Stop casting calls
  `endCurrentSession(true)` (`RNGCStopCastingDialogFactory`; it finds the button by
  mediarouter's internal `android.R.id.button1`: re-check it when the cast-framework pin
  moves), and the
  notification's stop is `ACTION_STOP_CASTING`; `withCast.test.ts` fails if the patch is lost.
  A stop from outside the app: Google Home's Stop casting ends the session (`Cast controller
  status code 2055`) and the book comes back paused at the TV's place; the system output
  switcher offers no stop for the cast (TV run 2026-12-23, Pixel 6a).
- **Android rejoin (fe#593, fe#352 A4, `cast-rejoin.ts`).** The SDK's resume of a session after
  the app's process was ended mid-cast can stall for good (TV run 2026-12-23: `SessionImpl:
  resuming session`, `getCurrentCastSession` returns it, it never connects, and
  react-native-google-cast 4.9.1 drops `onSessionResumeFailed`), and the SDK ends a session a
  Wi-Fi drop takes, while the TV plays on. At launch a session the SDK holds counts as running
  only once its receiver answers a status read or it reports `resumed` (`awaitResume`, said
  `connecting` meanwhile); with neither in `SDK_RESUME_WAIT_MS` (10 s) it is left with
  `endSession(false)` (which also drops the SDK's saved session), the record kept, and the
  launch's rejoin looks once its end came (or 3 s with none: `leaveForRejoin`; an end that comes
  only after that look began, `leftUnended`, keeps the record too). An end of the resuming
  session during the wait with an error that is no network end (Google Home's Stop casting,
  2055) is for good, and a play on the phone during the wait leaves the session (never a
  handover over the receiver's book). A resumed session with no book in the store whose
  receiver never answers the adoption's reads (4, as `readJoined`) is left the same way on
  Android (iOS keeps it: no rejoin there); one holding nothing of ours, or a book that could not
  be adopted, is left and its record dropped: never "Casting" with no book. So the app keeps its
  own record (`CAST_REJOIN_KEY`: the device id, the
  connection of the book then, when), written once a session took the route (after a
  resumed one's adoption), its person named again whenever the receiver's book is another
  person's (`named`; a record that names no person had no book of this phone's on the receiver
  and is never joined), and joins that device's running receiver again itself
  (`CastDriver.rejoin`: discovery, 3 s for the SDK's own resume, then `startSession(deviceId)`
  each second until the media router lists it, up to `REJOIN_WAIT_MS`, 15 s): at a launch with
  no session, when the Wi-Fi (or Ethernet) is back (`watchLanBack`; not
  `watchDeviceOnline`, which mobile data keeps true), and at a network end that comes once the
  Wi-Fi is already back (`isOnLan`: the SDK ends the session after its own reconnect failed),
  never on a mere return to the foreground. A look due while the app is in the background is
  put off until it is in the foreground again (the patched `startDiscovery` asks the media
  router only while the activity is resumed, so no device could be found), and not counted.
  Each look is counted on the record (`searches`); after `REJOIN_MAX_SEARCHES` (3) looks that
  found no device it is dropped. A session asked for stays the rejoin's until it reports
  (re-armed while its `starting` is under way), also when the rejoin was called off as it was
  asked (its start then finds no record and is left): never taken for a cast the listener
  asked for. A session started from the Cast dialog replaces the record (cleared at its
  `started`, written once it takes the route; none when its device id was not read). A record is
  rejoined while younger than a cast token (`REJOIN_MAX_AGE_MS`, 24 h), and one the network
  ended (`isNetworkEnd`: `NETWORK_ERROR`, `TIMEOUT`, ..., and the unnamed `Cast session status
  code 2155` a Pixel gives for a Wi-Fi drop; Google Home's Stop casting, `Cast controller status
  code 2055`, is an end for good) only within `DROP_REJOIN_MS` (30 min) of
  the drop. Dropped: an end with no error (Stop casting from the app, the dialog or the
  notification, the car's `endCastForCar`) or any other error, a failed start (which also calls
  off a rejoin still looking), a removed connection's (`onConnectionRemoved`), and a play on
  the phone's own engine since (two players of one book are worse than a missed rejoin). The
  rejoined session's `started` (or the SDK's own `resumed` of that device while the rejoin
  looks) is taken only when the receiver holds media this install sent, not idle, of the
  record's person (`holdsOurCast`), and nothing plays here: every item a session loads carries
  this install's random mark (`castSender`, `CAST_SENDER_KEY`, `customData.sender`), so a cast
  the same person started from another of their devices meanwhile is left to that device, said
  to nobody (an SDK resume adopts only marked media of this install too); checked again as it takes the route: it takes the
  route without a handover (`beginCast(cast, { adopt: true })`: the book the phone took back at
  a drop would reload the TV at that older place) and the store adopts the receiver's book
  (`adoptReceiverBook`). Until that book is adopted (`loadedBook`) the router forwards none of
  the receiver's reports (a status with no queue known reads as file 0 at the receiver's time,
  which the store would save as its book's place), and a session left unadopted hands the
  phone's book back at the phone's own place (`RoutedPlaybackService.adopting`); a receiver
  queue the route could not rebuild (`adoptQueue` failed) is not adopted, so the session is
  left, and a joined receiver that does not answer is asked up to 4 times first. A rejoin never
  takes the route over a book the store is loading into the phone's engine (the listener's
  start: `beginCast` gives way, the session is left), and one the phone sent to the receiver
  while the adoption ran keeps the session as a cast. Anything else
  is left with `endSession(false)` (never stopped: not ours to stop), its start failure said to
  nobody. iOS (whose SDK resumes) and the web keep no record.
- **The receiver never gets the session token**: `prepareCast` builds the queue with cast tokens
  (`POST /cast/token`, book-scoped, 24 h; `castTokens` caches one per book until an hour before it
  expires, drops expired ones and forgets a removed connection's), on the connection's address in
  use (`effectiveUrl`), and refuses with `CastBlockedError` (no `cast`, an address another device
  can't reach, a codec neither the receiver nor the server's transcoder handles). A downloaded book
  casts from its server. The cover goes to the receiver only when the server has one
  (`castCovers`: one HEAD of the cast-token cover URL per book and `cover_version`; a 404 sends
  no image, which the Default Media Receiver would ask again every second, fe#597; no answer
  sends it and asks again next time). The web's Remote Playback prompt is NOT used (it would hand over the
  element's URL, token included). The server keeps the 20 most recently used cast tokens per device
  and 100 per person and ends the rest, which a receiver may still be playing with (fe#158), so a
  queue load the receiver refuses is sent once more with a newly minted token (`freshToken`,
  `prepareCast(..., { freshToken })`, the cache's `fresh`), and a receiver that stops on an error
  mid-book is loaded again with one, playing on when it was (only as the error arrives: one already
  shown is the listener's to retry, since the receiver says it again on every status read, though
  the error of a queue sent since the one it was shown for is a new one, `erredQueue`; the
  snapshot stays `playing` while it reloads, as through the receiver's buffering and between items
  (`castState`: an idle with no reason after `playing`, never a play button; bounded, below), or the store's 3 s
  stall watchdog would call the mint and the load a dead stream; a reload the receiver neither
  answers within `LOAD_ANSWER_MS` nor lands goes `loading` then, `unlandedQueue`, and is that
  watchdog's to end with a Retry, as does one it answered and then neither landed (a status read
  or sent) nor sent any status event for `LOAD_ANSWER_MS` after (`heard` counts events only).
  An error shown (no mint due) is
  shown at the place the phone means, not the later file the receiver skipped on to, and leaves the
  book off the receiver (`stopped`: paused, and the next play or seek loads it again there). The
  Default Media Receiver skips a file it is refused and tries the next, so its error names the last
  file it tried: the reload goes to the place the phone means (`intended`: the place a load, seek or
  file jump asked for, or the next file's start once one ended, until the receiver plays or pauses
  there; `refusedPlace`; past a file it landed on while the phone watched, the next file's start only
  when it was seen at that file's end (`ranOut`, within 2 s), else that file where it was, refused
  mid-way; not
  once the receiver played or paused on another file and the error came
  `ASKED_MOVE_MS` or more after the move, as it sends no status while it simply plays; a move that
  old whose landing went unseen, its `playing` said while the load was in flight, is reloaded where
  the receiver last reported it), and an error while a load of ours is in flight makes that load a refused
  one (`ReceiverRefused`, a load that rejects after it included, and one never answered within
  `LOAD_ANSWER_MS`, 20 s, which is otherwise taken as answered, a landing the receiver said before
  it keeping its state, never a `ready` over its play, and the play that landing had sent is not
  sent a second time over a pause from the TV remote since; sent again with a new token, by the
  play intent as it is then, and played
  after if a play came while it was on its way; the files the receiver skips on to meanwhile, the
  mint included, are not the book's place, for at most `ASKED_MOVE_MS` after the error, so a load
  never answered hides nothing for good). So is one whose receiver plays or pauses a later file
  before it played the one asked for (`skippedPast`; its errors need not reach the phone, as on
  Android; not a buffering or loading one, which a new media session says while still naming the
  media it replaces, and the native SDK's status has no session id, though no place either within
  `ASKED_MOVE_MS` of the move): while the load is in flight (never by a status read), or within
  `ASKED_MOVE_MS` of the move once it answered (later, a file it played unseen may have run on). Not
  the file the receiver was on when the move was asked, at or past where it was then (`Intent.from`:
  the replaced media playing on; a move asked within `ASKED_MOVE_MS` of the last one, before it
  landed, keeps where that one left from, from the earlier place on that file when the last one was
  a seek the receiver may have taken unseen). A session's first book (a cast started or recast,
  `Intent.from` null) does not know where the receiver was: its media from before can be on any
  file, playing or paused, and its first status can reach the phone once the queue is on its way,
  so anything before the receiver says that media is gone (any idle but a file's `finished`, its
  `interrupted` stop included, or a status naming the asked file: `replacedGone`) is no refusal;
  once the load answered, that media's settled statuses on another file are no place and no word
  on the play state, and its late stop (`replacedStop`: an `interrupted` on any file within
  `ASKED_MOVE_MS` of the queue, landed or not, or before a queue never answered lands
  (`unlandedQueue`), or another file's stop before it landed) is no
  place, no pause and no reload; nor is the end of a file of it there (`replacedEnd`:
  followed, it would move the place meant to the next file, and the queue's own landing would be
  taken for the old media). A playing or paused status naming the asked URL can land a load
  in flight. A known item of the replaced queue is ignored even when the URL matches.
  An anonymous terminal error before the first new item gets a confirming status read once
  the load settles. The latest send the SDK rejects with no error from the receiver restores the
  mapping it replaced (`sending`: the adopted order, or the URLs and offsets last sent, a
  transcoded file's `&t=`), so the receiver's statuses read as before. The service owns that
  mapping, so a mint while a send is out keeps it until its queue is sent, and only a send newer
  than the one the receiver is known to play moves it (an earlier send taken late after the
  latest was rejected is the mapping then, a landing on the restored media meanwhile included;
  an earlier one never answered (`answered`) is no word, whether its wait ran out before or after
  that rejection, nor is one taken after a later one was, fe#537). The place meant goes back
  with the mapping (`sending.meant`, fe#546): an earlier send taken then is the place meant, and
  the latest rejected for good (its fresh-token resend asks its place again first,
  `restoredMeant`) leaves the place meant before it, so the receiver's statuses and errors on the
  file it plays are never read as it skipping past the rejected place, nor reloaded back there.
  A book's first queue has no place to go back to, nor one of the book before it (`load` and
  `adoptQueue` drop `restoredMeant` with `sending`). A refused
  reload whose status read gets no answer keeps the route and goes `loading` (the store's
  Retry), never left shown `playing`; so does the play after a refused first load whose read got
  no answer (the handover's, `play`: `playing` then `loading`), never a plain Play, unless a
  play or pause was asked since or the receiver landed the place. A play asked for while a queue of
  ours (or its mint) is on its way is not sent to the receiver, nor does it send a second queue
  (for at most `PLAY_HOLD_MS`, 25 s, from the last load, mint or send begun, so a load never
  answered holds no play for good; one that
  ran out of its `LOAD_ANSWER_MS` with no landing, `unlandedQueue`, may leave the media it replaces
  on the receiver, another book included, so no play, speed or seek is sent there, fe#558: a play
  is held for its landing, or past `PLAY_HOLD_MS` sends the queue again, a seek sends it again
  there, the speed goes as it lands; a play held so (one over a pause while the load is out too)
  is shown `loading`, for the next press to turn off and the store's watchdog to end; a pause is
  sent, as it only stops that media (not where
  the receiver last said it is paused, nor again while it last said it does not play, the load
  since sent again included, unless a play went there since (`playSent`); its `playing` crossing
  such a pause not sent gets one, `crossesPause`; and its rejection is no error), shows the book
  paused at once unless it shows playing (what the receiver says of that media need not be this
  book's, and nothing else ends the spinner) and the receiver last said it plays (`lastPlaying`;
  once the load's wait is over too, its `paused` hidden meanwhile by `holdingAsked`), and is owed
  to the queue, `pauseOwed`, should it land playing: what the receiver says on the file it replaces,
  `over`, its answer to that very pause first, settles nothing, but a play of the TV remote's there
  ends it. So does one pressed once the receiver was followed back to that file (`Intent.late`),
  whose late `interrupted` is no stop either (`queueMayLand`), and the file asked for, buffering
  first, is then that queue taken (`takesLate`), at the place it asked for, not the receiver running on
  (`followIntent`; unless the status names an item known before that queue went out,
  `namesEarlierItem`), told as a move of the listener's, or the store would drop its place as a
  report from before the follow (`staleSinceSeek`) and save none. Nor do that
  media's statuses make the book another sender's, `replaced` (any book loaded since one landed), nor, paused within the 25 s
  with a play held, do they land the queue (the very file asked for from another URL) or drop that
  play (where it was, the queue sent paused or a pause owed to it) (`underUnlanded`). A move made
  while such a load is out or unlanded is chained on its place however long ago it was asked,
  `queueOut`: still that queue's landing, and still the same media from before it. A handover's
  play held so is shown `playing` then `loading`, `showHeldPlay`):
  the queue goes out playing, or is played once it answers (a load refused with no mint due
  included), and a queue that lands paused while a play stands (a seek made before it landed
  included, sent or read) is played then, once (`settleLanding`; the load's answer after it
  sends no second play unless a play or pause was asked since or the receiver rejected that
  one, `landingPlay`, a rejection coming after that answer sending the play then; that landing is no word from the receiver on the play state, for at most
  `PLAY_HOLD_MS` after the move: a pause read long after a landing nobody saw, an iPhone
  suspended as the cast began, is the receiver's and is never played over): a play that
  reached the receiver while it still took the queue is lost, which left a resume after a mint
  paused at its place with the stall watchdog's "Playback stopped". Not a status or error of the queue that load replaces
  (`ofReplacedQueue`: one naming a URL with the token before the mint, no place either until the
  new queue lands; a reload after an error holds its place from the mint on), nor one read
  (`refresh`): read before the queue was sent it is dropped, an error read while it is on its way
  refuses nothing, and while the hold below is on it is no place (only the read for where the
  receiver went once a queue failed is). A queue sent puts the snapshot at the place it asks for at once, as a
  local engine's file load does, and until the receiver lands it (for at most `ASKED_MOVE_MS` after
  the move, `holdingAsked`) no status or tick moves the snapshot: they are the media the queue
  replaces (its `interrupted` stop at its file's 0, a later file), and the store would save that
  place, end the listening span the move began there, raise its resume floor past the asked place
  (every save below it refused), or read a later file as the engine running off the asked one and
  stop it there. Once the queue answered (Android answers before the receiver tried the file),
  until it lands, a status of the receiver on its way (`onItsWay`: buffering or loading on a later
  file, idle with no reason on any other) is no place either. After the one fresh-token retry, a book stays on the receiver while
  it loads or plays another file of the book. The phone follows that file's controls and place,
  including a stop followed by Play; its buffering there shows `playing` for a book meant to play
  (else `loading`), so the store's 3 s stall watchdog never pauses it on a slow network. An exhausted first load hands the place back paused, whether
  the SDK acknowledged or rejected the queue, and so does a Retry refused to the end (the store
  never starts the phone's engine for it) of a book the receiver never played. A load of the book
  loaded keeps the receiver's having played it (`bookPlayed`): its Retry refused to the end, or a
  later error, shows the error for another Retry, still casting. The hand-back ends the session even when the phone
  took another load meanwhile (`returnUnplayable`). A Play rejected on the old queue during handover
  lets its replacement load finish; with no status to be had (the read can meet the receiver's
  pushed "no media", which takes the play intent), it reloads with a fresh token, playing unless
  a play or pause was asked since. A receiver refused mid-play stops
  on the file the book is on (buffering, or idle with no reason before its end, by
  `EARLY_END_SLACK_S`, 10 s, as a file's real audio can end that much short of its probed length:
  `stall`), then goes
  on through the later files it is refused too (each can be retried a while) and says the error on
  the last: those files are no place nor play state, sent or read, while the receiver stays on them
  unsettled and for `ASKED_MOVE_MS` after the last it had not settled on (`stalledPlace`; unsettled
  ones count for `STALL_MS`, 60 s, after the first, so about 68 s in all), and the error is the
  stalled file's, reloaded (or shown) where it
  was, as a stop there (the TV remote's) pauses it there. A pause meanwhile, this phone's or the TV
  remote's (the receiver paused on the later file), loads the stalled file again there, paused,
  with a newly minted token (`pauseStalled`; this phone's pause is sent as well, so the later file
  stops at once rather than playing on through the mint, its `paused` there held like any status
  there), so the play of either side resumes there (a play while the token is minted, this
  phone's or the TV remote's once the receiver said its pause and before any error (`stalledReloadWord`), shows it
  `playing` and loads it playing, as `reloadFresh` does); with no token to be had it stops the
  receiver's media (once: its `paused` after the stop is no new pause), and the book waits paused where it stalled until the next
  play loads it again (an error when this phone's play came meanwhile). A queue meant paused
  (`pauseStalled`, `reloadHeld` or `reloadFresh` while paused, a load, or a file jump or transcoded
  seek while paused) that is refused while the receiver goes on to a later file pauses the
  receiver there, never playing on through the pause, unless a play or pause was asked since
  (`pauseIfPlaysOn`). So is a pause the receiver rejected (idle on an error, `pauseOwed`) at its
  next `playing` of the same queue, a later file it autoplayed, unless a play, pause or queue of
  this phone's came first (`resendPause`). A later file the receiver
  plays for real (`playsThere`: more than 2 s in, and no further than the time since it got there;
  the TV remote's next while it buffered) is followed once that window ends (`holdLapsed`, ticks
  or not); after a refused queue's retry, its first status there at the time of the file it left
  (`carried`) is taken at that file's start. Its word that it was
  refused the stalled file loads that file again where it was held, with a newly minted token,
  playing by the play intent (`reloadHeld`; the hold stands until that queue is sent, so a seek
  or a pause meanwhile acts on the held file, the TV remote's play or pause while the token is
  minted is the book's (`stalledReloadWord`), and the stop of a reload that fails is the held
  file's, never a move to the later one; with none to be had the later file is stopped and the
  book paused there, the error shown when it was meant to play): a later file it settles playing on when it never played the stalled one
  (`fromStart`: a file it ran on to and was refused from its start, so it is never skipped), a
  `playing` there at the time of the file it left (the receiver carries its `currentTime` over
  to the next item) after it was seen stuck on the stalled file, or after a run-on once it goes
  on again to a further file (`skip.carried`; a run-on's carried `playing` alone is no refusal:
  the TV remote's next mid-file says one too, then plays on), or a window that ends with the later file never seen playing for real
  (`holdLapsed`, timed, after one status read; stuck buffering with no error ever). One end-of-file rule (`endedThere`): a file the receiver leaves
  within `EARLY_END_SLACK_S` (10 s) of its end with no error ended there, so the next file reached
  after a stall that began there (`atEnd`) is followed at once, and so is a run-on from there. A
  file the receiver ran on to by itself (`Intent.ranOn`: the one before `finished`, or a status
  already names the next, an idle with no reason between the two included) is the file the book
  is on though it never played there, and its stall starts with the status that moved the book on
  to it: a token that ended as a file did is refused the next one from its start, and the files
  after it are held the same way, the reload going to that next file's start. When the receiver
  left the file before more than 10 s short of its end (`shortOf`: the time its idle status
  leaving it says, as the Android SDK names the item the receiver loads next with the time of
  the one it left, else where the phone saw it, watching), an error before the next file plays is
  that file's and loads it again where it was,
  and until then the phone keeps showing that file there, held as a stall skipped on from
  (`holdRunOn`: its ticks no place, one past 2 s into the next file reading its status, a play, a
  seek or a pause acting on it: a play while any hold is on loads the held file again there,
  `reloadHeld`, never playing the later one), the receiver playing on a later file for real followed at once; within 10 s
  of the end, a later error is the next file's, reloaded from its start. One mint per token: another only once the receiver
  played with the last one minted at the place the phone meant (not a later file it went on to; a
  play in flight counts), never more than two per `REMINT_EVERY_MS` (a minute) for each book (two
  books refused in turn keep their own), and one when the last never played, so a failure with
  another cause never mints on every try (each mint can end another receiver's token); a queue
  refused while a mint is on its way waits on that mint and is sent again after it. The play intent
  (`playIntent`, what a reload follows) takes the receiver's `playing` or `paused` only once a book
  of ours is loaded or adopted, and not its other state just after this phone's play or pause until
  it said the commanded one (`intentWord`, for at most `ASKED_MOVE_MS`; a command the snapshot
  already shows, a play while it plays, waits for nothing). Another book's status taken
  for the media a queue of ours replaces is read again at the first tick after (`foreignHeld`), so
  another sender's load at the same moment is still seen.
- **iOS discovery.** The Cast bridge publishes its device list when discovery starts, even
  when that list is empty. The pill reads discovery on mount and on SDK changes. Cast state
  shows the pill again as soon as a device is available. There is no poll: the patch ships
  in the binary this JS runs on (no `expo-updates`).
- **Android devices.** The SDK's state can stay `noDevicesAvailable` while the media router
  lists Cast devices, so the pill also draws while that list has any (`sdkButtonDraws`'s
  `devices`). It follows `onDevicesUpdated`. The Android bridge requests passive discovery
  with the app's Cast selector on resume and releases the request on pause. The pill asks
  again when its device-read window opens, so a locked launch can recover after unlock.
  While the state says `noDevicesAvailable`, the pill reads `getDevices` at once, then
  15 times 2 s apart, and again after each return to the foreground (`onForeground`).
  The newest word wins: a read answering
  after a later read or event is dropped.
- **Receiver progress and timeouts.** A progress tick requests a bounded receiver status.
  Native reads `streamPosition` after `requestStatus`, one request at a time: a read that times
  out (1.5 s) leaves the SDK call in flight, and later reads wait on it (a new request only after
  `STALE_READ_MS`, 10 s), so a hung getter never piles requests up. A failed read keeps the Cast route while a
  confirmed empty receiver can hand the book back. Web reads `currentTime` after `getStatus`.
  Before Play services merges an Android media status, the bridge clears a missing idle reason
  on an explicit IDLE. Across senders a missing state with a positive loading item id is loading.
  Saved places and listening spans use these reported positions. When the receiver changes files,
  the span on the file it left ends at its last reported place.
  A receiver that reports PLAYING with frozen time, keeps buffering, or stays idle between
  items gets a final status read after 60 seconds without progress. The phone shows loading
  at the receiver's place and the store offers Retry after its three-second grace period.
  Repeated frozen reports and reason-less idle leave that grace period running. The stall is
  the receiver's word, never missing reads: a final read that gets no answer shows loading only
  when its last status said it buffers, loads or idles there; after a `playing`, the window
  waits for a status at the frozen time (`lastWord`). A final read the receiver answers with no
  media (it dropped its media without a status, fe#537) shows loading too, and the next play
  loads the book again there (not while a pushed no-media's stop is held, `holdStop`), unless a
  settled status of the book (not a frozen `playing` at the window's time) says the receiver
  holds it after all (`emptyReadQueue`). A frozen PLAYING pushed after suspension
  gets a fresh read before the phone shows loading, so a sender whose reads all fail never
  pauses a healthy cast. A hold, load
  or reload of ours owns the state instead (`stuckOwned`), one that read began included (its
  error reloads, shown playing while it mints), and ends the window.
  A hold has a monotonic elapsed time limit, `HOLD_LIMIT_MS` (93 s after the receiver first went on: the window at
  its longest plus `PLAY_HOLD_MS` for the held file's reload): past it a status of the receiver
  settled (playing or paused) on a later file drops the hold and is the place (`holdExpiredBy`),
  so an iPhone suspended through the window never has real listening undone by it, while its
  error, stop or buffer there is no word that it played on and the hold still decides (the held
  file reloads, never the last file it erred on); a read with nothing to say past the limit loads
  nothing. A status sent while the hold's timer is more than 2 s overdue (the JS was frozen; the
  SDK can replay what it had) is read again before the hold acts on it (`holdOverdue`). A queue of
  ours or a hold ends the stuck wait (the receiver's statuses after begin another). The session's
  last read (`refresh({ final: true })`: the `ending` event, `endCastForCar`; `detach` too) never
  mints nor loads (`ending`), nor does a reload whose mint was already on its way: what would
  reload (an error, a hold's refusal or pause, an early end) leaves the book paused at that place
  for the phone to take back.
- **Generations**: the cast service numbers loads (`loadSeq`) and queues (`queueSeq`), the router
  its switches (`generation`): a load, queue or handover that a newer one (or a reset) overtook
  stands back, and the receiver's rejection of a replaced queue is not a failure. The native
  driver drops a start reported after its session ended.
- **Foreign media** is told by stream address (`streamIdentity`: the route and its `path` /
  `transcode`, whatever base, token or `t=`): another sender's book or another app's media on the
  receiver is ignored (never paused, stopped or saved as ours) until this device loads again.
  Not the book a queue of ours replaces: its statuses are dropped while that queue is on its way
  and, once it answered, until its place lands (for at most `ASKED_MOVE_MS`; a recast of another
  book, whose first statuses reach the phone late and, taken as another sender's, would have
  this book's own ignored), and they say the media from before is another book (`replacedGone`).
  Another book's `interrupted` stop is never another sender's, however late: it is the last word
  of the media a load replaced (the native status has no session id to tell it by), and theirs
  playing would say so itself.
  On the web only the tab that started a session follows it (`sessionStorage`; other tabs leave
  the origin's session without stopping the receiver).
- **Transcoded streams** can't seek on the receiver: a seek or a jump to another file reloads
  the queue from there (`&t=`, the offset added back to every place read); a start within
  `CAST_TRANSCODE_TAIL_S` (2 s) of a file's end starts the next file at 0 instead, in the book's last
  file `LAST_FILE_TAIL_START_S` (5 s) before its end (`castStartPlace`: a stream that short
  stays BUFFERING on the Default Media Receiver, fe#594), the snapshot following that place; an idle `finished`
  before the last file's end is a stream that died (`isEarlyTranscodeEnd`), reloaded at the
  place, never the book's end (unless the phone last saw it playing long enough before to have
  reached the end unseen, an iPhone suspended through it: then it is the book's end). A file's `finished` said at 0 keeps the snapshot's position
  (`idleAtZero`, as every idle that reports no place), never a move back to the file's start;
  an idle that says a time on the book's file stopped there (an error after the receiver was
  silently refused while the phone's ticks counted on), the place and the reload's, never a
  reported jump (nor is one naming the next file, with the time of the file it left; one on an
  earlier file is the TV remote's previous, reported). Not
  while casting: Smart speed, Voice boost, auto-rewind and the
  volume (the sleep timer's fade would set the TV's).

**Widgets and the Live Activity (iOS only)** (`src/widgets/`, `expo-widgets` 58, whose
Android side is a stub, so `widget-sync.ts` is the no-op everywhere else).
`continue-listening.tsx` and `sleep-timer-activity.tsx` are `'widget'` functions:
babel-preset-expo turns each into a source string the extension evaluates in its own
JavaScriptCore with `@expo/ui/swift-ui` as globals. So **no hooks, nothing from module scope,
imports only from those modules under their original names, the system font, and every string
arriving in props, already localized.** `widget-model.ts` (pure, tested) decides what to write
and when; `widget-sync.ios.ts` (`startWidgetSync`, root layout; it requires expo-widgets lazily
behind a native-module check, since importing it on an older binary throws) rewrites the widget
on a book, chapter, play/pause or speed change, a jump over 30 s, a stop and once a minute while
playing, coalesced per `MIN_WRITE_MS`, with covers written into the widgets directory once per
book (the extension can't fetch; only when `fitsCover` says the file is small enough, as there is
no resizer). The Live Activity starts only in the foreground (ActivityKit's rule), ends
immediately when the timer fires or is cancelled, and has no buttons (expo-widgets has no
`AudioPlaybackIntent`, so a button would run in the extension and never reach the player).
The app sends no push, so no target may carry `aps-environment` (every profile would otherwise
need the capability): expo-widgets 58 adds it only when asked, and
`plugins/widgets-entitlements.test.ts` fails if it comes back (expo-widgets 56 added it
unconditionally, and a `withWidgetsNoPush` plugin stripped it). `withXcode26SwiftUICoreFix` is
listed BEFORE `expo-widgets` so it runs after it. A
store build needs the App Group `group.app.audiosilo` and the extension `app.audiosilo.widget`
provisioned. **A dev build beside the store app needs its own ids** for the app, the extension
and the group, edited after prebuild (the list is in the docs' Testing page); a half-patched
build signs but shows an empty widget.

**Links into the app keep their encoding** (`src/app/+native-intent.tsx`, `redirectSystemPath`;
the rule is `appLinkPath` in `src/lib/native-intent.ts`): an `audiosilo://` link (the widget, the
Live Activity, a pairing link) becomes a plain path before Expo Router sees it, because Expo
Router decodes an app-scheme URL's query values and joins them back unencoded, which split a path
holding `&`, `#`, `+` or `%XX` ("Austen/Pride & Prejudice"). The development client's own links
pass through as they are.

**Tests** - new logic ships with a unit test. Pure, framework-free modules get
direct tests: `src/api/client.ts`, `src/lib/*`, `src/playback/book-queue.ts` +
`progress-sync.ts`, `src/stores/*` (see the co-located `*.test.ts`). Keep logic out
of `src/app/**` screens so it stays unit-testable. Harness: **jest-expo 58 (Jest 30)
+ @testing-library/react-native 14** - matchers are built in (no `jest-native`);
`jest.setup.ts` provides in-memory mocks for `expo-secure-store` + AsyncStorage,
and tests mock `fetch` / `@/api/reachability` as needed. A mocked hook whose answer a test
changes mid-test is wrapped in `mockedHook(...)` and the test then calls `await mocksChanged()`
(`src/testing/mock-hooks.ts`), never a `rerender` with the same props: the real hook (a query,
a store, the route) re-renders its caller, and under the React Compiler a same-props rerender
reaches only the root, every child's element being memoised (fe#355). Flip `Platform.OS` at
runtime to cover web-vs-native branches. A suite that needs a real DOM names
`@jest-environment ./src/testing/jsdom-environment.js`, never plain `jsdom`: on Jest 30 the
stock environment breaks under React Native's jest setup (it redefines `window`) and when
clearing Expo's lazy globals after a test; the file says how. **Jest proves nothing about Swift or Kotlin.** The
native module's pure parts have checks of their own that need no device: the Android JVM tests
(`TimelineMapTest`, `TrackKeysTest`, `SkipPlaceTest`, `NarrationSilenceProcessorTest`, `VoiceBoostProcessorTest`; after an
Android prebuild, `./gradlew :audiosilo-player:testDebugUnitTest` under JDK 17) and the iOS
host self-check for `ChapterClips.swift` + `VoiceBoostDSP.swift` + `CarArtworkPath.swift` +
`AuthScope.swift` + `TransportReports.swift` + `TrackKeys.swift`
(`modules/audiosilo-player/ios/SelfCheck/run.sh`, Xcode toolchain only). Android Auto needs the
Desktop Head Unit, CarPlay the Simulator, and lock
screens, the effects by ear, widgets and the locked-phone token read a device; the docs' Testing
page has the steps.

**Styling**: use `className` on core RN components (**Uniwind**, Tailwind v4; Metro wires
it in via `withUniwindConfig` in `metro.config.js`, so there is no babel preset). Never
import an icon lib directly - use `<Icon name=... />` (`src/components/ui/icon.tsx`). Text
via `<Text variant=... />`. **[STYLEGUIDE.md](STYLEGUIDE.md) (Stacks) is authoritative** for
tokens, type and components; its section 17 maps them onto these files.
- **Primitives are react-native-reusables** (`components.json`, Uniwind) in `src/components/ui/`,
  restyled to Stacks (list: STYLEGUIDE.md section 17, "Components in this codebase"). Add more with
  `npx @react-native-reusables/cli add <name> --styling-library uniwind -p <scratch dir>` (it would
  overwrite our same-named files), then port: lucide -> `<Icon>`, strings through `t()`, the
  Stacks tokens (shadcn's `bg-black/50`, `text-zinc-*`... compile to nothing here), `rounded-control`
  etc. Overlays (Dialog, AlertDialog, Select, Popover, DropdownMenu, Tooltip) portal into the root
  `<PortalHost />` on native (keep it LAST in `src/app/_layout.tsx`) and wrap in `FullWindowOverlay` on
  iOS, so they can open from inside a card or a ScrollView. Keep exactly one `@rn-primitives/portal`
  and one `@radix-ui/react-slot` (`npm ls`); the `@rn-primitives/*` family is pinned `~1.5.x` to move
  together. Overlays read the WINDOW's safe-area insets: `RootInsetsProvider` (`overlay.tsx`, mounted
  once directly inside the root `SafeAreaProvider`) captures them, and `useOverlayInsets` /
  `useDialogFrame` read them (`useRootInsets`), so the call site doesn't matter - a tab page's own
  context counts the native tab bar in `insets.bottom`, which made phone sheets ~100pt too tall and
  pushed menus up on iOS. Dialog and AlertDialog share one `DialogFrame`. On web, rn-primitives hands
  Content's props to Radix DOM nodes through a Slot that merges `style` by object spread (an array
  crashed react-native-web's style setter): every Content part is wrapped once in `withFlatStyle`
  (`overlay.tsx`), so a style array is fine at the call site. Tests render overlays with
  `mountWithPortal` (`src/testing/render-overlay.tsx`, which adds the RootInsetsProvider too).
- **The keyboard over a bottom-anchored overlay** (`useKeyboardAvoidance`, `src/lib/keyboard-lift.ts`,
  used by `Sheet` and the phone `Dialog`): the panel rises by how much of the WINDOW the keyboard
  covers, the keyboard frame's SCREEN top (`endCoordinates.screenY`) against the window height, on
  both platforms (`keyboardOverlap`, then `keyboardLift` net of the home-indicator padding), and its
  height is capped to what the keyboard leaves under the top safe edge (`keyboardCap`), so the title
  stays on screen and the body scrolls. iOS lays the keyboard over the window; Android edge to edge
  (since SDK 56, Android 15+) no longer resizes the window either, so `adjustResize` alone is not enough
  (the Phase 4 device pass caught the Android sheet hidden behind the keyboard). A window that DID
  resize ends at the keyboard's top and reads 0, so nothing lifts twice. Don't reach for
  `KeyboardAvoidingView` inside a portal or `FullWindowOverlay`: absolutely positioned there, it
  measures nothing useful. The web is the browser's business (always 0).
- **Web keyboard (Space):** `src/lib/rnw-button-fix.web.ts` (imported first by the root layout) also
  patches react-native-web's press responder: Space presses any role-bearing pressable (`tab`, `radio`,
  `switch`, `checkbox`, `option`, menu items; RNW only did `button`), and a `role="button"` pressable
  with no `onPress` leaves Space to its own handlers (so Radix opens a Select). No per-primitive Space
  shims.
- **Dependency patches (`patches/`, `patch-package`):** `npm install`/`npm ci` apply them from
  `postinstall` (`patch-package --error-on-fail`: without the flag a failure off CI only warns).
  `react-native-web+<ver>.patch` makes RNW's `LocaleProvider`
  (`dist/modules/useLocale` and `dist/cjs/modules/useLocale`; the web export bundles the CJS one)
  keep its context value while direction and locale hold: RNW wraps every element with a `dir` (each
  root `Text` is `dir="auto"`) in it, and a fresh value per render re-rendered every View and Text
  below a re-rendering parent straight through memo. `src/lib/react-native-web-locale.test.tsx`
  guards it. RNW is pinned exactly to the patch's version (0.21.4, the patch file named for it)
  and ignored by Dependabot: an RNW upgrade renames and regenerates the patch
  (`npx patch-package react-native-web`) or drops it once upstream fixes it; a patch that no
  longer applies fails the install. `react-native-google-cast+<ver>.patch` gives the library's
  Android Cast buttons (its `CastButton` and the expanded controller's) a dialog whose Stop
  casting also stops the receiver's app (`RNGCStopCastingDialogFactory`, the Cast section
  above); the library is pinned exactly (4.9.1) and ignored by Dependabot the same way, and
  `plugins/withCast.test.ts` fails when the installed library lacks the factory or its wiring.
  `@shopify+flash-list+<ver>.patch` makes the list's size check (`validateItemSize`, its
  `dist/recyclerview/RecyclerView.js`) skip an index the data no longer has: on the web,
  react-native-web reports an item's `onLayout` a tick after the resize, so a list whose data
  just shrank (Home's Continue rail when a book is finished) threw "index out of bounds, not
  enough layouts". `src/lib/flash-list-patch.test.tsx` guards it. FlashList is an exact SDK pin
  ignored by Dependabot; an SDK upgrade that moves it regenerates the patch, or drops it once
  upstream fixes it.
- **Expo SDK pins, and one copy of each native module.** The SDK decides the versions of its
  native modules, react and react-native (`node_modules/expo/bundledNativeModules.json`). CI
  runs `npx expo install --check`, which fails on any drift; move them only with
  `npx expo install --fix` during an SDK upgrade. `expo.install.exclude` in `package.json`
  holds the deliberate drift, and only that: `@react-native-async-storage/async-storage` 3.x,
  ahead of the SDK's 2.2.0. The app has run on 3.x since before SDK 56, and going back would
  downgrade the native store every setting lives in for no gain; without the exclude, `--fix`
  would do exactly that. react-native-view-shot 6.1.1 is the SDK 58 pin, so it left the
  exclude. The exclude and `.github/dependabot.yml` say the same
  thing; change both together. CI then runs `node scripts/check-native-dupes.mjs`
  (unit-tested by `check-native-dupes.test.mjs`): it fails when react, react-dom,
  react-native, a listed native module or expo-modules-core is installed more than once (a
  nested copy passes `--check` and can still crash on a device). Add a native module to its
  list when one is added.
- **Colour tokens are the Stacks semantic tokens, with ONE source, `src/theme/tokens.json`**
  (`themes.light` / `themes.dark`, plus a fixed `palette` of `white`/`black`). `npm run gen:tokens`
  (`scripts/gen-tokens.mjs`) writes the generated region of `src/global.css` (each theme token as a
  Uniwind theme variable, `--color-<name>` under `@variant light` / `@variant dark`) and
  `src/theme/tokens.ts` (`colors.light.<camelName>` / `colors.dark.<camelName>`, `colors.white`).
  Never hand-edit either output: `npm test` runs `gen-tokens.mjs --check` (and the generator's
  unit tests) first and fails on drift. The `palette` holds plain colours only (no shade families or
  aliases).
  - Use the semantic classes, which follow the theme on web AND native with **no `dark:` pair**:
    page `bg-background`, surfaces `bg-card` (sheets/dialogs `bg-popover`), quiet fills `bg-muted`,
    slider and progress tracks `bg-track` (the brand fill holds 3:1 on it; high contrast moves
    the track's own colour off the page, never an outline), field outlines
    `border-input`, text `text-foreground` / `text-muted-foreground` / `text-subtle-foreground`,
    hairlines `border-border`, pressed/hover `bg-accent`, status `text-destructive` / `success` /
    `warning` / `info`. Opacity modifiers work (`bg-brand/10`).
  - **`primary` is ink** (shadcn): the primary button / play button colour. **The pink is
    `brand`**: fills, progress, selection `bg-brand` (+ `text-brand-foreground` on it), pink text
    `text-brand-ink` (AA), tinted fills `bg-brand/10` or `bg-brand-soft`. One pink thing per view.
  - **Tailwind's default palette is switched off** (`--color-*: initial` in the generated region),
    so `bg-gray-200` / `text-red-500` compile to nothing. Add a token to `tokens.json` (both
    themes) instead.
  - Native props that need a colour string read `useThemeColors()` (`@/theme/use-theme-colors`),
    which returns the resolved theme's `colors.light|dark` (or its high-contrast set) from a
    context `ThemeProvider` fills (one `useUniwind` subscription, not one per Icon); don't pick
    `scheme === 'dark' ? ... : ...`.
- **Fonts (Stacks):** Figtree (body), Bricolage Grotesque (display), JetBrains Mono, loaded by
  `ThemeProvider` from `@expo-google-fonts/*` (only the weights a token uses). One family per token,
  since RN has no font fallback or synthetic weights (web adds the system stack): `font-sans` (Figtree
  400), `font-sans-medium`, `font-sans-semibold`, `font-sans-bold`, `font-display` (Bricolage 700),
  `font-display-semibold`, `font-mono` (JetBrains Mono 500). Figtree and Bricolage gate first paint
  (the splash); JetBrains Mono loads alongside without gating (system mono until then). Never pair a
  font token with `font-medium`/`font-bold`.
- **`<Text>` variants are the Stacks type roles:** `display-xl`, `display`, `heading`, `title`,
  `body` (default), `muted`, `label` (Figtree semibold, list-row titles; was `subtitle`), `caption`,
  `eyebrow` (uppercase kicker; was `label`), `mono`, `stat` (`mono`/`stat` add tabular figures).
- `metro.config.js` and `scripts/check-styles.cjs` read the same Uniwind options (`uniwind.config.js`),
  so the guard compiles exactly what Metro does.
- `src/global.css` also pins v3-era values on purpose - NativeWind's `shadow-xs` /
  `shadow-lg` values (the two the app uses; any other `shadow-*` is Tailwind v4's default
  until it is pinned the same way), px breakpoints, `rounded-full` = 9999px, native px
  letter-spacing (`tracking-*`), v3 `hover:` (no `(hover: hover)` gate), v3 preflight
  compat, and a `dark:` variant that still applies in browsers without CSS `@scope`
  (Uniwind scopes `dark:` rules on web) - Phase 0a was a no-visual-change migration.
  `scripts/check-styles.cjs` (run by `npm test`) guards these through Uniwind's real compiler:
  an unscoped web `dark:` rule, native `tracking-wider` = 0.5, and the themed tokens resolving
  per theme on iOS and switching under `.dark` on web.
- **rem is 14px on native** (`polyfills.rem` in `metro.config.js`, NativeWind's value);
  web uses real CSS rems against the browser's 16px root.
- **Large text** (fe#267). Native `<Text>` grows with the system font scale (Dynamic Type,
  Android's font size) but boxes sized in rem or px do not; on the web rem grows with the
  browser's font size and px does not. The rules:
  - **One helper, one threshold** (`src/lib/text-scale.ts`): `useFontScale()` (the system
    scale on native, root font / 16 on the web: one cached value while anything listens,
    kept live by a ResizeObserver on a hidden 1rem probe, so a browser font change
    mid-session reaches every screen without a reload; page zoom moves nothing),
    `useLargeText()` (at or past
    `LARGE_TEXT_SCALE` = 1.3; re-renders only on crossing it), `scaleCapped(base, scale,
    max)` for a px-drawn control that grows with the words, and `linesFor(n, large)` (a
    `numberOfLines` cap that lifts under large text). Never read `fontScale` per screen.
  - **Under large text a layout changes shape**, not size: an inline row stacks (the
    label above its control: `SettingsRow`, the connect address step), option tiles and
    `ToggleGroup` wrap their words (`ToggleGroup` stacks unless scrollable), stat grids
    halve their columns (`statsGrid(width, large)`), one-line labels wrap. Fixed heights
    become `min-h-*` (buttons, inputs, selects, tabs, chips, badges, the player's action
    pills) so a second line fits. A wrapped word stays whole wherever it fits its column, and one wider than
    its column breaks onto the next line with every letter shown, never clipped or ended in
    "..." (fe#305; on the web react-native-web's `overflow-wrap: break-word`, which leaves a
    flex item its longest word as its minimum width; nothing on `<Text>` or a call site
    overrides it). Only a caller's `numberOfLines` cap ends its last line in "...". Below 1.3x nothing stacks, yet a 20 px browser font on a 320 px screen still
    squeezes words beside a rem-sized control: a row that puts text beside a control gives
    the text a rem min width and wraps (`flex-wrap`), so the control moves under it
    (`SettingRow`, `ListeningAsCard`); under large text a decorative sibling may go instead
    (`EntryRow`'s glyph tile). A grown `SegmentedControl` sizes its segments to their labels
    and shares the row (`shareSegments`, from measured one-line and longest-word widths):
    one line each while they fit, else the longest wrap between words (never at a hyphen,
    `unbreakableLabel`), and it stacks where even the longest words don't fit side by side;
    it never scrolls or cuts a label. A stepper whose row is wider than its room under
    large text puts its value above its buttons (`StepperFrame`). The desktop top bar
    drops its destinations to icons when their labels do not fit its middle
    (`destinationsFit`), as the tablet's are; where even the icons do not fit (a tablet at 200 %, a
    long server line), the mark drops the product's name and the server line. Both are asked
    against the middle's width WITH the name, shown or not, so neither flickers; a layout event
    reads what shows from a ref (`shown`), as the web's measure lands after a later render.
  - **Controls scale, capped**: the player's transport and scrubber follow the scale up to
    `CONTROL_MAX_SCALE` (1.5) and shrink back to fit the room (`controlScale(size, scale,
    room)`, `transport-controls.tsx`), so the player fits a 320-wide phone at the largest
    size. The full player measures its controls column. The dock reserves the scaled width of its
    transport and moves it, with the scrubber, to its own row below the book and actions whenever
    text above the default size leaves the row too little room (`dockLayout`, `SCRUBBER_MIN` plus
    `SCRUBBER_LABELS`), never shrinking or hiding the scrubber instead (past the whole row its
    times go under the track). It measures its actions column, both sets with the sleep pill at
    its widest, in a hidden probe of plain views (`DockActionsProbe`: never a second focusable
    control or Cast button); the px estimates serve only the first frame. Stacked, the actions
    leave the book its cover, its padding and gap (px in `style`, never rem: a web rem grows
    with the text) and a little title, are never narrower than the widest sleep pill (also
    probed), and take their own line under the book only where even that pill would not fit
    beside the cover (`dockActionsBounds`). A px-sized label inside a fixed control
    (the skip number) sets `allowFontScaling={false}` and sizes itself with `scaleCapped`
    so the scale is not applied twice; its box takes a min width, never a fixed one.
  - **Text that stops growing**: `display` and `display-xl` titles stop at 2x
    (`DISPLAY_MAX_FONT_SCALE`, `text.tsx`; at iOS's AX5 one word broke mid-word; the web
    ignores `maxFontSizeMultiplier`, so Text supplies a capped CSS unit there).
    Named title sizes keep their usual classes; their rem leading (14 on native) caps on the
    web with a `web:` display leading (`text-2xl leading-7 web:leading-display-28`). For a
    display title drawn in design px,
    use `text-display-38 leading-display-42`: the utilities take native px and resolve
    against the capped unit on the web, including at a breakpoint. The
    Android tab labels grow up to 1.3x; under large text they shrink to fit the widest
    translated name measured in the system typeface, down to 10 sp (`TAB_LABEL_MIN_SP`),
    and below it never draw smaller than the system size (a long name ends in "..."). Text in a slot of fixed size stops at 1.3x (`SLOT_TEXT_MAX_SCALE`: the iOS tab accessory's two lines, the compact skip pill's label, the Android tab bar's labels, the Up next count, the A-Z rail's letters; the rail and the phone tab bar also cap their web twin). Elsewhere prefer a row that stacks or a min width over capping: a value
    in a fixed width ("15 / s") is a bug.
  - **px text on the web**: every `text-[Npx]` / `leading-[Npx]` carries a `web:` twin in
    rem, N/16, with the same variants (`text-[13px] web:text-[0.8125rem]`, `lg:text-[17px]
    web:lg:text-[1.0625rem]`). `check-styles.cjs` fails a px size without its twin (art
    drawn to a fixed box is exempt: covers, the A-Z rail, the connect cascade). A label in a
    slot that cannot grow caps its twin instead (the web tab bar's
    `web:text-[length:min(0.65625rem,13.5px)]`, about 1.3x). The twin is
    a variant class, so a caller's plain `text-sm` through `cn()` does not beat it on the
    web: override a twinned size with a twinned size.
  - **Tests**: jest pins `fontScale` to 1 (`jest.setup.ts`; RN's preset mocks 2); opt in
    with `await setFontScale(n)` from `@/testing/font-scale`.
- **Touch targets** (`src/components/ui/touch-target.ts`): 44 on iOS and the web, 48 dp on
  Android (`minTarget()`, Material's minimum). `touchTarget(h, w)` gives the frame classes
  and the slop for a smaller glyph, `slopTo44(rem)` the slop alone (`slopForPx(px)` for a
  px-sized control: `Button`, a segment, the transport). An icon-only `Button`
  must have an `accessibilityLabel` (the props type requires it).
- **Screen-reader semantics** (fe#267):
  - **Headings**: `<Text accessibilityRole="header">` gets an `aria-level` (rn-web renders
    `hN`): `level` when given, else `headingLevelFor(variant)` (display 1, heading/stat 2,
    others 3). A page's title is level 1 (`PhoneHeader`, `SubNav`), a sheet's title and a
    `SectionHeader` level 2.
  - **Sheets and the portaled overlays are modal** (`sheet.tsx` +
    `src/components/ui/modal-layer.ts`): a sheet renders in place, not in a portal, and a
    Dialog, AlertDialog, Select or menu portals to the root `PortalHost`; each registers
    as a modal layer while open (`useModalLayer`; a portaled one wraps its content in
    `ModalOverlay` (overlay.tsx), never the bare `FullWindowOverlay`) and
    the page roots behind spread `useBehindModalProps()` (the native shell's frame, the
    full player, the reader, the profile picker, the credits): hidden from VoiceOver and
    TalkBack while a layer is open
    (Radix hides the rest of the page on the web). The sheet itself is `accessibilityViewIsModal`
    (iOS), escapes on the two-finger Z, and moves focus in on open (web: the panel,
    restored on close; native: an accessibility focus event on the title, else the panel). On the web
    it is a named `role="dialog"` with `aria-modal`. A Dialog or AlertDialog on the web
    gives focus back to what had it once it closes (noted at the render that opens it, so a
    field's autoFocus does not lose it), and an AlertDialog moves focus in to its first
    control as it opens (a ConfirmDialog's Cancel), or to the control spread with
    `ALERT_CANCEL` where a destructive one comes first (the sign-out confirm), so Radix's
    focus scope traps Tab (`useDialogFocus`, overlay.tsx: Radix returns focus only to a
    Trigger, and the alert's focus-in only to its own Cancel part, neither of which callers
    use). A new full-page root that can sit
    behind a sheet, or that opens a Dialog, Select or menu of its own, spreads the props too.
  - **Exploring by touch on Android** (fe#724, fe#739): a `pointerEvents="none"` view under the
    finger keeps TalkBack from focusing the control around it (Android's `ViewGroup` leaves the
    hover report to its child, which React Native never hands it). So what is only drawn INSIDE a
    control, or inside a chart read as one image (a slider's bars and thumb, a tile's covers and
    badges, a progress ring, a story's ground), takes `drawingPointerEvents()`
    (`touch-target.ts`), never a plain `none`; the control gets the press either way. A layer
    BESIDE the control it lies over (an edge fade, a tooltip, a dock's bookmark tick, a card's
    foot) keeps `none`: `auto` would take that control's touches, and the hover falls through to
    it already. So does what has no control around it (a page's wash, a loading spinner, a hidden
    measuring copy). A `GhostCover` inside a labelled button is `decorative`: else it is a stop of
    its own and takes the touch. `<Text>` has no `pointerEvents` on Android: nothing to do there.
    Plain words among controls in a scrolled page make TalkBack focus the whole block around them
    and read every loose word in it: the full player's titles, status line, times row and grace
    card spread `ownStop()` (`touch-target.ts`), one stop each on Android.
  - **Toasts** (`toast.tsx`, `toastDuration`): with a screen reader on
    (`src/lib/screen-reader.ts`), a toast with an action stays until dismissed and a
    plain one stays three times as long; on the web pointer hover and focus pause it.
  - **Lists**: a list's rows sit in `role="listitem"` wrappers (a list holds items; a
    row's buttons go inside them), as the book's chapters and versions do.
- **Theme**: `ThemeProvider` drives `Uniwind.setTheme('light'|'dark'|'system')` and reads
  the resolved scheme from `useUniwind()`; `useTheme().scheme` is that resolved value.
  **Default (owner decision 2026-10-05, "System, new installs only"):** a new install follows
  the OS (`system`); an existing install (`hasExistingInstall` in `src/stores/session.ts`: a
  persisted connection, a known server, or a legacy session) that never chose a theme gets
  `dark` written once to `audiosilo.theme`. Explicit picks are untouched; an unknown stored value
  reads as `dark` and is not written. The default is a step of the memoised launch migration
  (`migrateStorage`, `src/lib/storage-migration.ts`): only when no pref is stored, it reads
  `hasExistingInstall` BEFORE `resetStaleStorage` and writes `defaultSchemePref`; ThemeProvider awaits
  the same run, then only reads `audiosilo.theme` (`restoredSchemePref`, `src/theme/scheme-pref.ts`).
  `useTheme().toggleScheme()` flips light/dark (the profile menu, the palette). The
  static web shell (`+html.tsx`) paints the OS scheme's background before mount (the
  high-contrast one under `prefers-contrast: more`, which System follows); ThemeProvider's web
  effect takes over html, body and `#root` once hydrated.
  **High contrast** (fe#267): `useTheme().highContrast` is `highContrastActive(os, pref)`: the
  Settings > Appearance > High contrast choice (`highContrastPref`, `'system' | 'on' | 'off'`,
  stored under `audiosilo.highContrast`; `restoredHighContrast` reads 2.7.0's boolean as `true` ->
  `on`, anything else -> `system`, since its off followed the OS) is On, or is System (the
  default) while the OS asks (`src/theme/os-contrast.ts`: iOS `isDarkerSystemColorsEnabled` +
  `darkerSystemColorsChanged`, Android `isHighTextContrastEnabled` + `highTextContrastChanged`;
  `os-contrast.web.ts`: `matchMedia('(prefers-contrast: more)')` + `change`). Off holds the normal
  colours whatever the OS asks. The sets strengthen text and surface separation, not borders
  (tokens.json's comment; `contrast.test.ts` caps the borders).
  Both are read in the same hydrate chain as the theme, so the first paint is already right;
  `applyHighContrast` (`src/theme/high-contrast.ts`) then writes tokens.json's `highContrast` sets
  into both schemes' Uniwind variables (STYLEGUIDE section 17). Colours for a fixed scheme come from
  `themeColors(scheme, highContrast)`, never `colors.dark` (an identity check on it misread the
  high-contrast set).
- **Conflicting classes are not de-duplicated.** When two classes with the same variants
  set the same property, web resolves by stylesheet order and native by className order
  (the later class wins). A class with a variant (`dark:`, `active:`, `ios:`, `md:`...)
  outranks a plain one on every platform, whatever the order. A component that lets a
  caller override its classes must merge with `cn()` (`@/lib/utils`, clsx +
  tailwind-merge: a caller class replaces the component's class for the same property
  AND variant). The themed `<Text>` does; its variants use themed tokens (no `dark:`
  half), so `<Text variant="caption" className="text-brand-ink">` recolours both themes.
- **Web cascade layers** (`src/app/+html.tsx` + the split Tailwind imports at the top of
  `src/global.css`): Tailwind's utilities are imported unlayered and the layer order puts
  react-native-web's resets above Tailwind's preflight, reproducing Tailwind v3's
  precedence. Keep both when touching either file.
- `src/uniwind-types.d.ts` is generated by Uniwind (Metro, or `npx uniwind
  generate-artifacts --css ./src/global.css --dts ./src/uniwind-types.d.ts`) and committed
  so `tsc` passes without Metro; it gives RN components their `className` props.
- **`className` only works on React Native's own components** (Uniwind's Metro resolver
  swaps those). A third-party component needs a one-time `withUniwind` wrapper - e.g.
  `SafeAreaView` from `@/components/ui/safe-area-view` (lint forbids importing it from
  react-native-safe-area-context, whose classes are silently dropped on native;
  NativeWind used to wrap it for us).
- **Native shadows** mirror NativeWind's legacy output (see the notes in `src/global.css`):
  iOS draws `shadow-xs`/`shadow-lg` as a box-shadow with doubled blur, Android uses
  `elevation`. A shadowed `overflow-hidden` view adds `ios-clipped-shadow`. Frame
  shadowed cover art with `CoverFrame` (`@/components/library/cover-frame`, `size` xs/lg
  + layout `className`), which owns the frame classes and the iOS inline shadow they
  need; the two shadowless thumbnail frames (book-meta's previous-book rows, the
  downloads list) keep their own classes.
- Uniwind's free tier has no `group-*` variants and no `hover:` on native.
Raw color values for native props: `useThemeColors()` (themed) or `colors.white`/`colors.black`
from `src/theme/tokens.ts`.

**Routing**: `src/app/(app)/*` is the authenticated app (guarded by `<AuthGate>`,
`src/components/shell/auth-gate.tsx`, in both platform layouts); `src/app/connect/*` is
onboarding; `src/app/player.tsx` / `finished.tsx` are root full-screen modals. **ONE route tree
on every platform**, five tab groups under `(app)`:
```
src/app/(app)/_layout.tsx        native: NativeTabs (5 triggers + BottomAccessory), hidden on tablet/desktop; the one floating mini player (`NativeAppShell`, components/shell/native-shell.tsx)
src/app/(app)/_layout.web.tsx    web: headless expo-router/ui Tabs + our chrome around ONE <TabSlot/>
src/app/(app)/(home)/index.tsx                  /
src/app/(app)/(library)/library/index.tsx       /library
src/app/(app)/(search)/search.tsx               /search
src/app/(app)/(offline)/downloads.tsx           /downloads
src/app/(app)/(me)/you.tsx                      /you        (the "Me" tab: the You hub, `?section=`)
src/app/(app)/(home,library,search,offline,me)/_layout.tsx    one Stack per tab (array group)
src/app/(app)/(home,library,search,offline,me)/{book/[libraryId],library/[libraryId],library/favourites,account,browse}.tsx
src/app/(app)/(home,library,search,offline,me)/{series,author,narrator,collection}.tsx   Phase 2 detail pages
src/app/(app)/(home,library,search,offline,me)/journal.tsx    /journal (Phase 4; older links, the hub has the Journal)
src/app/(app)/(home,library,search,offline,me)/settings.tsx   /settings (pushed on the current tab by the gear)
```
Groups are invisible in URLs, so every URL is unchanged. The destinations (labels, icons,
SF Symbols / Material names, tab roots) are one table, `src/components/shell/destinations.ts`.
- **The pushing tab owns a detail page** (a book pushed from Search stays in Search; back
  returns there): the shared detail routes live once in the array group, and expo-router
  resolves a push against the current segments.
- **Cold deep link owner = Home.** A cold `/book/...` is given to the alphabetically FIRST tab
  group, which is why Downloads is `(offline)`, not `(downloads)`. The array-group layout's
  group-keyed `unstable_settings` (`TAB_STACK_SETTINGS`, each tab's `anchor`; expo-router 58
  replaced `initialRouteName` with it) insert each tab's root underneath, so back works;
  `tabStackListeners` strips the link params React Navigation copies onto that root and its
  ancestors (else back landed on `/?libraryId=1`). Since expo-router 58 the tab navigator's
  history also keeps the first tab under a cold link into another tab, so `canGoBack()` is
  true at a tab root, and Back there lands on Home (intended; `route-tree-you-cold.test.tsx`
  pins it): tests read the tab's stack (`tabStack` in `src/testing/route-tree.tsx`).
- **Tab presses from our chrome dispatch `JUMP_TO`** (`useTabPress`): another tab -
  `navigationRef.dispatch({ type: 'JUMP_TO', payload: { name: '(library)' } })`, which restores
  its stack; a href can't (`router.navigate('/(home)')` resolves to `/` and pops Home). The
  active tab again: `pressActiveTab(tab)` (`src/lib/root-stack.ts`): a `POP_TO_TOP` on that
  tab stack's key, which keeps the root's own params, dispatched without reading the stack's
  depth. `router.*` only queues a move, which lands after the next render, so a push just
  before the press is not in the state yet (fe#252); `navigationRef.dispatch` joins the same
  queue behind it, so the pop is reduced after the push, and at a root an action addressed to
  the stack's own key is a handled no-op (no timer, no state listener; `route-tree-you.test.tsx`
  pins both). `popTabToRoot(tab)` is the same pop for any tab when the state read now shows
  pages over the root (it says whether it popped). Never a navigate to the root's href (a
  navigate is a push in this router, so it stacked a second root over the pages).
- **The navigation container is read through `src/lib/router-ref.ts`.** expo-router 58 removed
  its global store (`store.navigationRef`, `store.state`), and its only public read is a hook.
  A press handler, a startup path or a test that reads the state at call time imports
  `navigationRef` from `@/lib/router-ref`, the one module that names the deep
  `expo-router/build/global-state/navigationRef` path (the route-tree tests pin it). An
  expo-router upgrade checks that path first.
- **Navigation at mount uses `useRouter()`.** Since expo-router 58 the module-level `router`
  throws until the navigation container has bound it (`The imperative router is unavailable
  before the first render has finished`; `ImperativeRoutingQueueBridge`, a layout effect of the
  container). In the app that layout effect runs in the container's first commit, ahead of any
  screen's effect, so only a screen rendered on its own, as a Jest
  test does, meets it; an effect or guard that navigates on mount (`kids-route-guard.tsx`, the connect layout,
  `LeaveOnboarding`) still takes the hook's router, which is right in both. The module-level
  one stays fine in press handlers and later code. `setParams` is the exception: both routers hand it
  to the navigation container, which drops it (`NOT_INITIALIZED_ERROR`) until a navigator has
  registered as focused, so in a page load's first effects it is lost. A param taken off as the
  screen mounts goes through the screen's own `useNavigation().setParams` (queued like `push`),
  as `connect-start.tsx` does for `?oidc=1`.
- **Web: `<TabSlot/>` stays at a FIXED ancestor path at every width**; only sibling chrome
  toggles (moving it remounts every screen and jumps the URL on resize). **Native: never add or
  remove tabs at runtime**; tablet/desktop toggle `NativeTabs hidden` (state survives).
  NativeTabs comes from `expo-router/native-tabs` (it left `unstable-native-tabs` in SDK 58).
- Onboarding returns with `leaveOnboarding()` (`src/components/shell/leave-onboarding.tsx`,
  `router.dismissTo('/')`; `<LeaveOnboarding />` at render time), never `replace` or `<Redirect href="/">`
  (also a replace): `(app)` is the root stack's `anchor` and already sits under `/connect`, so a replace
  stacked a second `(app)`. The
  "signed in, nothing to add" bounce lives in `connect/index.tsx` (its own params), not the
  connect layout, whose `useGlobalSearchParams` misses a warm link's params on first render.
- Regression net: `src/components/shell/route-tree*.test.tsx` drive expo-router's
  `renderRouter` over the REAL `src/app` file list (`src/testing/route-tree.tsx`).
  `renderRouter` is async (await it), and since expo-router 58 a tab navigator shows only the
  screens its layout declares, so the JS `Tabs` stand-in (`JsTabs`) declares the five tabs.
- **The You hub is the Me tab's ROOT** (`/you?section=stats|year|journal|settings|household|account`,
  `src/components/you/you-hub.tsx`, rules in `you-model.ts`; `section` and the Journal's `tab` are
  its `rootParams`). Open it only through `openYou(section)` / `openJournal(tab)` (`src/lib/open.ts`,
  also on `useOpen`; never `pushInShell`): they close a root modal, pop the Me stack to its root
  (`popTabToRoot`) and `navigate`, so the hub never gets a second copy pushed over it and is never
  looked for in another tab. Inside the hub, sections switch with `setParams` (`youSectionParams`).
  The phone hub sets its large title per section (`navigation.setOptions`; a section then leaves
  that name out of its own heading); the wide sub-nav keeps "You" and offers Stats, Year,
  Journal and Household (v2.5.1; Settings is the gear, Account the profile menu). Its sections are `StatsSection`,
  `YearSection`, `JournalScreen`, `SettingsContent`, `HouseholdPage` and `AccountSection` (the
  `SECTIONS` map): Stats, Year, Household and Account are plain columns the hub puts in a
  `TabPageScroll` (below); the Journal and Settings scroll themselves. Upcoming (Track U2; `UpcomingContent`, `embedded` under the phone's title) and then an active module's sections follow the hub's own (`youExtraSections`; Slots, under Player modules): Upcoming only while `useUpcomingEligibility().available` is true (a server offers it, not to a kid), else a link to it opens Stats. The tab bar says "Me" with a person (`labelKey`, `icon`), the top bar
  "You" with a chart (`wideLabelKey`, `wideIcon`).
- **Settings is a page of the array group** (`/settings?section=`, `settingsHref`), pushed on the
  current tab by the top bar's gear, the profile menu and the palette through `openSettings(section)`
  (on the Settings page already it only moves the pane), so back returns where the listener was and a
  cold link lands in Home. `SettingsContent({ section, onSectionChange, embedded })`
  (`src/components/settings/`, rules in `settings-model.ts`) is also the phone hub's Settings
  segment.
- **A tab page's scroller is `TabPageScroll`** (`src/components/shell/tab-page-scroll.tsx`; a
  FlatList or FlashList spreads `TAB_PAGE_SCROLL_PROPS` and pads by `useMiniPlayerInset()`): the
  page gutters, the floating mini player's room and `contentInsetAdjustmentBehavior: 'automatic'`.
  iOS lays a tab page out under its translucent tab bar (and the iOS 26 accessory), and
  react-native-screens asks UIKit for that inset only on the FIRST ScrollView of the screen's
  first-descendant chain: on a page with sections (the You hub, the Library modes) that is the
  phone's horizontal segmented control, so without it the page's own scroller ran its end under
  the tab bar (the tap for the last row hit a tab). The hub's Stats, Year and Account columns, the
  Account route, Settings, the Journal list, the Library's Folders and Collections modes, the Books
  list and every `CoverGrid` use it; a new tab page scroller does too.
- **Every page names the browser tab (web)**: a pushed page or root modal calls
  `usePageTitle(title)` (`src/lib/use-page-title{,.web}.ts`, a no-op on native; `undefined`
  while its data loads, when the tab's name stands in), a claim held while the screen is
  FOCUSED (`claimPageTitle`, `src/lib/document-title.ts`), so Back names the page under it
  again. `DocumentTitle` (root layout, `src/components/shell/document-title{,.web}.tsx`) is the
  one writer of `document.title`: the book playing (`▶`), else the page, else the tab, then
  "· AudioSilo". The static HTML's `<title>` ("AudioSilo", until hydration) is in `+html.tsx`:
  expo-router 58 renders no `Head` tags into the static HTML. A new page calls
  `usePageTitle` too.

**The Library tab root is the browse modes** (`src/components/library/library-screen.tsx`):
`/library?mode=books|authors|series|narrators|collections|folders` (absent = books; pure rules in
`library-modes.ts`: a mode whose capability - `browse_people`, `collections` - is known to be off is
not offered and a link to it falls back to Books). The mode is the root's own search param, which
`tabStackListeners` keeps (`Destination.rootParams`) while it still strips a cold link's leftovers.
Every mode but Folders (today's libraries-then-folders flow, `modes/folders-mode.tsx`) shows ONE
library: `useSelectedLibrary()` (the device-local `useLibrarySelection` store, persisted with
`persistedDocument`, purged through `onConnectionRemoved`, reconciled by the pure
`resolveLibrary`), chosen with `LibraryPicker`. **The Library never shows another server's
library in place of the one it should show** (fe#202), so `resolveLibrary` answers
`{ selection, waitingOn }`: a pick stands while its server's list is unread (loading, failed,
signed out) or still holds it; else the library on screen stands (`shown`, so a list that
loads late moves nothing under the listener); a pick that is gone becomes the first library of
ITS server; with
no pick, or a pick whose server has no libraries, the first server that is not known to be empty
is the one (the listener's own order): its first library when its list is in, else `waitingOn`
names it and nothing is shown from a later server. `useSelectedLibrary().server` is that
server's group, and the screen shows its state (`library-screen.tsx`): the mode body once a
library is shown, a skeleton while the list loads, `SignInAgainState` for a signed-out refusal,
the offline state or `LoadError` with Retry (`retryServer`) per `offlineState` (*Offline
states*), each naming the server when there are several. A stored pick whose list is only
loading mounts its mode at once (no extra round trip). The car's Library tab has no picker and
no state to show for a server, so it never waits on one (`resolveCarLibrary`): where the rule
would wait (no pick, or a pick whose server answered that it shares nothing), it lists the
first server that IS read and has a library, and keeps it for the drive once the first server
answers (the car passes the library it listed last while connected as `shown`, forgotten
when the car goes or the person changes: D9 of fe#271); a pick whose server has not answered, or still has a
library, is never replaced by another server's there either. `LibraryPicker` offers every server's libraries whatever is
shown (the way out of a server that does not answer); among several servers its labels carry
the server ("Books · Home"), and with nothing else to choose it is a plain label
(`library-picker-label`) so the shelf still says whose it is; hidden with one library on one
server. Each mode body is its own
file under `src/components/library/modes/`. The detail pages take query params too:
`seriesHref(cid, lib, { name } | { work })` (`name` = a local series: a `Book.series` or one of
its `series_list`, `useSeriesBooks` numbering each book by that series (`inSeries`); `work` = a community
work id whose rails to show), `authorHref` / `narratorHref(cid, lib, name)` (exact field values),
`collectionHref(cid, id)`, with `parse*Params` and `useOpen().open{Series,Author,Narrator,Collection}`.
In Collections mode the picker names servers only (`LibraryPicker by="server"`, hidden with one
server): collections belong to a server, not a library. The sections are a scrolling
`SegmentedControl` that keeps the chosen segment in view and fades the side with more (a tablet's
sub-nav can't fit all six).

**Library Books mode** (`modes/books-mode.tsx`, rules in `books/books-view.ts`): `useWholeLibrary`
(`useAllLibraryBooks`, one cache entry per library) pages through the selected library 200 books
at a time until `next_cursor` runs out (`offline` while a page waits for the network: with
nothing loaded the grid is the offline state, never a skeleton that cannot end, fe#179; with
books loaded they stay and "Loading more" hides), then filters
(status from the listener's progress, Downloaded from the registry, length buckets, and a genre
and a tag matched case-insensitively by `labelKey`, which mirrors the server's `catalog.labelKey`;
it, `bookLabels` and `LABEL_KINDS` live in `src/lib/labels.ts`, shared with the book page, and the
server sends each list already clean, so nothing re-cleans it) and sorts on the device. The genre and tag
filters (`books/label-filter.tsx`: a picker chip opening a dialog of `labelOptions`, each counted
among what the other filters keep) show only when a loaded book has one or the URL names one, so
an older server, which sends neither list, shows no new control. The URL is the contract other
screens link to (`libraryBooksHref`): `/library?mode=books&sort=&status=&dl=1&len=&genre=&tag=`
(`libraryModeHref`; a book page's genre and tag chips open it through `openLibraryRoot`). Grid or list is remembered per device (`books-layout-store.ts`,
`audiosilo.booksLayout`); Title sort adds letter heads and an A-Z rail. **Book actions**
(`books/book-actions.tsx`): `useBookActions` (Play/Resume, Up next, Add to collection, download,
Mark as finished / not finished with Undo where `progress_edit` allows, More in this series) is
presented by `BookActionsMenu`: a dropdown on tablet/desktop, a sheet on a phone, plus the dialogs
its actions open (Add to collection, the shared `RemoveDownloadConfirm`). A list row has
`BookActionsButton` ("..."); every `CoverTile` opens the same menu itself (`tile-actions.tsx`) on
long-press, right-click, the Menu key or Shift+F10 (`useContextMenuRequest`, `src/lib/context-menu`)
and a screen reader's "More actions", anchored to the tile's corner, with the screen's `book` row
when it has one (else one item fetch). **Collections** (`modes/collections-mode.tsx`,
`collection-screen.tsx`, `collections/`): Favourites first, own and shared collections, New
collection; the owner edits, shares read-only (not for demo accounts), reorders with positioned adds
(Move up / Move down), removes by the item's own path; a viewer can Leave.

**Series, author and narrator pages** (`src/components/series/`): `series-model.ts` builds ONE
ordered entry list from the owned books plus, when `useBookMeta` matched one of them, the rail in the
chosen reading order: `owned`, `elsewhere` (a copy on another signed-in server, found by title and
author) or `ghost` (a community entry nobody has; a local gap without community data is only
"Book 3"). What a title says of its series is read in `src/lib/series-title.ts`, whose doc comments hold
the grammar. A book's place in a series is `bookSeriesPlace` (server#679): its own number always, else, for
a book in one series, the "Book <n>" its title states (`seriesTitlePosition`: digits or "one" to "twenty";
none when unclear, as a false place hides a volume). The page's order, numbers and local gaps go by that
place, as the server's `local` and Upcoming do, and so do an author page's shelves and the Books mode's
Author sort (a book in no series there by its own number alone, its folder's). A book whose number an admin
cleared (`series_unnumbered`, server#733, about its main series only, so `inSeries` drops it in another, and
a copy elsewhere's counts on a rail only when its main series is that one) has no place, and its title names
no work by the series and a number alone (a name of its own, or a work's whole title, still does). A book the server did not
place is matched to a rail work by title with `sameSeriesTitle` (server#665): `exact` for the whole title,
`loose` for the title without the series'
name and its "Book <n>", never a bare number, and only when the numbers agree (positions read as the server
does, `strictSeriesSpan`). Never a book with a `work_id`, and a book with a place only goes to a work there
(an unnumbered one when its number is its title's and no work sits there), so the page and Upcoming hold the
same books (fe#621). But a book only its title numbers whose WHOLE title is a work's, "Book <n>" included, is
that work wherever it sits (`wholeTitleWork`: "The Lion Mistress: Book 3" is 7 in "The Eburosi Chronicles"; of
several works of that title the one at the number, else none by title). On a rail named otherwise
(`sameSeriesName`: "City Watch" shown on "Discworld") a book's place counts another series and binds nothing. A book goes only to the work it names exactly, else the first
it names loosely, never on to a later one (`titledWorkOf`), read by the order the series is numbered by
whichever is shown (`numberingOrder`: the family's order named like the local series, as Upcoming resolves
it, else the main one); a work only the shown order lists comes after, at any number. A copy on another
server goes by `titledWorkOf` too, but its own number doesn't bind it, it picks its work before the author
check (a copy naming another author's work exactly is on no entry), and a title that is only a series and a
number must name this series. The server keeps the same rules
(`internal/meta/seriestitle.go`: `BookPosition`, `TitlePosition`, `WholeTitleWork`, `ReadSeriesTitle`,
`SeriesPrefixes`; `titleMatch` and `titledWorks` in `internal/upcoming/classify.go`; `looseKey` is its `match.SeriesKey`), with
the same vectors in the same order in its `TestTitlePosition`, `TestBookPosition` and `TestTitleMatch` and in
`series-title.test.ts`, and the same whole-title and cleared-number cases (`TestClassifyWholeTitle`,
`TestClassifyClearedNumber`, `series-model.test.ts`), so change both together. A series position may be a RANGE (an omnibus of books 1-3: `Book.series_index_end`,
`SeriesMembership.position_end`, a rail entry's `"1-3"`; older servers send none): read, show
and compare positions only through `src/lib/series-position.ts` (`parseSeriesPosition`,
`bookSeriesNumber` -> "1-3", `spanCovers`; a range only within the server's bounds). A range is
one entry at its start and holds every slot in it (no local gap; a rail ghost inside a copy's
range is left out); a single position never hides a ghost; the server places an owned omnibus
on the single rail entry it starts at (and on its range entry when the rail lists one): it
shows its range there (`placedPositionLabel`, also Up next's community answer) and is one
entry; "previous books" takes an omnibus only once it ends before the current work. The page
draws it as a bookcase (`bookcase.tsx`, `spine.tsx`): spine sizes and title fit
are the pure `spine-fit.ts` (text is estimated from a per-font advance table, never measured),
colours `spine-colors.ts` (the cover's colour, else a cloth colour from the title,
`src/lib/monogram.ts`). Then the entry list with each entry's one action (`entry-actions.tsx`:
Resume chapter N, Play, `QueueButton`, Open on <server>, View on AudioSilo Meta), the "Keep ahead
offline" card (the one `keepAhead` setting, only where the device can download) and the CC0 credit.
A ghost reads its work's `release_date` (Track U2) in the model: while that is ahead
(`releaseIsFuture`) it carries it as `EntryFields.outDate` and the list line and the bookcase
caption say "Out <date>" in place of "Not in your library"; once out, the date's year fills the
ghost's `year`.
A work held in several recordings (server#241: books of one `Book.work_id`, a rail work's `local`
plus `local_others`) is ONE entry (`workEntry`, `groupByWork` on the local shelf and the Series mode
card's `MiniShelf`): `copy` is the recording the listener is on, else the latest finished one, else
the server's pick (`local`; the first in series order without a rail), and `recordings` lists every
one with its own progress. A "2 recordings" picker chip (`RecordingsChip`, `recordings-picker.tsx`)
beside the caption's badge and the list row's action opens its own dialog (a sheet on a phone) of them.
The page reads the rows of a rail's `local_others` the listener has played; the picker reads the rest
when it opens (fe#313). Counts are per work on both surfaces (`seriesStats`): the series page's, and
a Series mode card's "N books", in progress and finished once its shelf is in (until then the list's
recording count, and no "of M" while the list has fewer positions than books: a book without a number may hold
a gap by its title). A work's slot on the local shelf is its first recording's place (one with a number of its
own before one only its title numbers), so another recording tagged elsewhere leaves that number a ghost.
Without the fields (an older server, metadata off) every book is its own entry, as before; Home's
Next keeps the server's pick and `/series` counts are unchanged.
Series mode cards (`series-card.tsx`) show a `MiniShelf` of the owned spines and fetch their books
only once on screen, the cards on screen together in one request on `series_books`
(`useSeriesBooks(..., { batch: true })`; the series page asks plainly and reuses the cache); Search reuses
the card. Authors / Narrators modes and the person pages are
`people-mode.tsx` / `person-page.tsx` over `people-model.ts` (letter heads, portraits, books grouped
by series). Every author and narrator `Portrait` (`portrait.tsx`) draws the illustrated portrait of
capability `person_portraits` over its monogram: `usePersonPortraits(cid)` reads `/people/portraits`
once per connection (1 h fresh, by role then exact name, `portraitLookup`: an author `Portrait`
reads only the authors, a narrator only the narrators, never the other role; a failed read is not
asked again by each portrait mounting after it; initials only, the device's `portraitStyle` setting, mounts no reader at all),
`portraitStyles` orders the styles (the choice, then painted, engraved, flat, those the person has),
a style that fails to load gives way to the next and the last to the monogram, a URI that failed
online is not asked again this session (`failedPortraits`, a `failedImages` memo like `BookCover`'s, cleared on reconnect),
and the image is always `client.portraitUrl` (`/meta/portrait`, the media token, `portraitSizeFor`'s
size, or `thumbnail`: a story card's is its share image's, and its share retry passes `plain`): the
device never asks the image's host. Pass the row's `connectionId` wherever it is not the route's.
A person page also shows what the community catalogue says of them (capability `person_descriptions`):
`usePersonProfile(role, name, cid)` reads `/people/profile` for that one name in that one role (1 h fresh;
the server's own 404 is null, kept like an answer), asked by `PersonPage` beside its books rather than by
the header they bring. `PersonHeader` lays it out (STYLEGUIDE, portraits); with no description (an older
server, a 404, a failed read, offline) the header has no gap or placeholder. The text does not depend on
`portraitStyle`, and the page's portrait still comes from `/people/portraits`, not from the profile's own
`portraits`.

**Home** (`src/components/home/`, rules in `home-model.ts`, `listening.ts`, `now-card-model.ts`):
aggregated over every signed-in server, each book keeping its own connection. The Now card is the
loaded book, else the latest in progress (chapter scale, time left at the book's speed, a finish
date from `user_stats` when there is enough listening, Who's who / Story so far opening the book
page on that tab via `?tab=`); This week (`user_stats`) counts the streak in SERVER time; Next in
your series uses `next_book` (a work without `local` is a ghost opening the series page); Coming up
in your series (`UpcomingRail`, Track U2) follows it: the first 12 of `useUpcomingAll`, nothing
at all (no skeleton) while loading, empty or offered by no server, See all -> `/upcoming`; smart
shelves link to Library Books with the URL params above. The sync pill reads progress-sync's
offline queue length without changing progress-sync (decision 7). Offline (v2.5.1 PLAYER-02)
the Now card leads with the first in-progress book that plays here (`pickNowBook` +
`usePlayableHere`: online, or downloaded on this device), and one that can't shows a disabled
"Not downloaded" in place of Play. A row known only by path takes its title from
`useKnownBook`: the book's `/item`, else (only while that query is paused or failed) the copy a
cached list already holds (`listedBook`, a bounded walk of this connection's cached queries).
After a reload offline that includes the startup cache's `[PROGRESS_BOOKS, cid]` list: the
progress rows' books (40 in progress, 15 finished) as their `/item` last named them, rebuilt at
each save and never asked for, so Up next's and Recently finished's rows keep their titles too.

**Your listening** (`src/components/you/stats/`, rules in `stats-model.ts`): `StatsSection` is the
You hub's Stats section. It shows one server's own listening in that server's time (the default
connection, or a picker when two or more signed-in servers have `user_stats`: `useStatsServer`, on
`statsServerChoice`, shared with Year;
a server without the flag gets a Notice). It reads `useMyListening('1y')` (header, week, streak,
calendar, weekly bars) and `useMyStats('year')` (longest streak, daily average, clock, rank lists,
finished shelf, the Year banner), and saves the goal through `useSetListeningGoal` /
`useClearListeningGoal`, one PUT per -/+ step. Charts are react-native-svg drawings with no chart
library; each is one `image` with a text summary and reads without hover: `ChartPointer` reports
the web pointer or a tap in the chart's own coordinates, pure hit tests (`calendarCellAt`,
`petalAt`, `barAt`) pick the item, `ChartTip` draws the ink tooltip. The section has no scroller or
gutters of its own and lays out by its measured width (`statsColumns`). Rank rows open the
author/narrator/series page in a guessed library (`libraryForName`), because the stats name only the
field value. The Year banner and header button go through `openYou('year')`.

**Year in listening** (`src/components/you/year/`, `YearSection` in the You hub; the phone's
full-screen story is the root modal `src/app/year.tsx`, opened with `router.push(yearHref(...))`
from `src/lib/paths.ts`; its params back through `parseYearParams`). The cards come from one
server's own stats in server time (`useYearStory`: `useMyStats(range)` for the year, `range=year`
this year or `YYYY`; for this year also the running streak from `useMyListening('1y')` and the
goal). The pure `buildYearCards` leaves out any card without data, and a year under an hour with no
book finished is a calm empty state. Earlier years come from one query, `useStoryYears` (the pure
`findStoryYears`, asking back year by year; past years are kept for the session). The section and the
full-screen story share `useStoryStage`. `StoryCard` is the ONE renderer: the stage lays the bars and tap zones over it, and a share
captures it (`share-card.ts`: react-native-view-shot to a 1080x1920 PNG, then expo-sharing;
`share-card.web.ts`: html-to-image, lazy-loaded, then the Web Share API or a download, CSP-safe
because covers are plain `?token=` URLs on the web, `BookCover`, never `blob:`). A
failed capture is retried once with plain covers. There is no share link (it would need a server
endpoint). The story clock is `useStoryPlayer`: a plain timer for the advance plus a Reanimated bar;
it is held by a share (one that leaves the app holds it until the app is active again), a native
screen reader, a press, hover or keyboard focus, and reduced motion makes it still.

**One play path** (`src/components/player/use-play-book.ts`; the rule is the pure `playRoute` in
`play-route.ts`, fed by `navFor`, which reads the navigator at the press, never subscribed):
`usePlayBook()` with `{ at, toggle, viaBookPage }` is how Home, the Library, the series page, Up
next, the book page and the jumps (bookmark and note rows, history spans and drift strips, all
through `useJumpTo`) start a book or move into one. A `toggle` on the loaded book pauses or plays
it in place on every layout. Otherwise a phone opens the full player (`playerHref(cid, lib, path,
place)`, which the route applies once) - **also for the loaded book, so a jump there opens the
player on the place**: that one jumps (`seekBook`) and plays on before the player opens on it with
no place to apply, a paused one too (fe#280: playing first sounded the old place until the route's
jump landed) - first pushing the book page under it with `viaBookPage` unless that page
is already the one on screen. A tablet or desktop, and every layout while the full player is
already on top (Up next's sheet over it; pushing `/player` over the open one stacked a second
player), plays the loaded book on (`seekBook` to `at`, so the Undo chip offers the way back,
resuming a paused one) or starts another in place under the docked bar through its own connection
once its chapters are in (`startBookInPlace`, at `at`). It rejects when the book can't be fetched,
so the caller can say so (`useJumpTo` toasts). A path that is not the book's own (a stale Up next
entry: a part path the server now resolves to the folder book holding it) whose book is the one
loaded starts nothing: `startBookInPlace` plays the loaded book on and takes both paths off Up next
(`playsOnLoaded`, fe#147; the player route's guard does the same on a phone), from Play now and the
car alike.

**Bookmarks and notes** (`src/components/annotations/`, the barrel exports only what outside
callers use; rules in the pure `labels.ts`, `drift-marker.ts`, `editor-model.ts`). Adding a
bookmark stays one tap: `addBookmarkHere` (the dock, the player, B) bookmarks the live place and
its toast offers **Add note** where the server has `annotations` (an older server can't edit the
bookmark it made); a book page's `AddBookmarkAction` does the same while that book is the placed
one (`selectPlacedBookKey`), else opens the editor at the listener's place (`usePlaceIn`). The
editors (`AnnotationEditorSheet`, one frame and one save runner for both kinds) open through the
player sheets: `usePlayerSheets().openEditor(request)` sets `open: 'editor'`, the request types
and `editBookmarkRequest` / `editNoteRequest` live in the neutral `src/lib/annotation-request.ts`
(so the sheet store and the components don't import each other), and the request carries its own
book, so it works for any book on any connection and is **never dropped when the playing book
unloads** (`dropsWithBook`: closing it would throw away what the listener is typing). Notes are
pinned to the listener's place when made; a note at 0 is a legacy one (older apps wrote every note
at 0), so `pinsOf` draws no pin for it (they stacked on 0:00 and pulled taps there) while the lists
still show 0:00. One row, `AnnotationRow` (`BookmarkRow` / `NoteRow`), and one section per book,
`AnnotationSection` (the book page's `BookmarksSection` / `NotesSection` and the companion's
tabs), with `chapterNamer` / `useChapterNamer` naming the chapter. Delete is immediate with an
Undo toast that re-adds the row (`useDeleteWithUndo`): another device and the pins agree at once
and nothing waits on a timer an app suspend could stop; the cost is a new id and date. A
"Fell asleep" marker is `isDriftBookmark`: label `fell_asleep`, or (no label: an older server, an
older bookmark) the sleep timer's note in ANY of the six locales, read from the i18n resources
(the note is stored translated at the time). A Quote renders italic in the body face inside the
locale's quote marks (`annotations.quoted`; Fraunces is not bundled). Small row actions and chips
take `touchTarget` (below).

**The Journal** (the You hub's Journal section, `/you?section=journal&tab=diary|bookmarks|notes`;
`JournalScreen` with `embedded` under the phone hub's title; the array-group route `journal.tsx`
still names it for older `/journal?tab=` links; `src/components/journal/`; `parseJournalTab` in
`journal-model.ts`). Entry points go through `openJournal(tab?)` (or `openYou('journal')`): the
hub's segment, the profile menu, the palette's Go to, and each book section's `JournalLink`. It lists EVERY signed-in server's lists, each through its own connection and gated
on its own flag (`useJournalSources`): one infinite query per server and list through
`useInfiniteQueries` (`src/lib/use-infinite-queries.ts`, TanStack has nothing for a growing list of
infinite queries; one `InfiniteQueryObserver` per query hash), merged by `mergeNewestFirst`
(`merge-model.ts`: a k-way merge of the newest-first heads, cut at the hold-back boundary, the
newest oldest-loaded row of any server with more pages, since anything older could still have a
newer neighbour on that server's next page; a loading, failed or unsupported server never holds
the others back). The Notes list is held back (`enabled: false`) until its tab first opens; the
Diary shows none. **Sessions** (`src/lib/listening-sessions.ts`, shared with the book page's
History tab so the two agree): spans of the same book on the same server join while the pause is
under 10 minutes (`SESSION_GAP_MS`) and the positions are contiguous (a seek starts a new one),
placed on local days. **Drift strips**: `matchDrifts` (`diary-model.ts`) pairs each drift bookmark
with the session it ended (same book, made just after, near its end); with this device's drift
record still kept (`useDriftRecords`, read once) the strip offers "Jump back N minutes", and the
jump spends the record (`takeDrift`) so the strip then offers the bookmark, never a second jump.
**Export** (`use-journal-export.ts`, pure formats in `export-format.ts`): CSV (RFC 4180, a UTF-8
BOM, CRLF, `csvField`'s formula guard so a shared file opened in Excel never runs a note) or
Markdown grouped by book; native writes a file and opens `expo-sharing` (`export-save.ts`), the
web downloads it (`export-save.web.ts`) or copies the Markdown; only servers with `annotations`
are asked, at most 10,000 rows.

**Downloads page and automatic downloads** (`src/components/downloads/`, `src/downloads/`):
- **Keep the next books ready** (`keepAhead`: Off / 1 / 2 / 3, default Off; Downloads page, Settings
  and the series page bind the one setting through `rules-card.tsx`'s exports). The pure planner
  (`keep-ahead.ts`) takes the next N books after the loaded one (Up next first, then the series),
  obeys the network rule (`autoDownloadNext`), starts them in order and stops before free space would
  drop under max(1 GB, 10%) (`reserveBytes`; one at a time when the room is unknowable). The
  controller (`keep-ahead-controller.ts`, started once from the root layout) gathers the inputs,
  acts through `plan-runner.ts` (shared with the latest episodes, next entry) and waits a moment
  after the book changes, so the store's own download of the book you start always goes first; it
  never changes the playback store. Its reads can wait for the network (a held query), so it asks
  the network rule again right before each book starts (`startOne`): a plan made on Wi-Fi never
  starts on the mobile data that came back. A queued one can wait for long, so the store asks it
  once more as its turn comes (`turnedAway` in `runOne`, fe#718), and whether this setting is
  still on (Off only: a lower number leaves what is queued): a no drops it unmarked, and its
  planner plans it again once Wi-Fi is back or the setting is on. The book you start and the listener's own are
  never asked, nor a waiting next book they start or ask for (it takes that origin). After held
  reads, the controller checks the loaded book and settings before publishing slots or downloading.
  A book change schedules a plan for the new book. The store asks the rule for the book you start
  once, as it starts, so a next book started on mobile data stayed undownloaded: while it is still
  the loaded book, the first plan the rule allows gets it before the next ones (`askStarted`,
  fe#732). It stays a `keep-ahead` download, so its turn asks the rule again; one turned away for
  room is asked for again when the registry changes, like the next books; one cancelled, removed,
  failed or finished is not asked for. A book it had not planned never is.
  A setting or the network that changes also says at once what the books planned last mean now
  (`restateKeepAhead`, no reads, starts nothing): the plan it asks for can be held for the network,
  and the page went on saying "downloading" (fe#468).
  Both planners plan on `onNetworkChange`, which speaks only when the type, the connection or
  whether it reaches the internet changed: Android reports the same network again about every 3 s,
  and each report put the 4 s settle off again, for up to 40 s after launch (fe#721). Another
  Wi-Fi or a VPN can read as the same network, so both also plan once a server that was down
  answers again (`onReconnect`). Until a plan has read what there is to keep, the status is
  `unknown` and its line says nothing.
- **Keep the latest episodes** (`keepEpisodes`: Off / 1 / 3 / 5 per show, per device, default Off,
  fe#279; the rules card and Settings, only under `useDownloadsOffered`). Each followed show's newest
  N episodes that are ON their server are kept here; the app never asks a server to fetch one for it
  (the store's `download` refuses an absent episode for the origin `episodes`, and streaming an absent
  file starts a fetch). As its turn comes, `turnedAway` asks more of an episode than the network
  rule (`latestMayRun`): the setting and the item (one that can't be read counts as absent),
  always read afresh for one that waited behind another; one that starts as it is queued goes on
  the item its planner just read. A no drops it unmarked, and it is planned again once it may go.
  A 404 or 503 from its stream asks once more, for a file that went in between. The pure rules are
  `latest-episodes.ts` (which episodes, `latestWindow`; what goes, `outdated`) around the books'
  `planKeepAhead`; `latest-episodes-controller.ts` reads and acts through `plan-runner.ts`, so the
  network rule, the reserve, the decline mark and "a failure is never retried" are the books' own.
  - A finished, declined or failed episode keeps its place: no older one is pulled in for it. One
    kept here goes on counting after its server let the file go, and a finished one also once it
    is pruned (`latestByShow`).
  - A list can say an episode is on its server after its item says it went: the cached lists are
    marked (`markEpisodeGone`), which plans again without it, so it is not asked for over and over.
  - **Only origin `episodes` is ever pruned** (`useDownloads.prune`, which checks the entry again and
    leaves no decline mark): one finished, beyond the latest N, or of a show no longer followed;
    never one with a place in it (the server's row or this device's newer record), loaded in the
    player, being transferred, or another tab's. While a newer one is still to come (Wi-Fi, its turn,
    a failure) the newest older one stands in for it, so a phone away from Wi-Fi is not left with
    nothing; for lack of room it goes first. When the twenty newest rows are full and hold fewer
    than N on the server (a daily show, its Bridge off), older ones keep the places left
    (`beyond`). The listener asking for one (Download, Retry) makes it theirs
    (`origin: 'listener'`).
  - The starts can take long (each reads its item, asked once and never held for the network: the
    run holds every other tab's plan back), so what goes is decided on the listener's places read
    again after them (`withPlacesNow`); a server that can't give them keeps everything.
  - **Tabs of the web player share the downloads**, so they must not undo each other: the number,
    `autoDownloadNext`, `keepAhead` and `autoDownloadEpisodes` are followed across tabs
    (`followDownloadSettings`, a root service; the only settings that are; fe#719: off in one tab
    is off in all; it takes what is stored as it starts, as a tab loads its settings before its
    services), one tab plans at a time (`inOneTab`), a kept episode newer than this tab's list has the list read again (`keepsLater`),
    and listening still to be sent (`pending`, a span another tab has open) counts as a place.
  - Per connection: another server's episodes, one that could not be read, and another person's
    (only the active profile's connections are planned, none in kids mode) are left alone. A show
    whose list failed loses only its finished ones.
  - Off, or with `autoDownloadNext: 'never'`, it asks nothing, arms no timer, watches only the
    settings and removes nothing. It never polls: it plans on the settings, the person listening,
    the registry, `/me/podcasts` or an episode list read again or marked to be (a follow made with no
    screen up that reads them), a finish in the progress list, the network, a server answering
    again after it was down and the app coming back in front (which marks the whole cache stale: a show's list younger than five minutes is still
    taken as it is unless another list of the show says something new, `newestEpisodes`).
- **The session decline mark**: cancelling or removing a download marks it declined until the app
  restarts (`isDeclined`, memory only; in every open tab of the web player, `tellTabs`); automatic
  downloads skip it, a listener's download lifts it. The next books hear of it (`onDeclined`), as a
  book only planned (a "Waiting for Wi-Fi" row) is in no registry: its row goes at once
  (`dropDeclined`, fe#732), before the next plan.
- **One choke point**: `useDownloads.download(..., origin)` applies the automatic rules itself for
  the `auto` (the book you start), `keep-ahead` and `episodes` origins: the decline mark and the
  reserve (`roomLeft`). Callers just ask with their origin; the listener's own download is never
  held back. It resolves what it did (`DownloadOutcome`). **Whose goes first** is `turnOf`
  (`types.ts`), read as each turn comes (`takeNext`) and by the Downloads page's list: the book you
  start, the one started last first (a next book still waiting becomes that when it is started,
  `goesNext`), then the listener's own, the next books and the latest episodes, each in the order
  asked. An open page follows a change of that order by `listSignature`, not `statusSignature`: the
  download still waits, only its origin and time change. For lack of room, what was planned ahead
  (`isPlannedAhead`) and still waits makes way for an automatic download that goes before it
  (`makesWay`): it steps aside, unmarked. A plan therefore doesn't count those bytes
  (`pendingFor`), so waiting episodes never make the next book read `no-space`. A planner plans
  again at once around a book the store turned away (`unavailable`: web transcode, one set for every
  planner; `tooBig`: no room until the registry changes, each planner its own, since what makes way
  depends on who asks; `declined`: asked no more in that run), so its status line never stays on
  "working" for one that will not start.
- **Kept files**: a failed download keeps the files that finished (classified cause in
  `failure.ts`, `failure.kept`), and a retry fetches only the rest. A download is cancelled (entry
  and folder dropped) only when its own signal aborted (`cancel`, `remove`, a removed connection),
  never by the error's text: Android reports a dropped connection as "Software caused connection
  abort", a failure like any other. `runOne` lists each finished file
  in the saved entry as it lands, and launch (`reviveEntry`) keeps a failed or interrupted download
  with the listed files still on disk (an interrupted one says the app closed, or on web with
  every file saved that only the offline check was left, `unservable`). A downloaded book with
  some of its files gone is kept the same way, as a failure holding the rest (`missing`, fe#158),
  so Retry fetches only the gone ones (one planned ahead, `isPlannedAhead`, is dropped with its
  folder instead: a planner never retries a failure, and plans a dropped book again). At launch a
  kept file is found by the index its stored name says (`storedIndex`, else its place in the list:
  `relocateEntry`). A retry reads the book's item and chapters afresh first (`download`,
  `fetchFailFast` with `staleTime: 0`: the caller's come from the query cache or the failed
  download's saved copy, which can still list a file the server removed; offline the read fails at
  once and the retry goes on the caller's), then takes a kept file by its path wherever the
  server's list now puts it
  (`retryPlan`, fe#158: a list that gained, lost or reordered a file fetches only the new ones),
  fetches each other file under a name no kept file holds (its index when free, else the next
  free number past the list), and keeps the kept files of the paths it never reached listed when
  it fails. One with no file left (most books
  are one M4B) stays as a row to retry from the start, its folder emptied (by `runOne` as it
  fails, by the launch that finds it cut short; the app's launch empties a row already saved
  with no file again, since an older app left its partial file until its own next launch,
  and the web's leaves it alone, fe#197), unless it was planned ahead (it is
  planned again); a downloaded book with no file left is dropped with its
  folder. While an identity move is pending an entry is kept exactly as stored. No storage format
  change.
- **Web**: the service worker now registers in the exported player even when the root layout loads
  after the page's load event (before, offline web playback never worked), and the download-support
  probe waits at most 10 s for a worker (it used to hang, offering downloads that couldn't play),
  and not at all once the registration failed or the browser has no worker (`sw-registration.ts`,
  fe#600: a private window), unless a worker already controls the page (a new `?lang=` worker
  URL fetched offline fails while the old worker still serves). Until the probe settles
  (`supportChecked`) the book's `DownloadControl` is a blank placeholder of its size and a
  book's actions menu offers no download; then an unavailable control opens a dialog with the
  reason (`webUnsupportedReason`, the Downloads page's words, `blocked` for a refused worker
  with none in control, or the transcode case's own).
  The probe starts with `hydrate`, and `download` waits for its answer (`probing`) and refuses
  (`unsupported`) while `supported` is false, so no byte is fetched for a download that could
  never play offline (v2.5.1 PLAYER-03).
- Removing a download asks first everywhere (`RemoveDownloadConfirm`, with the room it frees).
- **Podcast episodes** (fe#166, *Podcasts* above): the page lists downloaded episodes in their own
  "Podcast episodes" section (`isEpisodeEntry`, the show as the byline: `episodeShowTitle`), out
  of the books' groups and the "Ready offline" count (the storage bar counts both). An episode
  waiting on its server reads "Getting it on your server" (`serverFetchLabel`) in its row, the
  control and the progress line. The rules card and Settings both bind `autoDownloadEpisodes`
  ("Download podcast episodes when you start them"; it obeys `autoDownloadNext`, so Never means
  never).
- **Changed chapters**: a book's chapters can change on the server after it was downloaded (a
  rescan, a community chapter list, `chapters_source: "community"`). `startChapterRefresh` (the
  root's services) watches the query cache: a server answer for a downloaded book's chapters replaces
  `manifest.chapters` when its audio files are the ones on the device (`refreshedChapters`: same
  paths, same order, same sizes where both answers know them); otherwise the manifest stays (that
  is a new download). An answer that reached the cache before the book was downloaded (while its
  files did, or before launch's `hydrate`) is taken as it becomes downloaded (`withCachedChapters`),
  with where the book ends and its length, as every later answer (`withServedChapters`); never the
  manifest's own chapters (the store's seed), which name only the files on the device and would
  drop where a partial download's book ends (D3).
  The audio is never touched, and a queue already playing keeps its chapters until the book is
  next started. The same files in another order (server v2.4.0 plays them in natural order, "2-"
  before "10-") are taken **only by a start that loads the engine in that order**
  (`adoptStartedChapters`, from `playBook` once its load landed and it still owns the engine,
  and from the hot-swap when the download lands while that start's order streams; saved at
  once; a start given no chapters plays the download's own files and chapters), never
  from a background answer, and a start's answer in the manifest's own order is left to the
  background refresh: JS sees only what it loaded, not a book the Android service or a Cast
  receiver holds before `adoptLoaded` / the receiver adoption. So an offline start and
  Android's no-JS car start keep the manifest's order until an online start plays the new
  one; `adoptLoaded` reads the engine's own order (`LoadedBook.files`) and takes the server's
  chapters only when they are exactly that order, else reloads the engine in the manifest's
  (fe#134). A Cast adoption identifies the current file and the receiver queue by the stream
  paths in their content IDs. A complete order of known files supplies the track and chapter
  timeline. Sparse statuses can still name the current item by its receiver-assigned ID.
  Older statuses with no content ID keep the numeric index fallback. A status naming a file
  the rebuilt book lacks moves no place; a pause or a stop there leaves the book paused at
  its place, and the next play or seek loads it again there (`CastPlaybackService.onStatus`). The
  chapters carry the order (every queue over a download orders its files by them and finds each by
  path); `manifest.files` itself never moves, since a file's name on disk is the index it was saved under
  (`fileName`; `relocateEntry` keeps each saved file's own name at every launch, `storedIndex`). A place saved on the old
  timeline reads as moved once the new order is taken (as the server's re-index moves any
  whole-book place: no remap). A downloaded book whose chapters change gets its Android car play
  spec rebuilt (`car-controller.ts`).
- **Read-along offline** (`src/downloads/readalong-file.ts`): a download that saved the EPUB
  also saves the book's map as `readalong.json` beside it (`fetchReadalongFile`:
  `client.readalong`, header auth, checked; written through `engine.writeText` only once it has
  a `generated_at` and a sentence, so nothing is written or removed before a checked map is in
  hand), when the server serves maps (`cachedCapability(cid, 'readalong')`) and the book is not
  known to have only a stale one (`wantsReadalong`). Optional like the EPUB: a failure keeps the
  book, a cancel cancels it. The manifest marks it by `readalongGeneratedAt` (the file is read
  by name), counts its bytes (`readalongBytes`, in the entry's `bytes` and `totalBytes`; one
  progress step while a map is likely), keeps the sha256 of the ebook it was made from
  (`ebookSha256`, kept when the map is dropped: the EPUB stays), and its `book.readalong` names the map kept (`namingReadalong`): offline that book
  is the item's seed, and `readalongSource` reads the copy only while the book names it or no
  map. `startItemRefresh` (the root's services) takes the `/item` answers the cache holds
  when it starts and once the launch's `hydrate` has read the registry (the web starts it after
  paint; the store's seeds name the kept map and change nothing but a map the download could not
  fetch), then watches the server's `/item` answers for a downloaded book: another
  `generated_at` fetches the map again (a failed fetch keeps the copy
  and the manifest as they were) only if it was made from the download's own ebook (fe#193:
  `fitsEbook` against `ebookSha256`; a download that never kept a map asks only while the
  server's `ebook.size` is the one it saved: `fitsDownload`), so a map of a replaced ebook never
  joins the old `book.epub` and the matching copy stays, once per answer's map per launch
  (`readalongTried`). A map refused for another ebook is remembered (`readalongRefused`, its
  `generated_at`; cleared once a map is kept), so it is not fetched again on every launch; a
  map made again is (fe#202). No ready map drops the kept one (`readalongChange`; the book then
  says what the server said), except a stale one: the kept map was paired with the download's
  own EPUB when it was kept, and that EPUB never changes under it (a new copy is a new
  download), so it stays whatever size the server's ebook has now (fe#202).
  The Text tab reads it offline (`readDownloadedReadalong`, `qk.readalongLocal`, `networkMode:
  'always'`) with the EPUB on the device.
- **Offline companion** (`src/downloads/offline-meta.ts`): a downloaded book keeps its community
  metadata (asked by `canMatch`: `matchableById`, so a book with content generated on its server
  too, or a console match without ids by its `work_id`, fe#290; the `/meta` envelope, plus the
  previous work(s) the envelope doesn't hold) as
  `meta.json` beside its audio (`engine.writeText`: the book's folder on native, its Cache API
  prefix on web), so it is scoped by connection and deleted with the files. A download's book takes every
  match field an `/item` answer names that it lacks or names otherwise (`adoptMatch`, in
  `startItemRefresh`; `withMatchFields`, the list `matchableById` reads; a download that finishes
  takes them from the cached answer), so `canMatch` is right on a launch with no network, where
  the download's book is all it reads. A work the book did not name has its copy kept then
  (`keepForWork`): a download made before its server sent the `work_id`, or one kept as unmatched
  before a console match; a copy that names the work already stays (read from its file, no
  request). One book at a time across the downloads. The copy it had is marked in the same save as
  the id (`meta.rematched`, gone with the next copy kept): a keep cut short (the app closed, a
  request that failed) leaves it, and the next launch reads again a marked copy that does not name
  the book's work, as it does one a week old; no later answer would, the id being taken. Every
  keep first marks stale the cached `/meta` answers that do not name the work its book names
  (`staleMetaNotNaming` in `keepOfflineMetaNow`, no request of its own), and the launch does the
  same for a copy it seeds, so no keep saves an answer from before a console match as it is.
  **Not in the registry**:
  that is ONE JSON document rewritten every couple of seconds while a download runs, an envelope
  can be hundreds of KB, and AsyncStorage on Android / localStorage on web cap the whole store at a
  few MB; the registry carries only a marker (`DownloadManifest.meta`). The seeds fill exactly the
  keys the readers use (`qk.bookMeta`, its `includePrevious` variant when fetched that way,
  `qk.metaWork`, and the store's own `qk.item` / `qk.chapters`) through `seedQuery`: never over
  data the cache already holds (the `/meta` seeds alone also cover an answer read before the copy
  was, `overOlder`: a keep with `meta_bundle` reads only the `includePrevious` key, and the plain
  one the screens read would otherwise stay as it was read before, all there is offline until the
  next launch), dated by `savedAt` so an online screen still refetches on its own
  schedule, and kept for the session through `setQueryDefaults` (`gcTime: Infinity`; else a book
  downloaded an hour before the flight opens with nothing) until `releaseOfflineBook` on remove.
  Every reader first waits on the `metadata` flag, which a cold offline launch knows from the
  connection's kept `/server` answer (*The kept `/server` answer*: seeded by `bootstrapPlayback`,
  no longer by this restore; a pre-8c download's own copy inside its `meta.json` is carried over
  once when none is kept). The launch restore runs after first paint
  (`afterLaunch`), reads three files at a time, seeds the books before the server answers (so a
  gate it opens finds the data), then backfills downloads that kept none and refreshes copies
  older than a week (only servers with `metadata`; a failure keeps what the book had). A finished
  Bridge job has its book's copy kept again at once (`refreshKeptMeta` from `refreshAfterFinish`,
  fe#158), once per job: the manifest's marker records the job (`meta.job`), since every launch
  reads the job done again. Keeps run one at a time per download (`keepOfflineMeta`), so the
  answer read last is the one written last. The spoiler gate is unchanged: it still runs on the
  device.

Content routes are **flat** - `library/[libraryId].tsx` (re-exports
`src/components/library/browse-screen.tsx`), `book/[libraryId].tsx`, `account.tsx` -
and carry **both the connection and the library-relative path as query params**
(`/book/[libraryId]?connection=<cid>&path=<rel>`). The connection is NOT a
`/s/[connectionId]/` route segment: `router.push` (React Navigation's `linkTo`) can't
resolve a tap into a route nested under a dynamic layout segment - it lands on the
group's first child - whereas a flat route + query param pushes correctly (a direct URL
load worked either way via `getStateFromPath`, which is why the bug only bit in-app
navigation). Each content screen scopes itself to its `?connection=` with
`<ContentScope>` (its own local param); the content hooks read it via `useScopedCid()`.
Path helpers + the full rationale are in `src/lib/paths.ts`.

**Shell** (`src/components/shell/`): `useLayout()` (`src/lib/layout.ts`) is the one form-factor
switch - `phone` < 640, `tablet` 640-1023, `desktop` >= 1024 (pure `layoutFor`); never compare a
width yourself. It is a store over `Dimensions` that yields the class, so a consumer re-renders only
when the window crosses a threshold. Both platform layouts wrap their one navigator in `ShellFrame`
(`shell-frame.tsx`); the page column is `CONTENT_WIDTH` (`src/lib/layout.ts`). Phone: tab bar (native on iOS/Android, `PhoneTabBar` on web), each page's Stack
`header` is `PhoneHeader` (large title on a tab root, inline back named after the parent on iOS,
banners under it), the mini player in the iOS 26 tab bar's bottom accessory (`AccessoryPlayer`,
rendered twice by iOS - `regular` + `inline` - so it is stateless and reads the player store) or a
floating `MiniPlayer` card elsewhere (`ACCESSORY_SUPPORTED`): 56 pt, inset 8 from the sides and
`MINI_PLAYER_GAP` above the bar, `rounded-card` + hairline + `shadow-overlay` (Android elevation). Both
show the chapter, the book with its time left (`usePlayingTimeLeft`; the sleep countdown first while a
timer runs, `MiniPlayerSubtitle`), skip back, the `plain` `PlayButton` (spinner, Retry) and the
`ChapterProgressLine`; the accessory's narrow `inline` placement keeps cover, chapter and play. On native that card is ONE
`FloatingMiniPlayer`, rendered by the native shell (`native-shell.tsx`) as the shell frame's `phoneBottom` over
NativeTabs (never per tab stack: NativeTabs keeps visited tabs alive, so a card per stack ticked up to
five times), absolutely positioned on the native bar's measured `bar` edge, so it sits on the bar on
every tab and over pushed pages and a tab switch never remounts it; web puts its card on its own tab
bar. Tablet/desktop (web and native):
`TopBar` (64; mark + server line, Home/Library/Downloads/You, omnisearch, the Settings gear, `ProfileMenu`),
`SubNav` (50; title on a tab root, Back on a pushed page; tab roots leave their title to the
chrome; a tab root fills the rest with `SubNavSections` (its segmented sections) and `SubNavActions`
(contextual actions, keyed by id and ordered) from `tab-root-nav.tsx`, which publish into the
`useSubNav` store on tablet/desktop and render in place on a phone; published nodes render in the
sub-nav's tree, so they must not need the screen's context), banners, the page capped at 1480 (`CONTENT_WIDTH`), the `DrawerSlot` on desktop (Up next's drawer, below),
and `DockedPlayer` (84 minimum) whenever a book is loaded (nothing while the full player is on top, as for
the mini player and the accessory: `usePlayerOnTop`): the 3 px whole-book line, book + sync state
(`usePlaceSync`, shared with the full player's status line: sign in again > saved on this device
(offline, or saves queued) > synced / synced just now), `TransportControls size="sm"` over a chapter
scrubber with bookmark ticks (`usePlayingSegment`; the dock's one `usePlayingPins`), then
speed, sleep (`SleepTimerButton`, `useSleepPill`: `brand-soft` + countdown while running), bookmark
(`addBookmarkHere`), output (`canRoutePick`), Up next and expand. The player controls share one chrome
(`control-pill.tsx`: `pillClass` / `ControlPill`). What fits is decided by its MEASURED width
(`dockLayout`: every action only where it leaves the scrubber row `CENTRE_COMFORT` (440) wide, at
default text size from 1284 (fe#256; from 1144 at `CENTRE_MIN` before), the tablet set below, no scrubber
below 800; everything hidden is in the full player). Each side column is sized for its actions with the
sleep pill at its widest (a running "10:05:00" or "Keep going"): MEASURED from the second frame by
`DockActionsProbe` (plain views copying each set's pills in a clipped, zero-size, screen-reader-hidden
box; a place for Cast and Up next always; `dockSides`), with `SIDE_ALL` and `SIDE_TABLET` (px estimates
at the default text size, scaled with text) for the first frame only. The dock reserves the
transport's scaled width. When large
text leaves too little space for equal sides, the transport sits below the book and actions and the
row grows in height. From 800 the scrubber row never squeezes or hides its track: `SCRUBBER_MIN` (100)
plus its labels (`SCRUBBER_LABELS`, about 200 at the default size, scaled with text, so the two fill
`CENTRE_MIN` and the default layout is unchanged); where larger text leaves less between the side
columns, the transport and scrubber take their own row, `CENTRE_MAX` wide (wider where the text needs it),
or the whole row with the scrubber's times under its track where even that is too narrow (`labelsBelow`,
past about 4x on 800 to 1031). Stacked, the actions share their row with the book alone: every action
where the book keeps `BOOK_MIN` (grown with the text) beside them. The row stacks with keyed children,
so the middle column (and a drag on the scrubber) is the same element either way. The scrubber's arrow
keys and screen-reader steps skip by the listener's skip lengths (`Slider`'s `onStep`). At default text size (fe#244), the book and the actions are equal side columns (`flex-1 basis-0`, the same padding both
sides) and the middle column's width comes from `dockLayout` (`centre`), so the transport is centred on
the bar whatever the title, actions or sleep countdown. The one exception is `dockLayout`'s `centred:
false`, a bar of 640 to 731: with no scrubber row an equal side column, (width - 292) / 2, is narrower
than `SIDE_TABLET` (a running sleep pill reached the next-chapter button there), so the actions column
is content-sized and never shrinks (`shrink-0 basis-auto`), never narrower than the measured tablet
set (`minWidth`, so the transport stays put as a timer starts, counts and pauses), the book column takes
the squeeze and the transport sits off the centre; from 732 the columns are equal again. Stacked (the
transport on its own row), the actions share their row with the book alone: `dockActionsBounds` caps
them at the row less the cover, the book's padding (`BOOK_CHROME`) and `BOOK_TITLE_MIN` (`maxWidth`,
`flex-wrap`: a 4.5x running sleep pill puts Up next and expand on a second line), a cap never below
the widest sleep pill (the probe's pill row), and keeps the tablet floor only where it fits under that
cap, so a 4.5x bar of 640 to 800 never runs past its width (at 4.5x with a timer the title is very
short, fe#707). Before its first layout the bar
lays out for the window's width (`Dimensions`), never a guess by form factor: 1280 on a 1024 to 1143
desktop drew every action for a frame and mounted the Cast button; a hidden bar forgets its width
(and withdraws its edge), so it lays out for the window again when shown. The `UndoChip` floats above
the bar, inside the bar's side insets, over the transport (off the centre it moves to the middle
column's centre, a gap past the book column's measured end: the web's `onLayout` reports a size
change, never a move, and the middle keeps its width as the book takes the squeeze), and nothing in
the bar lays out around it (it
used to take room from the scrubber, which moved under the pointer that made the jump); while it shows
the dock's published edge includes its band, so toasts clear it. While the sleep grace card is open the
chip gives way, as in the full player (no chip, no band), so the card never drops when the chip
expires. Speed and sleep open through `usePlayerSheets`; the dock mounts no sheets itself (the shell's
one `PlayerSheetHost` does).
Route-driven side effects (search reset on leaving the Search tab, browse scroll memory) are
`useShellEffects`.
- **Seek lock** (fe#245, `seek-lock.tsx`; `seekLocked` in `src/stores/settings.ts`, kept): the
  padlock (`SeekLockButton`) is in the full player's header and, on a dock with the scrubber row,
  beside its transport (`dockLockBox`: absolutely placed in the room the centred transport leaves in
  the middle column, so `dockLayout`'s widths don't know it; none below 800). While it is on, what
  moves the place shows one hint toast and moves nothing, on every player surface: both seek bars,
  the timeline, the skip and chapter buttons, the companion's chapter list and a tapped sentence in
  its Text tab. The rule is in that file only: a button that moves the place is a `SeekPressable`, a
  slider spreads `useSeekLock()(name)` (`useSliderControl` then previews and commits nothing), and a
  move with neither goes through `useSeekMove`. **A new control that moves the player's place must
  use one of the three.** Locked, a control is announced as disabled with ", locked" in its name,
  but is never really `disabled`, which would swallow the press and its hint; on the web the
  attribute is set on the element (react-native-web turns `aria-disabled` on a button into
  `disabled`), and on Android, where that state switches the native view off and only its children
  take a touch, a locked button holds one child its own size. Live meanwhile: play, speed, sleep,
  volume, the Undo chip, a jump to a bookmark or note, the book page's own chapter list, the
  full-screen reader, the web's keys (`ownsArrows` gives them back the arrows over a locked slider),
  the lock screen, headphones and the car. Kids mode's player has no padlock and ignores the lock.
- **Full player** (`src/app/player.tsx` thin, `src/components/player/player-view.tsx`, pieces in
  `player-parts.tsx`, rules in `player-view-model.ts`): laid out by its MEASURED width (`playerLayout`).
  The cover washed into the background (`CoverWash` from the item's `cover_color`, else a neutral),
  breathing to 94% while paused; header (minimise, "Playing from <server>", series line, the seek lock's
  padlock, overflow `DropdownMenu`; on the web its buttons and gaps are px, not rem, so a large browser
  font leaves the titles their room at 320 px); chapter title (tap: asks for `chapters`, which the sheet host shows as the
  companion's Chapters tab on desktop and phone, the chapter sheet on a tablet);
  `PlayerStatusLine` (`usePlaceSync`, % of the book, time left) that becomes the `UndoChip`, gives its
  slot to the sleep timer's `GraceCard` (`inline`: in the flow, never over the controls) and fades
  while the seek bar's scrub/hover tip floats into it (`onTip`; while the chip holds the slot the
  bar draws no hover tip, `hoverTip`, since the click that made the chip leaves the pointer on it); seek bar (its times row hides under
  the timeline's tip the same way), compact timeline with bookmark and note pins (a tap on a pin lands
  on it), transport, actions (speed, sleep, bookmark, output, Up next on phone/tablet). The two
  scrubbers share `scrub-parts.tsx` (hover, `Playhead`, `ScrubTip`) and one `usePlayingPins` call; the
  timeline merges chapters like the Now card's `scaleRuns` but places each run by time (`runBox`, the
  mapping the playhead, taps and pins use). A scrub never lands on the book's very end
  (`scrubTarget`/`scrubGuard`: 30 s short, or a tenth of a book under 5 minutes, never inside
  the last `FINISHED_TOLERANCE` seconds), which would finish the book and take the Undo chip
  with it.
  The **companion** (`companion/`: Who's who, Story so far, Text, Chapters, Bookmarks, Notes,
  History) is
  a 420 column on desktop, inline under the controls on a tablet, a 78% sheet from chips on a phone
  (`CompanionChips`: Who's who, Story so far, Text while `useTextTab` shows the tab (fe#192),
  Chapters)
  (one row, a sideways scroller where it doesn't fit; the phone's column is a flex column whose cover
  slot takes what the rest leaves, `phoneCoverSize`, so the player fits without scrolling);
  opened on the tab last picked this session (`useCompanion`, never saved) where the book has
  it, else, once the lookup has answered, on the first with something to show (fe#599: Chapters
  for a book with no notes; never Text), which it keeps while that book plays there;
  gated by `useCompanionData` (the book page's `meta-gating` rules on the live position), one reveal
  per book and the "Just met" marks in `useCompanion`, the server's `attribution` on every community
block (`communityCredit`, Story so far's `recapMarks`; generated panels wear `GeneratedMark`,
Story so far its `recapMarks` chips, and Who's who / Story so far offer an admin `GenerateOffer`
under their empty state).
  Its Chapters list (`chapters-panel.tsx`) is a virtual `FlatList` in a sheet or the column,
  opened on the current chapter (`openingIndex` / `openingOffset` in `src/lib/list-opening.ts`,
  shared with the reader's contents). Inline on a tablet the page scrolls it, so a list past
  `INLINE_ALL_UP_TO` rows draws only the rows near the page's visible part (`PageRows`, fed the
  page's scroll by `usePageScroll`, `page-scroll.ts`), never a virtual list nested in the page.
  That window is iOS and Android only, and off with VoiceOver or TalkBack on (`useScreenReader`):
  then, and always on the web (which can't tell a screen reader is on; a virtual cursor and
  find-in-page reach only drawn rows), it draws every row, so a swipe never skips a spacer. Focus
  moved in order (Tab, Full Keyboard Access, Switch Control) is not detected and skips the rows
  not drawn. The list measures its place in the page in a layout effect (before the paint). A
  page mounted again (the tablet's after the desktop's) starts its scroll at 0.
  `CompanionRevealListener` (root layout) toasts "New in Who's who" on a natural chapter crossing
  only (`watchReveal` + `revealOnCrossing`: a pause, a buffer or a file change reported in two
  writes on the way still counts; a seek never does), reading the chapter at Who's who's own
  exact place (`selectLivePosition`) and never announcing anyone the saved place already shows,
  so the toast and Who's who agree; Show reads whether the player is on top when
  pressed. Unknown `metadata` counts as off for the companion, as for the phone's chips. **Sheets**: `PlayerSheetHost` renders `usePlayerSheets` (speed, sleep,
  chapters, the companion through `openCompanion(tab)`, Up next's `upnext`, the annotation editor
  through `openEditor`; bookmark/output are actions), deciding the form from its layout (the full player's MEASURED one), all through one
  presenter, `PlayerSheet` (`body` `scroll` or `fill`); one host in the full player and one in the
  shell (`ShellPlayerOverlays`, with the floating `GraceCard` where a toast would sit; it publishes a
  `grace` chrome edge, so the toasts lift above it), and `hostIsActive` lets the shell's stand back
  while the player route is on top. A book's sheet request (speed, sleep, chapters, the companion) is
  dropped when the book unloads, so the next book never opens it by itself (the editor, which
  carries its own book, stays: `dropsWithBook`). Only the top app shell
  (`useIsTopShell`) mounts these overlays, the palette, the shortcuts overlay and the keys. **Never
  stack shells**: a page of the app shell opened from a root route (the full player, the credits)
  goes through `pushInShell` (`src/lib/open.ts`; `useOpen` does it), never `router.push` or
  `router.replace`, which would put a second `(app)` over the first. Code that must know where the
  player is at a press reads `topRootRoute(currentNavState())` (`src/lib/root-stack.ts`) instead of
  subscribing with `usePlayerOnTop`. **Touch targets**: a rem is 14 pt on native, so a rem-sized
  control (`h-11` = 38.5 pt: the player controls) takes `hitSlop={slopTo44(rem)}` (`src/components/ui/touch-target.ts`;
  zero on the web for 2.75 rem), and a small one (a chip, a row's icon action) takes
  `touchTarget(h, w?)` there instead: a real 44 pt frame on native (`frameClass`: a slop grows the touch but
  not the frame, which the accessibility tree reports and device audits measure), a slop on the web; tests assert both with `expectNativeTarget` (`src/testing/touch-target.ts`). The
  sync line (`usePlaceSync`) counts only the playing book's server's queued saves and polls while
  playing (a 5xx save queues with the server still online). The player keys stand back over any open layer (`isModalOpen`: an
  `aria-modal` `Sheet`, or a Radix Dialog, AlertDialog, menu or select, which say so with
  `data-state="open"` and no `aria-modal`); Space stands aside for a focused control Space activates
  (`ownsSpace`: a button, a tab...) and the arrows for one that moves with them (`ownsArrows`: a
  slider...), so Space still plays and pauses over a focused scrubber. The scrubbers ignore
  gesture-handler's keyboard pointer (`PointerType.KEY`, a press at the centre it makes up for Space
  and Enter on the web), scrub only on a sideways drag (`activeOffsetX`/`failOffsetY`, `pan-y` on the
  web) and never commit a cancelled drag.
- **Previously on** (`home/previously-on.tsx`, rules in `previously-on-model.ts`): above the Now card
  when its book was last played 12+ days ago and a community recap reaches the listener (the Story so
  far gate); "Resume, with 30 seconds of overlap" (`resumeWithOverlap`) starts 30 s before the NEWEST
  saved place at its speed: the resume lookup (`loadInitialProgress`: the server, the local mirror and
  the offline queue, once `recoverOpenSpan` has brought the mirror up to a span a kill left, 2 s at
  most: `spanRecovered`) against
  Home's server row, since a start at an explicit position skips the store's own reconciliation. The card is dark in both themes through `ScopedThemeColors`
  (`use-theme-colors.tsx`), which also hands the dark colours to `useThemeColors` below it, so colour
  props (a Button's spinner, icons) follow the scope as classes do.
- **Command palette (web only)**: `CommandPalette` (`command-palette.tsx`), mounted once by the web
  shell on the Dialog primitive, opened by the omnisearch (web tablet/desktop; a native tablet's
  omnisearch still jumps to the Search tab and focuses it), ⌘K / Ctrl+K or `/` (`usePaletteShortcut`:
  never while typing in a field, over another dialog, or over the player modal; those guards are
  `useGlobalShortcut` in `src/lib/keyboard.ts`, shared with Up next's Q). `usePalette`
  (`palette-store.ts`) holds open and the query; the recent searches are the Search screen's
  `useRecentSearches` (`src/stores/search.ts`, persisted per device under `audiosilo.paletteRecent`).
  Which items show, the grouping, the arrow-key clamp and the shortcut test are the pure
  `palette-model.ts`; the Actions list is its `buildActionItems`. Content is only what exists: Actions
  (pause / "Resume <chapter>", sleep in 30 minutes, sleep at end of chapter - only with real
  chapters -, open the full player, Open Up next with the queued count - only where the queue's
  server has `queue`, through `openUpNext()` -, switch light/dark), Books from
  `useSearchAll` (debounced, `useDebouncedValue`; sources
  from `useSourceLabeller`; empty query: Continue listening from the cached `useAllProgressAll` with
  `refetchOnMount: false`, disabled while a query is typed, `isInProgress` shared with Home), Go to (the
  top bar's destinations, `TOP_BAR_TABS`, already filtered to what this browser can do, then Your
  listening, Year in listening, the Journal and Settings: `buildGoToItems`). A book opens
  with a plain push, so it lands in the current tab. With a query it also lists Series, Authors,
  Narrators and Characters (three each) from the Search screen's model (below), and counts the
  characters not met yet in a note row that is not an option.
- **Up next** (`src/components/upnext/`, capability `queue`; nothing renders while `/server` is unknown):
  the desktop drawer in `DrawerSlot` (open by default, 300-480 wide by its left edge, both remembered
  per device in `up-next-store.ts`) and the same `UpNextPanel` in a player sheet on tablet/phone
  (`usePlayerSheets`' `upnext`, rendered by `PlayerSheetHost`). Entry points: `UpNextButton` in the top bar, the dock and the phone header
  on tab roots; Q on the web (`useUpNextShortcut`); `openUpNext()` / `toggleUpNext()` for anyone else. It
  shows ONE connection's queue: the loaded book's, else the default (`queueConnectionId`). Every write keeps
  hidden rows: a reorder (grip drag via gesture-handler, arrow keys on the grip or Alt+arrows, screen-reader
  Move up/down) is a positioned add with the visible index. A live drag holds the order it
  started with through a queue refresh (the web cancelled a drag whose row React moved), drops
  the entry into the latest queue beside the row it was dropped against (`dropIndex`: the
  nearest still queued if that one went; put back on its own slot, nothing moves), and
  cancels if the entry disappears. Clear is
  exact-path deletes with one Undo.
  Play now goes through the shared `usePlayBook` (below). Web
  desktop covers (`CoverTile`) are HTML5 drag sources (`drag-source.web.ts`) for the drawer's drop zone,
  which takes only a book from the queue's own server. The queue's head is what plays next
  (`resolveUpNext`: the queue, then the server's `next_book`, then the folder); the footer switch is
  `autoPlayNext`. Q closes the sheet it opened (the sheet carries `layer="upnext"`, which
  `useGlobalShortcut` does not count as a blocking layer). A row or a suggestion opens its page
  through `useOpen`, which from over the full player lands in the shell underneath (`pushInShell`).
  Pure rules: `up-next-model.ts`.
- **Search** (`src/components/search/`, the `(search)` tab): the field, then recent searches (ONE list
  with the palette, `useRecentSearches` in `stores/search.ts`, key `audiosilo.paletteRecent`) and
  Browse cards (the selected library's counts, opening the Library modes), or the grouped results
  (`useSearch`, shared with the palette): books from every server (`useSearchAll`, deduplicated;
  each server is asked for `SEARCH_LIMIT` (50), and a full answer reads "50+" in the heading and
  the Books count, its toggle "Show the first 50": `booksCapped`, fe#615),
  series/authors/narrators matched on the device against every library's browse lists
  (`usePeopleSources`, `browse_people`; a series result is the Library's `SeriesCard`, whose mini
  shelf fetches that series' books only once the card shows, batched with the other cards), and characters only once met (`useCharacterSources`: the
  community characters of the newest 8 started books on `metadata` servers, each gated by the
  listener's place in THAT book with `meta-gating`'s rules, chapters fetched only for unfinished
  books with characters, "from the start" until they arrive). The pure `search-model.ts`
  (`matchNamed`, `matchCharacters`, `listeningIn`) is where spoiler safety lives: an unmet character
  is only ever counted ("2 more matches after your place in the book", i18next `_one`/`_other`), never
  named, also not via an alias, and a name met in any book is not counted again. Failed capability,
  library and listening-progress reads surface the group's failure; Retry asks those failed reads
  again along with its result queries, preserving successful servers' cached data. The server's
  search never looks in a podcast library, so with one connected the empty state says no books
  are called that and where the shows are (`noBooksTitle`, server#666), never "nothing on your
  servers".
- **Profile menu** (`profile-menu.tsx`, tablet/desktop top bar): each server with its state
  (`serverStatus` in `src/api/reachability.ts`, also the top bar's server line and the dock's
  saved-locally line: needs signing in again > offline > signed in as), opening its account screen;
  Add a server (`/connect?add=1`; not on the served player, `onlyOwnServer`); the Journal; Settings;
  the account on the default server; a light/dark switch. Phone keeps these in the Me tab's You hub.
- **Toasts** clear the bottom chrome: each piece publishes its measured TOP edge (distance from the
  window's bottom) into `useShellMetrics` with `useChromeEdge` - `bar` (the web tab bar by layout; the
  native bar from the tab stacks' layout: iOS's bottom inset there, Android's gap between the page's
  and the shell frame's bottoms, both from `measureInWindow` (`nativeBarEdge`; Android's
  `measureInWindow` is offset by the status bar under edge-to-edge, so comparing with the window
  height made the bar a status bar too tall); each stack publishes only once it has measured),
  `mini` (the floating card: bar + its height), `accessory` (the iOS 26 pill, measured in the window),
  `dock`, `grace` (the sleep timer's floating card, above the rest while it shows) - and the root `ShellToastHost` passes `<ToastHost bottomInset>` from the pure
  `toastBottomOffset` over `bottomChromeTop` (the highest piece; one fallback before the first layout;
  tablet/desktop with nothing loaded and over a root modal: just above the home indicator). Over a
  phone's full player under large text they sit below its header instead (`toastTopOffset`, the
  header's bottom edge published by `PlayerView`, `setPlayerHeader`): there the toast and the
  controls both grow, and one at the bottom covered the play button (fe#724). Scrolling brings the
  transport row up under the header, so the toast goes to the side of the row with more room
  (fe#740): `TransportSide`, always around the row (a wrapper that came and went would drop the
  keyboard focus on it) but `on` only on a phone under large text, works it out from the row's
  place in the page (`useOffsetInPage`) less the scroll and publishes only the answer
  (`playerTransportHigh`), so a scroll writes and renders nothing until the side changes. Not
  while one of the player's sheets is open (`usePlayerSheets`): there it covered the sheet's title
  row and Close.
  The web mini player sits on its tab bar through a `100%` bottom offset, no measured height. The
  accessory renders nothing on tablet/desktop (iOS mounts both placements behind the hidden bar).
- **The device's online signal** (`src/lib/device-online.ts`): `useDeviceOnline()` / `watchDeviceOnline()`
  say whether the device has a network at all, never whether the internet answers: the browser's
  `navigator.onLine` on the web (read at start, then on its `online`/`offline` events), expo-network's `isConnected` on native
  (`isInternetReachable` is not read: a phone on Wi-Fi with no internet still reaches a server
  on the LAN, and calling it offline hid Retry and the Library, fe#202; unknown counts as
  online, a network Android can't name (`type: UNKNOWN`) included, and the first read never
  undoes a change the listener told before it landed). `isDeviceOnline()` returns
  undefined while the native network is unknown: before the first reading, and again once
  the last watcher leaves. The player's app watches while a book is loaded and
  `NETWORK_WATCH_LINGER_MS` after (`store.ts`, `watchNetworkWhileLoaded`, fe#468: a book's end
  unloads it before the next one starts in place), so the reading outlives the screens when
  playback goes on with the app's UI gone (Android's activity closed). A downloaded book
  waits up to 750 ms for the first reading, then uses its manifest if the reading is still
  unknown (its queue too, as offline); a start asked meanwhile takes over by its whole start (the same book from
  another place, or again after another book, included: `startBookInPlace`, fe#468), and one
  of the same book ends as the start that took over does. Its resume still asks the
  server's place then, within `DOWNLOADED_PLACE_WAIT_MS`: only a known "no network" skips
  that read, and the start begins that read beside its own (`readPlaceEarly`). Other API
  requests can proceed. An iOS one-shot negative at its five-second timeout leaves
  the state unknown. An HTTP response during a reading can correct its probe (one heard
  while nothing watched never hides the next reading's), and an offline monitor event
  takes precedence over a request finishing in flight. On every platform the same source drives TanStack's `onlineManager`
  (`onlineManager.setEventListener(watchDeviceOnline)` in `provider.tsx`; on the web it replaced
  TanStack's own window listeners, which start online and hear only the events, so a cold launch
  with no network asked every read and failed it, fe#271), so queries pause
  with no network and resume when it returns: a screen must
  treat `fetchStatus: 'paused'` / `isPaused` as "offline", not as loading, and a read that has
  to settle whatever the flag says uses `networkMode: 'always'` or `fetchFailFast`: a read with
  a copy on this device to fall back to is one (`useBookProgress`'s mirror: held, it never runs).
  **Writes are never held on native**: the query client's `mutations` default there is
  `networkMode: 'always'` (`provider.tsx`), so a bookmark, note, rating, queue, collection or
  progress edit made with no network fails at once with its screen's own error (the form still
  open), as before the flag existed. **"At once" is the API client's**: in the app,
  `ApiClient.send` throws the `NetworkError` of no answer, unsent, while `isDeviceOnline()` is
  false (a sent one waited out its timeout on iOS in airplane mode: a bookmark's error 20-30 s
  after the tap, a downloaded book's resume lookup holding its start). Every request path gets
  it (queries, writes, `fetchFailFast`, the save loops, the car's kept bookmarks, which keep a
  `NetworkError` like any no-answer); unknown counts as online, so a LAN server is never
  refused. The web leaves it to the browser, whose fetch fails at once offline. A held mutation lives only in memory: Save
  spins, and the write is gone if the app is closed before the network returns. The web keeps
  TanStack's default (a write waits for the browser to come back online); a write that must
  work offline on the web too says so itself (`useMarkFinished`).
  A held request neither fails nor marks its server down, so a surface that says "offline" asks
  this signal too, not reachability alone (Search's results, `usePlayableHere`). Whether one
  SERVER answers is `src/api/reachability.ts`, a different question. In a test that mocks this
  module, spread `jest.requireActual` (the provider imports `watchDeviceOnline`).
- **Offline states** (`src/lib/offline-state.ts`, `src/components/layout/offline-state.tsx`): one
  rule says what a read with nothing to show is, `offlineState({ waiting, failed, deviceOnline })`:
  `'offline'` while it waits for the network (`paused`) or failed with no network on the device
  (a reload offline sends the request before anything knows), `'failed'` when it failed with a
  network (the server's fault: say so, with Retry), else null (loading, or loaded). Home's hero,
  the Library's server state, Folders (per server), Books mode and the read-along map all ask
  it; a signed-out refusal is decided before it (never "offline"). A page or a list over ONE
  query asks `useUnreadQuery(query)` (`{ data, isPaused, error }`: null once it holds data, so a
  kept answer always shows; `failed` for an `ApiError`, the server's own answer, so the screen's
  sign-in or not-in-library state stands whatever the network did since) and checks it
  **before its skeleton**: a held query stays `isPending` (and `useAllLibraryBooks().isLoading`
  counts it; a page over that list asks `useUnreadBooks(list)`, where a list read to its end
  with no book in it counts as read), so a skeleton drawn for that never ends where the screen
  used to fail with a Retry. The Library's Series, Authors, Narrators, Collections and Shows
  modes, the series, author / narrator, book, episode, collection, show and folder pages, and
  a book's bookmarks, notes and history sections all do, and so do the Signed-in devices and
  household members sections (a member card's devices too, as one line), Listening in the
  house (a server's flags held or failed with no network: `useDeviceOnline`, since
  `useCapabilitiesAllRead`'s `failed` names both), Your listening
  (both of its reads) and the Year story
  (`useYearStory`'s `offline` status: a held streak or goal is left out, like a failed one,
  and once told the story stays told while they are asked again, so it never restarts at its
  first card). A capability-gated read whose flag is unknown because its `/server` read is
  held (or failed) with nothing kept takes that read's state (`useCapabilityQuery`:
  `isPaused`, or `ServerReadError`, whose cause belongs to the gate. A gated resource's own
  404 therefore still means gone. An access refusal shows sign-in or the proxy's notice
  (`refusedServer`: a 403 on the public `/server` is always something in front of the
  server; the proxy's notice gives way to sign-in once the connection needs it; its Retry
  asks `/server` again, and the connection's failed reads on screen: a list the proxy refused
  while `/server` got through is never asked by `/server` answering). A list over every server (the Journal's, Upcoming) names its own read
  refused for a revoked token or by a proxy the same way (`refusedRead`), never as a server
  that didn't answer, and draws no "couldn't load" card when every failure is one (fe#461).
  Refetch asks `/server` again with the caller's options. Mounting a second gate after a
  failure keeps the failure until an explicit retry or a refresh (fe#270); the foreground
  refresh drops a failed `/server` nobody watches (`forgetUnobservedServerFailures`), so the
  next screen asks. A section that keeps a list checks `isError` with
  `!data` too: a failed re-read keeps what it holds. Favourites (its page and the Folders
  row), Home's See all and Home's Recently added, with no row to show, ask
  `useUnreadAll({ rows, offline, error: unreadError })` of their fan-out (`offline`: a
  server's list held with nothing kept, `anyHeld`; `unreadError`: the first failure with
  nothing kept, never the fan-out's `error`, which counts a failed re-read of a kept list
  too, so a list kept with nothing in it stays "none"), so one server's empty answer is not
  "none" while another's is held (nor is its progress with no finished book "none
  finished"), and a held list wins over another server's failure, a refusal included
  (fe#271); the Collections mode's Favourites card and the Favourites page's header say no
  count then. Home says it is offline once: the hero's `NowOffline`, no Recently added
  error with Retry, no servers pill (`Greeting offline`); the hero's error is of
  `unreadError` as well, so it shows only when `useAllProgressAll().failed` names a
  server: with one of several failing while another answered, the error names it and
  Retry asks only the failed. The
  top bar's server line says plain "Offline" where downloads are unsupported
  (`shell.profile.offline`). Up next offers Reconnect first when the queue's server needs
  sign-in, including while its read waits offline with a kept list. An unread queue has no
  "Nothing queued" subline. The library picker names the server it waits for
  (`library.picker.waiting`) while signed in. The Journal's tabs ask
  `unreadSources` (a source held for the network is `waiting`, and so is one whose `/server`
  flag is). A page whose failure is `LoadFailedNote` (book, episode, folder) hands it the hint
  (`offline`), so the sign-in state still comes first. A new screen with a skeleton does the
  same. A server that isn't answering while the device has a network (fe#603,
  `src/lib/server-away.ts` `useServerAway`: the server marked down by reachability and the
  failure no answer of its own, a gateway's 502 or 504 included) is no "Could not load"
  either: the book and folder pages hand `LoadFailedNote` `away` (`ServerAwayState`,
  `src/components/layout/server-away.tsx`: "<server> isn't answering", the page loads again
  once it answers, no Retry: `onReconnect` reads the server's queries again). The folder page
  keeps a listing read before under `ServerAwayLine`; the book page shows the book as a list
  this device keeps names it (`listedBook`, `KeptBook`). Only once reachability marks the
  server down: a single failed read whose check found it up keeps its Retry. The
  surface is `<OfflineState hint>`: the offline icon, `common.offlineTitle`, and the caller's
  hint, to which
  `useOfflineHint` adds `common.offlineDownloads` only where downloads exist
  (`useDownloads.supported`: not on a plain-http web origin, fe#179). Write a hint without the
  Downloads sentence and never a second "You're offline" title; `common.offlinePage` and
  `common.offlineList` are the hints of a page and a list with nothing more to say. With no
  `hint` it is the title alone, for a section of a page that is on screen (a downloaded book's
  bookmarks: nothing sends the listener to Downloads). A surface with server actions over a
  read (Add to collection, Share, the Generate and Make read-along estimates, Find shows)
  asks `useDialogRead(query)`: its `unread` as above, and `offline` (no network, or the read
  held) keeps a kept answer on screen, says why in a line, and disables the actions,
  keyboard submits included, with no Retry (fe#271).
- **The kept `/server` answer** (`src/api/server-snapshots.ts`, fe#211): each connection's last
  `/server` answer is kept on the device (`OFFLINE_SERVERS_KEY`, one document by connection id, in
  `SCOPED_STORAGE_KEYS` and the identity migration) and is the ONE copy of a server's facts for a
  launch that cannot reach it. Kept on every answer a request gets (`watchServerAnswers`, a
  query-cache subscription: a `setQueryData` seed is `manual` and is never written back; an
  answer that says what the kept one says is not rewritten) and on one read outside the cache
  (`keepServerAnswer` rechecks the request's address and the answering identity before
  confirming an outbox rollback; `keepServerFlag` sets one flag a request proved); seeded into `qk.server(cid)` at launch (`restoreServerSnapshots`, awaited
  in `bootstrapPlayback` before any screen; dated `savedAt` so the first observer still asks
  again, `gcTime: Infinity`, never over an answer the cache already holds that is no older);
  forgotten with its connection. Every gate (`useCapability`, `cachedCapability`,
  `fetchCapabilities`) therefore holds, offline, the flags it held when last online. Never keep
  another copy of a flag beside it; a flag nobody has read stays unknown and its reader decides
  what unknown means (listening sync: on).
- **Banners**: `OfflineBanner` takes the page's connection as a prop (each phone header its own
  route's `?connection=`, the wide `WideTop` the focused page's). Like the top bar and its
  profile menu, it uses `serverStatus` with the device's network signal. A server that
  needs sign-in gets the reconnect banner. For the other servers, going offline on the
  device shows the offline message immediately, including before a reachability check.
  With a network, the banner names the one server down (only the listening person's
  servers), or says "Some servers offline" when several are down.
