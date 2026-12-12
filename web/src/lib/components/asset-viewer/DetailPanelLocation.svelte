<script lang="ts">
  import GeolocationPointPickerModal from '#lib/modals/GeolocationPointPickerModal.svelte';
  import { findAppliedAiGeolocation, type AiGeolocationRun } from '#lib/utils/ai-geolocation.ts';
  import { handleError } from '#lib/utils/handle-error.ts';
  import { getAssetMetadataByKey, removeAiGeolocation, updateAsset, type AssetResponseDto } from '@immich/sdk';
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

    try {
      asset = await updateAsset({
        id: asset.id,
        updateAssetDto: { latitude: point.lat, longitude: point.lng },
      });
    } catch (error) {
      handleError(error, $t('errors.unable_to_change_location'));
    }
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

  $effect(() => {
    const id = asset.id;
    const latitude = asset.exifInfo?.latitude;
    const longitude = asset.exifInfo?.longitude;
    const currentRequest = ++requestId;
    aiLocation = null;
    if (latitude === null || latitude === undefined || longitude === null || longitude === undefined) {
      return;
    }

    void getAssetMetadataByKey({ id, key: AI_GEOLOCATION_KEY })
      .then(({ value }) => {
        if (currentRequest === requestId) {
          aiLocation = findAppliedAiGeolocation(value, latitude, longitude) ?? null;
        }
      })
      .catch(() => {
        // A missing or inaccessible record should not disrupt the Info panel.
      });
  });
</script>

{#if asset.exifInfo?.country}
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
    <div class="flex w-full items-center gap-2 ps-10 pb-4 text-sm" title={$t('ai_inferred_location')}>
      <span class="shrink-0 rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
        {$t('ai_inferred')}
      </span>
      {#if aiLocation.resolution?.name}
        <span class="truncate opacity-70">{aiLocation.resolution.name}</span>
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
