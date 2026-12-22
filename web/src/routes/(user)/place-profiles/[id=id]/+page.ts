import { authenticate } from '#lib/utils/auth.ts';
import { getFormatter } from '#lib/utils/i18n.ts';
import { getPlaceProfile, getPlaceProfileAssets } from '@immich/sdk';
import type { PageLoad } from './$types';

export const load = (async ({ params, url }) => {
  await authenticate(url);

  const [profile, exemplars, $t] = await Promise.all([
    getPlaceProfile({ id: params.id }),
    getPlaceProfileAssets({ id: params.id }),
    getFormatter(),
  ]);

  return {
    profile,
    exemplars,
    meta: {
      title: profile.name || $t('place_profiles'),
    },
  };
}) satisfies PageLoad;
