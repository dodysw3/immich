import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import type { PlaceResolutionOutcome, ResolvedPlaceKind } from 'src/dtos/ai-geolocation.dto.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { GAZETTEER_CLUSTER_RADIUS_METERS, distanceMeters, normalizePlaceName } from 'src/utils/ai-geolocation.js';

/** Wikidata asks for at least a second between requests; the margin keeps a second worker clear of it. */
export const WIKIDATA_MIN_INTERVAL_MS = 1100;
/** EntitySearch returns at most 50 items, so nothing is cut off. */
const WIKIDATA_MAX_CANDIDATES = 50;
const WIKIDATA_CACHE_LIMIT = 10_000;
const WIKIDATA_USER_AGENT = 'Immich-AI-Geolocation/1.0 (self-hosted Immich; +https://immich.app)';

// One search result per named place: label, aliases, description, coordinates,
// country and sitelink count, plus the place's membership in the four classes
// that decide how precisely it locates. The class walk is written as a single
// path per candidate; four separate existence checks made common names take
// 15-30 s, this form takes 1-4 s.
const SEARCH_QUERY = `
  SELECT
    ?item ?itemLabel ?itemDescription ?altLabels ?coord ?countryLabel ?sitelinks
    (GROUP_CONCAT(DISTINCT STR(?kindClass); separator="|") AS ?kindClasses)
  WHERE {
    {
      SELECT
        ?item ?itemLabel ?itemDescription
        (GROUP_CONCAT(DISTINCT ?altLabel; separator="|") AS ?altLabels)
        ?coord ?countryLabel ?sitelinks
      WHERE {
        SERVICE wikibase:mwapi {
          bd:serviceParam wikibase:api "EntitySearch";
          wikibase:endpoint "www.wikidata.org";
          mwapi:search "__NAME__";
          mwapi:language "en";
          mwapi:limit "${WIKIDATA_MAX_CANDIDATES}".
          ?item wikibase:apiOutputItem mwapi:item.
        }
        ?item wdt:P625 ?coord.
        OPTIONAL { ?item wdt:P17 ?country. }
        OPTIONAL { ?item skos:altLabel ?altLabel. }
        ?item wikibase:sitelinks ?sitelinks.
        SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
      }
      GROUP BY ?item ?itemLabel ?itemDescription ?coord ?countryLabel ?sitelinks
    }
    OPTIONAL {
      ?item wdt:P31/wdt:P279* ?kindClass.
      VALUES ?kindClass { wd:Q3624078 wd:Q56061 wd:Q486972 wd:Q15284 }
    }
  }
  GROUP BY ?item ?itemLabel ?itemDescription ?altLabels ?coord ?countryLabel ?sitelinks
  ORDER BY DESC(?sitelinks)
  LIMIT ${WIKIDATA_MAX_CANDIDATES}`;

export type WikidataCandidate = {
  id: string;
  label: string;
  description?: string;
  altLabels: string[];
  latitude: number;
  longitude: number;
  country?: string;
  sitelinks: number;
  isCountry: boolean;
  isAdmin: boolean;
  isSettlement: boolean;
  isMunicipality: boolean;
};

export type WikidataLookupErrorCode =
  'timeout' | 'network' | 'rate_limited' | 'server_error' | 'client_error' | 'invalid_response';

export class WikidataLookupError extends Error {
  constructor(
    message: string,
    public readonly code: WikidataLookupErrorCode,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }

  /** Timeouts, rate limits and outages are worth another attempt; a rejected query is not. */
  get retryable(): boolean {
    return this.code !== 'client_error';
  }
}

/** Serialises request starts so that no two are closer together than the interval. */
export class IntervalLimiter {
  private tail: Promise<void> = Promise.resolve();
  private nextStartAt = 0;

  constructor(
    readonly intervalMs: number,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    private readonly now: () => number = Date.now,
  ) {}

  async wait(): Promise<void> {
    const previous = this.tail;
    const next = Promise.withResolvers<void>();
    this.tail = next.promise;

    await previous;
    const delay = this.nextStartAt - this.now();
    if (delay > 0) {
      await this.sleep(delay);
    }
    this.nextStartAt = this.now() + this.intervalMs;
    next.resolve();
  }
}

