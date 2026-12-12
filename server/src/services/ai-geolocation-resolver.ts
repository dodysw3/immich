import { Injectable } from '@nestjs/common';
import type { ResolvedPlace } from 'src/dtos/ai-geolocation.dto.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { AiGeolocationGazetteer } from 'src/services/ai-geolocation-gazetteer.js';
import { AiGeolocationWikidataClient } from 'src/services/ai-geolocation-wikidata.client.js';
import { expandPlaceName } from 'src/utils/ai-geolocation.js';

export type PlaceResolution =
  { outcome: 'resolved'; place: ResolvedPlace } | { outcome: 'ambiguous' | 'unresolved' | 'too_coarse' };

/**
Turns the model's wording of a place into coordinates, or says why it could
not. Every readable form of the name is tried most specific first against the
offline gazetteer and then Wikidata, and only an exact match counts, so a
wrong guess is impossible by construction. A form that resolves to a country
or region does not end the attempt while a more specific container remains.
*/
@Injectable()
export class AiGeolocationResolver {
  constructor(
    private gazetteer: AiGeolocationGazetteer,
    private wikidata: AiGeolocationWikidataClient,
    private configRepository: ConfigRepository,
  ) {}

  async resolve(name: string): Promise<PlaceResolution> {
    const { allowRegion, wikidata } = this.configRepository.getEnv().aiGeolocation;
    const tooCoarse = (place: ResolvedPlace) => place.kind === 'country' || (place.kind === 'region' && !allowRegion);

    const { variants, hints } = expandPlaceName(name);
    let sawTooCoarse = false;
    let sawAmbiguous = false;

    for (const variant of variants) {
      const local = await this.gazetteer.resolve(variant, hints);
      if (local.outcome === 'resolved') {
        return local;
      }
      sawAmbiguous ||= local.outcome === 'ambiguous';

      if (!wikidata.enabled) {
        continue;
      }

      const remote = await this.wikidata.resolve(variant, hints, { allowRegion });
      if (remote.outcome === 'resolved') {
        if (!tooCoarse(remote.place)) {
          return remote;
        }
        sawTooCoarse = true;
      } else {
        sawAmbiguous ||= remote.outcome === 'ambiguous';
      }
    }

    if (sawTooCoarse) {
      return { outcome: 'too_coarse' };
    }
    return { outcome: sawAmbiguous ? 'ambiguous' : 'unresolved' };
  }
}
