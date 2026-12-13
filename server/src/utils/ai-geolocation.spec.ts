import { describe, expect, it } from 'vitest';
import {
  PLACE_CONFIDENCE_RANK,
  distanceMeters,
  expandPlaceName,
  isSamePlace,
  normalizePlaceName,
  sameCameraSequence,
} from 'src/utils/ai-geolocation.js';

describe('sameCameraSequence', () => {
  const camera = { make: 'Canon', model: 'EOS 300D' };
  // Same owner + same make/model is one camera unit; filenames never gate.
  it.each([
    ['CRW_4069.CRW', 'crw_4069.jpg'],
    ['IMG_4100.JPG', 'IMG_4099.CR2'],
    ['DSC0099.ARW', 'DSC0100.JPG'],
    ['IMG_4069.JPG', 'IMG_4071.JPG'],
    ['IMG_4069.JPG', 'DSC_4070.JPG'],
    ['4069.JPG', '4070.JPG'],
    ['IMG_20261128.jpg', 'IMG_20261129.jpg'],
    ['IMG_4069.JPG', 'IMG_4069-edited.JPG'],
    ['holiday 023.jpg', 'holiday 024.jpg'],
    ['20261202_160347.jpg', '20261202_160348.jpg'],
    ['renamed.jpg', 'also-renamed.jpg'],
  ])('matches %s with %s on camera alone, ignoring filenames', () => {
    expect(sameCameraSequence({ exifInfo: camera }, { make: ' CANON ', model: 'eos 300d' })).toBe(true);
  });

  it.each([
    [{ make: 'Other', model: 'EOS 300D' }, camera],
    [{ make: 'Canon', model: 'Other' }, camera],
    [{ make: null, model: 'EOS 300D' }, camera],
    [{ make: 'Canon', model: null }, camera],
    [{ make: ' ', model: 'EOS 300D' }, camera],
    [camera, { make: ' ', model: 'EOS 300D' }],
    [camera, { make: 'Canon', model: null }],
  ])('requires matching nonempty camera information on both photos: %j', (targetCamera, siblingCamera) => {
    expect(sameCameraSequence({ exifInfo: targetCamera }, siblingCamera)).toBe(false);
  });

  it('requires camera information on the target', () => {
    expect(sameCameraSequence({}, camera)).toBe(false);
    expect(sameCameraSequence({ exifInfo: null }, camera)).toBe(false);
  });
});

describe('normalizePlaceName', () => {
  it('folds case, accents, and punctuation', () => {
    expect(normalizePlaceName('Kiyomizu-dera')).toBe('kiyomizu dera');
    expect(normalizePlaceName('  Château   Frontenac ')).toBe('chateau frontenac');
    expect(normalizePlaceName('Champs-Élysées')).toBe('champs elysees');
    expect(normalizePlaceName('Sūleymaniye')).toBe('suleymaniye');
  });

  it('keeps non-Latin scripts as they are', () => {
    expect(normalizePlaceName('東京')).toBe('東京');
  });
});

describe('expandPlaceName', () => {
  it('returns a plain name as a single variant without hints', () => {
    expect(expandPlaceName('Jakarta')).toEqual({ variants: ['Jakarta'], hints: [] });
  });

  it('tries the specific part of a compound name first and keeps the rest as hints', () => {
    expect(expandPlaceName('Venice, Italy')).toEqual({
      variants: ['Venice, Italy', 'Venice', 'Italy'],
      hints: ['italy'],
    });
    expect(expandPlaceName('Shibuya, Tokyo, Japan')).toEqual({
      variants: ['Shibuya, Tokyo, Japan', 'Shibuya', 'Tokyo', 'Japan'],
      hints: ['tokyo', 'japan'],
    });
  });

  it('tries a trailing qualifier by its head and then by the qualifier alone', () => {
    expect(expandPlaceName('Northrop Auditorium (University of Minnesota)')).toEqual({
      variants: ['Northrop Auditorium (University of Minnesota)', 'Northrop Auditorium', 'University of Minnesota'],
      hints: [],
    });
  });

  it('splits slash alternatives after the comma parts', () => {
    expect(expandPlaceName('Grand Palace / Wat Phra Kaew, Bangkok')).toEqual({
      variants: [
        'Grand Palace / Wat Phra Kaew, Bangkok',
        'Grand Palace / Wat Phra Kaew',
        'Bangkok',
        'Grand Palace',
        'Wat Phra Kaew',
      ],
      hints: ['bangkok'],
    });
  });

  it('splits comma parts of the head when a qualifier is stripped', () => {
    const { variants, hints } = expandPlaceName('Ho Chi Minh City, Vietnam (possibly Landmark 81)');

    expect(variants.slice(0, 4)).toEqual([
      'Ho Chi Minh City, Vietnam (possibly Landmark 81)',
      'Ho Chi Minh City, Vietnam',
      'possibly Landmark 81',
      'Ho Chi Minh City',
    ]);
    expect(hints).toEqual(['vietnam']);
  });

  it('collapses whitespace and drops duplicates and one-character fragments', () => {
    expect(expandPlaceName('  Tokyo,   Tokyo  ')).toEqual({ variants: ['Tokyo, Tokyo', 'Tokyo'], hints: ['tokyo'] });
    expect(expandPlaceName('A, X')).toEqual({ variants: ['A, X'], hints: ['x'] });
  });

  it('gives up on empty and description-length names', () => {
    expect(expandPlaceName(' '.repeat(3))).toEqual({ variants: [], hints: [] });
    expect(expandPlaceName('word '.repeat(40))).toEqual({ variants: [], hints: [] });
  });
});

