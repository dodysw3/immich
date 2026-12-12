import type { AiGeolocationRepository, GazetteerRow } from 'src/repositories/ai-geolocation.repository.js';
import { AiGeolocationGazetteer, clusterRows, splitAlternateNames } from 'src/services/ai-geolocation-gazetteer.js';

const row = (
  overrides: Partial<GazetteerRow> & Pick<GazetteerRow, 'id' | 'name' | 'latitude' | 'longitude'>,
): GazetteerRow => ({
  alternateNames: null,
  countryCode: 'US',
  admin1Name: null,
  admin2Name: null,
  ...overrides,
});

const springfieldIllinois = row({
  id: 1,
  name: 'Springfield',
  latitude: 39.8,
  longitude: -89.65,
  admin1Name: 'Illinois',
  admin2Name: 'Sangamon County',
});
const springfieldMissouri = row({
  id: 2,
  name: 'Springfield',
  latitude: 37.21,
  longitude: -93.29,
  admin1Name: 'Missouri',
});

const makeSut = (rows: GazetteerRow[]) => {
  const repository = { findGazetteerCandidates: vi.fn().mockResolvedValue(rows) };
  return { sut: new AiGeolocationGazetteer(repository as unknown as AiGeolocationRepository), repository };
};

// longitude first, as in the gazetteer rows
const place = (name: string, latitude: number, longitude: number) => ({ name, latitude, longitude });

describe(AiGeolocationGazetteer.name, () => {
  it('should resolve an exact name regardless of accents and case', async () => {
    const { sut } = makeSut([row({ id: 1, name: 'Sao Paulo', latitude: -23.55, longitude: -46.63 })]);

    await expect(sut.resolve('São PAULO')).resolves.toEqual({
      outcome: 'resolved',
      place: {
        provider: 'gazetteer',
        kind: 'city',
        name: 'Sao Paulo',
        latitude: -23.55,
        longitude: -46.63,
        geonamesId: 1,
      },
    });
  });

  it('should resolve through an alternate name', async () => {
    const { sut } = makeSut([
      row({ id: 1, name: 'Roma', latitude: 41.89, longitude: 12.5, alternateNames: 'Rome,Roma Capitale,,ROMA' }),
    ]);

    const outcome = await sut.resolve('Rome');
    expect(outcome).toMatchObject({ outcome: 'resolved', place: { name: 'Roma', geonamesId: 1 } });
  });

  it('should not match a name that is only similar', async () => {
    // the trigram prefilter hands back near matches; none of them is the name
    const { sut } = makeSut([row({ id: 1, name: 'Crowley', latitude: 32.79, longitude: -93.74 })]);

    await expect(sut.resolve('a crowded temple terrace')).resolves.toEqual({ outcome: 'none' });
  });

  it('should report two distinct places with the same name as ambiguous', async () => {
    const { sut } = makeSut([springfieldIllinois, springfieldMissouri]);

    await expect(sut.resolve('Springfield')).resolves.toEqual({ outcome: 'ambiguous' });
  });

  it('should treat places within 25 km as one', async () => {
    // GeoNames lists Tokyo under several ids a few kilometers apart
    const { sut } = makeSut([
      row({ id: 1, name: 'Tokyo', latitude: 35.69, longitude: 139.69 }),
      row({ id: 2, name: 'Tokyo', latitude: 35.71, longitude: 139.71, admin1Name: 'Tokyo' }),
    ]);

    const outcome = await sut.resolve('Tokyo');
    expect(outcome).toMatchObject({ outcome: 'resolved', place: { geonamesId: 1 } });
  });

  it('should prefer the row named like the query over one that only carries it as an alias', async () => {
    const { sut } = makeSut([
      row({ id: 1, name: 'Edo', latitude: 35.69, longitude: 139.69, alternateNames: 'Tokyo' }),
      row({ id: 2, name: 'Tokyo', latitude: 35.71, longitude: 139.71 }),
    ]);

    const outcome = await sut.resolve('Tokyo');
    expect(outcome).toMatchObject({ outcome: 'resolved', place: { name: 'Tokyo', geonamesId: 2 } });
  });

  it('should use the container part to choose between same-name places', async () => {
    const { sut, repository } = makeSut([springfieldIllinois, springfieldMissouri]);

    // "Springfield, Illinois" arrives as the variant plus the normalised hint
    const outcome = await sut.resolve('Springfield', ['illinois']);
    expect(outcome).toMatchObject({ outcome: 'resolved', place: { geonamesId: 1, admin1: 'Illinois' } });
    expect(repository.findGazetteerCandidates).toHaveBeenCalledWith('Springfield');
  });

  it('should stay ambiguous when the hint matches none of the clusters', async () => {
    const { sut } = makeSut([springfieldIllinois, springfieldMissouri]);

    await expect(sut.resolve('Springfield', ['oregon'])).resolves.toEqual({ outcome: 'ambiguous' });
  });

  it('should return none when the gazetteer has no candidate at all', async () => {
    const { sut } = makeSut([]);

    await expect(sut.resolve('Blandonia')).resolves.toEqual({ outcome: 'none' });
  });
});

describe('clusterRows', () => {
  it('should keep places beyond the radius apart', () => {
    const clusters = clusterRows([place('a', 0, 0), place('b', 0.3, 0)]);
    expect(clusters.map((rows) => rows.map((entry) => entry.name))).toEqual([['a'], ['b']]);
  });

  it('should chain nearby places into one cluster', () => {
    // a–b and b–c are each within 25 km, so c belongs with a although a–c is not
    const clusters = clusterRows([place('a', 0, 0), place('b', 0, 0.2), place('c', 0, 0.4)]);
    expect(clusters.map((rows) => rows.map((entry) => entry.name))).toEqual([['a', 'b', 'c']]);
  });
});

describe('splitAlternateNames', () => {
  it('should split, trim and drop empty names', () => {
    expect(splitAlternateNames('Rome, Roma Capitale,,ROMA')).toEqual(['Rome', 'Roma Capitale', 'ROMA']);
  });

  it('should return an empty list when there are none', () => {
    expect(splitAlternateNames(null)).toEqual([]);
    expect(splitAlternateNames('')).toEqual([]);
  });
});
