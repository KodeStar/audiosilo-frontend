/**
 * TypeScript mirrors of the audiosilo-server JSON API shapes
 * (github.com/kodestar/audiosilo-server). Content is addressed by
 * (library_id, path) - never a database id.
 */

export type Capabilities = {
  admin_ui: boolean;
  web_player: boolean;
  transcode: boolean;
  upload: boolean;
  websocket: boolean;
  /** Whether the server supports user-minted, named API keys (`/auth/tokens`).
   * Absent on older servers - treat missing as false and hide the management UI. */
  api_keys?: boolean;
  /** Whether the server enriches books from the community metadata service
   * (`/libraries/{id}/meta`). Absent on older servers - treat missing as false and
   * skip the enriched-metadata section entirely (progressive enhancement). */
  metadata?: boolean;
  /** Whether the server can export a library's book list for meta.audiosilo.app
   * (`/admin/libraries/{id}/export`, admin console only). Absent on older servers -
   * treat missing as false. The player does not consume it; the type mirrors the
   * wire so the contract stays complete. */
  export?: boolean;
  /** Whether GET cover accepts `?size=160|320|640` (a cached JPEG thumbnail; see
   * {@link CoverSize}). Absent on older servers - treat missing as false and request
   * the full art (an older server ignores `size` and sends it anyway). */
  cover_sizes?: boolean;
  /** Whether the browse lists exist: `/libraries/{id}/authors|narrators|series` and
   * the `narrator=` filter on `/libraries/{id}/books`. Absent on older servers -
   * treat missing as false and never request them. */
  browse_people?: boolean;
  /** Whether books can be in several series: `series_list` on a {@link Book} in more
   * than one, and `memberships=1` on `/libraries/{id}/books?series=` and
   * `/libraries/{id}/series` to match and count a book in every series it is in.
   * Absent on older servers - treat missing as false (main series only). */
  series_memberships?: boolean;
  /** Whether `/libraries/{id}/series/books?name=...` answers the first page of several
   * series' books in one request ({@link SeriesBooks}). Comes with `series_memberships`.
   * Absent on older servers - treat missing as false and ask `/libraries/{id}/books`
   * once per series. */
  series_books?: boolean;
  /** Whether the server resolves what to play after a book (`/libraries/{id}/next`,
   * {@link NextBook}). Absent on older servers - treat missing as false and keep the
   * client-side folder-sibling fallback. */
  next_book?: boolean;
  /** Whether `/libraries/{id}/meta` honours `include=previous` and `spoilers=hide`.
   * Tracks `metadata` (off when enrichment is off). Absent on older servers - treat
   * missing as false: such a server ignores both params and sends the full envelope. */
  meta_bundle?: boolean;
  /** Whether the server serves community covers itself
   * (`/libraries/{id}/meta/cover`, `client.communityCoverUrl`): a JPEG
   * thumbnail of a `cover_url` the book's `/meta` envelope hands out. Tracks
   * `metadata`. Absent on older servers - treat missing as false: the web player
   * can't load a cover from its own host (its CSP takes images only from the
   * server), so it shows the placeholder; native loads the `cover_url` directly. */
  meta_covers?: boolean;
  // The user-state flags below (player redesign Phase 1b) are all absent on older
  // servers: treat missing as false and never call the routes they gate.
  /** Whether the server keeps an Up next queue per user (`/me/queue`, every method;
   * {@link QueueEntry}). */
  queue?: boolean;
  /** Whether the server keeps personal collections, shareable read-only with named
   * users (`/me/collections/**` and `/me/share-targets`; {@link Collection}). */
  collections?: boolean;
  /** Whether the server keeps a 1-5 rating with a note per book
   * (`/libraries/{id}/rating` and `/me/ratings`; {@link Rating}). */
  ratings?: boolean;
  /** Whether the caller can edit their own progress (`PATCH /libraries/{id}/progress`,
   * {@link ProgressEdit}: mark unfinished, set the started/finished dates) and progress
   * responses carry `started_at`/`finished_at`. */
  progress_edit?: boolean;
  /** Whether the server reports the caller's own listening: `/me/stats`
   * ({@link UserStats}), `/me/listening` ({@link MyListening}) and `/me/goal`
   * ({@link ListeningGoalStatus}). */
  user_stats?: boolean;
  /** Whether the caller can list and sign out their own devices (`/me/devices`,
   * {@link MyDevice}). */
  my_devices?: boolean;
  /** Whether the server keeps bookmark labels ({@link BookmarkLabel}), takes edits to
   * bookmarks and notes (`PATCH /bookmarks/{id}`, `PATCH /notes/{id}`), and lists the
   * caller's bookmarks and notes across books (`/me/bookmarks`, `/me/notes`) with
   * `/me/history` paged on a cursor (player redesign Phase 4). Absent on older servers:
   * treat missing as false, never send a `label` (such a server rejects the unknown field
   * with a 400) and never call the routes it gates. */
  annotations?: boolean;
  /** Whether the bookmark POST takes an optional `client_id` (a UUID the device chose, in
   * its hyphenated form) and makes it at most once per user: the same `client_id` posted
   * again answers 200 with the bookmark it already holds (201 for a new one), and the
   * bookmark's JSON carries it ({@link Bookmark.client_id}). The bookmark outbox keeps one
   * per waiting bookmark, so a replay after a lost answer just posts again
   * (`annotation-outbox.ts`). Absent on older servers: treat missing as false and never
   * send `client_id` (such a server rejects the unknown field with a 400). */
  bookmark_client_id?: boolean;
  /** Whether the server tells the player its home and away addresses
   * ({@link ServerAddresses}): on the pairing payload and its links, the exchange and
   * login answers, and `GET /addresses` (player redesign Phase 5). Absent on older
   * servers: treat missing as false and never call `/addresses`; the player then keeps
   * the one address it was paired with. */
  addresses?: boolean;
  /** Whether the server keeps "Listening in the house" (player redesign Phase 8): the
   * caller's opt-in (`/me/household`, {@link HouseholdSettings}) and what the other
   * people on the server who share are listening to (`/household/listening`,
   * {@link HouseListening}). Absent on older servers: treat missing as false, hide the
   * toggle and the Home row, and never call the routes. */
  household?: boolean;
  /** Whether the server mints cast tokens (`POST /cast/token`, {@link CastToken}) and
   * accepts one as the `?token=` of a book's cover and stream, so a Chromecast receiver
   * never gets the session token (player redesign Phase 8). Absent on older servers:
   * treat missing as false and show no Cast button. */
  cast?: boolean;
  /** Whether the caller can add household members (player redesign Phase 8b-1): accounts
   * they own and manage (`/me/household/members/**`, {@link HouseholdMembers}), the
   * `managed_by` and `member_kind` of a {@link User}, `member_sign_ins` on
   * {@link MyDevice} and `?also_members=1` on `DELETE /me/devices/{id}`. Absent on older
   * servers: treat missing as false, never call the routes and never send
   * `also_members`. */
  household_members?: boolean;
  /** Whether an AudioSilo Bridge is paired and online (its heartbeat is under two minutes
   * old); what it can do is {@link ServerInfo.bridge}'s `features`. Absent on older servers
   * and false while the Bridge is offline: treat missing as false and show no Bridge
   * action (the admin console covers it). */
  bridge?: boolean;
  /** Whether the Contributions module (Bridge Phase 2a, a server module an admin turns on
   * in the console's Settings > Modules) is on AND its Bridge requirement is met (an online
   * Bridge offering `contribute` in {@link ServerInfo.bridge}'s `features`). Sent by every
   * server that has modules, false while off; absent on older servers: treat missing as
   * false. The player has no Contributions UI yet (`src/modules/registry.ts` is empty); a
   * module's flag is its id there. */
  contributions?: boolean;
  /** Whether the Podcasts module (Bridge Phase 2c) is on AND its Bridge requirement is met
   * (an online Bridge that can subscribe and fetch). It gates only the module's writes in
   * the player: Follow and Unfollow (Bridge Phase 2d-1). Reading shows and episodes is core
   * and never waits on it (a podcast library is listed, or not, by `GET /libraries`). Sent
   * by every server that has the module, false while off; absent on older servers: treat
   * missing as false. */
  podcasts?: boolean;
  /** Whether the server fetches an absent episode on demand (Bridge Phase 2c-2b): the
   * `503 {code, fetch}` answer of `/stream` for an episode still on its way, and
   * `GET`/`POST /libraries/{id}/podcasts/fetch`. Absent on older servers: treat missing as
   * false and play an episode like any book. */
  podcast_fetch?: boolean;
  /** Whether the server can search a podcast directory (Bridge Phase 2c-3; the player's
   * Find shows, Phase 2d-2): `GET /podcasts/discovery/{providers,search,artwork}`. A core
   * flag, not a module's (no `ModuleFlag`), and it does not say the caller may search (a
   * kid's or demo account, or the module off, is refused by the routes). Absent on older
   * servers: treat missing as false and offer no directory search. */
  podcast_discovery?: boolean;
  /** Whether the server imports and exports OPML subscription lists (Bridge Phase 2c-3):
   * `POST /podcasts/opml/import` (the module's) and `GET /podcasts/opml/export` (core).
   * Absent on older servers: treat missing as false and offer neither. */
  podcast_opml?: boolean;
  /** Whether a listener may dismiss their own failed or cancelled follow request (v2.7.0,
   * fe#126): `DELETE /podcasts/requests/{id}`, not the module's (it works with podcasts
   * off). Absent on older servers: treat missing as false and offer no Dismiss. It also
   * marks a server whose `POST /podcasts/follow` takes `title` (the same change; an older
   * one refuses the field with a 400): `useFollowPodcastByUrl` sends it only then. */
  podcast_request_dismiss?: boolean;
  /** Whether the server has the ebook reader (Bridge Phase 3b): a book's `ebook`
   * ({@link BookEbook}), its bytes at `GET /libraries/{id}/ebook` (the `Authorization`
   * header only, never `?token=`) and the caller's place in it at
   * `/libraries/{id}/reading-progress` ({@link ReadingProgress}). Absent on older servers:
   * treat missing as false and offer no Read. */
  ebooks?: boolean;
  /** Whether the server serves read-along maps (Bridge Phase 3c): a book's `readalong`
   * ({@link BookReadalong}) on `GET /libraries/{id}/item`, and the map a Bridge made
   * ({@link ReadalongMap}) at `GET /libraries/{id}/readalong` (the `Authorization` header
   * only, never `?token=`; `client.readalong`). A Bridge that can make maps lists
   * `readalong` in {@link ServerInfo.bridge}'s `features`. Absent on older servers: treat
   * missing as false and offer no read-along. */
  readalong?: boolean;
  /** Whether the server lists the caller's upcoming releases (Track U1): `GET /me/upcoming`
   * ({@link UpcomingResponse}, `client.upcoming`), the preorders, recent releases and missing
   * volumes in the series they hold, and `release_date` on a `/meta` series work
   * ({@link BookMetaSeriesWork}). False while community metadata or the job is off (the route
   * then answers 404), and for a kid's account the route refuses (403 `kid_account`): the
   * player asks only a connection with the flag whose user is not a kid. Absent on older
   * servers: treat missing as false and show no Upcoming. */
  upcoming?: boolean;
  /** Whether the server offers a calendar feed of the caller's upcoming releases (Track U3):
   * `GET`/`POST`/`DELETE /me/upcoming/calendar` ({@link UpcomingCalendarStatus},
   * {@link UpcomingCalendarLink}) and the secret `releases.ics` link a calendar app
   * subscribes to. True exactly when `upcoming` is; a kid (403 `kid_account`) and a demo
   * account (403 `demo_account` on the mint) are refused by the routes, not the flag.
   * Absent on older servers: treat missing as false and offer no calendar. */
  upcoming_calendar?: boolean;
  /** Whether the server serves the community cover of an item on the caller's own upcoming
   * list (Track U3): `GET /me/upcoming/cover?work=&size=&v=` (`client.upcomingCoverUrl`), a
   * JPEG, for a work that list hands out with a `cover_url` (anything else is a 404). True
   * exactly when `upcoming` is. Absent on older servers: draw the ghost cover. */
  upcoming_covers?: boolean;
  /** Whether the server takes listening as events (Sync v2, Track W1):
   * `POST /me/listening/sync` ({@link ListeningSyncRequest}, `client.syncListening`), each
   * event resolved on its own (applied, duplicate, diverged, not applied, rejected), and
   * `device_name` / `other_place` on {@link Progress}. Absent on older servers: treat missing
   * as false and save by `PUT /libraries/{id}/progress` + `POST .../history` as before. */
  listening_sync?: boolean;
  /** Whether a listen span's `start` may be `stay` (row 9c-2, CROSS-REPO section 25 "Stay
   * wins"): the listener's Stay on another device's offer, which the server applies over that
   * device's writes since the offer and holds against its older spans. Absent on older
   * servers, whose decoder refuses the start: send `jump` (`usesListeningStay`). */
  listening_stay?: boolean;
  /** Whether the server makes small copies of a book's audio files for a watch (Track W2:
   * `GET /libraries/{id}/stream?rendition=watch`, `POST`/`GET /libraries/{id}/renditions`);
   * which kinds is `ServerInfo.renditions`. True when the server has ffmpeg and a data dir.
   * Absent on older servers. The watch app reads the kinds (`targets/watch/Core/WireModels.swift`). */
  renditions?: boolean;
  /** Whether single sign-on (OpenID Connect, server#235) can run on the server now: the
   * browser flow starts at `GET /auth/oidc/start?return=web` (`client.oidcStartUrl`) and the
   * served web player finishes it at `POST /auth/oidc/finish` (`client.oidcFinish`), a
   * cookie the server set, so only a page on the server's own origin can. The button's name
   * is `ServerInfo.auth.oidc.name`. Absent on older servers: treat missing as false. */
  oidc?: boolean;
  /** Whether the server knows which of the caller's books are recordings of the same work
   * (server#241): a book's `work_id` ({@link Book.work_id}), the other recordings on
   * `GET /libraries/{id}/item` ({@link Book.other_recordings}) and a `/meta` series work's
   * `local_others` ({@link BookMetaSeriesWork.local_others}). True while community metadata
   * is on, false otherwise. Absent on older servers. The player reads the fields themselves
   * (absent means one recording per work, as before), so nothing waits on the flag. */
  other_recordings?: boolean;
  /** Whether the server marks every 401 of its own with `X-AudioSilo-Unauthorized`
   * (WS-401-MARK, `UNAUTHORIZED_HEADER` in `client.ts`). True: a 401 without the mark is not
   * the server's, whatever its body and whatever headers the request carried, so something
   * in front of it answering in the server's own shape signs nobody out
   * (`unauthorizedOrigin`). Absent on older servers, and while a connection's `/server` is
   * not known: a 401 in the server's exact body is still its own. */
  unauthorized_mark?: boolean;
  /** Whether the server is a KOReader sync server (v2.8.0 B1): the caller's e-reader tokens
   * at `/me/reader-tokens` ({@link ReaderTokensResponse}), made, listed and ended from the
   * Account page's E-readers card, and an owner's view of a household member's at
   * `/me/household/members/{id}/reader-tokens` ({@link MemberReaderTokensResponse}, B3). A
   * reading place KOReader pushed carries `source: 'koreader'` ({@link ReadingProgress}).
   * Absent on older servers: treat missing as false and show no E-readers card or row. */
  kosync?: boolean;
  /** Whether the server has the OPDS 1.2 catalog (v2.8.0 B2) at the answer's `opds_path`,
   * read with an e-reader token as HTTP Basic. Absent on older servers: treat missing as
   * false and show no catalog address when an e-reader token is made. */
  opds?: boolean;
  /** Whether the server shows the community catalogue's illustrated portraits of authors
   * and narrators: `GET /people/portraits` ({@link PersonPortraitsResponse},
   * `client.personPortraits`), the people of the caller's books it has a portrait of, and
   * `GET /meta/portrait` (`client.portraitUrl`), the image itself as a JPEG. Tracks
   * `metadata` (false while it is off). Absent on older servers: treat missing as false and
   * draw the monogram. */
  person_portraits?: boolean;
  /** Whether the server answers `GET /people/profile` ({@link PersonProfile},
   * `client.personProfile`): what the community catalogue says of an author or narrator in
   * the caller's books, shown on their page. Tracks `metadata` (false while it is off).
   * Absent on older servers: treat missing as false and show no description. */
  person_descriptions?: boolean;
};

