<script lang="ts">
  import UserPageLayout from '#lib/components/layouts/UserPageLayout.svelte';
  import { Route } from '#lib/route.ts';
  import { Icon } from '@immich/ui';
  import { mdiHomeCircleOutline, mdiMapMarkerRadiusOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import { goto } from '$app/navigation';
  import type { PageData } from './$types';

  interface Props {
    data: PageData;
  }

  let { data }: Props = $props();

  type DescriptorBadgeKey =
    | 'place_pattern_status_stale'
    | 'place_pattern_status_ready'
    | 'place_pattern_status_pending'
    | 'place_pattern_status_failed'
    | 'place_pattern_status_none';

  const descriptorBadge = (status: string, stale: boolean): { key: DescriptorBadgeKey; color: string } => {
    if (stale) {
      return { key: 'place_pattern_status_stale', color: 'text-amber-500' };
    }
    switch (status) {
      case 'ready': {
        return { key: 'place_pattern_status_ready', color: 'text-green-500' };
      }
      case 'pending': {
        return { key: 'place_pattern_status_pending', color: 'text-blue-500' };
      }
      case 'failed': {
        return { key: 'place_pattern_status_failed', color: 'text-red-500' };
      }
      default: {
        return { key: 'place_pattern_status_none', color: 'text-gray-400' };
      }
    }
  };
</script>

<UserPageLayout title={data.meta.title}>
  <section class="m-auto w-full max-w-3xl px-2">
    {#if data.profiles.length === 0}
      <div class="flex min-h-[40vh] flex-col items-center justify-center text-center">
        <Icon icon={mdiHomeCircleOutline} size="4em" class="text-gray-300 dark:text-gray-600" />
        <p class="mt-4 text-lg text-gray-500 dark:text-gray-400">{$t('place_profiles_empty')}</p>
        <p class="mt-1 max-w-md text-sm text-gray-400 dark:text-gray-500">
          {$t('place_profiles_empty_hint')}
        </p>
      </div>
    {:else}
      <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
        {#each data.profiles as profile (profile.id)}
          <button
            type="button"
            class="flex items-center gap-4 rounded-2xl border border-gray-200 bg-white p-5 text-start hover:bg-gray-50 dark:border-gray-800 dark:bg-immich-dark-gray dark:hover:bg-gray-900"
            onclick={() => goto(Route.viewPlaceProfile({ id: profile.id }))}
          >
            <div class="flex size-14 shrink-0 items-center justify-center rounded-full bg-immich-primary/10">
              <Icon
                icon={mdiHomeCircleOutline}
                size="1.8em"
                class="text-immich-primary dark:text-immich-dark-primary"
              />
            </div>
            <div class="min-w-0">
              <p class="truncate text-lg font-medium">{profile.name}</p>
              <p class="mt-0.5 text-sm text-gray-500 dark:text-gray-400">
                {$t('place_profile_exemplars_count', { values: { count: profile.exemplarCount } })}
              </p>
              <div class="mt-1 flex items-center gap-3 text-xs">
                <span class={descriptorBadge(profile.descriptorStatus, profile.descriptorStale).color}>
                  {$t(descriptorBadge(profile.descriptorStatus, profile.descriptorStale).key)}
                </span>
                {#if profile.coherence !== null}
                  <span class="text-gray-400">
                    {$t('place_profile_coherence', { values: { percent: Math.round(profile.coherence * 100) } })}
                  </span>
                {/if}
                {#if profile.latitude !== null}
                  <span class="flex items-center gap-0.5 text-gray-400">
                    <Icon icon={mdiMapMarkerRadiusOutline} size="0.8em" />
                    {$t('place_profile_has_pin')}
                  </span>
                {/if}
              </div>
            </div>
          </button>
        {/each}
      </div>
    {/if}
  </section>
</UserPageLayout>
