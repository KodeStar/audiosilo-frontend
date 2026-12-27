import de from './locales/de.json';
import en from './locales/en.json';
import es from './locales/es.json';
import fr from './locales/fr.json';
import italian from './locales/it.json';
import pt from './locales/pt.json';

const LOCALES = { en, de, es, fr, it: italian, pt };

/** Every leaf of a strings tree, as `dotted.key: text`. */
function leaves(tree: unknown, prefix = ''): [string, string][] {
  if (typeof tree === 'string') return [[prefix, tree]];
  if (!tree || typeof tree !== 'object') return [];
  return Object.entries(tree).flatMap(([k, v]) => leaves(v, prefix ? `${prefix}.${k}` : k));
}

describe('locales', () => {
  // One setting, one name: Settings and the Downloads page's rules card both name the
  // auto-download mode with downloads.rules.mode (they once said "Automatically
  // download books" and "Download automatically").
  it.each(Object.entries(LOCALES))('%s names the auto-download setting once', (_, l) => {
    expect(l.downloads.rules.mode.label).toBeTruthy();
    expect(l.downloads.rules.title).toBeTruthy();
    expect('autoDownload' in l.settings.upNext).toBe(false);
  });

  // The hint under the mode says what the chosen mode does (fe#196: it described On while
  // Never was selected, the web default): one per mode, each its own words.
  it.each(Object.entries(LOCALES))('%s has a hint for each auto-download mode', (_, l) => {
    const hints = l.downloads.rules.modeHint;
    expect(Object.keys(hints).sort()).toEqual(['always', 'never', 'wifi']);
    expect(new Set(Object.values(hints)).size).toBe(3);
    expect(Object.values(hints).every(Boolean)).toBe(true);
  });

  // A button's screen-reader name starts with the words it shows (WCAG label in name), so a
  // voice command of the label finds it: Sign in again beside a proxy's refusal is named for
  // its server after its own label (WS-401-MARK; de/es/fr/pt once said other words).
  it.each(Object.entries(LOCALES))('%s names Sign in again by the label it shows', (_, l) => {
    const name = l.reconnect.signInAgainTo.replace('{{name}}', 'X');
    expect(name.startsWith(l.profiles.signIn.action)).toBe(true);
    expect(name).toContain('X');
  });

  // The same rule for the book page's place offers (fe#643: "Listen from Chapter 2, 4:10"
  // beside a visible "Listen from there") and Read on an ebook made from the narration,
  // whose visible dots are punctuation (fe#470 adds the percent to both).
  it.each(Object.entries(LOCALES))(
    '%s names the place offers and Read by what they show',
    (_, l) => {
      const { placeOffer, readingOffer } = l.book;
      expect(placeOffer.playLabel.startsWith(placeOffer.play)).toBe(true);
      expect(readingOffer.listenLabel.startsWith(readingOffer.listen)).toBe(true);
      const words = (s: string) =>
        s
          .toLowerCase()
          .replace(/[^\p{L}\p{N}%{}']+/gu, ' ')
          .trim();
      const r = l.reader;
      expect(words(r.readNarrationLabel).startsWith(words(r.readNarration))).toBe(true);
      expect(words(r.readNarrationAtLabel).startsWith(words(r.readNarrationAt))).toBe(true);
    },
  );

  // The output pill opens AirPlay (iOS, Safari) or Android's output switcher; casting has
  // its own button (src/cast). Its name must not promise Cast.
  it.each(Object.entries(LOCALES))('%s names the output pill without Cast', (_, l) => {
    expect(l.player.routePicker.label).toBeTruthy();
    expect(l.player.routePicker.label).not.toMatch(/cast|airplay/i);
  });

  // My devices' "Also sign out {{names}} on that device" (8b-1) is about the device in
  // the row, never the one in hand: de and fr once said "this device".
  it.each(Object.entries(LOCALES))('%s says THAT device when signing members out there', (_, l) => {
    expect(l.account.devices.alsoSignOut).not.toMatch(
      /this device|diesem Gerät|cet appareil(?!-là)|este dispositivo|questo dispositivo|neste dispositivo/,
    );
  });

  // A Bridge run writes a description too (fe#160): the Generate action, its dialog and its
  // queued and running lines name it, in every language.
  it.each(Object.entries(LOCALES))('%s names the description Generate writes', (_, l) => {
    const g = l.bridge.generate;
    for (const text of [g.action, g.regenerate, g.title, g.lead, g.queued, l.bridge.status.title])
      expect(text).toMatch(/description|Beschreibung|descripción|descrizione|descrição/);
  });

  // The password length is a plain value, not a plural count (fe#160: `{{count}}` keys with
  // no `_one` form read right only while PW_MIN is above 1).
  it.each(Object.entries(LOCALES))('%s words the password minimum with {{min}}', (_, l) => {
    for (const text of [
      l.settings.account.password.newPlaceholder,
      l.settings.account.password.minError,
      l.account.password.dialogSet,
    ]) {
      expect(text).toContain('{{min}}');
      expect(text).not.toContain('{{count}}');
    }
  });

  // The player a server serves reaches only that server (fe#160): its Add someone lead
  // offers no other server.
  it.each(Object.entries(LOCALES))('%s has an Add someone lead for the served player', (_, l) => {
    expect(l.profiles.connect.leadServed).toBeTruthy();
    expect(l.profiles.connect.leadServed).not.toBe(l.profiles.connect.lead);
  });

  // pt is European Portuguese (fe#160, Q7): ficheiro, transferir, ecrã and guardar, never the
  // Brazilian arquivo, baixar (for a download), tela or salvar; no você in a sentence, a
  // gerund for a running state (A carregar, never Carregando), ligação for a connection or
  // a link, a app, partilhar, registo, por isso, subscrever, num, demasiado. The You tab
  // keeps its name (Você).
  it('words pt in European Portuguese', () => {
    const brazilian = new RegExp(
      '(?<!\\p{L})(' +
        [
          'arquivos?',
          'baix(ad[oa]s?|e|ando)',
          'telas?',
          'salv(ar|[oa]s?|ando)',
          'vocês?',
          'conex(ão|ões)',
          'sendo',
          '(aguard|carreg|prepar|adicion|pesquis|envi|esper|segu)(ando|indo)',
          '(o|um|este|do|no|ao|outro) app',
          'compartilh\\p{L}*',
          'registro',
          'então',
          'assin(e|ar|ado|atura)',
          'link',
          'login',
          'deu errado',
          '(grande|longo) demais',
          'em uma?',
        ].join('|') +
        ')(?!\\p{L})',
      'iu',
    );
    const tabName = new Set(['nav.you', 'you.sections.label']);
    // KOReader's own menu labels, kept in English in every language: read past, the words
    // around them still checked.
    const koreaderLabels = /Register \/ Login|\bLogin\b/g;
    const koreaderKeys = new Set(['account.ereaders.madeDialog.steps.two']);
    for (const [key, text] of leaves(pt)) {
      if (tabName.has(key)) continue;
      const own = koreaderKeys.has(key) ? text.replace(koreaderLabels, '') : text;
      expect([key, own]).toEqual([key, expect.not.stringMatching(brazilian)]);
    }
  });

  // Relative times where Hermes has no Intl.RelativeTimeFormat (#132): every language has
  // every form `formatRelative` asks for.
  it.each(Object.entries(LOCALES))('%s has every relative time string', (_, l) => {
    const keys = leaves(l.common.ago).map(([k]) => k);
    expect(keys).toEqual(leaves(en.common.ago).map(([k]) => k));
    expect(keys).toEqual(
      expect.arrayContaining([
        'now',
        'yesterday',
        'lastMonth',
        'lastYear',
        'hour_one',
        'day_other',
      ]),
    );
  });

  // Podcasts (Bridge 2d-1): every string in every language, including each reason an
  // episode could not be fetched (`fetchReasonKey`), and none names the Bridge or uses
  // an em dash. Only what the server's admin alone is shown names it (fe#608).
  const forAdmin = (key: string) =>
    key.startsWith('podcasts.find.admin.') || key === 'podcasts.requests.reason.localAddressAdmin';
  const podcastStrings = (l: typeof en) =>
    leaves({ podcasts: l.podcasts, newEpisodes: l.home.newEpisodes, shows: l.library.modes.shows });
  it.each(Object.entries(LOCALES))('%s has every podcast string', (_, l) => {
    const keys = podcastStrings(l).map(([k]) => k);
    expect(keys).toEqual(podcastStrings(en).map(([k]) => k));
    for (const reason of [
      'module_off',
      'bridge_unavailable',
      'library_not_writable',
      'fetch_limit',
      'demo_account',
      'too_large',
      'identity_changed',
      'enclosure_missing',
      'other',
    ]) {
      expect(keys).toContain(`podcasts.fetch.reason.${reason}`);
    }
    for (const [key, text] of podcastStrings(l)) {
      const banned = forAdmin(key) ? /\u2014/ : /bridge|\u2014/i;
      expect([key, text]).toEqual([key, expect.not.stringMatching(banned)]);
    }
    // The Bridge's setting under both its names, which no language may translate.
    const { localAddressAdmin } = l.podcasts.requests.reason;
    expect(localAddressAdmin).toContain('podcasts.allow_networks');
    expect(localAddressAdmin).toContain('AUDIOSILO_BRIDGE_PODCASTS_ALLOW_NETWORKS');
  });

  // E-readers (v2.8.0 B3): every string in every language, each keeping the placeholders
  // English has (the limit says {{max}}, a member's row names {{name}} and {{device}}), and
  // none uses an em dash.
  const ereaderStrings = (l: typeof en) =>
    leaves({ account: l.account.ereaders, household: l.household.ereaders });
  it.each(Object.entries(LOCALES))('%s has every e-reader string', (_, l) => {
    const english = new Map(ereaderStrings(en));
    const ours = ereaderStrings(l);
    expect(ours.map(([k]) => k)).toEqual([...english.keys()]);
    const placeholders = (text: string) =>
      [...text.matchAll(/\{\{\w+\}\}/g)].map(([p]) => p).sort();
    for (const [key, text] of ours) {
      expect([key, placeholders(text)]).toEqual([key, placeholders(english.get(key)!)]);
      expect([key, text]).toEqual([key, expect.not.stringMatching(/\u2014/)]);
    }
  });

  // Proxy headers (fe#167): what a redirect does with a request's headers is the platform's
  // rule and not yet checked on a device (CONVENTIONS.md), so no string may claim more than
  // "sent with requests to that address": never "and nowhere else", "they go only to" or
  // "sent over HTTPS only" (an https request's redirect could name an http address).
  it.each(Object.entries(LOCALES))(
    '%s claims no more than where proxy headers are sent',
    (_, l) => {
      const banned =
        /nowhere else|go only|goes only|sonst nirgendwohin|gehen nur|ningún otro sitio|solo van|nulle part ailleurs|ne vont qu|nessun'altra parte|vanno solo|mais nenhum sítio|vão só|https only|nur über https|solo se envían por|ne sont envoyés qu'en|solo via https|só são enviados por/i;
      expect(leaves(l.proxyHeaders).length).toBeGreaterThan(0);
      for (const [key, text] of leaves(l.proxyHeaders)) {
        expect([key, text]).toEqual([key, expect.not.stringMatching(banned)]);
      }
      const keys = (o: unknown) =>
        leaves(o)
          .map(([k]) => k)
          .sort();
      expect(keys(l.proxyHeaders)).toEqual(keys(en.proxyHeaders));
    },
  );
});