/** A server's two addresses (capability `addresses`). Either may be absent. `home` is
 * the address on the household network (fast, often plain http, only reachable at
 * home); `away` is the configured public address that works from anywhere. The player
 * switches between them by itself (`src/api/address-route.ts`). */
export type ServerAddresses = { home?: string; away?: string };

export type ServerInfo = {
  name: string;
  /** Stable per-install identity minted once by the server. The client's connection id
   * is it plus the user's id (`<server_id>.<user_id>`, `connectionIdOf`), so a connection
   * keeps its identity across URL changes and remove/re-add, and two people on one server
   * are two connections. Compare servers with `serverIdOf`, never a connection id. */
  server_id: string;
  version: string;
  api: string;
  capabilities: Capabilities;
  /** The sign-in methods (`auth_code`, `password`, and `oidc` while single sign-on can run)
   * and, only then, the provider's button name (`oidc.name`, "Sign in with <name>"). */
  auth: { methods: string[]; oidc?: { name: string } };
  /** The rendition kinds the server makes (`["watch"]`; `[]` when `capabilities.renditions`
   * is false). Absent on older servers. */
  renditions?: string[];
  /** The gated content kinds the server knows (`podcasts`, `narration-ebooks`; more may come):
   * it shows one only to a client that can show it, which says so in `X-AudioSilo-Accepts`
   * (`ACCEPTED_KINDS` in `src/lib/client-id.ts`). Absent on older servers. */
  accepts?: string[];
  /** Present when the server runs in public demo mode (instant throwaway accounts). */
  demo?: { enabled: boolean };
  /** The online Bridge's version and the job families it offers (`sidecars`: generating
   * characters and recaps, `sidecars.generate`). Present only while
   * `capabilities.bridge` is true; absent on older servers. */
  bridge?: ServerBridge;
};

/** The Bridge block of GET /server (see {@link ServerInfo.bridge}). `features`: the job
 * families the Bridge offers (`sidecars`, `chapters`, `readalong` from Bridge Phase 3c) and
 * what it can do besides
 * (`contribute`: it can file contributions, Phase 2a). Test with `includes`; more values
 * arrive over time. */
export type ServerBridge = { version: string; features: string[] };

export type Role = 'admin' | 'user';

export type User = {
  id: number;
  username: string;
  role: Role;
  disabled: boolean;
  /** Whether the account can sign in with a username + password. False for
   * password-less accounts onboarded purely via auth-code pairing. */
  has_password: boolean;
  /** @deprecated Legacy field - this client no longer mints or displays recovery
   * codes, so don't build new features on it. It IS still read in one place:
   * `needsPasswordWarning` (src/lib/account.ts) uses it to suppress the sign-out
   * warning for a user who still holds a working recovery code (a durable way back
   * in). Do not remove it from this wire type. */
  has_recovery: boolean;
  /** Throwaway demo account. The server refuses self-service password for these,
   * so the UI hides that affordance when set. */
  is_demo?: boolean;
  /** The person who manages this account when it is a household member (capability
   * `household_members`); `null` for an ordinary account, absent on older servers. */
  managed_by?: UserRef | null;
  /** A household member's kind (capability `household_members`); `null` for an ordinary
   * account, absent on older servers. A kid's account has no password or API keys and
   * can't pair a device itself: their owner signs them in. */
  member_kind?: MemberKind | null;
  /** A household member's name as their owner gave it (capability `household_members`):
   * a new profile for this account is named after it. Absent for an ordinary account and
   * on older servers (the username stands in). */
  display_name?: string;
  /** When the account was last seen (RFC 3339), omitted before its first sign-in.
   * The player does not show it. */
  last_seen_at?: string;
};

/** The JSON body of a server error. A pending episode fetch also carries its status. */
export type ApiErrorResponse = { error: string; code?: string; fetch?: PodcastFetchStatus };

/** The 503 code from server.StartGate while the database opens or migrates. */
export const SERVER_STARTING = 'server_starting';

/** Response of /auth/exchange and /auth/login. The token is the session secret;
 * `server_id` is the paired server's stable identity (with `user.id`, the connection id:
 * `connectionIdOf`). */
export type AuthSession = {
  token: string;
  server_id: string;
  user: User;
  /** The server's home and away addresses (capability `addresses`; omitted when it
   * has neither, and by older servers). */
  addresses?: ServerAddresses;
  /** `POST /auth/oidc/finish` only: the tag the web player started this sign-in's trip with
   * (`oidcStartUrl(intent)`), echoed once by the finish of the sign-in that trip completed
   * (audiosilo#202). Absent for an untagged trip, a tag spent before, and on older servers. */
  intent?: string;
};

/** Response of /demo/session: a session for this client plus a pairing payload
 * (QR) so the same throwaway demo user can be opened on another device. */
export type DemoSession = AuthSession & {
  pairing: PairingPayload;
};

/** Response of /auth/redeem and /auth/pair. A token redeemed from an invite is
 * as redeemable as the invite (its uses/expiry govern how many devices can
 * exchange it); /auth/pair and demo tokens are single-use. */
export type PairingPayload = {
  server_name: string;
  /** The server's stable id (`GET /server`'s `server_id`; also `sid=` on `uri` and
   * `web_url`). Absent on older servers. */
  server_id?: string;
  base_url: string;
  pairing_token: string;
  /** audiosilo://connect?server=<base>&token=<pairing_token> - custom-scheme "Open in app" link. */
  uri: string;
  /** https://<base>/web/connect?token=<pairing_token> - encoded in the QR. */
  web_url: string;
  qr_png_data_uri: string;
  links: {
    web: string;
    admin: string;
    ios?: string;
    android?: string;
    /** The player's GitHub releases page, for an Android phone without Play (newer servers). */
    apk?: string;
  };
  /** True when the redeemed code pairs an admin's account (`/auth/redeem` only; the
   * connect page offers the console then). Absent otherwise. */
  admin?: boolean;
  /** Parent invite's expiry, when redeemed from one (advisory). */
  code_expires_at?: string;
  /** Devices the parent invite can still pair; absent = unlimited or not invite-derived (advisory). */
  uses_remaining?: number;
  /** The server's home and away addresses (capability `addresses`; omitted when it has
   * neither, and by older servers). The `uri` and `web_url` links carry them too, as
   * `home=` and `away=` params, and the server's `server_id` as `sid=` (newer servers;
   * `parsePairingScan` reads all three). */
  addresses?: ServerAddresses;
};

/** Response of POST /auth/password on a server since server#285 (v2.7.0): how many of the
 * account's own other devices the change signed out (0 for a first password). Never anything
 * of another person's: a household member signed out with them is not counted. An older
 * server answers 204 with no body, which `setPassword` returns as undefined. */
export type PasswordChange = {
  signed_out: number;
};

/** A user-minted, named API key for headless integrations (dashboards, cron). The
 * key acts as its owner; there are no scopes in v1 and keys don't expire - revoke
 * is the lifecycle. Only metadata is ever listed; the plaintext secret is returned
 * exactly once, at creation ({@link ApiKeyCreated}). */
export type ApiKey = {
  id: number;
  label: string;
  /** RFC3339 creation timestamp. */
  created_at: string;
  /** RFC3339 timestamp of the key's last use, or null if never used. */
  last_seen: string | null;
};

export type ApiKeysResponse = { api_keys: ApiKey[] | null };

/** Response of POST /auth/tokens: the plaintext secret (shown to the user once and
 * never again) plus the new key's metadata. */
export type ApiKeyCreated = {
  token: string;
  api_key: ApiKey;
};

/** One e-reader token (capability `kosync`, v2.8.0 B1): the credential KOReader signs in to
 * the server's sync (and the OPDS catalog) with, named by its person. Only metadata is ever
 * listed; the secret is returned once, when it is made ({@link ReaderTokenCreated}). */
export type ReaderToken = {
  id: number;
  name: string;
  /** RFC3339 creation timestamp. */
  created_at: string;
  /** RFC3339 timestamp of the token's last sync or catalog read, or null if never used. */
  last_seen: string | null;
};

/** Response of GET /me/reader-tokens: the caller's live e-reader tokens, newest first, and
 * what KOReader is set up with: the username and the server-relative paths of the sync
 * server and the catalog (the player puts them on the server's address, `serverLinkUrl`). */
export type ReaderTokensResponse = {
  username: string;
  kosync_path: string;
  opds_path: string;
  readers: ReaderToken[];
};

/** Response of POST /me/reader-tokens (201, no-store): the plaintext secret, shown once and
 * never kept on the device, with what KOReader is set up with and the new token. */
export type ReaderTokenCreated = {
  secret: string;
  username: string;
  kosync_path: string;
  opds_path: string;
  reader: ReaderToken;
};

/** Response of GET /me/household/members/{id}/reader-tokens (v2.8.0 B3): one household
 * member's live e-reader tokens, newest first, as their owner sees them. */
export type MemberReaderTokensResponse = { readers: ReaderToken[] };

export type LibraryView = 'filesystem' | 'computed' | 'hybrid';

/** What a library holds: books, or podcast shows (Bridge Phase 2c). The wire field stays
 * open: a newer server may send a kind this build does not know (treat it as books). */
export type LibraryKind = 'books' | 'podcasts';

export type Library = {
  /** What it holds (Bridge Phase 2c); absent on older servers, which hold only books. A
   * podcast library is listed only to a client the server knows can show it (2.2.0 and
   * later), so an older app never sees one. */
  kind?: LibraryKind | (string & {});
  id: number;
  name: string;
  /** The library's folder on the server. Sent to admins only (CONNECT-12: newer servers
   * leave it out for a listener or a demo session); the player never reads it. */
  root?: string;
  default_view: LibraryView;
  /** Display order (lower first). Also the tiebreaker when the same book exists in
   * more than one library - the earlier library's copy wins de-duplication. */
  sort_order: number;
};

export type LibrariesResponse = { libraries: Library[] };

/** One entry in the filesystem (hybrid) browse view. */
export type FsEntry = {
  name: string;
  path: string;
  is_dir: boolean;
  is_audio: boolean;
  size: number;
  mod_time: number;
  // Hybrid annotations present when the entry is an indexed book.
  is_book?: boolean;
  title?: string;
  author?: string;
  series?: string;
  series_index?: number;
  /** The end of a range position (an omnibus of 1-3), as on a `Book`. */
  series_index_end?: number;
  duration?: number;
  /** The book's `Book.cover_version` (the cover URL's cache buster) on an indexed book
   * entry; absent otherwise and on older servers. Mirrored for wire parity: the player's
   * folder rows draw no cover. */
  cover_version?: string;
  /** Per-folder detection override ("book" | "collection"); empty when auto-detected.
   * An admin-console concern - the player browses read-only - but mirrored for completeness. */
  override?: string;
  /** A folder whose audio is only in disc folders (CD1, Disc 2) directly in it, each
   * still indexed as its own book (false once joined), so the console can offer to
   * join them. Sent to admins only; the player never acts on it, mirrored for
   * completeness like `override`. */
  split_discs?: boolean;
  /** A folder the background scan has not indexed yet that the server would read as a
   * book (audio directly in it, or a disc set marked as a book). The player opens it
   * as a book (the book screen reads it on demand) and captions it "Not scanned yet".
   * Absent, never false, otherwise; never alongside `is_book`; older servers omit it. */
  pending_book?: boolean;
};

export type Listing = {
  path: string;
  entries: FsEntry[];
  total: number;
  offset: number;
  next_offset?: number;
};

export type BookFile = {
  rel_path: string;
  seq: number;
  duration: number;
  format: string;
  size: number;
};

/** Normalized playable unit. `file_path` is the audio file to stream; `start`/
 * `end` are offsets within that file; `book_offset` places it on the whole-book
 * timeline (used for progress). */