describe('distanceMeters', () => {
  it('measures a known distance', () => {
    // Kiyomizu-dera to Tokyo Station, about 367 km.
    const distance = distanceMeters(
      { latitude: 34.994830555, longitude: 135.785002777 },
      { latitude: 35.681236, longitude: 139.767125 },
    );
    expect(distance).toBeGreaterThan(360_000);
    expect(distance).toBeLessThan(375_000);
  });

  it('treats nearby points as the same place', () => {
    expect(
      isSamePlace({ latitude: 34.994830555, longitude: 135.785002777 }, { latitude: 34.995, longitude: 135.7851 }),
    ).toBe(true);
    expect(
      isSamePlace({ latitude: 34.994830555, longitude: 135.785002777 }, { latitude: 35, longitude: 135.785 }),
    ).toBe(false);
  });
});

describe('PLACE_CONFIDENCE_RANK', () => {
  it('orders high above medium above low', () => {
    expect(PLACE_CONFIDENCE_RANK.high).toBeGreaterThan(PLACE_CONFIDENCE_RANK.medium);
    expect(PLACE_CONFIDENCE_RANK.medium).toBeGreaterThan(PLACE_CONFIDENCE_RANK.low);
  });
});

describe('expandPlaceName (connectors and fillers)', () => {
  it('splits containment connectors like commas, with the tail as the hint', () => {
    expect(expandPlaceName('Château Frontenac in Quebec City')).toEqual({
      variants: ['Château Frontenac in Quebec City', 'Château Frontenac', 'Quebec City'],
      hints: ['quebec city'],
    });
    expect(expandPlaceName('American Falls at Niagara Falls')).toEqual({
      variants: ['American Falls at Niagara Falls', 'American Falls', 'Niagara Falls'],
      hints: ['niagara falls'],
    });
    expect(expandPlaceName('National Theatre near Old Town')).toEqual({
      variants: ['National Theatre near Old Town', 'National Theatre', 'Old Town'],
      hints: ['old town'],
    });
  });

  it('strips generic trailing fillers but not distinctive words', () => {
    expect(expandPlaceName('Yodobashi-Akiba building')).toEqual({
      variants: ['Yodobashi-Akiba building', 'Yodobashi-Akiba'],
      hints: [],
    });
    expect(expandPlaceName('Grand Palace building, Bangkok')).toEqual({
      variants: ['Grand Palace building, Bangkok', 'Grand Palace building', 'Grand Palace', 'Bangkok'],
      hints: ['bangkok'],
    });
    expect(expandPlaceName('Amanohashidate viewpoint')).toEqual({
      variants: ['Amanohashidate viewpoint', 'Amanohashidate'],
      hints: [],
    });
    // tower/temple are part of the name and stay
    expect(expandPlaceName('Tokyo Tower')).toEqual({ variants: ['Tokyo Tower'], hints: [] });
  });

  it('does not split inside words', () => {
    expect(expandPlaceName('Winston Churchill Boulevard')).toEqual({
      variants: ['Winston Churchill Boulevard'],
      hints: [],
    });
  });
});
