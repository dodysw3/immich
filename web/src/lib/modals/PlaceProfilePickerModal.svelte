<script lang="ts">
  import { executeMutation, queryClient } from '#lib/queries/client.ts';
  import {
    addPlaceProfileAssetsMutation,
    createPlaceProfileMutation,
    getPlaceProfilesQuery,
  } from '#lib/queries/place-profile.query.ts';
  import { handleError } from '#lib/utils/handle-error.ts';
  import type { PlaceProfileResponseDto } from '@immich/sdk';
  import { Button, Input, ListButton, LoadingSpinner, Modal, ModalBody, ModalFooter, Text } from '@immich/ui';
  import { mdiHomeCircleOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';

  type Props = {
    /** Selected asset ids to save as (or add to) a place profile. */
    assetIds: string[];
    onClose: (result?: PlaceProfileResponseDto) => void;
  };

  const { assetIds, onClose }: Props = $props();

  // modals render outside the QueryClientProvider, so fetch via the standalone
  // client instead of a context-bound createQuery
  let profiles = $state<PlaceProfileResponseDto[]>([]);
  let profilesPending = $state(true);
  let mode = $state<'create' | 'add'>('create');
  let name = $state('');
  let selectedProfileId = $state<string | undefined>(undefined);
  let busy = $state(false);
  let error = $state('');

  $effect(() => {
    void (async () => {
      try {
        profiles = await queryClient.query(getPlaceProfilesQuery());
        if (profiles.length > 0) {
          mode = 'add';
        }
      } catch (loadError) {
        handleError(loadError, $t('errors.failed_to_load_place_profiles'));
      } finally {
        profilesPending = false;
      }
    })();
  });

  const canSubmit = $derived(mode === 'create' ? name.trim().length > 0 : !!selectedProfileId && !busy);

  const submit = async () => {
    if (!canSubmit) {
      return;
    }
    busy = true;
    error = '';
    try {
      if (mode === 'create') {
        const profile = await executeMutation(createPlaceProfileMutation, [
          { placeProfileCreateDto: { name: name.trim(), assetIds } },
        ]);
        if (!profile) {
          return;
        }
        onClose(profile);
        return;
      }
      if (!selectedProfileId) {
        return;
      }
      const profile = await executeMutation(addPlaceProfileAssetsMutation, [
        { id: selectedProfileId, placeProfileAssetsAddDto: { assetIds } },
      ]);
      if (!profile) {
        return;
      }
      onClose(profile);
    } catch (submitError) {
      handleError(submitError, $t('errors.failed_to_create_place_profile'));
      error = String(submitError);
      busy = false;
    }
  };
</script>

<Modal title={$t('place_profiles')} icon={mdiHomeCircleOutline} size="small" {onClose}>
  <ModalBody>
    {#if profiles.length > 0}
      <div class="mb-4 flex gap-2 text-sm">
        <Button size="small" variant={mode === 'create' ? 'outline' : 'ghost'} onclick={() => (mode = 'create')}>
          {$t('place_profile_create_new')}
        </Button>
        <Button size="small" variant={mode === 'add' ? 'outline' : 'ghost'} onclick={() => (mode = 'add')}>
          {$t('place_profile_add_existing')}
        </Button>
      </div>
    {/if}

    {#if mode === 'create'}
      <label class="text-sm">
        <span class="mb-1 block">{$t('place_profile_name')}</span>
        <Input bind:value={name} autocomplete="off" />
      </label>
      <p class="mt-2 text-xs text-gray-500 dark:text-gray-400">
        {$t('place_profile_create_prompt', { values: { count: assetIds.length } })}
      </p>
    {:else if profilesPending}
      <div class="flex w-full place-content-center place-items-center">
        <LoadingSpinner />
      </div>
    {:else}
      <div class="flex max-h-75 immich-scrollbar flex-col gap-2 overflow-y-auto">
        {#each profiles as profile (profile.id)}
          <ListButton onclick={() => (selectedProfileId = profile.id)} selected={selectedProfileId === profile.id}>
            <div class="grow text-start">
              <Text fontWeight="medium">{profile.name}</Text>
              <Text size="tiny" color="muted">
                {$t('place_profile_exemplars_count', { values: { count: profile.exemplarCount } })}
              </Text>
            </div>
          </ListButton>
        {/each}
      </div>
    {/if}

    {#if error}
      <p class="mt-2 text-sm text-red-500">{error}</p>
    {/if}
  </ModalBody>

  <ModalFooter>
    <Button shape="round" fullWidth disabled={!canSubmit} loading={busy} onclick={submit}>
      {mode === 'create' ? $t('create') : $t('add')}
    </Button>
  </ModalFooter>
</Modal>