export type Chapter = {
  index: number;
  title: string;
  file_index: number;
  file_path: string;
  start: number;
  end: number;
  book_offset: number;
};

/** A part of a book a Bridge generated on this server (`Book.generated_parts`). */
export type GeneratedPart = 'characters' | 'recaps' | 'description';

/** Where a book's chapters come from when they are not the files' own: a community
 * recording's list fitted onto its audio (from the metadata service), a Bridge's detection
 * in the narration of a chapterless book (Bridge Phase 1d), a podcast episode file's own
 * ID3 CHAP frames (Bridge Phase 2c-2), its feed's `<podcast:chapters>` JSON or the
 * timestamps in its show notes (bridge#186), or the list an admin edited in the console
 * (server#240). The wire field stays open: a newer server may send a source this build
 * does not know. */
export type ChaptersSource =
  'community' | 'generated' | 'id3_chap' | 'podcast_chapters' | 'show_notes' | 'edited';

export type Book = {
  id: number;
  library_id: number;
  rel_path: string;
  is_folder: boolean;
  title: string;
  author: string;
  series: string;
  /** Its position in `series` (0 = none); the START when that position is a range. */
  series_index: number;
  /** The END of its position in `series` when that is a range (an omnibus of books 1-3:
   * `series_index` 1, `series_index_end` 3); absent for a single position, and from
   * older servers. */
  series_index_end?: number;
  /** An admin cleared the book's number in `series`, so none is read from its title either
   * (`bookSeriesPlace`). Only ever true: absent for a number never set, and from older
   * servers. */
  series_unnumbered?: true;
  /** Every series the book is in, its main one (`series`) first, with its position in
   * each (0 = none) - present only for a book in more than one series (capability
   * `series_memberships`; absent from older servers and downloads saved from one). */
  series_list?: SeriesMembership[];
  narrator: string;
  duration: number;
  asin?: string;
  isbn?: string;
  format: string;
  size: number;
  /** Audio codec (ffprobe codec_name, e.g. "aac"/"mp3"/"ac3"); empty if unprobed. */
  codec?: string;
  /** Whether the book plays in browsers as the server serves it (an MP3-in-Matroska
   * `.mka` counts on a server with ffmpeg, which streams it as MP3). When false, a web
   * client should request the transcoded stream (?transcode=1) instead of streaming
   * directly. */
  direct_playable?: boolean;
  /** RFC3339; when the book was added (filesystem birth time, from the scanner). */
  added_at?: string;
  files?: BookFile[];
  chapters?: Chapter[];
  /** Groups copies of the same logical book (across libraries, and later servers)
   * so a client can collapse duplicates. A display-grouping HINT, not an identity -
   * never key durable state on it. Present on de-duplicated lists (search/recent). */
  dedup_key?: string;
  /** Whether the book has more than one audio file (a multipart book). Used to rank
   * copies when de-duplicating across servers (single file beats multipart). */
  multi_file?: boolean;
  /** The same book's other (non-winning) copies, so the UI can show "also on X"
   * and let the user switch. Present on de-duplicated lists. */
  other_locations?: BookLocation[];
  /** Publication date, "YYYY", "YYYY-MM" or "YYYY-MM-DD" (the admin-edited or
   * community value). Sent on every book response; absent when unknown or on an
   * older server. */
  published?: string;
  /** The book's subtitle (an Audiobookshelf metadata.json, a community match or an
   * admin edit; never an audio tag). Sent on every book response; absent when unknown
   * or on an older server. */
  subtitle?: string;
  /** The publisher, from the same sources as `subtitle`. */
  publisher?: string;
  /** The language as the sources give it (a code like "en", or a name), from the same
   * sources as `subtitle`. */
  language?: string;
  /** Whether the recording is abridged, from the same sources as `subtitle` (a
   * metadata.json or a match only ever says true): absent is UNKNOWN (never read as
   * unabridged), as on an older server. */
  abridged?: boolean;
  /** The book's genres (the files' genre tag, a metadata.json or an admin edit; no
   * community genres yet), each trimmed with its inner spacing collapsed and once by
   * `labelKey` (src/lib/labels.ts). Sent on list and search pages too (the Library's
   * filters read them on the device); absent when there are none or on an older server. */
  genres?: string[];
  /** Freeform tags (a metadata.json or an admin edit; no audio tag carries them), as
   * `genres`. */
  tags?: string[];
  /** The admin-edited/community description. Only GET /libraries/{id}/item sends
   * it - list, search, recent and next responses leave it out to keep pages small.
   * Not the CC BY-SA `community_description` on {@link BookMetaWork}. Absent on
   * older servers. */
  description?: string;
  /** Colours taken from the cover art, for theming the book's screens. Absent
   * until the server first makes a thumbnail of this art, and on older servers. */
  cover_color?: CoverColor;
  /** Opaque token for the cover art, the cache buster for `coverUrl(..., { version })`.
   * It changes when a custom cover is set or removed, but it is not a pure content
   * hash: it starts from index data and moves to the art's own version the first time
   * the server makes a thumbnail of it (so a cover first seen before then is fetched
   * once more), a re-index moves it back until the next thumbnail, and a sidecar
   * image overwritten in place keeps its token until a thumbnail reads the new art.
   * Absent on older servers. */
  cover_version?: string;
  /** Where the book's chapters come from when they are not the files' own (see
   * ChaptersSource). Only GET /libraries/{id}/item sends it; absent means the files' own
   * chapters, and on older servers. */
  chapters_source?: ChaptersSource | (string & {});
  /** True when the book's `.audiosilo/` folder holds characters, recaps or a description a
   * Bridge generated on this server (Bridge Phases 1a and 1c; list, search, item, recent
   * and the next book's `book` send it). Absent otherwise, and on older servers. */
  generated?: boolean;
  /** Which generated parts the book's `.audiosilo/` folder holds, in this order:
   * `characters`, `recaps`, `description` (server#443). Sent beside `generated`, left out
   * when there are none, and on older servers; a part a newer server adds passes through. */
  generated_parts?: (GeneratedPart | (string & {}))[];
  /** Set when the item is a podcast episode (Bridge Phase 2c): only GET
   * /libraries/{id}/item sends it (list shapes leave it out). Its `fetch` is the episode's
   * on-demand fetch status while it is not on the server. Absent for a book, and on older
   * servers. */
  episode?: PodcastEpisodeInfo;
  /** The book's ebook (Bridge Phase 3b): the one DRM-free `.epub` in its folder (several
   * is none), or `<stem>.epub` beside a single-file book. `path` is the file's library
   * path, for display only: the reader asks for it by the BOOK's path
   * (`client.ebook`). Sent on every book response; absent when the book has none and on
   * older servers. Bridge Phase 3d: for a book with no ebook of its own, the one a Bridge
   * wrote from its narration (`source: 'transcript'`), sent only to a 2.8.0 player. */
  ebook?: BookEbook;
  /** The state of the book's read-along map (Bridge Phase 3c, capability `readalong`):
   * only GET /libraries/{id}/item sends it (never a list row). Absent when the book has no
   * ebook or no valid map, and on older servers. */
  readalong?: BookReadalong;
  /** The community work this book is a recording of (server#241, capability
   * `other_recordings`): its match's work, else the work the upcoming-releases job found for
   * it. Two books with the same `work_id` are two recordings of one work (another narrator,
   * an abridged one); the series shelf shows them as one book. A display-grouping hint, never
   * an identity for durable state. Sent on every book response; absent when unknown, while
   * community metadata is off and on older servers. */
  work_id?: string;
  /** The caller's OTHER recordings of this book's work (server#241): list-shaped books, at
   * most 20, the same library first, then by title and narrator. Never itself, a copy of
   * the same ASIN or ISBN (that is a duplicate, not another recording), a podcast or a book
   * outside the caller's libraries. Only GET /libraries/{id}/item sends it; absent when
   * there are none, while community metadata is off and on older servers. */
  other_recordings?: Book[];
};

/** A book's ebook ({@link Book.ebook}): its library path and size in bytes, and where it
 * came from (Bridge Phase 3d): `'transcript'` for the EPUB a Bridge wrote from the book's
 * narration (`.audiosilo/readalong.epub`, `isNarrationEbook`); omitted for a real ebook. The
 * server sends a narration ebook only to a player of 2.8.0 or later (an older one gets no
 * `ebook` at all for that book). The wire field stays open. */
export type BookEbook = { path: string; size: number; source?: 'transcript' | (string & {}) };

/** Why a read-along map no longer fits its book: it was made from another ebook, or other
 * audio (another count of files, other paths, or a length off by more than 0.05 s). */
export type ReadalongStaleReason = 'ebook_changed' | 'audio_changed';

/** A book's read-along ({@link Book.readalong}; the read-along estimate's `readalong`). A
 * `ready` map carries its text coverage (0..1) and when it was made (RFC 3339); a `stale`
 * one only why. The wire fields stay open. */
export type BookReadalong = {
  state: 'ready' | 'stale' | (string & {});
  reason?: ReadalongStaleReason | (string & {});
  coverage?: number;
  generated_at?: string;
};

/** One narrated sentence of a read-along map: its place in the ebook (a CFI of foliate's
 * `epubcfi.js`) and its whole-book times in seconds (`start` is also where a tap seeks). */
export type ReadalongSpan = { cfi: string; start: number; end: number };

/** A read-along map (`audiosilo-readalong/v1`, GET /libraries/{id}/readalong), as the
 * Bridge writes it beside the book (`.audiosilo/readalong.json`). Hand-mirrored from the
 * Bridge's `internal/readalong` (mapfile.go). `sections` follow the spine, `href` relative
 * to the OPF; spans in text order (the reader sorts them by time). `gaps` (text no sentence
 * of the narration matched) and `audio_gaps` (narration longer than 5 s with no text) are
 * optional, and the player keeps neither (`parseReadalongMap`). */
export type ReadalongMap = {
  format: 'audiosilo-readalong/v1';
  ebook: { file: string; sha256: string };
  audio: { duration: number; files: { path: string; duration: number }[] };
  granularity: string;
  generator: { name: string; version: string; aligner?: string; asr?: string };
  generated_at: string;
  coverage: { text: number; audio: number };
  sections: {
    href: string;
    spans: ReadalongSpan[];
    gaps?: { cfi: string; chars: number }[];
  }[];
  audio_gaps?: { start: number; end: number }[];
};

/** Colours derived from a book's cover art, all lowercase "#rrggbb". `bg` is the
 * dominant colour. `accent` is its vibrant colour, adjusted to reach a WCAG contrast
 * of at least 4.5:1 against `bg`, and `on_accent` (`#ffffff` or `#000000`) is the
 * text colour to put on it. `accent`/`on_accent` are omitted together when the art
 * has no usable vibrant colour - fall back to the brand accent. Derived and
 * rebuildable on the server, never user state. */
export type CoverColor = { bg: string; accent?: string; on_accent?: string };

/** Thumbnail sizes GET cover accepts as `?size=` (capability `cover_sizes`): the art
 * scaled to fit within size x size, so its LONGER side is at most `size` pixels (a
 * 2:3 portrait cover at 320 comes back 213x320). Never scaled up: smaller art comes
 * back at its own size. Any other value is a 400. */
export type CoverSize = 160 | 320 | 640;

/** The illustration styles of a person's portrait (capability `person_portraits`). */
export type PortraitStyle = 'painted' | 'engraved' | 'flat';

/** The sizes `GET /meta/portrait` takes as `?size=` (a square JPEG that many pixels a
 * side). Any other value is a 400. */
export type PortraitSize = 96 | 160 | 320 | 640;

/** The credit a portrait of `GET /people/portraits` is for. */
export type PortraitRole = 'author' | 'narrator';

/** One person of `GET /people/portraits`, in one role: `name` is the exact spelling in
 * the caller's books (an author or narrator field, split into names) and `role` the field
 * it was linked from, so a name credited both ways is listed once per role (and may be
 * linked in only one: a wrong face is worse than a monogram). `person_id` is the community
 * catalogue's id, and `portraits` the styles it has, each mapped to its version (the `v`
 * of `client.portraitUrl`, a cache buster). A style it lacks is absent. */
export type PersonPortrait = {
  name: string;
  role: PortraitRole;
  person_id: string;
  portraits: Partial<Record<PortraitStyle, string>>;
};

/** `GET /api/v1/people/portraits` (capability `person_portraits`): the people in the books
 * the caller can see that have a portrait, in no particular order. */
export type PersonPortraitsResponse = { people: PersonPortrait[] };

/** `GET /api/v1/people/profile?name=&role=` (capability `person_descriptions`): one name of
 * the caller's books in one role, as {@link PersonPortrait} (`portraits` absent when there
 * are none), with the community catalogue's `description`: plain English text, line breaks
 * possible, absent when it has none. */
export type PersonProfile = Omit<PersonPortrait, 'portraits'> & {
  description?: string;
  portraits?: PersonPortrait['portraits'];
};

/** A content address, (library_id, path): a book the caller can open. */
export type BookRef = { library_id: number; path: string };

/** Sort orders of GET /libraries/{id}/books (the server's default is `author`). */
export type BookSort = 'author' | 'title' | 'recent';

/** Response of GET /libraries/{id}/books: one keyset page. `next_cursor` is absent
 * once the list is exhausted. */
export type BookPage = { books: Book[]; next_cursor?: string };

export type BooksResponse = { books: Book[] };

/** One series of GET /libraries/{id}/series/books (capability `series_books`): exactly
 * the page `GET /libraries/{id}/books?series=<name>&memberships=1&limit=N` would return
 * (default sort; `books` is `[]` for none), so `next_cursor` (absent once exhausted)
 * continues on that `/books` query. */
export type SeriesBooksEntry = BookPage & { name: string };

/** Response of GET /libraries/{id}/series/books: one entry per distinct requested name,
 * in request order. */
export type SeriesBooks = { series: SeriesBooksEntry[] };

/** One distinct author or narrator in a library, with their book count and total
 * `duration` (seconds). `name` is one person: a "Kramer & Reading" credit counts
 * for each of them, and the `author=`/`narrator=` books filter finds a book by
 * its whole credit or any one of its people (an older server lists and matches
 * whole credits only). */
