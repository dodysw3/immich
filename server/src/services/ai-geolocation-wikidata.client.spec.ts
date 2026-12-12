import { ConfigRepository } from 'src/repositories/config.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import {
  AiGeolocationWikidataClient,
  IntervalLimiter,
  WIKIDATA_MIN_INTERVAL_MS,
  WikidataLookupError,
  buildSearchQuery,
  classifyWikidata,
  parseSearchResponse,
  rankWikidataCandidates,
  type WikidataCandidate,
} from 'src/services/ai-geolocation-wikidata.client.js';

const binding = (value: string | undefined) => (value === undefined ? undefined : { type: 'literal', value });

// one SPARQL result row, shaped like the fixtures captured from the live endpoint
const place = (place: {
  id: string;
  label: string;
  longitude: number;
  latitude: number;
  sitelinks: number;
  description?: string;
  alt?: string[];
  country?: string;
  kinds?: string[];
}) => ({
  item: binding(`https://www.wikidata.org/entity/${place.id}`),
  itemLabel: binding(place.label),
  itemDescription: binding(place.description),
  altLabels: binding(place.alt?.join('|')),
  coord: binding(`Point(${place.longitude} ${place.latitude})`),
  countryLabel: binding(place.country),
  sitelinks: binding(String(place.sitelinks)),
  kindClasses: binding(place.kinds?.map((kind) => `https://www.wikidata.org/entity/${kind}`).join('|')),
});

const jsonResponse = (rows: ReturnType<typeof place>[]) =>
  Response.json({ results: { bindings: rows } }, { status: 200 });

// Q3624078 = country, Q56061 = administrative region, Q486972 = human settlement, Q15284 = municipality
const KIYOMIZU_ROWS = [
  place({
    id: 'Q221716',
    label: 'Kiyomizu-dera',
    longitude: 135.785002777,
    latitude: 34.994830555,
    sitelinks: 77,
    description: 'Buddhist temple in Higashiyama-ku, Kyoto',
    country: 'Japan',
  }),
  place({
    id: 'Q3081222',
    label: 'Kiyomizu-dera Temple',
    alt: ['Kiyomizu-dera'],
    longitude: 140.356,
    latitude: 35.2901,
    sitelinks: 6,
  }),
  place({
    id: 'Q3081241',
    label: 'Kiyomizu-dera Temple',
    alt: ['Kiyomizu-dera'],
    longitude: 130.52541667,
    latitude: 33.15108333,
    sitelinks: 5,
  }),
  place({ id: 'Q11560913', label: 'Kiyomizu-dera Temple', longitude: 135.081822, latitude: 34.972494, sitelinks: 4 }),
  place({
    id: 'Q11560917',
    label: 'Kiyomizu-dera Temple',
    alt: ['Kiyomizu-dera'],
    longitude: 133.281889,
    latitude: 35.40225,
    sitelinks: 3,
  }),
];

const SPRINGFIELDS = [
  place({
    id: 'Q28515',
    label: 'Springfield',
    longitude: -89.645,
    latitude: 39.7975,
    sitelinks: 138,
    description: 'capital city of the U.S. state of Illinois and county seat of Sangamon County, United States',
    country: 'United States',
    kinds: ['Q56061', 'Q486972', 'Q15284'],
  }),
  place({
    id: 'Q49158',
    label: 'Springfield',
    longitude: -72.547455,
    latitude: 42.112411,
    sitelinks: 91,
    description: 'county seat of Hampden County, Massachusetts, United States',
    country: 'United States',
    kinds: ['Q56061', 'Q486972', 'Q15284'],
  }),
];

const candidate = (overrides: Partial<WikidataCandidate> & { id: string; sitelinks: number }): WikidataCandidate => ({
  label: overrides.id,
  altLabels: [],
  latitude: 0,
  longitude: 0,
  isCountry: false,
  isAdmin: false,
  isSettlement: true,
  isMunicipality: false,
  ...overrides,
});

