import { Injectable } from '@nestjs/common';
import type { PlaceResolutionOutcome, ResolvedPlace } from 'src/dtos/ai-geolocation.dto.js';
import { AiGeolocationRepository, type GazetteerRow } from 'src/repositories/ai-geolocation.repository.js';
import { GAZETTEER_CLUSTER_RADIUS_METERS, distanceMeters, normalizePlaceName } from 'src/utils/ai-geolocation.js';

/** Groups rows that lie within the radius of a row already in a cluster. */
export const clusterRows = <T extends { latitude: number; longitude: number }>(
  rows: T[],
  radius = GAZETTEER_CLUSTER_RADIUS_METERS,
): T[][] => {
  const clusters: T[][] = [];
  for (const row of rows) {
    const cluster = clusters.find((members) => members.some((member) => distanceMeters(member, row) <= radius));
    if (cluster) {
      cluster.push(row);
    } else {
      clusters.push([row]);
    }
  }
  return clusters;
};

/** GeoNames stores alternate names as a comma-separated list with empty elements. */
export const splitAlternateNames = (value: string | null): string[] =>
  value
    ?.split(',')
    .map((name) => name.trim())
    .filter(Boolean) ?? [];

/**
The offline first tier: an accent- and case-insensitive equality against the
name or an alternate name of a populated place in `geodata_places`. No
landmark, venue, or address resolves here; anything without an exact match
is left to Wikidata.
*/
@Injectable()
export class AiGeolocationGazetteer {
  constructor(private repository: AiGeolocationRepository) {}

  async resolve(name: string, hints: string[] = []): Promise<PlaceResolutionOutcome> {
    const rows = await this.repository.findGazetteerCandidates(name);
    const key = normalizePlaceName(name);
    const exact = rows.filter(
      (row) =>
        normalizePlaceName(row.name) === key ||
        splitAlternateNames(row.alternateNames).some((alias) => normalizePlaceName(alias) === key),
    );
    if (exact.length === 0) {
      return { outcome: 'none' };
    }

    const clusters = clusterRows(exact);
    if (clusters.length === 1) {
      return { outcome: 'resolved', place: toPlace(clusters[0], key) };
    }

    // A compound name names the container: "Springfield, Illinois" picks the
    // Illinois cluster out of every other Springfield.
    const hinted = clusters.filter((rows) =>
      rows.some((row) =>
        [row.admin1Name, row.admin2Name].some((admin) => admin && hints.includes(normalizePlaceName(admin))),
      ),
    );
    if (hinted.length === 1) {
      return { outcome: 'resolved', place: toPlace(hinted[0], key) };
    }

    return { outcome: 'ambiguous' };
  }
}

// Within one cluster a row named exactly like the query beats one that only
// carries the name as an alias.
const toPlace = (rows: GazetteerRow[], key: string): ResolvedPlace => {
  const row = rows.find((candidate) => normalizePlaceName(candidate.name) === key) ?? rows[0];
  return {
    provider: 'gazetteer',
    kind: 'city',
    name: row.name,
    latitude: row.latitude,
    longitude: row.longitude,
    admin1: row.admin1Name ?? undefined,
    admin2: row.admin2Name ?? undefined,
    geonamesId: row.id,
  };
};