export type PersonCount = { name: string; books: number; duration: number };

/** GET /libraries/{id}/authors or /narrators (capability `browse_people`),
 * normalized by the client: `people` is the `authors`/`narrators` array (sorted
 * case-insensitively by the server), `unknown` the number of books whose credit
 * names nobody (blank, only spaces or only joiners). `unknown` is a count only: an empty filter value is no
 * filter on GET /libraries/{id}/books, so those books cannot be listed. Counts cover
 * only books inside the caller's share scope. `total_books` is the number of books in
 * that scope, each counted once (a co-written book counts for each of its people in
 * `people`, so their sum is higher); absent from older servers. */
export type PeopleList = { people: PersonCount[]; unknown: number; total_books?: number };

export type PeopleResponse = {
  authors?: PersonCount[] | null;
  narrators?: PersonCount[] | null;
  unknown?: number;
  total_books?: number;
};

/** One series a book is in, with its position there (0 = none). A range (books 1-3)
 * is `position` 1 with `position_end` 3; `position_end` is absent for a single
 * position, and from older servers. */
export type SeriesMembership = { name: string; position: number; position_end?: number };

/** One distinct series in a library (GET /libraries/{id}/series, capability
 * `browse_people`): its book count, total `duration` (seconds), and the
 * `series_index` values the library holds (`positions`), so a UI can show gaps. A book
 * at a range holds every whole position in it (an omnibus 1-3 gives 1, 2 and 3), so
 * `positions` can outnumber `books`. */
export type SeriesCount = {
  name: string;
  author: string;
  books: number;
  duration: number;
  positions: number[];
  /** How many of `books` are in it beyond their main series (`memberships=1`,
   * capability `series_memberships`); 0 without memberships, absent on older servers. */
  extra_books?: number;
};

export type SeriesListResponse = { series: SeriesCount[] | null };

/** Response of GET /libraries/{id}/next (capability `next_book`): what to play
 * after a book. `source` names the step that produced `next` (or that decided
 * nothing follows):
 * - `community`: the book's community series rail placed its next work on one of
 *   the caller's books, in ANY of their libraries, so `next.library_id` can differ
 *   from the library asked. `next`, `book` and `work` (with `local`) are all set.
 * - `series`: the next higher `series_index` of the same, exactly named, series in
 *   the same library (after a range, past its END); no `next` means the end of that
 *   numbered local series.
 * - `folder`: the next item in the book's parent folder (`book` only when indexed).
 * - `none`: nothing found.
 * The community rail answers only when it places its next work: failing to place it
 * (untagged books, a series named unlike the rail) does not prove it is not owned,
 * and a rail that ends at the current work can lag the library, so the local steps
 * then answer. With any of them, a `work` WITHOUT `local` is the community's next
 * work that this server couldn't place (e.g. "Next in the series: <title> (not on
 * this server)" beside the local answer); no `work` means the rail named nothing. */
export type NextBook = {
  source: 'community' | 'series' | 'folder' | 'none';
  /** What to play next: a book the caller can open. Open it by its own
   * `library_id`, which for `community` need not be the library asked. */
  next?: BookRef;
  /** The next book's indexed metadata in the list shape (no files, chapters or
   * description). */
  book?: Book;
  /** The community rail's next work: with `local` when `source` is `community`,
   * without it beside a `series`/`folder`/`none` answer when it couldn't be placed. */
  work?: BookMetaSeriesWork;
};

/** One copy of a book in a particular library - the non-winning copies behind a
 * de-duplicated search/recent result. */
export type BookLocation = {
  library_id: number;
  library_name: string;
  path: string;
  format?: string;
  size?: number;
  multi_file?: boolean;
};

export type ChaptersResponse = {
  library_id: number;
  path: string;
  duration: number;
  is_folder: boolean;
  files: BookFile[];
  chapters: Chapter[];
  /** Audio codec (ffprobe codec_name); empty if unprobed. */
  codec?: string;
  /** Whether the book plays in browsers as the server serves it (see Book.direct_playable). */
  direct_playable?: boolean;
  /** Where `chapters` come from when they are not the files' own (see ChaptersSource);
   * absent means the files' own chapters, and on older servers. The chapters themselves
   * have the same shape either way. */
  chapters_source?: ChaptersSource | (string & {});
};

// --- Enriched metadata (community meta service, via /libraries/{id}/meta) -----
// The server resolves a book's asin/isbn against the community metadata API,
// composes the envelope below, and caches it. Capability-gated (`metadata`), so a
// client only ever asks a server that advertises it. `matched:false` without a `work`
// (no ids or no upstream match, and nothing generated on the server) and any transport
// failure both render nothing (progressive enhancement). Hand-mirrored from the
// server's `internal/api` meta handler.

/** A person referenced by the metadata service (author or narrator). */
export type MetaPersonRef = { id: string; name: string };

/** A spoiler position. `chapter` is this book's chapter in a `/meta` answer the server
 * translated (`BookMetaPositionScale`), else the work's own logical chapter (the
 * edition-independent timeline); 0 means front matter / prior-book knowledge on either. */
export type BookMetaPosition = { chapter: number };

/** The scale a work's positions are numbered on: its length in `unit`s (5 acts, 44
 * chapters). Present only while the numbers beside it are still on it; a `/meta` answer
 * about a book split finer than that has them translated onto that book and omits it. `partial`:
 * the sidecar stops short of `length` on purpose. Nothing in the player reads it: its gate
 * compares the numbers it is sent. */
export type BookMetaPositionScale = { length: number; unit: string; partial?: boolean };

/** A community-authored, spoiler-tagged character entry (the CC BY-SA layer).
 * `reveal` is where the character is first disclosed in the work. */
export type BookMetaCharacter = {
  id: string;
  name: string;
  aliases?: string[];
  role?: 'protagonist' | 'antagonist' | 'supporting' | 'minor';
  reveal: BookMetaPosition;
  description?: string;
};

/** A position-keyed "story so far" recap; `through` is the position it is safe to
 * show at (the listener has finished that chapter). */
export type BookMetaRecap = {
  through: BookMetaPosition;
  scope?: 'book' | 'series';
  text: string;
};

/**
 * A whole-work summary pair, used to catch up on a book you have not read.
 * Omitted entirely when absent; when present at least one field is non-empty.
 *
 * `in_short` is the whole book in one short paragraph, ENDING INCLUDED - so for a
 * book the listener is still in, it is shown only behind a deliberate tap (or
 * inline once they have finished it).
 * `ending` is a FULL SPOILER for the work by construction - only ever render it
 * behind a deliberate extra tap, and never offer it for an unfinished current
 * book.
 */
export type BookMetaRecapSummary = { in_short?: string; ending?: string };

/** The abstract work (edition-independent): what the book is. */
export type BookMetaWork = {
  id: string;
  title: string;
  subtitle?: string;
  authors: MetaPersonRef[];
  language: string;
  first_published?: string;
  description?: string;
  /** Community expressive layer (CC BY-SA); absent on most works. */
  characters?: BookMetaCharacter[];
  recaps?: BookMetaRecap[];
  /** Whole-work catch-up summary. Both fields reveal the ending - gate them. */
  recap_summary?: BookMetaRecapSummary;
  /** What `characters` and `recaps` are numbered on, when not this book's chapters. */
  position_scale?: BookMetaPositionScale;
  /** The community-written description (CC BY-SA), separate from `description`.
   * Absent on most works and on older servers. */
  community_description?: BookMetaCommunityDescription;
  /** The CC BY-SA credit for this work's community content. Present iff the work
   * carries any (`characters`, `recaps`, `recap_summary` or
   * `community_description`); the UI must show it beside that content. The server
   * writes the legal text - render it, never compose it. Absent on older servers. */
  attribution?: BookMetaAttribution;
  /** Which of `characters`, `recaps` and the description (`generated_description`) came
   * from files the Bridge generated on this server (the book's `.audiosilo/` folder) rather
   * than the community: community content wins per dimension, so a dimension is generated
   * only where the community has none. Omitted when nothing did (and on older servers).
   * Generated content carries no `attribution` of its own. */
  generated?: BookMetaGenerated;
  /** A description the Bridge wrote on this server in its own words (the book's
   * `.audiosilo/description.json`; Bridge Phase 1c), spoiler-free by contract. Only sent
   * when the community work has no `community_description`, and never CC BY-SA: it
   * carries no `attribution`. `generated.description` says it is there. Absent on older
   * servers. */
  generated_description?: BookMetaGeneratedDescription;
};

export type MetaWorkResponse = { work: BookMetaWork };

/** What of a work came from this server's own generated files (see
 * {@link BookMetaWork.generated}). `generated_at` is RFC 3339. `description` is Bridge
 * Phase 1c's (absent on a 1a/1b server). `recaps` is set when the recap list OR the
 * whole-book summary was generated (as older clients read it); `recap_summary` (Bridge
 * Phase 1e) when the summary itself was, since a community summary can sit beside a
 * generated list. The server takes a generated summary only with the generated list, never
 * beside a community one, so a shown list `recaps` flags is generated. An older server
 * sends no `recap_summary` (see `recapMarks`). */
export type BookMetaGenerated = {
  characters?: boolean;
  recaps?: boolean;
  recap_summary?: boolean;
  description?: boolean;
  generated_at?: string;
};

/** A description generated on this server (see {@link BookMetaWork.generated_description}). */
export type BookMetaGeneratedDescription = { text: string };

/** A community-written work description (CC BY-SA). `license` names the licence
 * when the entry states one. */
export type BookMetaCommunityDescription = { text: string; license?: string };

/** The licence credit for a work's community (CC BY-SA) content, written by the
 * server. `source_url` is the work's page on the metadata site (the same as the
 * envelope's `web_url`). */
export type BookMetaAttribution = {
  credit: string;
  license: string;
  license_url: string;
  source_url: string;
};

/** The specific narration/production matched to this book. Narrator and runtime
 * are intentionally shown elsewhere on the book screen, so the UI skips them here. */
export type BookMetaRecording = {
  id: string;
  narrators: MetaPersonRef[];
  abridged?: boolean;
  runtime_min?: number;
  release_date?: string;
  publisher?: string;
  cover_url?: string;
  /** Number of chapters in this recording. Absent when unknown and on older
   * servers. */
  chapter_count?: number;
  /** The recording's LibriVox release, when it is one (LibriVox L5). Absent for every
   * other recording and on older servers. */
  librivox?: BookMetaLibrivox;
};

/** A LibriVox recording's links. LibriVox pages are slug-based, so none is built from the
 * id; what the About card does with `url` is `librivoxUrl`'s rule. */
export type BookMetaLibrivox = {
  /** The LibriVox project id. */
  id: number;
  /** The recording's page on librivox.org. */
  url?: string;
  /** The whole recording as one zip on archive.org. */
  zip_url?: string;
};

/** One work in a series rail. Carries its own `web_url` so the client never
 * constructs meta URLs itself. */
export type BookMetaSeriesWork = {
  id: string;
  title: string;
  /** Its position on the rail as text ("3", "2.5"); "1-3" is a range (an omnibus
   * holding books 1 to 3). Read it with `@/lib/series-position`. */
  position: string;
  authors: MetaPersonRef[];
  cover_url?: string;
  web_url: string;
  /** A book the CALLER can open that is this work (resolved per request against
   * their libraries and share scope, so it can be in another library than the
   * envelope's). Absent when none could be placed, which needs the book's series to be
   * named like the rail (or the book to be the one the envelope is for), and on older
   * servers. */
  local?: BookRef;
  /** Every OTHER recording of this work the caller can open (server#241), resolved per
   * request like `local`, which stays the server's pick (the Next rule: the narrator of the
   * book just finished, then one started, then the same library, then unabridged). Absent
   * when `local` is the only one, and on older servers. */
  local_others?: BookRef[];
  /** The work's first release (the earliest across its recordings and marketplaces, Track
   * U1) at the precision the metadata knows: `"2027"`, `"2026-11"` or `"2026-11-12"`
   * (`formatReleaseDate`, `releaseIsFuture`). Absent when unknown, and on older servers. */
  release_date?: string;
};

/** Which reading order a series records (metaserve's `ordering` enum). Typed
 * loosely at the edges: an unknown upstream value falls back to the series name. */
export type BookMetaSeriesOrderingKind = 'publication' | 'chronological' | 'recommended';

/** Another reading order of the same ordering FAMILY (a primary series plus the
 * variants naming it), carried on the rail as an additive alternate view. */
export type BookMetaSeriesOrdering = {
  id: string;
  name: string;
  ordering?: BookMetaSeriesOrderingKind;
  /** Set when this view is itself a variant (names the family's primary). */
  ordering_of?: string;
  /** This work's position in this ordering - EMPTY/absent when the work is not in it. */
  position?: string;
  works: BookMetaSeriesWork[];
};

/** A series the work belongs to, with the full ordered rail (including the current
 * work - the UI filters it out by id). The top-level `works`/`position` are the
 * family's MAIN view (the primary order, or the variant for a work only a variant
 * places); `orderings` holds the family's other views. The three ordering fields are
 * additive - an older server omits them and every series is its own family. */
export type BookMetaSeries = {
  id: string;
  name: string;
  /** This work's position within the series. */
  position: string;
  works: BookMetaSeriesWork[];
  /** The main view's reading order, when the series states one. */
  ordering?: BookMetaSeriesOrderingKind;
  /** Set when the main view is itself a variant: the family's primary series id. */
  ordering_of?: string;
  /** The family's alternate views, in family order (primary first, then variants). */
  orderings?: BookMetaSeriesOrdering[];
};

/** Response of GET /libraries/{id}/meta. A discriminated union on `matched`:
 * `matched:false` when the book has no asin/isbn or the service found no match. An
 * unmatched book whose characters, recaps or description were generated on this server
 * (Bridge Phases 1a and 1c) carries them in `work` (`id` empty, `title` the book's own,
 * `authors` empty, `language` empty, and its `generated`). Older servers never send it. */
