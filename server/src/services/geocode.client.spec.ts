import { parseNominatimResponse, searchNominatim } from 'src/services/geocode.client.js';

const config = { url: 'https://nominatim.example.org/search', timeoutMs: 8000 };

// one search result shaped like the live Nominatim endpoint
const result = (overrides: Record<string, unknown> = {}) => ({
  place_id: 1,
  name: 'Masjid Raya Pondok Indah',
  display_name: 'Masjid Raya Pondok Indah, Jalan Sultan Iskandar Muda, Jakarta Selatan, Indonesia',
  lat: '-6.2615624',
  lon: '106.7827962',
  address: { state: 'Daerah Khusus Ibukota Jakarta', county: 'Kota Administrasi Jakarta Selatan' },
  ...overrides,
});

const jsonResponse = (rows: unknown[]) => Response.json(rows, { status: 200 });

describe(parseNominatimResponse.name, () => {
  it('should map name, coordinates and admin hierarchy', () => {
    const [place] = parseNominatimResponse([result()]);
    expect(place).toEqual({
      name: 'Masjid Raya Pondok Indah',
      latitude: -6.2615624,
      longitude: 106.7827962,
      admin1name: 'Daerah Khusus Ibukota Jakarta',
      admin2name: 'Kota Administrasi Jakarta Selatan',
    });
  });

  it('should fall back to the first display_name segment when name is absent', () => {
    const [place] = parseNominatimResponse([
      result({ name: undefined, display_name: 'Pondok Indah, Jakarta, Indonesia' }),
    ]);
    expect(place!.name).toBe('Pondok Indah');
  });

  it('should prefer county over city_district and city for admin2', () => {
    const [place] = parseNominatimResponse([result({ address: { city_district: 'Kebayoran Lama', city: 'Jakarta' } })]);
    expect(place!.admin2name).toBe('Kebayoran Lama');
  });

  it('should drop rows with out-of-range coordinates', () => {
    const places = parseNominatimResponse([result(), result({ lat: '120' })]);
    expect(places).toHaveLength(1);
  });

  it('should reject a non-array body', () => {
    expect(() => parseNominatimResponse({ error: 'no' })).toThrow('unexpected result shape');
  });
});

describe(searchNominatim.name, () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('should query the configured endpoint with Nominatim parameters', async () => {
    fetchMock.mockImplementation(() => jsonResponse([result()]));

    const places = await searchNominatim('Masjid Pondok Indah', config);

    expect(places).toHaveLength(1);
    const [requestUrl, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(`${requestUrl.origin}${requestUrl.pathname}`).toBe('https://nominatim.example.org/search');
    expect(requestUrl.searchParams.get('q')).toBe('Masjid Pondok Indah');
    expect(requestUrl.searchParams.get('format')).toBe('json');
    expect(requestUrl.searchParams.get('addressdetails')).toBe('1');
    expect(requestUrl.searchParams.get('limit')).toBe('10');
    expect(init).toMatchObject({
      headers: { accept: 'application/json', 'user-agent': expect.stringContaining('Immich') },
    });
  });

  it('should cache repeated lookups', async () => {
    fetchMock.mockImplementation(() => jsonResponse([result()]));

    await searchNominatim('cached-place-1', config);
    await searchNominatim('cached-place-1', config);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('should throw on a non-OK response', async () => {
    fetchMock.mockResolvedValue(Response.json({ error: 'rate limited' }, { status: 429 }));

    await expect(searchNominatim('rate-limited-place', config)).rejects.toThrow('HTTP 429');
  });
});
