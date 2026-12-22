import { authenticate } from '#lib/utils/auth.ts';
import { getFormatter } from '#lib/utils/i18n.ts';
import { getPlaceProfiles } from '@immich/sdk';
import type { PageLoad } from './$types';

export const load = (async ({ url }) => {
  await authenticate(url);

  const [profiles, $t] = await Promise.all([getPlaceProfiles(), getFormatter()]);

  return {
    profiles,
    meta: {
      title: $t('place_profiles'),
    },
  };
}) satisfies PageLoad;