export type BookMeta =
  | { matched: false; work?: BookMetaWork }
  | {
      matched: true;
      work: BookMetaWork;
      recording?: BookMetaRecording;
      series?: BookMetaSeries[];
      web_url: string;
      /** The works before this one in its series, nearest first (at most 5). Only
       * sent when asked for with `include=previous` (capability `meta_bundle`);
       * absent when there are none and on older servers. Read from each rail's MAIN
       * view only (numbered positions, never an alternate reading order), so it is
       * not the reader's picked order that the book screen's own previous books
       * follow; a work that fails to load is left out. With `spoilers=hide` each
       * one's `recap_summary.ending` is left out. */
      previous?: BookMetaWork[];
    };

export type Progress = {
  library_id: number;
  path: string;
  position: number;
  duration: number;
  finished: boolean;
  playback_speed: number;
  version: number;
  device_id: string;
  updated_at: string;
  /** RFC3339 UTC: when the caller started the book. Sent by a server with
   * `progress_edit`; absent when unknown and on older servers. */
  started_at?: string;
  /** RFC3339 UTC: when the caller finished the book. Sent by a server with
   * `progress_edit`; absent when not finished (or unknown) and on older servers. */
  finished_at?: string;
  /** The name of the device that wrote this place, as the server knows it from that
   * device's sign-in (`listening_sync` servers; absent when unknown and on older servers). */
  device_name?: string;
  /** A place the server did not keep: another device's listening that diverged from this
   * row (`listening_sync` servers). Kept on the row until a device that saw it carries on
   * (or Jumps there), so the device that never saw the sync answer can still offer it. */
  other_place?: ListeningOtherPlace;
  /** The listen span that last placed this row, as its device sent it (`listening_sync`
   * servers, fe#421). Absent when anything else wrote the row since (a finish or unfinish, a
   * `PUT`, an edit, an import, a move, an Audible place sync) and on older servers. Read by the
   * watches only; the server ignores it on a `PUT`. */
  last_span?: ListeningLastSpan;
  /** The book's `Book.cover_version` (the cover URL's cache buster). Sent on
   * GET /me/progress rows whose path is an indexed book only: absent on a single
   * book's progress, a save's echo, a sync answer and on older servers. Never sent
   * back: the server ignores it on a PUT. */
  cover_version?: string;
};

export type ProgressSavedResponse = { progress: Progress };

export type ProgressResponse = { progress: Progress | null };

export type ProgressListResponse = { progress: Progress[] | null };

/** A listening place the server did not keep (Sync v2): the losing side of a diverged
 * event, in whole-book seconds on the server's timeline. */
export type ListeningOtherPlace = {
  position: number;
  device_id: string;
  /** "" when the server doesn't know the device's name. */
  device_name: string;
  updated_at: string;
};

/** The listen span that last placed a progress row (Sync v2), as its device sent it: its
 * `ended_at` on that device's own clock (never the clock-corrected time the row's `updated_at`
 * carries) and its `to_pos` in whole-book seconds on that device's timeline, before the
 * server moved a file place onto the book's current file order (so a row whose `position`
 * differs was remapped). */
export type ListeningLastSpan = {
  ended_at: string;
  to_pos: number;
};

// --- Listening sync (Sync v2, capability `listening_sync`) ------------------------

/** Why a listening span began. `resume`: the loaded or resumed place; `continue`: carrying
 * on after a cut; `moved_back` / `jump`: a deliberate move (a seek, a chapter, a bookmark,
 * Undo, an offer's Jump); `restart`: starting again from 0; `stay`: the listener answered
 * another device's offer with Stay (only to a `listening_stay` server: an older one refuses
 * it, so the Stay goes as a `jump` there). */
export type ListeningStart = 'resume' | 'continue' | 'moved_back' | 'jump' | 'restart' | 'stay';

/** What every listening event carries. `id` is the device's own (1-64 of
 * `[A-Za-z0-9_-]`, a UUID here), so a resend is a `duplicate`. `base_version` is the
 * progress version this device had acknowledged when the span began (absent: last write
 * wins). */
type ListeningEventBase = {
  id: string;
  library_id: number;
  path: string;
  base_version?: number;
};

/** A span of listening, in whole-book seconds on this device's timeline. Each end may also
 * carry its audio file (the file's rel path) and the seconds into it: the server prefers that
 * place when the file is in the book, so a place saved on a download's older file order
 * lands in the same file (fe#188). Both of a pair or neither. */
export type ListeningSpanEvent = ListeningEventBase & {
  kind: 'listen';
  from_pos: number;
  to_pos: number;
  from_file?: string;
  from_file_pos?: number;
  to_file?: string;
  to_file_pos?: number;
  /** The device's length of the book; 0 or absent sends no fingerprint. */
  duration?: number;
  /** (0, 4]; absent = 1. */
  playback_speed?: number;
  started_at: string;
  ended_at: string;
  start: ListeningStart;
};

/** Marking the book finished or not, at `at`. No positions. */
export type ListeningFinishEvent = ListeningEventBase & {
  kind: 'finish' | 'unfinish';
  at: string;
};

export type ListeningEvent = ListeningSpanEvent | ListeningFinishEvent;

/** Body of `POST /me/listening/sync`. Exactly one of `sent_at` (the device's clock at THIS
 * send attempt: the phone and the web always send it) and `clock_offset` (seconds, server
 * minus device: a watch relay). 0-500 events; `[]` is a clock probe. */
export type ListeningSyncRequest = {
  device_id: string;
  sent_at?: string;
  clock_offset?: number;
  events: ListeningEvent[];
};

/** Why an event was not applied (`not_applied`) or not stored (`rejected`). */
export type ListeningSyncReason =
  | 'older'
  | 'resume_behind'
  | 'invalid'
  | 'unknown_kind'
  | 'too_old'
  | 'duration_mismatch'
  | 'no_access'
  | 'not_found';

/** One event's outcome, in request order. Every status but `rejected` was stored (and
 * counts for history and sessions); `rejected` changed nothing. `diverged`: the server
 * kept `kept` and `other_place` is the place it did not keep. */
export type ListeningSyncResult = {
  id: string;
  status: 'applied' | 'duplicate' | 'diverged' | 'not_applied' | 'rejected';
  reason?: ListeningSyncReason | string;
  kept?: 'event' | 'stored';
  other_place?: ListeningOtherPlace;
};

/** Response of `POST /me/listening/sync`: the server's clock, a result per event, and the
 * progress rows of every book a stored event touched, read after the batch. */
export type ListeningSyncResponse = {
  server_time: string;
  results: ListeningSyncResult[];
  progress: Progress[] | null;
};

/** Body of PATCH /libraries/{id}/progress (capability `progress_edit`): the caller's
 * own edit, stamped with server time and a newer version (it beats older device saves;
 * a device with the book loaded overrides it on its next save). Every field is
 * optional: absent leaves it as it is.
 * - `finished: true` on a book not yet finished moves the position to the end and
 *   sets `finished_at` to now unless one is given; on a book already finished it
 *   changes neither.
 * - `finished: false` (mark unfinished) keeps the position unless one is given and
 *   clears `finished_at`. A book finished at its end is stored at (or within a few
 *   seconds of) its duration, and the player resumes an unfinished book at its saved
 *   position, so it would finish again at once: send a `position` (say 0) with
 *   `finished: false` for such a book.
 * - Dates are RFC3339 or `YYYY-MM-DD` (server time; a day-only finish is the end of
 *   that day, or now if sooner); `null` clears one. A date in the future, a finish
 *   before the start, or a finish on a book that isn't (becoming) finished is a 400.
 *   An edit that creates the progress (none yet) starts the book now, so a past
 *   `finished_at` there needs a `started_at` at or before it (or `null`).
 * It is not playback, so it records no listening session. */
export type ProgressEdit = {
  finished?: boolean;
  position?: number;
  started_at?: string | null;
  finished_at?: string | null;
};

/** Fields a client sends on PUT progress (server fills library_id/path/version). The
 * server ignores any dates here: a save stamps `started_at`/`finished_at` itself. */
export type ProgressInput = {
  position: number;
  duration: number;
  finished?: boolean;
  playback_speed?: number;
  version?: number;
  device_id?: string;
  updated_at?: string;
};

/** The caller's place in a book's ebook (capability `ebooks`, Bridge Phase 3b), kept per
 * user and keyed by the BOOK's path (never the epub's). Separate from listening
 * {@link Progress} on purpose. The server bumps `version` on every write it applies. */
export type ReadingProgress = {
  library_id: number;
  path: string;
  /** An EPUB CFI, `epubcfi(...)`. */
  cfi: string;
  /** How far into the book, 0 to 1. */
  progression: number;
  version: number;
  device_id: string;
  /** The saving device's name as the server knows it from the caller's sign-in (never
   * from the body); "" when unknown. */
  device_name?: string;
  updated_at: string;
  /** `'koreader'` when the place came from KOReader sync (v2.8.0 B1: an e-reader token's
   * push, `device_name` its token's name). Absent for a place the player saved, and on older
   * servers. */
  source?: 'koreader';
};

export type ReadingProgressResponse = { reading_progress: ReadingProgress | null };

/** Body of PUT /libraries/{id}/reading-progress. `base_version` is the stored `version`
 * this device last saw (0 for none): a save from another device than the stored row's,
 * made on an older version, is diverged, and the server keeps the further place of the
 * two instead of moving the reader back (the place not kept comes back as
 * {@link ReadingProgressSaved.other_place}). */
export type ReadingProgressInput = {
  cfi: string;
  progression: number;
  device_id: string;
  updated_at: string;
  base_version: number;
};

/** A place the server did not keep (a diverged save's loser): response only. */
export type OtherReadingPlace = {
  cfi: string;
  progression: number;
  device_id: string;
  device_name: string;
  updated_at: string;
  /** `'koreader'` when the place came from KOReader sync (see {@link ReadingProgress}). */
  source?: 'koreader';
};

/** Response of PUT /libraries/{id}/reading-progress: the stored row after the save (a
 * stale save gets the newer row back), and on a diverged save the place not kept. */
export type ReadingProgressSaved = {
  reading_progress: ReadingProgress;
  other_place?: OtherReadingPlace;
};

export type Bookmark = {
  id: number;
  library_id: number;
  path: string;
  position: number;
  note: string;
  /** A machine key, never display text: `''` when none, else `^[a-z][a-z0-9_]{0,31}$`.
   * The player's own keys are {@link BookmarkLabel}; a newer client may store others, so
   * check with `isBookmarkLabel` (`src/api/bookmark-labels.ts`) before naming one.
   * Sent by a server with `annotations` (always, `''` included); absent on older
   * servers. */
  label?: string;
  /** The device's id for the bookmark, when its POST sent one (capability
   * `bookmark_client_id`): the bookmark outbox's key for a bookmark it already sent.
   * Absent otherwise, and on older servers. */
  client_id?: string;
  created_at: string;
};

export type BookmarksResponse = { bookmarks: Bookmark[] };

/** The bookmark labels this player knows: the five a listener picks, and `fell_asleep`,
 * the sleep timer's automatic bookmark. The server checks only a label's shape (see
 * {@link Bookmark.label}), never this list. Ordered lists and a type guard live in
 * `src/api/bookmark-labels.ts`. */
export type BookmarkLabel =
  'quote' | 'favourite' | 'relisten' | 'funny' | 'question' | 'fell_asleep';

/** Body of PATCH /bookmarks/{id} (capability `annotations`, owner only): absent fields
 * are left as they are, at least one is required. `label: ''` clears the label; `note`
 * is at most 2000 characters. */
export type BookmarkPatch = { note?: string; label?: BookmarkLabel | '' };

export type Note = {
  id: number;
  library_id: number;
  path: string;
  position: number;
  body: string;
  created_at: string;
  updated_at: string;
};

export type NotesResponse = { notes: Note[] };

/** Body of PATCH /notes/{id} (capability `annotations`, owner only): absent fields are
 * left as they are, at least one is required. `body` is at most 10000 characters;
 * `position` (seconds on the whole-book timeline) is finite and >= 0. The edit moves
 * `updated_at`. */
export type NotePatch = { body?: string; position?: number };

/** A user-hearted item, addressed by (library_id, path). May be a navigation
 * folder, a book folder, or a single-file book. `is_book` reports whether the
 * server matched an indexed book at the path (so the client knows whether to open
 * the book screen or drill into the folder); the title/author/… fields are only
 * populated for books. */
export type Favourite = {
  library_id: number;
  path: string;
  is_book: boolean;
  title: string;
  author: string;
  series: string;
  series_index: number;
  /** The end of a range position (an omnibus of 1-3), as on a `Book`. */
  series_index_end?: number;
  duration: number;
  /** The book's `Book.cover_version` (the cover URL's cache buster) when `is_book`;
   * absent otherwise and on older servers. */
  cover_version?: string;
  created_at: string;
};

export type FavouritesResponse = { favourites: Favourite[] | null };

/** A recorded listening span (positions over a time range). */
export type History = {
  id: number;
  library_id: number;
  path: string;
  from_pos: number;
  to_pos: number;
  started_at: string;
  ended_at: string;
};

export type HistoryResponse = { history: History[] | null };

// --- Across books (player redesign Phase 4, capability `annotations`) -----------
// The caller's own rows over every book they can still open, newest first, one keyset
// page at a time. A row whose path is outside the caller's CURRENT access is left out
// (kept on the server). `book` is the list shape (no description), present when the
// path is indexed.

/** One page of an across-books list, as the client normalizes it: the rows (`items`,
 * the wire's `bookmarks`/`notes`/`history` array) and the cursor to the next page,
 * absent on the last one. An older server never sends `next_cursor`, so its answer is
 * exactly one page. Pass `next_cursor` back as {@link PageQuery.cursor}. */
export type Page<T> = { items: T[]; next_cursor?: string };

export type PageResponse<K extends string, T> = Record<K, T[] | null> & { next_cursor?: string };

/** Paging of the across-books lists. `limit` is 1-500 (the server's default 100, a
 * larger value is clamped); `cursor` is a previous page's opaque `next_cursor` (a
 * malformed one is a 400). */
export type PageQuery = { limit?: number; cursor?: string };

/** One of the caller's bookmarks across books (GET /me/bookmarks): newest made first. */
export type MyBookmark = Bookmark & { book?: Book };

