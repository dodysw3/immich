<script lang="ts">
  import UserPageLayout from '#lib/components/layouts/UserPageLayout.svelte';
  import GeolocationPointPickerModal from '#lib/modals/GeolocationPointPickerModal.svelte';
  import { executeMutation } from '#lib/queries/client.ts';
  import {
    addPlaceProfileAssetsMutation,
    applyPlaceProfileLocationMutation,
    deletePlaceProfileMutation,
    dismissPlaceProfileAssetsMutation,
    regeneratePlaceProfileMutation,
    removePlaceProfileAssetMutation,
    updatePlaceProfileMutation,
  } from '#lib/queries/place-profile.query.ts';
  import { Route } from '#lib/route.ts';
  import { getAssetMediaUrl } from '#lib/utils.ts';
  import { handleError } from '#lib/utils/handle-error.ts';
  import {
    AssetMediaSize,
    getPlaceProfile,
    getPlaceProfileAssets,
    searchPlaceProfile,
    type AssetResponseDto,
    type PlaceProfileResponseDto,
    type PlaceSearchItemDto,
  } from '@immich/sdk';
  import { Button, Icon, IconButton, modalManager } from '@immich/ui';
  import {
    mdiClose,
    mdiCogSyncOutline,
    mdiDeleteOutline,
    mdiHomeCircleOutline,
    mdiMapMarkerOffOutline,
    mdiMapMarkerPlusOutline,
    mdiPlus,
    mdiRefresh,
  } from '@mdi/js';
  import { untrack } from 'svelte';
  import { t } from 'svelte-i18n';
  import { goto } from '$app/navigation';
  import type { PageData } from './$types';

  interface Props {
    data: PageData;
  }

  let { data }: Props = $props();

  let profile = $state<PlaceProfileResponseDto>(data.profile);
  let exemplars = $state<AssetResponseDto[]>(data.exemplars);

  // Re-sync when navigating between profiles on the same route component.
  // runSearch is untracked ON PURPOSE: it reads isLoading, and tracking that
  // here made every load flip re-run this effect, resetting `profile` to the
  // stale load snapshot (pending) over the poller's fresh result — the
  // "Analyzing photos…" flicker.
  $effect(() => {
    const freshProfile = data.profile;
    const freshExemplars = data.exemplars;
    untrack(() => {
      profile = freshProfile;
      exemplars = freshExemplars;
      void runSearch(1);
    });
  });

  // search results
  const PAGE_SIZE = 100;
  let items = $state<PlaceSearchItemDto[]>([]);
  let nextPage = $state<number | null>(null);
  let isLoading = $state(false);
  let includeExemplars = $state(false);
  let hasSearched = $state(false);

  const refreshProfile = async () => {
    const [fresh, freshExemplars] = await Promise.all([
      getPlaceProfile({ id: data.profile.id }),
      getPlaceProfileAssets({ id: data.profile.id }),
    ]);
    profile = fresh;
    exemplars = freshExemplars;
  };

  const runSearch = async (page: number) => {
    if (isLoading) {
      return;
    }
    isLoading = true;
    try {
      const response = await searchPlaceProfile({
        id: data.profile.id,
        placeSearchDto: { page, size: PAGE_SIZE, includeExemplars },
      });
      if (page === 1) {
        items = response.items;
      } else {
        items = [...items, ...response.items];
      }
      nextPage = response.nextPage;
      hasSearched = true;
    } catch (error) {
      handleError(error, $t('errors.error_loading_search_results'));
    } finally {
      isLoading = false;
    }
  };

  // The descriptor is generated asynchronously; poll while it is pending so
  // the card fills in without a manual reload. When it turns ready, re-run
  // the search so the descriptor branches kick in.
  let poller: ReturnType<typeof setInterval> | undefined;
  $effect(() => {
    if (poller) {
      clearInterval(poller);
      poller = undefined;
    }
    if (profile.descriptorStatus !== 'pending') {
      return;
    }
    poller = setInterval(() => {
      void (async () => {
        await refreshProfile();
        if (profile.descriptorStatus !== 'pending' && poller) {
          clearInterval(poller);
          poller = undefined;
          if (profile.descriptorStatus === 'ready') {
            await runSearch(1);
          }
        }
      })();
    }, 5000);
    return () => {
      if (poller) {
        clearInterval(poller);
        poller = undefined;
      }
    };
  });

  const toggleIncludeExemplars = async (checked: boolean) => {
    includeExemplars = checked;
    await runSearch(1);
  };

  const regenerate = async () => {
    try {
      const updated = await executeMutation(regeneratePlaceProfileMutation, [{ id: data.profile.id }]);
      if (updated) {
        profile = updated;
      }
    } catch (error) {
      handleError(error, $t('errors.failed_to_update_place_profile'));
    }
  };

  const removeExemplar = async (assetId: string) => {
    try {
      const updated = await executeMutation(removePlaceProfileAssetMutation, [{ id: data.profile.id, assetId }]);
      if (!updated) {
        return;
      }
      profile = updated;
      exemplars = exemplars.filter((exemplar) => exemplar.id !== assetId);
      await runSearch(1);
    } catch (error) {
      handleError(error, $t('errors.failed_to_update_place_profile'));
    }
  };

  const deleteProfile = async () => {
    if (!confirm($t('place_profile_delete_confirm', { values: { name: profile.name } }))) {
      return;
    }
    try {
      await executeMutation(deletePlaceProfileMutation, [{ id: data.profile.id }]);
      await goto(Route.placeProfiles());
    } catch (error) {
      handleError(error, $t('errors.failed_to_delete_place_profile'));
    }
  };

  const setPin = async () => {
    const currentPoint =
      profile.latitude === null || profile.longitude === null
        ? undefined
        : { lat: profile.latitude, lng: profile.longitude };
    const point = await modalManager.show(GeolocationPointPickerModal, { point: currentPoint });
    if (!point) {
      return;
    }
    try {
      const updated = await executeMutation(updatePlaceProfileMutation, [
        { id: data.profile.id, placeProfileUpdateDto: { latitude: point.lat, longitude: point.lng } },
      ]);
      if (updated) {
        profile = updated;
      }
    } catch (error) {
      handleError(error, $t('errors.failed_to_update_place_profile'));
    }
  };

  const clearPin = async () => {
    try {
      const updated = await executeMutation(updatePlaceProfileMutation, [
        { id: data.profile.id, placeProfileUpdateDto: { latitude: null, longitude: null } },
      ]);
      if (updated) {
        profile = updated;
      }
    } catch (error) {
      handleError(error, $t('errors.failed_to_update_place_profile'));
    }
  };

  // results without any coordinates are the apply-location candidates
  const hasCoordinates = (asset: AssetResponseDto): boolean =>
    // eslint-disable-next-line eqeqeq
    asset.exifInfo?.latitude != null && asset.exifInfo?.longitude != null;

  const gpsLessIds = $derived(
    items
      .map(({ asset }) => asset)
      .filter((asset) => !hasCoordinates(asset))
      .map(({ id }) => id),
  );

  let isApplyingLocation = $state(false);

  const applyLocation = async () => {
    if (gpsLessIds.length === 0) {
      return;
    }
    if (!confirm($t('place_profile_apply_location_confirm', { values: { count: gpsLessIds.length } }))) {
      return;
    }
    isApplyingLocation = true;
    try {
      const result = await executeMutation(applyPlaceProfileLocationMutation, [
        { id: data.profile.id, placeProfileAssetIdsDto: { assetIds: gpsLessIds } },
      ]);
      if (!result) {
        return;
      }
      alert($t('place_profile_apply_location_done', { values: { applied: result.applied, skipped: result.skipped } }));
      await runSearch(1);
    } catch (error) {
      handleError(error, $t('errors.failed_to_apply_location'));
    } finally {
      isApplyingLocation = false;
    }
  };

  const addExemplar = async (assetId: string) => {
    try {
      const updated = await executeMutation(addPlaceProfileAssetsMutation, [
        { id: data.profile.id, placeProfileAssetsAddDto: { assetIds: [assetId] } },
      ]);
      if (!updated) {
        return;
      }
      profile = updated;
      exemplars = await getPlaceProfileAssets({ id: data.profile.id });
      await runSearch(1);
    } catch (error) {
      handleError(error, $t('errors.failed_to_update_place_profile'));
    }
  };

  const exemplarIds = $derived(new Set(exemplars.map(({ id }) => id)));
  const thumbUrl = (asset: AssetResponseDto) =>
    getAssetMediaUrl({ id: asset.id, size: AssetMediaSize.Thumbnail, cacheKey: asset.thumbhash });

  // In-page asset viewer: ESC / close returns here instead of losing the place context.
  let viewerAsset = $state<AssetResponseDto | undefined>(undefined);
  const viewerNeighbors = $derived.by(() => {
    const current = viewerAsset;
    if (!current) {
      return { nextAsset: undefined, previousAsset: undefined };
    }
    const ordered = items.map(({ asset }) => asset);
    const index = ordered.findIndex(({ id }) => id === current.id);
    if (index === -1) {
      return { nextAsset: undefined, previousAsset: undefined };
    }
    return { nextAsset: ordered[index + 1], previousAsset: ordered[index - 1] };
  });
  const openViewer = (asset: AssetResponseDto) => (viewerAsset = asset);

  const dismiss = async (assetId: string) => {
    // optimistic: drop it from the grid immediately; re-search on failure
    const before = items;
    items = items.filter((item) => item.asset.id !== assetId);
    try {
      await executeMutation(dismissPlaceProfileAssetsMutation, [
        { id: data.profile.id, placeDismissDto: { assetIds: [assetId] } },
      ]);
    } catch {
      items = before;
      await runSearch(1);
    }
  };
