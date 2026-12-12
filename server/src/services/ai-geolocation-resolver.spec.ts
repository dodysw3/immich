import type { PlaceResolutionOutcome, ResolvedPlace } from 'src/dtos/ai-geolocation.dto.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { AiGeolocationGazetteer } from 'src/services/ai-geolocation-gazetteer.js';
import { AiGeolocationResolver } from 'src/services/ai-geolocation-resolver.js';
import { AiGeolocationWikidataClient, WikidataLookupError } from 'src/services/ai-geolocation-wikidata.client.js';

const place = (
  overrides: Partial<ResolvedPlace> & Pick<ResolvedPlace, 'name' | 'latitude' | 'longitude'>,
): ResolvedPlace => ({
  provider: 'gazetteer',
  kind: 'city',
  ...overrides,
});

const TOKYO = place({ name: 'Tokyo', latitude: 35.6895, longitude: 139.6917 });
const JAPAN = place({ provider: 'wikidata', kind: 'country', name: 'Japan', latitude: 36, longitude: 138 });
const SHIBUYA_REGION = place({
  provider: 'wikidata',
  kind: 'region',
  name: 'Shibuya',
  latitude: 35.66,
  longitude: 139.7,
});

const makeSut = (options: { wikidataEnabled?: boolean; allowRegion?: boolean } = {}) => {
  const configRepository = {
    getEnv: vi.fn().mockReturnValue({
      aiGeolocation: {
        allowRegion: options.allowRegion ?? false,
        wikidata: {
          enabled: options.wikidataEnabled ?? true,
          url: 'https://query.wikidata.org/sparql',
          timeoutMs: 20_000,
        },
      },
    }),
  };
  const gazetteer = { resolve: vi.fn().mockResolvedValue({ outcome: 'none' }) };
  const wikidata = { resolve: vi.fn().mockResolvedValue({ outcome: 'none' }) };

  return {
    gazetteer,
    wikidata,
    sut: new AiGeolocationResolver(
      gazetteer as unknown as AiGeolocationGazetteer,
      wikidata as unknown as AiGeolocationWikidataClient,
      configRepository as unknown as ConfigRepository,
    ),
  };
};