/** One of the caller's notes across books (GET /me/notes): newest made first. */
export type MyNote = Note & { book?: Book };

/** One of the caller's listening spans across books (GET /me/history, every server):
 * newest ended first. `book` is sent by a server with `annotations` only. */
export type HistoryEntry = History & { book?: Book };

// --- User state & personal stats (player redesign Phase 1b) --------------------
// Each route is gated on its own capability flag (see Capabilities). Stored rows are
// path-keyed and survive re-indexing; a list read leaves out a row whose path is
// outside the caller's CURRENT access (kept on the server, not returned, not counted),
// but a whole-list replace (PUT) deletes such rows like any other row it doesn't list.

/** A user on the same server, as the collection share list names them. */
export type UserRef = { id: number; username: string };

/** One book on a stored list (Up next, a collection): its address, when it was
 * added (RFC3339), and the book in the list shape (no description) when the path is
 * indexed. */
export type BookListEntry = BookRef & {
  added_at: string;
  book?: Book;
};

/** One entry of the caller's Up next queue (capability `queue`), in queue order. */
export type QueueEntry = BookListEntry;

export type QueueResponse = { queue: QueueEntry[] };

/** One item of a collection (capability `collections`), in collection order. */
export type CollectionItem = BookListEntry;

/** A personal collection (capability `collections`): owned by the caller or shared
 * with them read-only. */
export type Collection = {
  id: number;
  name: string;
  description: string;
  owner: UserRef;
  /** Whether the caller owns it. Only the owner can change it; a viewer can only
   * leave (DELETE). */
  owned: boolean;
  /** Who it is shared with: sent to the owner only (`[]` when unshared), absent for a
   * viewer. */
  shared_with?: UserRef[];
  /** Items the CALLER can see (their own current access), not the owner's total. */
  item_count: number;
  /** The first (up to 4) visible indexed items, for a cover mosaic. */
  preview: Book[];
  created_at: string;
  /** Moves on a rename, a description change and any items change. */
  updated_at: string;
};

export type CollectionResponse = { collection: Collection };

export type CollectionsResponse = { collections: Collection[] };

/** Response of GET /me/collections/{id} (and of the items writes): the collection and
 * its items in order, filtered by the caller's current access. */
export type CollectionDetail = { collection: Collection; items: CollectionItem[] };

/** Body of POST /me/collections. `name` is 1-100 characters after trimming;
 * `description` at most 1000. */
export type CollectionInput = { name: string; description?: string };

/** Body of PATCH /me/collections/{id}: absent fields are left as they are. */
export type CollectionPatch = { name?: string; description?: string };

/** A user the caller can share a collection with (GET /me/share-targets): enabled,
 * non-demo, not the caller. */
export type ShareTarget = UserRef;

export type ShareTargetsResponse = { users: ShareTarget[] };

/** A rating value: a whole number of stars. */
export type RatingValue = 1 | 2 | 3 | 4 | 5;

/** The caller's rating of a book (capability `ratings`), stored on the book's own
 * path (rating a part/disc path rates its book). `note` is trimmed, at most 500
 * characters, `''` when none. */
export type Rating = BookRef & {
  rating: RatingValue;
  note: string;
  created_at: string;
  updated_at: string;
};

export type RatingSavedResponse = { rating: Rating };

export type RatingResponse = { rating: Rating | null };

/** One row of GET /me/ratings: the rating plus the book in the list shape when the
 * path is indexed. */
export type RatedBook = Rating & { book?: Book };

export type RatingsResponse = { ratings: RatedBook[] };

/** The `range` of the personal stats routes: the last 7/30/90 days, the last year
 * (`1y`), this calendar year (`year`, answered as its `YYYY`), or a calendar year
 * (`YYYY`, 2000 or later). The server reads an absent range as `30d`; anything else
 * is a 400. Days, hours and weekdays are in server time. */
export type StatsRange = '7d' | '30d' | '90d' | '1y' | 'year' | `${number}`;

/** The period a stats response covers. `range` is the label asked for (`year` comes
 * back as its `YYYY`); `from`/`to` are RFC3339 UTC; `timezone` is the server's zone
 * abbreviation at `to` and `utc_offset` its offset from UTC in minutes. */
export type StatsPeriod = {
  range: string;
  from: string;
  to: string;
  timezone: string;
  utc_offset: number;
};

/** The caller's totals for a period: `listened` in seconds (wall clock), `sessions`
 * that started in it, distinct `books` listened to, and books `finished` in it. */
export type StatsTotals = {
  listened: number;
  sessions: number;
  books: number;
  finished: number;
};

/** One day's listening in seconds; `date` is `YYYY-MM-DD` in server time. */
export type ListeningDay = { date: string; listened: number };

/** A book by the caller's listening time in the period. */
export type StatsTopBook = BookRef & {
  title: string;
  author: string;
  listened: number;
};

/** An author, narrator or series (the whole field value) by the caller's listening
 * time, with how many of its books they listened to. */
export type StatsTopName = { name: string; listened: number; books: number };

/** A book the caller finished in the period; `finished_at` is RFC3339. */
export type StatsFinishedBook = BookRef & {
  title: string;
  author: string;
  finished_at: string;
};

/** Listening by how it played: direct or through the transcoder, per codec (`''` =
 * unknown). */
export type StatsPlayback = {
  transcoded: boolean;
  codec: string;
  listened: number;
  sessions: number;
};

/** The app a token last identified as (the `X-AudioSilo-Client` header). */
export type ClientInfo = { app: string; version: string; platform: string };

/** An app version the caller listened with, and on how many of their devices. */
export type StatsClient = ClientInfo & { devices: number };

/** Response of GET /me/stats (capability `user_stats`): the caller's own listening,
 * never anyone else's. Totals, `days` and `hour_weekday` count all of the caller's
 * time; the top lists and `finished_books` only cover books inside the caller's
 * current access (a revoked share's books never echo back). */
export type UserStats = StatsPeriod & {
  totals: StatsTotals;
  /** The same length of time just before `from`, for deltas. */
  previous: StatsTotals;
  /** Seconds of `totals.listened` that are estimates (listening from before the server
   * recorded sessions); in the totals and top lists, never in `days`/`hour_weekday`. */
  estimated: number;
  /** Every day of the period, oldest first, zeros included. */
  days: ListeningDay[];
  /** Listened seconds as [weekday][hour]: 7 rows (0 = Monday) of 24 hours, server
   * time, from raw sessions only. */
  hour_weekday: number[][];
  /** At most 10 each. */
  top_books: StatsTopBook[];
  top_authors: StatsTopName[];
  top_narrators: StatsTopName[];
  top_series: StatsTopName[];
  /** Newest first, at most 100. */
  finished_books: StatsFinishedBook[];
  playback: StatsPlayback[];
  clients: StatsClient[];
};

export type UserStatsResponse = { stats: UserStats };

/** Response of GET /me/listening (capability `user_stats`): the caller's listening
 * day by day and nothing else. Streaks are the client's to compute from `days`. */
export type MyListening = StatsPeriod & { days: ListeningDay[] };

/** The caller's yearly goal: books finished per calendar year (1-1000). */
export type ListeningGoal = { books_per_year: number; updated_at: string };

/** Response of GET and PUT /me/goal (capability `user_stats`): the goal (`null` when
 * unset), the current calendar `year` (`YYYY`, server time) and the books the caller
 * has `finished` in it. */
export type ListeningGoalStatus = { goal: ListeningGoal | null; year: string; finished: number };

/** Response of GET and PUT /me/household (capability `household`): whether the caller
 * shares what they are listening to with the other people on the server. Off by default.
 * PUT takes the same shape (the field is required). A demo account's PUT is a 403. */
export type HouseholdSettings = { share_listening: boolean };

/** A housemate's state, from the age of their newest progress save: `playing` within a
 * minute, `paused` within ten minutes, `recent` within the last 24 hours. */
export type HouseListeningState = 'playing' | 'paused' | 'recent';

/** One other person on the server who shares, on their newest book (capability
 * `household`). Never carries a device, an address, an app or a token. */
export type HouseListeningRow = {
  /** True when this listener's grant does not reach the row's book (a disc folder of a
   * book outside their grant, a book no longer indexed): show the local cover, ask for
   * no art and open nothing. Sent only when true; absent on older servers, so treat
   * missing as false. */
  outside_grant?: boolean;
  user_id: number;
  username: string;
  library_id: number;
  path: string;
  /** The index's title, else the path's last segment (never empty). */
  title: string;
  author: string | null;
  state: HouseListeningState;
  /** Seconds into the whole book. */
  position: number;
  /** Whole-book seconds; null when unknown. */
  duration: number | null;
  /** The chapter at `position` as the server tidies it; null for a single-chapter book,
   * and for a chapter whose title names nothing ("Track 01"), where `chapter_index`
   * still says which (show "Chapter N"). */
  chapter: string | null;
  /** 0-based; null for a single-chapter or unindexed book. */
  chapter_index: number | null;
  /** The newest save, fixed-width UTC milliseconds (`2026-10-09T19:59:30.000Z`). */
  updated_at: string;
  /** The book's `Book.cover_version` (the cover URL's cache buster) when the row's path
   * is an indexed book; absent otherwise and on older servers. */
  cover_version?: string;
};

/** Response of GET /household/listening (capability `household`). Reciprocal:
 * `listening` is `[]` unless the caller shares (`sharing`). Otherwise one row per other
 * enabled, non-demo person who shares and listened in the last 24 hours, on a book the
 * caller may see, newest first. */
export type HouseListening = { sharing: boolean; listening: HouseListeningRow[] };

/** Response of POST /cast/token (capability `cast`): a short-lived (24 h) credential for
 * ONE book, accepted only as the `?token=` of that book's cover and stream URLs (never as
 * a header, never on another route or book). `expires_at` is fixed-width UTC
 * milliseconds. */
export type CastToken = { token: string; expires_at: string };

/** One of the caller's own signed-in devices (capability `my_devices`): a session (a
 * paired phone, a browser) or an API key. */
export type MyDevice = {
  id: number;
  kind: 'session' | 'api';
  /** The device name sent at sign-in (an API key's label). */
  name: string;
  /** Null until the token makes a request naming its app. */
  client: ClientInfo | null;
  created_at: string;
  last_seen: string | null;
  /** The address of the token's newest request (`''` before any). Omitted from cached rows. */
  last_ip?: string;
  /** Whether this is the token making the request (this device). */
  current: boolean;
  /** The caller's household members signed in on this device (made here, still live):
   * `DELETE /me/devices/{id}?also_members=1` signs them out with it. Capability
   * `household_members`; absent on older servers and on a member's own device rows. */
  member_sign_ins?: { id: number; name: string }[];
};

export type MyDevicesResponse = { devices: MyDevice[] };

/** Response of DELETE /me/devices/{id}: `current` is true when the caller signed out
 * the very token it used, which is dead from then on (sign out locally). */
export type MyDeviceRevoked = {
  current: boolean;
  /** How many of the caller's household members' sign-ins made on that device were
   * signed out with it (`?also_members=1`; 0 without it). Capability
   * `household_members`; absent on older servers. */
  members_signed_out?: number;
};

// --- Household members (capability `household_members`, player redesign Phase 8b-1) ---
// Accounts the caller owns and manages: a kid (no password or API keys; the owner signs
// them in) or a grown-up. A member's access is everything the owner can listen to
// (`all`) or only the owner's collections shared with them (`collections`).

/** A household member's kind. */
export type MemberKind = 'kid' | 'grownup';

/** What a household member can listen to: everything their owner can (`all`), or only
 * the owner's collections shared with them (`collections`). */
export type MemberAccess = 'all' | 'collections';

/** One of the owner's collections shared with a member, with its item count. */
export type HouseholdMemberCollection = { id: number; name: string; items: number };

/** One of the caller's household members (GET /me/household/members, and the answers of
 * POST and PATCH). Timestamps are fixed-width UTC milliseconds. */
export type HouseholdMember = {
  id: number;
  /** The name the owner gave them (the username when none). */
  name: string;
  username: string;
  kind: MemberKind;
  access: MemberAccess;
  created_at: string;
  /** The owner's collections shared with them: present (possibly `[]`) for
   * `access: 'collections'`, absent for `all`. */
  collections?: HouseholdMemberCollection[];
  /** How many devices they are signed in on (sessions plus API keys). */
  devices: number;
  /** Null when they have never listened. */
  last_listened_at: string | null;
};

/** Why the caller can't add household members: the server's switch is off
 * (`feature_off`), the admin turned it off for this person (`not_allowed`), the caller is
 * a member themselves (`member`) or a demo account (`demo`). Being at the cap is not a
 * reason: compare `members.length` with `max`. */
export type HouseholdMembersReason = 'feature_off' | 'not_allowed' | 'member' | 'demo';

/** Response of GET /me/household/members (capability `household_members`). `allowed`
 * gates adding only: an owner can always rename, sign out and delete the members they
 * have. `max` is the most members one person may have. Members sorted oldest first. */
export type HouseholdMembers = {
  allowed: boolean;
  /** Present when `allowed` is false. */
  reason?: HouseholdMembersReason;
  max: number;
  members: HouseholdMember[];
};

/** Body of POST /me/household/members. `name` is 1-40 characters after trimming (the
 * server derives the username). `sign_in_here` also signs the member in on the caller's
 * device (the answer's `session`). `collection_ids` is the full set of the caller's own
 * collections to share with them (sent for `access: 'collections'`). */
export type AddMemberBody = {
  name: string;
  kind: MemberKind;
  access: MemberAccess;
  sign_in_here?: boolean;
  collection_ids?: number[];
};

/** Response of POST /me/household/members (201): the new member, and their session on
 * this device when the body asked for `sign_in_here`. */
export type AddMemberResult = { member: HouseholdMember; session?: AuthSession };

/** Body of PATCH /me/household/members/{id}: absent fields are left as they are (at least
 * one is required). `kind: 'kid'` removes the member's password and API keys.
 * `collection_ids` replaces the set of the caller's collections shared with them. */
export type UpdateMemberBody = {
  name?: string;
  kind?: MemberKind;
  access?: MemberAccess;
  collection_ids?: number[];
};