const bindingSchema = z.object({ value: z.string() });
const responseSchema = z.object({
  results: z.object({
    bindings: z.array(
      z.object({
        item: bindingSchema,
        itemLabel: bindingSchema,
        itemDescription: bindingSchema.optional(),
        altLabels: bindingSchema.optional(),
        coord: bindingSchema,
        countryLabel: bindingSchema.optional(),
        sitelinks: bindingSchema,
        kindClasses: bindingSchema.optional(),
      }),
    ),
  }),
});

const escapeSparqlString = (value: string) => value.replaceAll(/[\\"]/g, (character) => `\\${character}`);

export const buildSearchQuery = (name: string) => SEARCH_QUERY.replace('__NAME__', () => escapeSparqlString(name));

// "Point(139.69 35.68)" as WKT, longitude first.
const parsePoint = (value: string): { latitude: number; longitude: number } | undefined => {
  const match = /^Point\(\s*(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s*\)$/i.exec(value);
  return match ? { longitude: Number(match[1]), latitude: Number(match[2]) } : undefined;
};

export const parseSearchResponse = (body: unknown): WikidataCandidate[] => {
  const { results } = responseSchema.parse(body);
  const candidates: WikidataCandidate[] = [];
  for (const binding of results.bindings) {
    const point = parsePoint(binding.coord.value);
    const sitelinks = Number(binding.sitelinks.value);
    // an item with several coordinate statements arrives once per statement
    if (!point || candidates.some((candidate) => candidate.id === itemId(binding.item.value))) {
      continue;
    }

    const kinds = new Set((binding.kindClasses?.value ?? '').split('|').map((uri) => itemId(uri)));
    candidates.push({
      id: itemId(binding.item.value),
      label: binding.itemLabel.value,
      description: binding.itemDescription?.value || undefined,
      altLabels: (binding.altLabels?.value ?? '').split('|').filter(Boolean),
      latitude: point.latitude,
      longitude: point.longitude,
      country: binding.countryLabel?.value || undefined,
      sitelinks,
      isCountry: kinds.has('Q3624078'),
      isAdmin: kinds.has('Q56061'),
      isSettlement: kinds.has('Q486972'),
      isMunicipality: kinds.has('Q15284'),
    });
  }
  return candidates;
};

const itemId = (uri: string) => uri.slice(uri.lastIndexOf('/') + 1);

// A capital that is also a province is still a city, so settlement and
// municipality outrank the administrative flags; that also makes a city-state
// a city. Anything with coordinates that is none of these is a site.
export const classifyWikidata = (candidate: WikidataCandidate): ResolvedPlaceKind => {
  if (candidate.isSettlement || candidate.isMunicipality) {
    return 'city';
  }
  if (candidate.isCountry) {
    return 'country';
  }
  if (candidate.isAdmin) {
    return 'region';
  }
  return 'site';
};

const hasHint = (candidate: WikidataCandidate, hints: string[]) => {
  const haystack = ` ${normalizePlaceName([candidate.label, candidate.description, candidate.country].filter(Boolean).join(' '))} `;
  return hints.some((hint) => haystack.includes(` ${hint} `));
};

export type WikidataRanking =
  { outcome: 'resolved'; candidate: WikidataCandidate } | { outcome: 'ambiguous' } | { outcome: 'none' };

/**
Picks the place a name denotes among the search results. Only exact label
and alias matches count. A match whose country, label or description names a
container part of the query wins outright; otherwise the most-linked match
has to clearly outrank the next usable one.
*/
export const rankWikidataCandidates = (
  candidates: WikidataCandidate[],
  name: string,
  hints: string[],
  { allowRegion = false }: { allowRegion?: boolean } = {},
): WikidataRanking => {
  const key = normalizePlaceName(name);
  const matches = candidates
    .map((candidate) => {
      const labelMatches = normalizePlaceName(candidate.label) === key;
      const aliasMatches = !labelMatches && candidate.altLabels.some((alias) => normalizePlaceName(alias) === key);
      return { candidate, labelMatches, aliasMatches, hinted: hasHint(candidate, hints) };
    })
    .filter((entry) => entry.labelMatches || entry.aliasMatches);
  if (matches.length === 0) {
    return { outcome: 'none' };
  }

  const ranked = matches.toSorted(
    (a, b) =>
      Number(b.hinted) - Number(a.hinted) ||
      Number(b.labelMatches) - Number(a.labelMatches) ||
      b.candidate.sitelinks - a.candidate.sitelinks,
  );

  // A region or country is never a competing answer when it cannot be used.
  const isUsable = (candidate: WikidataCandidate) => {
    const kind = classifyWikidata(candidate);
    return kind !== 'country' && (kind !== 'region' || allowRegion);
  };
  const [top, ...others] = ranked;
  const runnerUp = others.find((entry) => isUsable(entry.candidate));
  if (runnerUp && runnerUp.hinted === top.hinted) {
    const samePlace = distanceMeters(top.candidate, runnerUp.candidate) <= GAZETTEER_CLUSTER_RADIUS_METERS;
    const clearlyMoreNotable = top.candidate.sitelinks >= 2 * runnerUp.candidate.sitelinks;
    if (!samePlace && !clearlyMoreNotable) {
      return { outcome: 'ambiguous' };
    }
  }

  return { outcome: 'resolved', candidate: top.candidate };
};

@Injectable()
export class AiGeolocationWikidataClient {
  limiter = new IntervalLimiter(WIKIDATA_MIN_INTERVAL_MS);
  private readonly cache = new Map<string, Promise<WikidataCandidate[]>>();
  private logger: LoggingRepository;

  constructor(
    logger: LoggingRepository,
    private configRepository: ConfigRepository,
  ) {
    logger.setContext(AiGeolocationWikidataClient.name);
    this.logger = logger;
  }

  /** Every place named like this, from the cache when the name was looked up before. */
  async search(name: string): Promise<WikidataCandidate[]> {
    const key = normalizePlaceName(name);
    const cached = this.cache.get(key);
    if (cached) {
      return cached;
    }

    // a failed lookup is not remembered, so that a later attempt can retry it
    const request = this.request(name).catch((error: unknown) => {
      this.cache.delete(key);
      throw error;
    });
    this.cache.set(key, request);
    if (this.cache.size > WIKIDATA_CACHE_LIMIT) {
      this.cache.delete(this.cache.keys().next().value as string);
    }
    return request;
  }

  async resolve(
    name: string,
    hints: string[],
    { allowRegion = false }: { allowRegion?: boolean } = {},
  ): Promise<PlaceResolutionOutcome> {
    const ranking = rankWikidataCandidates(await this.search(name), name, hints, { allowRegion });
    if (ranking.outcome !== 'resolved') {
      return ranking;
    }

    const { candidate } = ranking;
    return {
      outcome: 'resolved',
      place: {
        provider: 'wikidata',
        kind: classifyWikidata(candidate),
        name: candidate.label,
        description: candidate.description,
        latitude: candidate.latitude,
        longitude: candidate.longitude,
        country: candidate.country,
        wikidataId: candidate.id,
      },
    };
  }

  // The request carries the place name and nothing else: no asset, user or
  // image data exists on this path.
  private async request(name: string): Promise<WikidataCandidate[]> {
    const { url, timeoutMs } = this.configRepository.getEnv().aiGeolocation.wikidata;
    const endpoint = new URL(url);
    endpoint.searchParams.set('query', buildSearchQuery(name));
    endpoint.searchParams.set('format', 'json');

    await this.limiter.wait();

    let response: Response;
    try {
      response = await fetch(endpoint, {
        headers: { accept: 'application/sparql-results+json', 'user-agent': WIKIDATA_USER_AGENT },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const isTimeout = error instanceof DOMException && error.name === 'TimeoutError';
      throw new WikidataLookupError(
        isTimeout
          ? `Wikidata lookup for "${name}" timed out after ${timeoutMs}ms`
          : `Wikidata lookup for "${name}" failed: ${error instanceof Error ? error.message : String(error)}`,
        isTimeout ? 'timeout' : 'network',
        { cause: error },
      );
    }

    if (!response.ok) {
      const retryable = response.status === 429 || response.status >= 500;
      this.logger.warn(`Wikidata lookup for "${name}" returned HTTP ${response.status}`);
      throw new WikidataLookupError(
        `Wikidata lookup for "${name}" returned HTTP ${response.status}`,
        response.status === 429 ? 'rate_limited' : retryable ? 'server_error' : 'client_error',
      );
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      throw new WikidataLookupError(`Wikidata lookup for "${name}" returned a non-JSON body`, 'invalid_response', {
        cause: error,
      });
    }

    try {
      return parseSearchResponse(body);
    } catch (error) {
      throw new WikidataLookupError(
        `Wikidata lookup for "${name}" returned an unexpected result shape`,
        'invalid_response',
        {
          cause: error,
        },
      );
    }
  }
}
