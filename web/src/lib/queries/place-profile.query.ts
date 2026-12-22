import { asMutation, queryClient } from '#lib/queries/client.ts';
import { QueryKeys } from '#lib/queries/query-keys.ts';
import {
  addPlaceProfileAssets,
  applyPlaceProfileLocation,
  createPlaceProfile,
  deletePlaceProfile,
  dismissPlaceProfileAssets,
  getPlaceProfile,
  getPlaceProfiles,
  regeneratePlaceProfile,
  removePlaceProfileAsset,
  undismissPlaceProfileAsset,
  updatePlaceProfile,
  type PlaceProfileResponseDto,
} from '@immich/sdk';
import { queryOptions } from '@tanstack/svelte-query';

export const getPlaceProfilesQuery = () =>
  queryOptions({
    queryKey: QueryKeys.placeProfiles(),
    queryFn: ({ signal }) => getPlaceProfiles({ signal }),
  });

export const getPlaceProfileQuery = ({ id }: { id: string }) =>
  queryOptions({
    queryKey: QueryKeys.placeProfile({ id }),
    queryFn: ({ signal }) => getPlaceProfile({ id }, { signal }),
  });

const invalidatePlaceProfiles = (id?: string) => {
  void queryClient.invalidateQueries({ queryKey: QueryKeys.placeProfiles() });
  if (id) {
    void queryClient.invalidateQueries({ queryKey: QueryKeys.placeProfile({ id }) });
  }
};

export const createPlaceProfileMutation = () =>
  asMutation(createPlaceProfile, {
    onSuccess: (profile: PlaceProfileResponseDto) => invalidatePlaceProfiles(profile.id),
    meta: { error: { toast: 'errors.failed_to_create_place_profile' } },
  });

export const updatePlaceProfileMutation = () =>
  asMutation(updatePlaceProfile, {
    onSuccess: (profile: PlaceProfileResponseDto) => invalidatePlaceProfiles(profile.id),
    meta: { error: { toast: 'errors.failed_to_update_place_profile' } },
  });

export const deletePlaceProfileMutation = () =>
  asMutation(deletePlaceProfile, {
    onSuccess: () => invalidatePlaceProfiles(),
    meta: { error: { toast: 'errors.failed_to_delete_place_profile' } },
  });

export const addPlaceProfileAssetsMutation = () =>
  asMutation(addPlaceProfileAssets, {
    onSuccess: (profile: PlaceProfileResponseDto) => invalidatePlaceProfiles(profile.id),
    meta: { error: { toast: 'errors.failed_to_update_place_profile' } },
  });

export const removePlaceProfileAssetMutation = () =>
  asMutation(removePlaceProfileAsset, {
    onSuccess: (profile: PlaceProfileResponseDto) => invalidatePlaceProfiles(profile.id),
    meta: { error: { toast: 'errors.failed_to_update_place_profile' } },
  });

export const regeneratePlaceProfileMutation = () =>
  asMutation(regeneratePlaceProfile, {
    onSuccess: (profile: PlaceProfileResponseDto) => invalidatePlaceProfiles(profile.id),
    meta: {
      success: { toast: 'place_pattern_regeneration_queued' },
      error: { toast: 'errors.failed_to_update_place_profile' },
    },
  });

export const dismissPlaceProfileAssetsMutation = () =>
  asMutation(dismissPlaceProfileAssets, {
    meta: { error: { toast: 'errors.failed_to_update_place_profile' } },
  });

export const undismissPlaceProfileAssetMutation = () =>
  asMutation(undismissPlaceProfileAsset, {
    meta: { error: { toast: 'errors.failed_to_update_place_profile' } },
  });

export const applyPlaceProfileLocationMutation = () =>
  asMutation(applyPlaceProfileLocation, {
    meta: { error: { toast: 'errors.failed_to_apply_location' } },
  });