// --- AudioSilo Bridge (capability `bridge`, admin only) ------------------------------
// The server queues jobs; the paired Bridge claims and runs them and reports back. The
// player is an admin's window onto one kind, `sidecars.generate` (characters and recaps
// for a book), through the admin routes `/admin/bridge/**` (a non-admin gets a 403).
// Hand-mirrored from the server's `internal/bridge` (Job) and `internal/api`.

/** Where a Bridge job stands. `queued`, `claimed`, `running` and `needs_attention`
 * (parked: a person has to look at it in the Bridge, or it resumes by itself at
 * `progress.park.retry_at`) are open; the other three are final. */
export type BridgeJobState =
  'queued' | 'claimed' | 'running' | 'needs_attention' | 'done' | 'failed' | 'cancelled';

/** One Bridge job (GET/POST /admin/bridge/jobs, GET /admin/bridge/jobs/{id}, the
 * estimate's `open_job`). `params`, `progress` and `result` are the kind's own objects
 * (for `sidecars.generate`: {@link SidecarsGenerateParams},
 * {@link SidecarsGenerateProgress}, {@link SidecarsGenerateResult}); `null` until set.
 * Timestamps are RFC 3339 UTC. */
export type BridgeJob = {
  id: number;
  kind: string;
  /** Null for a job about no library. */
  library_id: number | null;
  /** The book's own path (`rel_path`: the admin routes take exactly that, and a part path
   * is a 404); null for a job about a whole library or none. */
  path: string | null;
  params: SidecarsGenerateParams | Record<string, unknown> | null;
  state: BridgeJobState | (string & {});
  progress: SidecarsGenerateProgress | null;
  result:
    | SidecarsGenerateResult
    | ReadalongAlignResult
    | LibrivoxFetchResult
    | Record<string, unknown>
    | null;
  /** Empty unless the job failed, or is parked (the park message). */
  error: string;
  /** The admin who queued it; null once that account is deleted. */
  requested_by: UserRef | null;
  priority: number;
  attempts: number;
  lease_until: string | null;
  cancel_requested: boolean;
  created_at: string;
  updated_at: string;
  claimed_at: string | null;
  finished_at: string | null;
};

/** Response of GET /admin/bridge/jobs: newest first, `next_before` for the next page. */
export type BridgeJobList = { jobs: BridgeJob[]; next_before?: number };

/** Body of POST /admin/bridge/jobs. */
export type BridgeJobRequest = {
  kind: string;
  library_id: number;
  path: string;
  params?: SidecarsGenerateParams;
};

/** `sidecars.generate`'s params (the server refuses unknown fields). `source` defaults to
 * `auto` (the ebook when an `.epub` sits in the book's folder, else the audio);
 * `contribute` to `local` (the results stay on this server; `issue` also offers them to
 * the community, which the player never asks for); `work_id` names the community work
 * when known (at most 200 bytes). */
export type SidecarsGenerateParams = {
  source?: 'auto' | 'audio' | 'ebook';
  contribute?: 'local' | 'issue';
  work_id?: string;
};

/** Why a parked job stopped, while it is parked (`needs_attention`). `code` is the
 * engine's park code (`agent_unavailable`, `budget_exceeded`, `book_not_writable`...),
 * `hint` the Bridge's English (for the console; the player says the code in its own
 * words), `retry_at` when an availability park resumes by itself. */
export type BridgeJobPark = { code: string; hint?: string; retry_at?: string };

/** `sidecars.generate`'s progress (the Bridge's PATCH; stored opaquely, so every field
 * is optional here). `step` is always set by the Bridge: an engine stage name or
 * `waiting` / `writing` / `rescanning`; `stage` the engine state when known. */
export type SidecarsGenerateProgress = {
  step?: string;
  message?: string;
  done?: number;
  total?: number;
  stage?: string;
  /** The engine's whole-book estimate of the time left. */
  eta_seconds?: number;
  /** Agent spend so far. */
  cost_usd?: number;
  source?: 'audio' | 'ebook';
  park?: BridgeJobPark;
};

/** `sidecars.generate`'s result on `done`. */
export type SidecarsGenerateResult = {
  library_id: number;
  path: string;
  source: 'audio' | 'ebook';
  /** The file names written into the book's `.audiosilo/`. */
  files: string[];
  characters: number;
  recaps: number;
  cost_usd?: number;
  work_id?: string;
  /** Only with `contribute: issue`: where each dimension was offered. */
  contributed?: { characters?: string; recaps?: string };
  /** Whether the run also wrote the book's `description.json` (Bridge Phase 1c). Absent
   * from an older Bridge. */
  description?: boolean;
  /** Why no description was written, in a few plain words; only when `description` is
   * false. */
  description_error?: string;
};

/** `readalong.align`'s result on `done` (Bridge Phase 3c): the map it wrote (`file`, the
 * book's `.audiosilo/readalong.json`), how much of the text and the audio lined up (0..1),
 * how many sections, sentences and long audio gaps it holds, how many windows the heal
 * transcribed again, whether the run transcribed the audio (false when it reused a
 * transcript the Bridge kept) and the sha256 of the ebook it aligned. Its progress is
 * {@link SidecarsGenerateProgress}'s shape (`stage` reaching `readalong_aligning`). */
export type ReadalongAlignResult = {
  library_id: number;
  path: string;
  file: string;
  coverage: { text: number; audio: number };
  sections: number;
  spans: number;
  audio_gaps: number;
  heal_windows: number;
  transcribed: boolean;
  ebook_sha256: string;
};

// --- Add from LibriVox (LibriVox L6; admin only) -----------------------------------------
// The community metadata database's LibriVox works and recordings (never librivox.org),
// and the Bridge's `librivox.fetch`, which downloads a recording into a books library.
// Hand-mirrored from the server's `internal/api/handlers_librivox.go` and
// `internal/meta/librivox.go`. Every list is a list (never null).

/** One work of GET /admin/librivox/search: a work with at least one LibriVox recording. */
export type LibrivoxHit = {
  work_id: string;
  title: string;
  authors: MetaPersonRef[];
  /** Its language tag ("en"). */
  language: string;
  /** The earliest release date of its recordings (YYYY, YYYY-MM or YYYY-MM-DD), "" for
   * none. */
  release_date: string;
};

/** One managed module of GET /admin/modules (the server's `internal/api/modules.go`). */
export type AdminModule = {
  /** Its id, which is its capability flag too (`podcasts`). */
  id: string;
  /** The console's toggle. */
  enabled: boolean;
  /** The capability flag as the server has it now: on, with its Bridge requirement met. */
  active: boolean;
  /** The Bridge feature it needs; absent for a module that needs no Bridge. */
  requires_bridge?: string;
  /** Where it stands with that feature: no Bridge heard from lately (none paired reads the
   * same), an online one that does not offer it, or one that does. Absent for a module
   * that needs no Bridge; another word is a newer server's. */
  bridge_state?: 'offline' | 'no_feature' | 'ready' | (string & {});
};

/** Response of GET /admin/modules (admin only): every managed module. */
export type AdminModules = { modules: AdminModule[] };

/** Response of GET /admin/librivox/search. */
export type LibrivoxSearchResult = { results: LibrivoxHit[] };

/** One LibriVox recording of GET /admin/librivox/work. */
export type LibrivoxRecording = {
  recording_id: string;
  /** The LibriVox project it is (what an Add names). */
  librivox_id: number;
  narrators: MetaPersonRef[];
  /** 0 when unknown. */
  runtime_min: number;
  /** Its sections, 0 when unknown. */
  chapter_count: number;
  /** An absolute http(s) URL, else "". The player never loads it (a third-party host). */
  cover_url: string;
  /** Its LibriVox catalogue page, else "". */
  url: string;
  /** The books on this server recorded as this recording (any library). */
  in_library: BookRef[];
  /** Its open `librivox.fetch` job in any library, else null. */
  job: { id: number; state: BridgeJobState | (string & {}) } | null;
};

/** Response of GET /admin/librivox/work: a work and its LibriVox recordings only. */
export type LibrivoxWork = {
  work: { id: string; title: string; authors: MetaPersonRef[]; language: string };
  recordings: LibrivoxRecording[];
};

/** `librivox.fetch`'s result on `done`: where the book landed (`files` and `bytes` count
 * the cover too); a failed one may carry `code` instead. Its progress is the shared shape
 * ({@link SidecarsGenerateProgress}'s `step`, `message`, `done`, `total` and `park`):
 * `step` is one of `manifest`, `download`, `cover`, `place`, `rescan`, and `done`/`total`
 * count sections. */
export type LibrivoxFetchResult = {
  library_id?: number;
  path?: string;
  librivox_id?: number;
  files?: number;
  bytes?: number;
  code?: string;
};

/** Response of POST /admin/librivox/fetch (202): the queued job, or the open one for the
 * same library and project. */
export type LibrivoxFetchAnswer = { job: BridgeJob };

/** Response of GET /admin/bridge/estimate?kind=readalong.align (the confirmation before
 * making a book's read-along): the most transcription it may take (the book's whole audio;
 * less when the Bridge still has its transcript, and never an agent), whether the Bridge
 * sent its figures, whether it can write the library, the book's ebook (null: none; the job
 * would be refused 409 `no_ebook` unless it is made from the narration; Phase 3d: it may be
 * the one made from the narration, `source: 'transcript'`), its read-along now (null for
 * none) and the open job a new one would be (an open `readalong.align`) or would wait for
 * (an open `sidecars.generate` or `chapters.detect`, 409 `generate_open` / `detect_open`);
 * absent for none. */
export type ReadalongEstimate = {
  kind: string;
  asr_hours: number;
  figures: boolean;
  writable: boolean;
  ebook: BookEbook | null;
  readalong: BookReadalong | null;
  open_job?: BridgeJob;
  /** Bridge Phase 3d: the job makes the read-along from the narration (the server's
   * `narrationReadalong`: the book has no real ebook, its library's "Read-along from the
   * narration" is on, and the Bridge offers `readalong_narration`), writing the ebook from
   * the transcript. Absent on an older server: false. */
  from_narration?: boolean;
  /** Bridge Phase 3d: whether the Bridge still holds the book's transcript (`held`, until
   * `until`, RFC 3339; null when not held), so the job transcribes nothing; a hint, the
   * job's own check decides. Null when not known (a Bridge that makes no read-along from the
   * narration, or a report the server could not read); absent on an older server. */
  transcripts?: ReadalongTranscripts | null;
};

/** The read-along estimate's `transcripts` ({@link ReadalongEstimate.transcripts}). */
export type ReadalongTranscripts = { held: boolean; until: string | null };

/** An earlier book of the same series, in the same library, with no recaps yet (the
 * estimate's `earlier`, in reading order), with what generating it is expected to take
 * (costed from its audio), so the confirmation can quote the whole run it queues. */
export type BridgeEstimateBook = {
  library_id: number;
  path: string;
  title: string;
  series_index: string;
  /** Transcription time; 0 when not known (no figures, or the audio's length unknown). */
  asr_hours: number;
  /** The expected agent cost; null when there is no estimate. */
  agent_cost_usd: number | null;
};

/** A book's state in the estimate's series list (server#638, the server's `seriesState`):
 * `done` (recaps generated here or the community's: `recaps_from`), an open generate job
 * `queued`, `generating` or `waiting` (parked, needs attention), `busy` (an open job of
 * another kind refuses a generate job now, a chapter detection, say), `missing` (none), or
 * `unknown` (the community couldn't be asked). Only a `missing` book is ever queued. The
 * wire field stays open: a state a newer server adds is never queued either. */
export type BridgeSeriesState =
  'done' | 'queued' | 'generating' | 'waiting' | 'busy' | 'missing' | 'unknown' | (string & {});

/** A book of the estimate's series list (`BridgeEstimateSeries.books`). */
export type BridgeSeriesBook = BridgeEstimateBook & {
  /** The estimate's own book. */
  current?: boolean;
  state: BridgeSeriesState;
  /** Where a `done` book's recaps come from. */
  recaps_from?: 'generated' | 'community';
  /** Its open generate job, in an open state. */
  job_id?: number;
  /** It has a description, generated here or the community's; absent when not known. The
   * player writes none (the console's describe offer). */
  description?: boolean;
};

/** The book's numbered series around it (server#638): the nearest 30 books before and
 * after it in its library, in reading order, the book itself among them (`current`);
 * `more_before`/`more_after` when the list leaves some out. */
export type BridgeEstimateSeries = {
  name: string;
  more_before: boolean;
  more_after: boolean;
  books: BridgeSeriesBook[];
};

/** What a book already has, per source (the estimate's `has`). `description` (Bridge
 * Phase 1c): the community's `community_description`, or one generated here; absent on
 * older servers. */
export type BridgeContentFlags = { characters: boolean; recaps: boolean; description?: boolean };