describe('parseSearchResponse', () => {
  it('should turn result rows into candidates', () => {
    const candidates = parseSearchResponse(JSON.parse(JSON.stringify({ results: { bindings: KIYOMIZU_ROWS } })));
    expect(candidates).toHaveLength(5);
    expect(candidates[0]).toEqual({
      id: 'Q221716',
      label: 'Kiyomizu-dera',
      description: 'Buddhist temple in Higashiyama-ku, Kyoto',
      altLabels: [],
      latitude: 34.994830555,
      longitude: 135.785002777,
      country: 'Japan',
      sitelinks: 77,
      isCountry: false,
      isAdmin: false,
      isSettlement: false,
      isMunicipality: false,
    });
    expect(candidates[1]).toMatchObject({ altLabels: ['Kiyomizu-dera'], sitelinks: 6, description: undefined });
  });

  it('should read the class flags and keep one row per item', () => {
    const capital = {
      id: 'Q28515',
      label: 'Springfield',
      latitude: 39.7975,
      sitelinks: 138,
      kinds: ['Q3624078', 'Q56061'],
    };
    const rows = parseSearchResponse(
      JSON.parse(
        JSON.stringify({
          results: {
            // an item with two coordinate statements arrives as two rows
            bindings: [place({ ...capital, longitude: -89.645 }), place({ ...capital, longitude: 0 })],
          },
        }),
      ),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ longitude: -89.645 });
    expect(rows[0]).toMatchObject({ isCountry: true, isAdmin: true, isSettlement: false, isMunicipality: false });
  });

  it('should reject a malformed body', () => {
    expect(() => parseSearchResponse({ results: { bindings: [{ item: { value: 'wd:Q1' } }] } })).toThrow();
  });
});

describe('classifyWikidata', () => {
  it('should call a settlement a city even when it is also a province or a country', () => {
    expect(classifyWikidata(candidate({ id: 'Q1490', sitelinks: 305, isAdmin: true }))).toBe('city');
    expect(classifyWikidata(candidate({ id: 'Q334', sitelinks: 333, isCountry: true, isAdmin: true }))).toBe('city');
  });

  it('should call a municipality that is not a settlement a city', () => {
    expect(
      classifyWikidata(
        candidate({ id: 'Q193638', sitelinks: 77, isSettlement: false, isAdmin: true, isMunicipality: true }),
      ),
    ).toBe('city');
  });

  it('should separate country, region and site', () => {
    expect(classifyWikidata(candidate({ id: 'Q17', sitelinks: 1, isSettlement: false, isCountry: true }))).toBe(
      'country',
    );
    expect(classifyWikidata(candidate({ id: 'Q3741', sitelinks: 72, isSettlement: false, isAdmin: true }))).toBe(
      'region',
    );
    expect(classifyWikidata(candidate({ id: 'Q42798', sitelinks: 104, isSettlement: false }))).toBe('site');
  });
});

describe('rankWikidataCandidates', () => {
  const candidates = parseSearchResponse(JSON.parse(JSON.stringify({ results: { bindings: KIYOMIZU_ROWS } })));

  it('should prefer the label match over places that only carry the name as an alias', () => {
    const ranking = rankWikidataCandidates(candidates, 'Kiyomizu-dera', []);
    expect(ranking).toMatchObject({ outcome: 'resolved', candidate: { id: 'Q221716' } });
  });

  it('should prefer the label match when both have the same number of sitelinks', () => {
    const ranking = rankWikidataCandidates(
      [
        candidate({
          id: 'alias',
          label: 'Other Name',
          altLabels: ['Kyoto'],
          sitelinks: 260,
          latitude: 35.02,
          longitude: 135.76,
        }),
        candidate({ id: 'label', label: 'Kyoto', sitelinks: 260, latitude: 35.011, longitude: 135.768 }),
      ],
      'Kyoto',
      [],
    );
    expect(ranking).toMatchObject({ outcome: 'resolved', candidate: { id: 'label' } });
  });

  it('should ignore places that are only similar', () => {
    const ranking = rankWikidataCandidates(
      [
        candidate({ id: 'Q283196', label: 'Tokyo Station', sitelinks: 39 }),
        candidate({ id: 'Q141017', label: 'Tokyo Bay', sitelinks: 56 }),
      ],
      'Tokyo',
      [],
    );
    expect(ranking).toEqual({ outcome: 'none' });
  });

  it('should call a name ambiguous when two places are comparably notable', () => {
    const springfields = parseSearchResponse(JSON.parse(JSON.stringify({ results: { bindings: SPRINGFIELDS } })));
    expect(rankWikidataCandidates(springfields, 'Springfield', [])).toEqual({ outcome: 'ambiguous' });
  });

  it('should accept the most notable place once it clearly outranks the others', () => {
    const ranking = rankWikidataCandidates(
      [
        candidate({ id: 'Q90', label: 'Paris', sitelinks: 367 }),
        candidate({ id: 'Q830149', label: 'Paris', sitelinks: 60 }),
      ],
      'Paris',
      [],
    );
    expect(ranking).toMatchObject({ outcome: 'resolved', candidate: { id: 'Q90' } });
  });

  it('should accept two places of the same name when they lie close together', () => {
    const ranking = rankWikidataCandidates(
      [
        candidate({ id: 'city', label: 'Kyoto', sitelinks: 260, latitude: 35.011, longitude: 135.768 }),
        candidate({
          id: 'pref',
          label: 'Kyoto Prefecture',
          altLabels: ['Kyoto'],
          sitelinks: 107,
          latitude: 35.02,
          longitude: 135.755,
        }),
      ],
      'Kyoto',
      [],
    );
    expect(ranking).toMatchObject({ outcome: 'resolved', candidate: { id: 'city' } });
  });

  it('should let the container part decide between same-name places', () => {
    const springfields = parseSearchResponse(JSON.parse(JSON.stringify({ results: { bindings: SPRINGFIELDS } })));
    const ranking = rankWikidataCandidates(springfields, 'Springfield', ['illinois']);
    expect(ranking).toMatchObject({ outcome: 'resolved', candidate: { id: 'Q28515' } });
  });

  it('should not treat a region as competition for a city of the same name', () => {
    const ranking = rankWikidataCandidates(
      [
        candidate({ id: 'Q7568', label: 'Yogyakarta', sitelinks: 108, latitude: -7.797, longitude: 110.37 }),
        candidate({
          id: 'Q3741',
          label: 'Yogyakarta',
          sitelinks: 72,
          latitude: -7.3,
          longitude: 110.4,
          isSettlement: false,
          isAdmin: true,
        }),
      ],
      'Yogyakarta',
      [],
    );
    expect(ranking).toMatchObject({ outcome: 'resolved', candidate: { id: 'Q7568' } });
  });

  it('should treat the region as competition once regions are allowed', () => {
    const ranking = rankWikidataCandidates(
      [
        candidate({ id: 'Q7568', label: 'Yogyakarta', sitelinks: 108, latitude: -7.797, longitude: 110.37 }),
        candidate({
          id: 'Q3741',
          label: 'Yogyakarta',
          sitelinks: 72,
          latitude: -7.3,
          longitude: 110.4,
          isSettlement: false,
          isAdmin: true,
        }),
      ],
      'Yogyakarta',
      [],
      { allowRegion: true },
    );
    expect(ranking).toEqual({ outcome: 'ambiguous' });
  });
});

