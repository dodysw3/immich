<script lang="ts">
  import GeolocationPointPickerModal from '#lib/modals/GeolocationPointPickerModal.svelte';
  import { updateAssetMutation } from '#lib/queries/asset.query.ts';
  import { executeMutation } from '#lib/queries/client.ts';
  import { findAppliedAiGeolocation, pendingGeoGuesses, type AiGeolocationRun } from '#lib/utils/ai-geolocation.ts';
  import { handleError } from '#lib/utils/handle-error.ts';
  import {
    Action,
    getAssetMetadataByKey,
    removeAiGeolocation,
    reviewGeoGuess,
    type AssetResponseDto,
  } from '@immich/sdk';
  import { Icon, modalManager } from '@immich/ui';
  import { mdiClose, mdiMapMarkerOutline, mdiPencil } from '@mdi/js';
  import { t } from 'svelte-i18n';

  const AI_GEOLOCATION_KEY = 'ai-geolocation-v1';

  type Props = {
    isOwner: boolean;
    asset: AssetResponseDto;
  };

  let { isOwner, asset = $bindable() }: Props = $props();

  const onAction = async () => {
    const point = await modalManager.show(GeolocationPointPickerModal, { asset });
    if (!point) {
      return;
    }

    await executeMutation(
      () => updateAssetMutation({ error: { toast: 'errors.unable_to_change_location' } }),
      [{ id: asset.id, updateAssetDto: { latitude: point.lat, longitude: point.lng } }],
      { onSuccess: (response) => (asset = response) },
    );
  };

  const onRemoveAiLocation = async () => {
    try {
      asset = await removeAiGeolocation({ id: asset.id });
    } catch (error) {
      handleError(error, $t('errors.unable_to_remove_ai_location'));
    }
  };

  // The marker stands only while the asset carries the coordinates of an
  // applied run; a removed, superseded or overwritten location shows nothing.
  let aiLocation = $state<AiGeolocationRun | null>(null);
  let requestId = 0;
  let candidates = $state<ReturnType<typeof pendingGeoGuesses>>([]);
  let busy = $state(false);
  const review = async (runKey: string, index: number, action: Action) => {
    const id = asset.id;
    busy = true;
    try {
      const updated = await reviewGeoGuess({ id, reviewGeoGuessDto: { runKey, index, action } });
      if (asset.id === id) {
        asset = updated;
      }
    } catch (error) {
      handleError(error, $t('errors.unable_to_change_location'));
    } finally {
      busy = false;
    }
  };

  $effect(() => {
    const id = asset.id;
    const latitude = asset.exifInfo?.latitude;
    const longitude = asset.exifInfo?.longitude;
    const currentRequest = ++requestId;
    aiLocation = null;
    candidates = [];
    if (!isOwner && (latitude === null || latitude === undefined || longitude === null || longitude === undefined)) {
      return;
    }

    void getAssetMetadataByKey({ id, key: AI_GEOLOCATION_KEY })
      .then(({ value }) => {
        if (currentRequest === requestId) {
          if (typeof latitude === 'number' && typeof longitude === 'number') {
            aiLocation = findAppliedAiGeolocation(value, latitude, longitude) ?? null;
          } else if (isOwner) {
            candidates = pendingGeoGuesses(value);
          }
        }
      })
      .catch(() => {
        // A missing or inaccessible record should not disrupt the Info panel.
      });
  });
</script>

{#if isOwner && candidates.length > 0}
  <section class="py-3">
    <h3 class="flex items-center gap-4 font-medium">
      <Icon icon={mdiMapMarkerOutline} size="24" />{$t('geo_guess_candidates')}
    </h3>
    {#each candidates as pin (`${pin.runKey}:${pin.index}`)}
      <div class="ms-10 mt-3 rounded-xl bg-subtle p-3 text-sm">
        <p class="font-medium">{pin.name}</p>
        <p class="mt-1 wrap-break-word opacity-80">{pin.description}</p>
        <p class="mt-1 text-xs tabular-nums">{pin.latitude.toFixed(6)}, {pin.longitude.toFixed(6)}</p>
        <div class="mt-2 flex gap-3">
          <button
            type="button"
            disabled={busy}
            class="rounded-full bg-blue-700 px-3 py-1.5 font-semibold text-white hover:bg-blue-800 disabled:opacity-50"
            onclick={() => review(pin.runKey, pin.index, Action.Accept)}>{$t('accept')}</button
          >
          <button
            type="button"
            disabled={busy}
            class="rounded-full px-3 py-1.5 hover:text-primary disabled:opacity-50"
            onclick={() => review(pin.runKey, pin.index, Action.Reject)}>{$t('geo_guess_reject')}</button
          >
        </div>
      </div>
    {/each}
  </section>
{/if}

{#if asset.exifInfo?.country || aiLocation}
  <button
    type="button"
    class="flex w-full place-items-start justify-between gap-4 py-4 text-start"
    onclick={isOwner ? onAction : undefined}
    title={isOwner ? $t('edit_location') : ''}
    class:hover:text-primary={isOwner}
    class:pb-2={aiLocation !== null}
  >
    <div class="flex gap-4">
      <div><Icon icon={mdiMapMarkerOutline} size="24" /></div>

      <div>
        {#if asset.exifInfo?.city}
          <p>{asset.exifInfo.city}</p>
        {/if}
        {#if asset.exifInfo?.state}
          <div class="flex gap-2 text-sm">
            <p>{asset.exifInfo.state}</p>
          </div>
        {/if}
        {#if asset.exifInfo?.country}
          <div class="flex gap-2 text-sm">
            <p>{asset.exifInfo.country}</p>
          </div>
        {/if}
      </div>
    </div>

    {#if isOwner}
      <div>
        <Icon icon={mdiPencil} size="20" />
      </div>
    {/if}
  </button>

  {#if aiLocation}
    <div class="flex w-full items-start gap-2 ps-10 pb-4 text-sm" title={$t('ai_inferred_location')}>
      <span class="shrink-0 rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
        {$t('ai_inferred')}
      </span>
      {#if aiLocation.resolution?.name}
        {const { name, description } = $derived(aiLocation.resolution)}
        {#if description}
          <details class="group/place min-w-0 flex-1">
            <summary
              class="cursor-pointer truncate group-open/place:whitespace-normal hover:text-primary"
              title={`${name}\n\n${description}`}
            >
              {name}
            </summary>
            <p class="mt-2 wrap-break-word whitespace-pre-wrap opacity-80" title="">{description}</p>
          </details>
        {:else}
          <span class="truncate opacity-70" title={name}>{name}</span>
        {/if}
      {/if}
      {#if isOwner}
        <button
          type="button"
          class="ms-auto shrink-0 rounded-full p-1 hover:bg-subtle hover:text-primary"
          aria-label={$t('remove_ai_location')}
          title={$t('remove_ai_location')}
          onclick={onRemoveAiLocation}
        >
          <Icon icon={mdiClose} size="18" />
        </button>
      {/if}
    </div>
  {/if}
{:else if !asset.exifInfo?.city && isOwner}
  <button
    type="button"
    class="flex w-full place-items-start justify-between gap-4 rounded-lg py-4 text-start hover:text-primary"
    onclick={onAction}
    title={$t('add_location')}
  >
    <div class="flex gap-4">
      <div><Icon icon={mdiMapMarkerOutline} size="24" /></div>
      <p>{$t('add_a_location')}</p>
    </div>
    <div class="p-1 focus:outline-none">
      <Icon icon={mdiPencil} size="20" />
    </div>
  </button>
{/if}