/** Response of GET /admin/bridge/estimate (the confirmation before generating). */
export type BridgeEstimate = {
  kind: string;
  library_id: number;
  path: string;
  /** What the run reads: the ebook when an `.epub` sits directly in the book's folder. */
  source: 'audio' | 'ebook';
  /** The ebook's path, for an ebook run. */
  ebook?: string;
  duration_seconds: number;
  /** Transcription time: 0 for an ebook, and for audio when it is not known (the Bridge
   * sent no figures, or the audio's length is unknown). */
  asr_hours: number;
  /** The expected agent cost; null while the Bridge has no history to go on. */
  agent_cost_usd: number | null;
  /** The agent runs on a subscription login, so the cost is notional. */
  subscription: boolean;
  /** The agent container answers and has a credential. */
  agent_ready: boolean;
  /** The Bridge can offer the results to the community (a job may ask for `contribute:
   * issue`); the player never does. Absent on older servers. */
  can_contribute?: boolean;
  /** The Bridge has sent its figures: without them `agent_ready`, `subscription` and the
   * costs are only defaults, so a false `agent_ready` means "not known", not "not ready".
   * Absent on servers before it (read as not known). */
  figures?: boolean;
  /** The library is mapped on the Bridge and writable there. */
  writable: boolean;
  /** The Bridge is online and runs `sidecars.describe` (a description from the notes it
   * kept, Bridge Phase 1c); the player queues none. Absent on older servers. */
  can_describe?: boolean;
  /** The Bridge builds a book's run on an earlier book's community recaps when it has no
   * notes of its own of that book (server#638); without it the series sentence says that
   * book's successor starts fresh. Absent on older servers. */
  can_carryover?: boolean;
  /** `community_unknown`: the community couldn't be asked just now, so `community` is no
   * answer (never "none"); omitted otherwise. `files` (server#616): every generated file
   * the book has, a hand-placed `recaps.json` holding only a summary included (what a run
   * rewrites); absent on older servers. */
  has: {
    community: BridgeContentFlags;
    local: BridgeContentFlags;
    files?: BridgeContentFlags;
    community_unknown?: boolean;
  };
  /** The nearest earlier books still missing recaps, at most 10, reading order: for a
   * server without `series` (the dialog's fallback). */
  earlier: BridgeEstimateBook[];
  /** The book's series around it (server#638): null for a book in no numbered series,
   * absent from an older server (the dialog falls back to `earlier`). */
  series?: BridgeEstimateSeries | null;
  /** The open `sidecars.generate` job for this book, else (Bridge Phase 1d) the open job of
   * another kind that refuses a new one now: a `chapters.detect` job queued or working (the
   * server answers a generate job for the book 409 `detect_open` until it ends; the
   * player's `blockedReason` holds Generate back for it), or (Phase 2b) a
   * `sidecars.contribute` job queued or working (409 `contribute_open`, held back the same
   * way; a queued one held while the Contributions module is off is not reported). Its `kind`
   * says which; absent for none. */
  open_job?: BridgeJob;
};

// --- Podcasts (Bridge Phase 2c on the server; the player's views are Phase 2d-1) ---------
// Hand-mirrored from the server's `internal/catalog/podcasts.go` and
// `internal/bridge/podcast_demand.go`. Every key inside these objects is always sent (the
// server's `omitempty` ones are optional here); dates are RFC3339.

/** The on-demand fetch states of an absent episode. The wire field stays open. */
export type PodcastFetchState =
  'absent' | 'queued' | 'fetching' | 'ready' | 'failed' | 'unavailable';

/** An episode's fetch status: what `GET /libraries/{id}/podcasts/fetch` answers, a
 * `/stream` 503 carries, and an episode row's `fetch`. `error` is set when `failed` or
 * `unavailable` (its `code` is one of the server's safe codes: `too_large`, `module_off`,
 * `bridge_unavailable`, `fetch_limit`, `demo_account`, `http_404`, ...; its `message` is the
 * server's English, never shown). */
export type PodcastFetchStatus = {
  state: PodcastFetchState | (string & {});
  request_id: number | null;
  bytes_received: number;
  bytes_total: number | null;
  /** How long to wait before asking again (0 once it is settled). */
  retry_after_seconds: number;
  error: { code: string; message: string } | null;
};

/** `{fetch}`: the answer of GET and POST `/libraries/{id}/podcasts/fetch`. */
export type PodcastFetchResponse = { fetch: PodcastFetchStatus };

/** The `code` of a `/stream` 503 for an episode not on the server yet
 * (`PodcastFetchPendingError`). */
export type PodcastFetchPendingCode =
  'podcast_fetching' | 'podcast_fetch_unavailable' | 'podcast_fetch_failed';

/** What an episode row and an item's `episode` say about the file on the server. */
export type PodcastGeneration = {
  /** The fetch status while the episode is not on the server (absent once it is, and on a
   * server without a Bridge). */
  fetch?: PodcastFetchStatus;
  /** Which fetch of the episode the file is (1 the first; absent before one). */
  generation?: number;
  sha256?: string;
  /** True when the file's audio changed since an earlier generation (a feed that serves
   * different ads, say), so a saved place may not land on the same words. Absent before
   * the first fetch; `false` is kept as sent. */
  timeline_changed?: boolean;
};

export type PodcastEpisodeType = 'full' | 'trailer' | 'bonus';

/** Where an episode's `duration` comes from: the file, the feed, or nowhere (0). */
export type PodcastDurationSource = 'file' | 'feed' | 'none';

/** {@link Book.episode}: the episode facts of an item that is one. */
export type PodcastEpisodeInfo = PodcastGeneration & {
  /** The show's folder (its `PodcastShow.path`). */
  show_path: string;
  published: string | null;
  season: number | null;
  episode: number | null;
  episode_type: PodcastEpisodeType | (string & {});
  explicit: boolean;
  /** The file is on the server (no fetch needed to play it). */
  downloaded: boolean;
  duration_source: PodcastDurationSource | (string & {});
  /** The feed no longer lists it (a kept file still plays). */
  removed: boolean;
};

/** One row of `GET /libraries/{id}/podcasts/episodes`. */
export type PodcastEpisode = PodcastGeneration & {
  path: string;
  title: string;
  published: string | null;
  /** Seconds; 0 when `duration_source` is `none`. */
  duration: number;
  duration_source: PodcastDurationSource | (string & {});
  season: number | null;
  episode: number | null;
  episode_type: PodcastEpisodeType | (string & {});
  explicit: boolean;
  description: string;
  downloaded: boolean;
  /** Bytes of the file on the server (0 while absent). */
  size: number;
  removed: boolean;
};

/** A page of a show's episodes; `next_cursor` continues it (null on the last page). */
export type PodcastEpisodePage = { episodes: PodcastEpisode[]; next_cursor: string | null };

/** The episode list's order: by `published`, then path (undated episodes first when
 * oldest first, last when newest first). The server orders; the player never re-sorts. */
export type PodcastEpisodeOrder = 'newest' | 'oldest';

export type PodcastError = { code: string; message: string };

/** A show, from `GET /libraries/{id}/podcasts` (title order) and `GET /me/podcasts`. */
export type PodcastShow = {
  library_id: number;
  /** The show's folder: its identity (`?show=` of the episode list, the cover's `path`). */
  path: string;
  title: string;
  author: string;
  description: string;
  link: string;
  language: string;
  /** `serial` shows read oldest first. */
  type: 'episodic' | 'serial' | (string & {});
  explicit: boolean;
  /** A private feed (its URL is a secret): visible only to the people who follow it. */
  private: boolean;
  /** The feed's address; null for a private feed. */
  feed_url: string | null;
  feed_host: string;
  podcast_guid: string;
  episode_count: number;
  latest_published: string | null;
  /** The artwork's cache buster (`coverUrl`'s `version`). */
  cover_version: string;
  /** The caller follows it. */
  following: boolean;
  status: {
    last_checked: string | null;
    last_success: string | null;
    next_check: string | null;
    /** The last check failed (the player says so, never the code). */
    error: PodcastError | null;
    /** A check found the Bridge no longer holds this private feed's address
     * (`feed_secret_missing`) and none has succeeded since: following it again by its
     * address restores it (server#443). Absent on older servers. */
    secret_missing?: boolean;
    /** Episodes the last successful check added to the feed (0 when it found none), kept
     * through a failed one; null before any check by a server that records it, absent on
     * older servers (fe#466). The show's episodes may lag it while the server indexes them. */
    new_episodes?: number | null;
  };
  /** How many episodes the server keeps (an admin setting; the player shows none). */
  retention?: { mode: string; keep: number; days: number };
};

export type PodcastShowsResponse = { shows: PodcastShow[] | null };

/** A follow-by-URL request in flight (Bridge Phase 2d-2 shows them; listed by
 * `GET /me/podcasts` already). */
export type PodcastRequest = {
  id: number;
  library_id: number | null;
  state: string;
  feed: string;
  /** The show's name as the directory or the imported list gave it (v2.7.0, fe#126): null
   * for a follow by address, a private feed, or a request from before; absent on older
   * servers. */
  title?: string | null;
  private: boolean;
  show_path: string | null;
  error: PodcastError | null;
  created_at: string;
  updated_at: string;
};

/** `GET /me/podcasts`: the shows the caller follows, across their podcast libraries. */
export type MyPodcasts = { shows: PodcastShow[]; requests: PodcastRequest[] };

/** `POST /podcasts/follow`: following at once (a path), or (by URL, 2d-2) a request. */
export type PodcastFollowResult =
  { state: 'following'; show: PodcastShow } | { state: 'subscribing'; request: PodcastRequest };

// --- Podcast discovery and OPML (Bridge Phase 2c-3 on the server; the player's Find shows
// is Phase 2d-2). Hand-mirrored from the API reference ("Podcast discovery", "OPML import
// and export"); every key inside these objects is always sent, nulls included.

/** A podcast directory the server can search. */
export type PodcastDiscoveryProvider = 'itunes' | 'podcast_index';

/** `GET /podcasts/discovery/providers`: always both, `itunes` first; `podcast_index` is
 * `available` only when the server holds its key pair. */
export type PodcastDiscoveryProviders = {
  providers: { id: PodcastDiscoveryProvider | (string & {}); available: boolean }[];
};

/** One search result: a public show the directory lists. Nothing in it says whether the
 * server already has it. */
export type PodcastDiscoveryResult = {
  title: string;
  author: string;
  /** The normalized public feed address: what a follow sends. */
  feed_url: string;
  /** Relative: `/api/v1/podcasts/discovery/artwork?id=<64 hex>` (the server's proxy), or
   * null. Load it through `discoveryArtworkUrl`. */
  artwork_url: string | null;
  /** Each directory's id as a decimal STRING (they exceed 2^53), null when unknown. */
  provider_ids: { itunes: string | null; podcast_index: string | null };
  episode_count: number | null;
  /** The show's page on the directory, or null. */
  provider_url: string | null;
};

/** `GET /podcasts/discovery/search`. `query` echoes the cleaned search text; `country`
 * is null for Podcast Index. */
export type PodcastDiscoverySearch = {
  provider: PodcastDiscoveryProvider;
  query: string;
  country: string | null;
  results: PodcastDiscoveryResult[];
};

/** `POST /podcasts/check`'s 202: the poll asked for (an open one when there is one). */
export type PodcastCheckResult = { request: { id: number; state: string } };

/** What an OPML import did with one subscription. */
export type OpmlRowStatus =
  | 'followed'
  | 'already_following'
  | 'queued'
  | 'already_queued'
  | 'duplicate'
  | 'invalid'
  | 'limited'
  | 'unavailable'
  | 'error';

/** One subscription of an imported OPML list. */
export type OpmlImportRow = {
  /** 1-based among ALL outlines, categories included. */
  outline_index: number;
  status: OpmlRowStatus | (string & {});
  /** A redacted label (scheme and host, "/..." for the rest); null for a missing or
   * invalid address. */
  feed: string | null;
  private: boolean;
  path: string | null;
  request_id: number | null;
  /** A `duplicate`'s earlier `outline_index`. */
  duplicate_of: number | null;
  /** Why a row was not followed. An `error` row whose feed this caller failed to follow in
   * this library within the last hour has the code `recently_failed`
   * and `request_id` = that failed request: it is not queued again and does not count
   * against the upload's five (server v2.4.0; an older server queues it again). Only a
   * single follow by address retries it. */
  error: PodcastError | null;
};

/** `POST /podcasts/opml/import?library_id=`: the decisions, not completion. */
export type OpmlImportResult = { library_id: number; rows: OpmlImportRow[] };

/** `GET /podcasts/opml/export` as the client hands it back: the document and the
 * `X-OPML-*` counts (null when a header can't be read, as cross-origin without the
 * server exposing it). A client-side shape, not a JSON body. */
export type OpmlExport = {
  text: string;
  exported: number | null;
  omittedPrivate: number | null;
  omittedUnavailable: number | null;
};

/** What an upcoming item is (Track U1): a `preorder` (its release date still ahead), a
 * `released` work (out within the server's `window_days`), or a `missing` volume (a gap
 * below the highest one held, or the next whole number after it). An unknown kind from a
 * newer server is shown as missing. */
export type UpcomingKind = 'preorder' | 'released' | 'missing';

/** The server's upcoming job: `ok`, `pending` before its first successful run
 * (`generated_at` absent), `stale` after 48 hours without one. */
export type UpcomingStatus = 'ok' | 'pending' | 'stale';

/** One work the caller lacks in a series they hold (`GET /me/upcoming`). */
export type UpcomingItem = {
  kind: UpcomingKind | (string & {});
  /** The work's first release at its own precision (`YYYY`, `YYYY-MM`, `YYYY-MM-DD`);
   * absent when unknown. */
  release_date?: string;
  /** When the server first listed this work for the series (RFC 3339): the "New" badge. */
  first_seen_at: string;
  work: {
    id: string;
    title: string;
    authors: MetaPersonRef[];
    cover_url?: string;
    web_url: string;
  };
  /** The community series. `position` is text ("10", "2.5", "1-3"). */
  series: { id: string; name: string; position: string };
  /** The caller's series view to open by name: `seriesHref(cid, library_id, { name: series,
   * work: work.id })`. No other DB id. */
  local: { library_id: number; series: string };
};

/** `GET /api/v1/me/upcoming` (capability `upcoming`). Items arrive in the server's order:
 * preorders soonest first, releases newest first, then missing by series and position. */
export type UpcomingResponse = {
  status: UpcomingStatus | (string & {});
  /** The last successful run (RFC 3339); absent while `pending`. */
  generated_at?: string;
  window_days: number;
  items: UpcomingItem[];
};

/** `GET /api/v1/me/upcoming/calendar` (capability `upcoming_calendar`): whether the caller
 * has a calendar link, and since when. The link itself is shown once, when it is made
 * ({@link UpcomingCalendarLink}), and never returned again. */
export type UpcomingCalendarStatus = {
  active: boolean;
  /** When the active link was made (RFC 3339); absent without one. */
  created_at?: string;
};

/** `POST /api/v1/me/upcoming/calendar` (201): a new calendar link, which replaces (and
 * stops) the caller's previous one. `path` is server-relative
 * (`/api/v1/me/upcoming/releases.ics?token=<secret>`): the player prefixes the address it
 * reaches the server at. The secret is a credential: kept on the device like the session
 * token, never logged. */
export type UpcomingCalendarLink = {
  path: string;
  created_at: string;
};