// A limiter on a hand-driven clock: every sleep is recorded and moves the clock.
const makeLimiter = () => {
  let now = 0;
  const starts: number[] = [];
  const sleeps: number[] = [];
  const limiter = new IntervalLimiter(
    WIKIDATA_MIN_INTERVAL_MS,
    async (ms) => {
      sleeps.push(ms);
      // the clock moves on a later tick, as a real timer would
      await Promise.resolve();
      now += ms;
    },
    () => now,
  );
  const start = async () => {
    await limiter.wait();
    starts.push(now);
  };
  return { start, starts, sleeps, tick: (ms: number) => (now += ms) };
};

describe(IntervalLimiter.name, () => {
  it('should space request starts by the interval however many are waiting', async () => {
    const { start, starts, sleeps } = makeLimiter();
    await Promise.all([start(), start(), start(), start()]);
    expect(starts).toEqual([0, 1100, 2200, 3300]);
    expect(sleeps).toEqual([1100, 1100, 1100]);
  });

  it('should not wait once the interval has passed', async () => {
    const { start, starts, sleeps, tick } = makeLimiter();
    await start();
    tick(5000);
    await start();
    expect(starts).toEqual([0, 5000]);
    expect(sleeps).toEqual([]);
  });

  it('should wait only for the rest of the interval', async () => {
    const { start, starts, sleeps, tick } = makeLimiter();
    await start();
    tick(400);
    await start();
    expect(starts).toEqual([0, 1100]);
    expect(sleeps).toEqual([700]);
  });
});

describe(buildSearchQuery.name, () => {
  it('should embed the name and nothing else', () => {
    const query = buildSearchQuery('Springfield');
    expect(query).toContain('mwapi:search "Springfield"');
    expect(query).toContain('wdt:P31/wdt:P279* ?kindClass');
  });

  it('should escape quotes and backslashes in the name', () => {
    expect(buildSearchQuery('Say "Hi"\\There')).toContain('mwapi:search "Say \\"Hi\\"\\\\There"');
  });

  it('matches aliases in any language, not only English', () => {
    // the local name is often only a local-language altLabel ("Berliner Dom")
    expect(buildSearchQuery('Berlin')).not.toContain('LANG(?altLabel)');
  });
});