</script>

<UserPageLayout title={data.meta.title}>
  <section class="m-auto w-full max-w-5xl px-2">
    <!-- pattern card -->
    <div class="rounded-2xl border border-gray-200 bg-white p-5 dark:border-gray-800 dark:bg-immich-dark-gray">
      <div class="flex items-start justify-between gap-3">
        <div class="min-w-0">
          <h2 class="flex items-center gap-2 text-xl font-medium">
            <Icon icon={mdiHomeCircleOutline} class="text-immich-primary dark:text-immich-dark-primary" />
            {profile.name}
          </h2>
          <p class="mt-1 text-sm text-gray-500 dark:text-gray-400">
            {$t('place_profile_exemplars_count', { values: { count: profile.exemplarCount } })}
            {#if profile.coherence !== null}
              · {$t('place_profile_coherence', { values: { percent: Math.round(profile.coherence * 100) } })}
            {/if}
            {#if profile.latitude !== null}
              · {$t('place_profile_has_pin')}
            {/if}
          </p>
        </div>
        <div class="flex shrink-0 items-center gap-2">
          {#if profile.latitude !== null}
            <IconButton icon={mdiMapMarkerOffOutline} aria-label={$t('place_profile_clear_pin')} onclick={clearPin} />
          {/if}
          <IconButton icon={mdiMapMarkerPlusOutline} aria-label={$t('place_profile_set_pin')} onclick={setPin} />
          <IconButton icon={mdiRefresh} aria-label={$t('place_profile_search_again')} onclick={() => runSearch(1)} />
          <IconButton icon={mdiCogSyncOutline} aria-label={$t('place_profile_regenerate')} onclick={regenerate} />
          <IconButton icon={mdiDeleteOutline} aria-label={$t('place_profile_delete')} onclick={deleteProfile} />
        </div>
      </div>

      <div class="mt-3">
        {#if profile.descriptorStatus === 'ready' && profile.descriptorText}
          <p class="text-sm/6">{profile.descriptorText}</p>
          {#if (profile.descriptorKeywords ?? []).length > 0}
            <div class="mt-2 flex flex-wrap gap-1.5">
              {#each profile.descriptorKeywords ?? [] as keyword (keyword)}
                <span
                  class="rounded-full bg-gray-100 px-2 py-0.5 text-xs text-gray-600 dark:bg-gray-800 dark:text-gray-300"
                >
                  {keyword}
                </span>
              {/each}
            </div>
          {/if}
          {#if profile.descriptorStale}
            <p class="mt-2 text-xs text-amber-500">{$t('place_pattern_status_stale')}</p>
          {/if}
        {:else if profile.descriptorStatus === 'pending'}
          <p class="text-sm text-blue-500">{$t('place_pattern_status_pending')}</p>
        {:else if profile.descriptorStatus === 'failed'}
          <p class="text-sm text-red-500">
            {$t('place_pattern_status_failed')}
            {#if profile.descriptorError}
              <span class="text-xs">({profile.descriptorError})</span>
            {/if}
          </p>
        {:else}
          <p class="text-sm text-gray-400">{$t('place_pattern_status_none')}</p>
        {/if}
      </div>
    </div>

    <!-- exemplars -->
    <div class="mt-6">
      <h3 class="mb-2 text-sm font-medium text-gray-500 dark:text-gray-400">{$t('place_profile_exemplars')}</h3>
      <div class="flex gap-2 overflow-x-auto pb-2">
        {#each exemplars as exemplar (exemplar.id)}
          <div class="group relative shrink-0">
            <button type="button" onclick={() => openViewer(exemplar)} class="cursor-zoom-in">
              <img
                src={thumbUrl(exemplar)}
                alt={exemplar.originalFileName}
                class="size-32 rounded-lg object-cover"
                loading="lazy"
              />
            </button>
            {#if exemplars.length > 2}
              <button
                type="button"
                class="absolute inset-e-1 top-1 hidden rounded-full bg-black/60 p-1 text-white group-hover:block"
                title={$t('place_profile_remove_exemplar')}
                onclick={() => removeExemplar(exemplar.id)}
              >
                <Icon icon={mdiClose} size="0.8em" />
              </button>
            {/if}
          </div>
        {/each}
      </div>
    </div>

    <!-- results toolbar -->
    <div class="mt-6 flex flex-wrap items-center justify-between gap-3">
      <h3 class="text-sm font-medium text-gray-500 dark:text-gray-400">
        {$t('place_profile_results')}
        {#if items.length > 0}
          <span class="ms-1 text-gray-400">({items.length})</span>
        {/if}
      </h3>
      <div class="flex items-center gap-3">
        <label class="flex items-center gap-1.5 text-sm text-gray-500 dark:text-gray-400">
          <input
            type="checkbox"
            checked={includeExemplars}
            onchange={(event) => toggleIncludeExemplars(event.currentTarget.checked)}
          />
          {$t('place_profile_include_exemplars')}
        </label>
        {#if profile.latitude !== null && gpsLessIds.length > 0}
          <Button size="small" variant="outline" loading={isApplyingLocation} onclick={applyLocation}>
            {$t('place_profile_apply_location', { values: { count: gpsLessIds.length } })}
          </Button>
        {/if}
      </div>
    </div>

    {#if profile.latitude === null && gpsLessIds.length > 0}
      <p class="mt-1 text-xs text-gray-400">{$t('place_profile_no_pin_warning')}</p>
    {/if}

    <!-- results grid -->
    {#if items.length === 0 && !isLoading && hasSearched}
      <p class="py-8 text-center text-sm text-gray-400">{$t('place_profile_results_empty')}</p>
    {:else}
      <div class="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-4">
        {#each items as item (item.asset.id)}
          {const asset = item.asset}
          <div class="group relative">
            <button type="button" onclick={() => openViewer(asset)} class="cursor-zoom-in">
              <img
                src={thumbUrl(asset)}
                alt={asset.originalFileName}
                class="aspect-square w-full rounded-lg object-cover"
                loading="lazy"
              />
            </button>
            {#if !exemplarIds.has(asset.id)}
              <button
                type="button"
                class="absolute inset-e-1 top-1 hidden rounded-full bg-black/60 p-1 text-white group-hover:block"
                title={$t('place_profile_add_exemplar')}
                onclick={() => addExemplar(asset.id)}
              >
                <Icon icon={mdiPlus} size="0.8em" />
              </button>
            {/if}
            <button
              type="button"
              class="absolute inset-s-1 top-1 hidden rounded-full bg-black/60 p-1 text-white group-hover:block"
              title={$t('place_profile_dismiss')}
              onclick={() => dismiss(asset.id)}
            >
              <Icon icon={mdiClose} size="0.8em" />
            </button>
            {#if !hasCoordinates(asset)}
              <span class="absolute inset-s-1 bottom-1 rounded-sm bg-black/50 px-1 text-[10px] text-white/80">GPS?</span
              >
            {/if}
          </div>
        {/each}
      </div>
      {#if nextPage !== null}
        <div class="mt-4 flex justify-center">
          <Button variant="ghost" onclick={() => runSearch(nextPage!)} disabled={isLoading}>
            {$t('load_more')}
          </Button>
        </div>
      {/if}
    {/if}
  </section>
</UserPageLayout>

{#if viewerAsset}
  {#await import('#lib/components/asset-viewer/AssetViewer.svelte') then { default: AssetViewer }}
    {#if viewerAsset}
      <AssetViewer
        cursor={{ current: viewerAsset, ...viewerNeighbors }}
        onAssetChange={(asset) => (viewerAsset = asset)}
        onClose={() => (viewerAsset = undefined)}
      />
    {/if}
  {/await}
{/if}