describe(AiGeolocationResolver.name, () => {
  it('should use a gazetteer match without any network lookup', async () => {
    const { sut, gazetteer, wikidata } = makeSut();
    gazetteer.resolve.mockResolvedValue({ outcome: 'resolved', place: TOKYO });

    await expect(sut.resolve('Tokyo')).resolves.toEqual({ outcome: 'resolved', place: TOKYO });
    expect(wikidata.resolve).not.toHaveBeenCalled();
  });

  it('should pass the container parts along as hints', async () => {
    const { sut, gazetteer } = makeSut({ wikidataEnabled: false });
    await sut.resolve('Springfield, Illinois');

    // the full name, then its parts most specific first; the container is a variant too
    expect(gazetteer.resolve.mock.calls).toEqual([
      ['Springfield, Illinois', ['illinois']],
      ['Springfield', ['illinois']],
      ['Illinois', ['illinois']],
    ]);
  });

  it('should fall back to Wikidata when the gazetteer has no exact match', async () => {
    const temple = place({
      provider: 'wikidata',
      kind: 'site',
      name: 'Kiyomizu-dera',
      latitude: 34.995,
      longitude: 135.785,
    });
    const { sut, wikidata } = makeSut();
    wikidata.resolve.mockResolvedValue({ outcome: 'resolved', place: temple } satisfies PlaceResolutionOutcome);

    await expect(sut.resolve('Kiyomizu-dera')).resolves.toEqual({ outcome: 'resolved', place: temple });
    expect(wikidata.resolve).toHaveBeenCalledWith('Kiyomizu-dera', [], { allowRegion: false });
  });

  it('should move on to the container when the most specific part is too coarse', async () => {
    const { sut, wikidata } = makeSut();
    wikidata.resolve.mockImplementation((name: string) => {
      if (name === 'Shibuya') {
        return { outcome: 'resolved', place: SHIBUYA_REGION } satisfies PlaceResolutionOutcome;
      }
      if (name === 'Tokyo') {
        return { outcome: 'resolved', place: TOKYO } satisfies PlaceResolutionOutcome;
      }
      return { outcome: 'none' } satisfies PlaceResolutionOutcome;
    });

    await expect(sut.resolve('Shibuya, Tokyo, Japan')).resolves.toEqual({ outcome: 'resolved', place: TOKYO });
    expect(wikidata.resolve.mock.calls.map((call) => call[0])).toEqual(['Shibuya, Tokyo, Japan', 'Shibuya', 'Tokyo']);
  });

  it('should record a country name as too coarse', async () => {
    const { sut, wikidata } = makeSut();
    wikidata.resolve.mockResolvedValue({ outcome: 'resolved', place: JAPAN } satisfies PlaceResolutionOutcome);

    await expect(sut.resolve('Japan')).resolves.toEqual({ outcome: 'too_coarse' });
  });

  it('should record a region as too coarse unless regions are allowed', async () => {
    const strict = makeSut();
    strict.wikidata.resolve.mockResolvedValue({
      outcome: 'resolved',
      place: SHIBUYA_REGION,
    } satisfies PlaceResolutionOutcome);
    await expect(strict.sut.resolve('Shibuya')).resolves.toEqual({ outcome: 'too_coarse' });

    const permissive = makeSut({ allowRegion: true });
    permissive.wikidata.resolve.mockResolvedValue({
      outcome: 'resolved',
      place: SHIBUYA_REGION,
    } satisfies PlaceResolutionOutcome);
    await expect(permissive.sut.resolve('Shibuya')).resolves.toEqual({ outcome: 'resolved', place: SHIBUYA_REGION });
    expect(permissive.wikidata.resolve).toHaveBeenCalledWith('Shibuya', [], { allowRegion: true });
  });

  it('should report a description as unresolved', async () => {
    const { sut } = makeSut();

    await expect(sut.resolve('a crowded temple terrace')).resolves.toEqual({ outcome: 'unresolved' });
  });

  it('should stay unresolved when the gazetteer cannot separate places and Wikidata agrees', async () => {
    const { sut, gazetteer, wikidata } = makeSut();
    gazetteer.resolve.mockResolvedValue({ outcome: 'ambiguous' });
    wikidata.resolve.mockResolvedValue({ outcome: 'ambiguous' });

    await expect(sut.resolve('Springfield')).resolves.toEqual({ outcome: 'ambiguous' });
  });

  it('should let Wikidata decide where the gazetteer is ambiguous', async () => {
    const { sut, gazetteer, wikidata } = makeSut();
    gazetteer.resolve.mockResolvedValue({ outcome: 'ambiguous' });
    wikidata.resolve.mockResolvedValue({ outcome: 'resolved', place: TOKYO } satisfies PlaceResolutionOutcome);

    await expect(sut.resolve('Tokyo')).resolves.toEqual({ outcome: 'resolved', place: TOKYO });
  });

  it('should use the gazetteer alone when Wikidata is disabled', async () => {
    const { sut, gazetteer, wikidata } = makeSut({ wikidataEnabled: false });
    gazetteer.resolve.mockImplementation((name: string) => ({
      outcome: name === 'Springfield' ? 'ambiguous' : 'none',
    }));

    await expect(sut.resolve('Springfield')).resolves.toEqual({ outcome: 'ambiguous' });
    await expect(sut.resolve('Kiyomizu-dera')).resolves.toEqual({ outcome: 'unresolved' });
    expect(wikidata.resolve).not.toHaveBeenCalled();
  });

  it('should let a lookup failure through for the caller to retry', async () => {
    const { sut, wikidata } = makeSut();
    wikidata.resolve.mockRejectedValue(new WikidataLookupError('rate limited', 'rate_limited'));

    await expect(sut.resolve('Kiyomizu-dera')).rejects.toBeInstanceOf(WikidataLookupError);
  });
});