describe(AiGeolocationWikidataClient.name, () => {
  const fetchMock = vi.fn();
  const logger = { setContext: vi.fn(), warn: vi.fn() };
  const configRepository = {
    getEnv: vi.fn().mockReturnValue({
      aiGeolocation: { wikidata: { enabled: true, url: 'https://query.wikidata.org/sparql', timeoutMs: 20_000 } },
    }),
  };
  let sut: AiGeolocationWikidataClient;

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);

    // a fresh client per test, since lookups are cached for the client's lifetime;
    // the limiter has its own tests, these only care about the request
    sut = new AiGeolocationWikidataClient(
      logger as never as LoggingRepository,
      configRepository as never as ConfigRepository,
    );
    sut.limiter = new IntervalLimiter(0);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('should send only the place name with a descriptive user agent', async () => {
    fetchMock.mockImplementation(() => jsonResponse([]));

    await sut.search('Springfield');

    const [requestUrl, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(`${requestUrl.origin}${requestUrl.pathname}`).toBe('https://query.wikidata.org/sparql');
    expect(requestUrl.searchParams.keys().toArray()).toEqual(['query', 'format']);
    expect(requestUrl.searchParams.get('format')).toBe('json');
    expect(requestUrl.searchParams.get('query')).toContain('mwapi:search "Springfield"');
    expect(init).toMatchObject({
      headers: { accept: 'application/sparql-results+json', 'user-agent': expect.stringContaining('Immich') },
    });
  });

  it('should resolve a landmark with its kind and country', async () => {
    fetchMock.mockImplementation(() => jsonResponse(KIYOMIZU_ROWS));

    await expect(sut.resolve('Kiyomizu-dera', [])).resolves.toEqual({
      outcome: 'resolved',
      place: {
        provider: 'wikidata',
        kind: 'site',
        name: 'Kiyomizu-dera',
        description: 'Buddhist temple in Higashiyama-ku, Kyoto',
        latitude: 34.994830555,
        longitude: 135.785002777,
        country: 'Japan',
        wikidataId: 'Q221716',
      },
    });
  });

  it('should report a name that matches nothing', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse([place({ id: 'Q1', label: 'Crowded House', longitude: 0, latitude: 0, sitelinks: 30 })]),
    );

    await expect(sut.resolve('a crowded temple terrace', [])).resolves.toEqual({ outcome: 'none' });
  });

  it('should look up a name once however it is spelled', async () => {
    fetchMock.mockImplementation(() => jsonResponse(KIYOMIZU_ROWS));

    await sut.search('Kiyomizu-dera');
    await sut.search('KIYOMIZU DERA');

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('should share one request between concurrent lookups of the same name', async () => {
    let release!: (value: unknown) => void;
    fetchMock.mockReturnValue(new Promise((resolve) => (release = resolve)) as never);

    const first = sut.search('Kyoto');
    const second = sut.search('Kyoto');
    release(jsonResponse(KIYOMIZU_ROWS));

    await Promise.all([first, second]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('should not remember a failed lookup', async () => {
    fetchMock.mockResolvedValueOnce(new Response('busy', { status: 429 }));
    fetchMock.mockResolvedValueOnce(jsonResponse(KIYOMIZU_ROWS));

    await expect(sut.search('Kiyomizu-dera')).rejects.toBeInstanceOf(WikidataLookupError);
    await expect(sut.search('Kiyomizu-dera')).resolves.toHaveLength(5);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('should mark a timeout as retryable', async () => {
    fetchMock.mockRejectedValueOnce(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));

    const error = await sut.search('Kyoto').catch((error_: unknown) => error_);
    expect(error).toBeInstanceOf(WikidataLookupError);
    expect(error).toMatchObject({ code: 'timeout', retryable: true });
  });

  it('should mark a rate limit as retryable', async () => {
    fetchMock.mockResolvedValueOnce(new Response('too many requests', { status: 429 }));

    const error = await sut.search('Kyoto').catch((error_: unknown) => error_);
    expect(error).toMatchObject({ code: 'rate_limited', retryable: true });
  });

  it('should mark a server error as retryable and a rejected query as not', async () => {
    fetchMock.mockResolvedValueOnce(new Response('unavailable', { status: 503 }));
    fetchMock.mockResolvedValueOnce(new Response('bad query', { status: 400 }));

    const serverError = await sut.search('Kyoto').catch((error: unknown) => error);
    const clientError = await sut.search('Kyoto').catch((error: unknown) => error);
    expect(serverError).toMatchObject({ code: 'server_error', retryable: true });
    expect(clientError).toMatchObject({ code: 'client_error', retryable: false });
  });

  it('should mark an unparsable success response as retryable', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<html>gateway</html>', { status: 200 }));

    const error = await sut.search('Kyoto').catch((error_: unknown) => error_);
    expect(error).toMatchObject({ code: 'invalid_response', retryable: true });
  });

  it('should space requests through the limiter', async () => {
    let now = 0;
    const sleeps: number[] = [];
    const spaced = new AiGeolocationWikidataClient(
      logger as never as LoggingRepository,
      configRepository as never as ConfigRepository,
    );
    spaced.limiter = new IntervalLimiter(
      1100,
      (ms) => {
        sleeps.push(ms);
        now += ms;
        return Promise.resolve();
      },
      () => now,
    );
    fetchMock.mockImplementation(() => jsonResponse([]));

    await Promise.all([spaced.search('Kyoto'), spaced.search('Osaka'), spaced.search('Nara')]);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([1100, 1100]);
  });
});
