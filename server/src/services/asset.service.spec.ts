import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { DateTime } from 'luxon';
import { AssetJobName, AssetStatsResponseDto } from 'src/dtos/asset.dto.js';
import { AssetEditAction } from 'src/dtos/editing.dto.js';
import {
  AssetFileType,
  AssetMetadataKey,
  AssetStatus,
  AssetType,
  AssetVisibility,
  JobName,
  JobStatus,
} from 'src/enum.js';
import { AssetStats } from 'src/repositories/asset.repository.js';
import { Resource } from 'src/resource-paths.js';
import { AssetService } from 'src/services/asset.service.js';
import { createAiInterpretationPublicRunKey } from 'src/utils/ai-image-interpretation.js';
import { AssetFactory } from 'test/factories/asset.factory.js';
import { AuthFactory } from 'test/factories/auth.factory.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { getForAsset, getForAssetDeletion } from 'test/mappers.js';
import { mockEnvData } from 'test/repositories/config.repository.mock.js';
import { factory, newUuid } from 'test/small.factory.js';
import { ServiceMocks, expectResourceEvents, makeStream, newTestService } from 'test/utils.js';

const stats: AssetStats = {
  [AssetType.Image]: 10,
  [AssetType.Video]: 23,
  [AssetType.Audio]: 0,
  [AssetType.Other]: 0,
};

const statResponse: AssetStatsResponseDto = {
  images: 10,
  videos: 23,
  total: 33,
};

const visibilityPaths = [
  Resource.albums(),
  Resource.duplicates(),
  Resource.mapMarkers(),
  Resource.memories(),
  Resource.people(),
  Resource.search(),
  Resource.view(),
];

describe(AssetService.name, () => {
  let sut: AssetService;
  let mocks: ServiceMocks;

  it('should work', () => {
    expect(sut).toBeDefined();
  });

  beforeEach(() => {
    ({ sut, mocks } = newTestService(AssetService));
  });

  describe('getStatistics', () => {
    it('should get the statistics for a user, excluding archived assets', async () => {
      const auth = AuthFactory.create();
      mocks.asset.getStatistics.mockResolvedValue(stats);
      await expect(sut.getStatistics(auth, { visibility: AssetVisibility.Timeline })).resolves.toEqual(statResponse);
      expect(mocks.asset.getStatistics).toHaveBeenCalledWith(auth.user.id, { visibility: AssetVisibility.Timeline });
    });

    it('should get the statistics for a user for archived assets', async () => {
      const auth = AuthFactory.create();
      mocks.asset.getStatistics.mockResolvedValue(stats);
      await expect(sut.getStatistics(auth, { visibility: AssetVisibility.Archive })).resolves.toEqual(statResponse);
      expect(mocks.asset.getStatistics).toHaveBeenCalledWith(auth.user.id, {
        visibility: AssetVisibility.Archive,
      });
    });

    it('should get the statistics for a user for favorite assets', async () => {
      const auth = AuthFactory.create();
      mocks.asset.getStatistics.mockResolvedValue(stats);
      await expect(sut.getStatistics(auth, { isFavorite: true })).resolves.toEqual(statResponse);
      expect(mocks.asset.getStatistics).toHaveBeenCalledWith(auth.user.id, { isFavorite: true });
    });

    it('should get the statistics for a user for all assets', async () => {
      const auth = AuthFactory.create();
      mocks.asset.getStatistics.mockResolvedValue(stats);
      await expect(sut.getStatistics(auth, {})).resolves.toEqual(statResponse);
      expect(mocks.asset.getStatistics).toHaveBeenCalledWith(auth.user.id, {});
    });
  });

  describe('get', () => {
    it('should allow owner access', async () => {
      const asset = AssetFactory.create();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getById.mockResolvedValue(getForAsset(asset));

      await sut.get(authStub.admin, asset.id);

      expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalledWith(
        authStub.admin.user.id,
        new Set([asset.id]),
        undefined,
      );
    });

    it('should allow shared link access', async () => {
      const asset = AssetFactory.from()
        .owner()
        .face({}, (face) => face.person())
        .build();
      mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getById.mockResolvedValue(getForAsset(asset));

      const result = await sut.get(authStub.adminSharedLink, asset.id);

      expect(result).toMatchObject({ id: asset.id, hasMetadata: true, people: [], owner: undefined });
      expect(mocks.access.asset.checkSharedLinkAccess).toHaveBeenCalledWith(
        authStub.adminSharedLink.sharedLink?.id,
        new Set([asset.id]),
      );
    });

    it('should strip metadata for shared link if exif is disabled', async () => {
      const asset = AssetFactory.from().exif({ description: 'foo' }).build();
      mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getById.mockResolvedValue(getForAsset(asset));

      const result = await sut.get(
        { ...authStub.adminSharedLink, sharedLink: { ...authStub.adminSharedLink.sharedLink!, showExif: false } },
        asset.id,
      );

      expect(result).toEqual(expect.objectContaining({ hasMetadata: false }));
      expect(result).not.toHaveProperty('exifInfo');
      expect(mocks.access.asset.checkSharedLinkAccess).toHaveBeenCalledWith(
        authStub.adminSharedLink.sharedLink?.id,
        new Set([asset.id]),
      );
    });

    it('should allow partner sharing access', async () => {
      const asset = AssetFactory.create();
      mocks.access.asset.checkPartnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getById.mockResolvedValue(getForAsset(asset));

      await sut.get(authStub.admin, asset.id);

      expect(mocks.access.asset.checkPartnerAccess).toHaveBeenCalledWith(authStub.admin.user.id, new Set([asset.id]));
    });

    it('should allow shared album access', async () => {
      const asset = AssetFactory.create();
      mocks.access.asset.checkAlbumAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getById.mockResolvedValue(getForAsset(asset));

      await sut.get(authStub.admin, asset.id);

      expect(mocks.access.asset.checkAlbumAccess).toHaveBeenCalledWith(authStub.admin.user.id, new Set([asset.id]));
    });

    it('should throw an error for no access', async () => {
      await expect(sut.get(authStub.admin, AssetFactory.create().id)).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.asset.getById).not.toHaveBeenCalled();
    });

    it('should throw an error for an invalid shared link', async () => {
      await expect(sut.get(authStub.adminSharedLink, AssetFactory.create().id)).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(mocks.access.asset.checkOwnerAccess).not.toHaveBeenCalled();
      expect(mocks.asset.getById).not.toHaveBeenCalled();
    });

    it('should throw an error if the asset could not be found', async () => {
      const asset = AssetFactory.create();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));

      await expect(sut.get(authStub.admin, asset.id)).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('update', () => {
    it('should require asset write access for the id', async () => {
      await expect(
        sut.update(authStub.admin, 'asset-1', { visibility: AssetVisibility.Timeline }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.asset.update).not.toHaveBeenCalled();
      expect(mocks.resource.send).not.toHaveBeenCalled();
    });

    it.each([
      { field: 'description', dto: { description: 'Test description' }, paths: [] },
      { field: 'favorite', dto: { isFavorite: true }, paths: [Resource.assetStatistics(), Resource.mapMarkers()] },
      { field: 'location', dto: { latitude: 10, longitude: 20 }, paths: [Resource.mapMarkers()] },
      {
        field: 'visibility',
        dto: { visibility: AssetVisibility.Archive },
        paths: [Resource.assetStatistics(), ...visibilityPaths],
      },
    ])('should tell the owner about a changed $field', async ({ dto, paths }) => {
      const auth = AuthFactory.create();
      const asset = AssetFactory.from().owner(auth.user).build();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getById.mockResolvedValue(getForAsset(asset));
      mocks.asset.update.mockResolvedValue(getForAsset(asset));

      await sut.update(auth, asset.id, dto);

      expectResourceEvents(mocks, { userIds: [auth.user.id], changed: [Resource.asset(asset), ...paths] });
    });

    it('should not tell anyone when nothing changes', async () => {
      const asset = AssetFactory.create();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getById.mockResolvedValue(getForAsset(asset));
      mocks.asset.update.mockResolvedValue(getForAsset(asset));

      await sut.update(authStub.admin, asset.id, {});

      expect(mocks.resource.send).not.toHaveBeenCalled();
    });

    it('should update the asset', async () => {
      const asset = AssetFactory.create();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getById.mockResolvedValue(getForAsset(asset));
      mocks.asset.update.mockResolvedValue(getForAsset(asset));

      await sut.update(authStub.admin, asset.id, { isFavorite: true });

      expect(mocks.asset.update).toHaveBeenCalledWith({ id: asset.id, isFavorite: true });
      expect(mocks.websocket.clientSend).toHaveBeenCalledWith(
        'on_asset_update',
        authStub.admin.user.id,
        expect.objectContaining({ id: asset.id }),
      );
    });

    it('should update the exif description', async () => {
      const asset = AssetFactory.create();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getById.mockResolvedValue(getForAsset(asset));
      mocks.asset.update.mockResolvedValue(getForAsset(asset));

      await sut.update(authStub.admin, asset.id, { description: 'Test description' });

      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          exif: { assetId: asset.id, description: 'Test description', lockedProperties: ['description'] },
          lockedPropertiesBehavior: 'append',
        }),
      );
    });

    it('should update the exif rating', async () => {
      const asset = AssetFactory.create();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getById.mockResolvedValueOnce(getForAsset(asset));
      mocks.asset.update.mockResolvedValueOnce(getForAsset(asset));

      await sut.update(authStub.admin, asset.id, { rating: 3 });

      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          exif: {
            assetId: asset.id,
            rating: 3,
            lockedProperties: ['rating'],
          },
          lockedPropertiesBehavior: 'append',
        }),
      );

      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.SidecarWrite, data: { id: asset.id } });
    });

    it('should fail linking a live video if the motion part could not be found', async () => {
      const auth = AuthFactory.create();
      const asset = AssetFactory.create();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));

      await expect(
        sut.update(auth, asset.id, {
          livePhotoVideoId: 'unknown',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.asset.update).not.toHaveBeenCalledWith({
        id: asset.id,
        livePhotoVideoId: 'unknown',
      });
      expect(mocks.asset.update).not.toHaveBeenCalledWith({
        id: 'unknown',
        visibility: AssetVisibility.Timeline,
      });
      expect(mocks.event.emit).not.toHaveBeenCalledWith('AssetShow', {
        assetId: 'unknown',
        userId: auth.user.id,
      });
      expect(mocks.resource.send).not.toHaveBeenCalled();
    });

    it('should fail linking a live video if the motion part is not a video', async () => {
      const auth = AuthFactory.create();
      const motionAsset = AssetFactory.from().owner(auth.user).build();
      const asset = AssetFactory.create();
      mocks.access.asset.checkOwnerAccess
        .mockResolvedValueOnce(new Set([asset.id]))
        .mockResolvedValueOnce(new Set([motionAsset.id]));
      mocks.asset.getById.mockResolvedValue(getForAsset(asset));

      await expect(
        sut.update(authStub.admin, asset.id, {
          livePhotoVideoId: motionAsset.id,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.asset.update).not.toHaveBeenCalledWith({
        id: asset.id,
        livePhotoVideoId: motionAsset.id,
      });
      expect(mocks.asset.update).not.toHaveBeenCalledWith({
        id: motionAsset.id,
        visibility: AssetVisibility.Timeline,
      });
      expect(mocks.event.emit).not.toHaveBeenCalledWith('AssetShow', {
        assetId: motionAsset.id,
        userId: auth.user.id,
      });
      expect(mocks.resource.send).not.toHaveBeenCalled();
    });

    it('should fail linking a live video if the motion part has a different owner', async () => {
      const auth = AuthFactory.create();
      const motionAsset = AssetFactory.create({ type: AssetType.Video });
      const asset = AssetFactory.create();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getById.mockResolvedValue(getForAsset(motionAsset));

      await expect(
        sut.update(auth, asset.id, {
          livePhotoVideoId: motionAsset.id,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.asset.update).not.toHaveBeenCalledWith({
        id: asset.id,
        livePhotoVideoId: motionAsset.id,
      });
      expect(mocks.asset.update).not.toHaveBeenCalledWith({
        id: motionAsset.id,
        visibility: AssetVisibility.Timeline,
      });
      expect(mocks.event.emit).not.toHaveBeenCalledWith('AssetShow', {
        assetId: motionAsset.id,
        userId: auth.user.id,
      });
      expect(mocks.resource.send).not.toHaveBeenCalled();
    });

    it('should link a live video', async () => {
      const motionAsset = AssetFactory.create({ type: AssetType.Video, visibility: AssetVisibility.Timeline });
      const stillAsset = AssetFactory.create();
      mocks.access.asset.checkOwnerAccess
        .mockResolvedValueOnce(new Set([stillAsset.id]))
        .mockResolvedValueOnce(new Set([motionAsset.id]))
        .mockResolvedValue(new Set([stillAsset.id]));
      mocks.asset.getById.mockResolvedValueOnce(getForAsset(motionAsset));
      mocks.asset.getById.mockResolvedValueOnce(getForAsset(stillAsset));
      mocks.asset.update.mockResolvedValue(getForAsset(stillAsset));
      const auth = AuthFactory.from(motionAsset.owner).build();

      await sut.update(auth, stillAsset.id, { livePhotoVideoId: motionAsset.id });

      expect(mocks.asset.update).toHaveBeenCalledWith({ id: motionAsset.id, visibility: AssetVisibility.Hidden });
      expect(mocks.event.emit).toHaveBeenCalledWith('AssetHide', { assetId: motionAsset.id, userId: auth.user.id });
      expect(mocks.asset.update).toHaveBeenCalledWith({ id: stillAsset.id, livePhotoVideoId: motionAsset.id });
    });

    it('should throw an error if asset could not be found after update', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1']));
      await expect(sut.update(AuthFactory.create(), 'asset-1', { isFavorite: true })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(mocks.resource.send).not.toHaveBeenCalled();
    });

    it('should unlink a live video', async () => {
      const auth = AuthFactory.create();
      const motionAsset = AssetFactory.from({ type: AssetType.Video, visibility: AssetVisibility.Hidden })
        .owner(auth.user)
        .build();
      const asset = AssetFactory.create({ livePhotoVideoId: motionAsset.id });
      const unlinkedAsset = AssetFactory.create();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getById.mockResolvedValueOnce(getForAsset(asset));
      mocks.asset.getById.mockResolvedValueOnce(getForAsset(motionAsset));
      mocks.asset.getById.mockResolvedValueOnce(getForAsset(unlinkedAsset));
      mocks.asset.update.mockResolvedValueOnce(getForAsset(unlinkedAsset));

      await sut.update(auth, asset.id, { livePhotoVideoId: null });

      expect(mocks.asset.update).toHaveBeenCalledWith({
        id: asset.id,
        livePhotoVideoId: null,
      });
      expect(mocks.asset.update).toHaveBeenCalledWith({
        id: motionAsset.id,
        visibility: asset.visibility,
      });
      expect(mocks.event.emit).toHaveBeenCalledWith('AssetShow', {
        assetId: motionAsset.id,
        userId: auth.user.id,
      });
    });

    it('should fail unlinking a live video if the asset could not be found', async () => {
      const asset = AssetFactory.create();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getById.mockResolvedValueOnce(void 0);

      await expect(sut.update(authStub.admin, asset.id, { livePhotoVideoId: null })).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(mocks.asset.update).not.toHaveBeenCalled();
      expect(mocks.event.emit).not.toHaveBeenCalled();
      expect(mocks.resource.send).not.toHaveBeenCalled();
    });
  });

  describe('updateAll', () => {
    it('should require asset write access for all ids', async () => {
      const auth = AuthFactory.create();
      await expect(sut.updateAll(auth, { ids: ['asset-1'] })).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.resource.send).not.toHaveBeenCalled();
    });

    it.each([
      { field: 'description', dto: { description: 'Test description' }, paths: [] },
      { field: 'favorite', dto: { isFavorite: true }, paths: [Resource.mapMarkers()] },
      { field: 'duplicate', dto: { duplicateId: null }, paths: [Resource.duplicates()] },
      { field: 'visibility', dto: { visibility: AssetVisibility.Archive }, paths: visibilityPaths },
    ])('should tell the owner about a changed $field', async ({ dto, paths }) => {
      const auth = AuthFactory.create();
      const [asset1, asset2] = [AssetFactory.create(), AssetFactory.create()];
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset1.id, asset2.id]));

      await sut.updateAll(auth, { ids: [asset1.id, asset2.id], ...dto });

      expectResourceEvents(mocks, { userIds: [auth.user.id], changed: [Resource.assets(), ...paths] });
    });

    it('should not tell anyone when nothing changes', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1']));

      await sut.updateAll(AuthFactory.create(), { ids: ['asset-1'] });

      expect(mocks.resource.send).not.toHaveBeenCalled();
    });

    it('should update all assets', async () => {
      const auth = AuthFactory.create();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1', 'asset-2']));

      await sut.updateAll(auth, { ids: ['asset-1', 'asset-2'], visibility: AssetVisibility.Archive });

      expect(mocks.asset.updateAll).toHaveBeenCalledWith(['asset-1', 'asset-2'], {
        visibility: AssetVisibility.Archive,
      });
    });

    it('should emit a websocket event if a sidecar write is not necessary', async () => {
      const auth = AuthFactory.create();
      const asset1 = AssetFactory.from().owner(auth.user).build();
      const asset2 = AssetFactory.from().owner(auth.user).build();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset1.id, asset2.id]));
      mocks.asset.getByIds.mockResolvedValue([asset1, asset2]);

      await sut.updateAll(auth, { ids: [asset1.id, asset2.id], visibility: AssetVisibility.Archive });

      expect(mocks.asset.updateAll).toHaveBeenCalledWith([asset1.id, asset2.id], {
        visibility: AssetVisibility.Archive,
      });
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
      expect(mocks.websocket.clientSend).toHaveBeenCalledTimes(2);
    });

    it('should not update Assets table if no relevant fields are provided', async () => {
      const auth = AuthFactory.create();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1']));

      await sut.updateAll(auth, {
        ids: ['asset-1'],
        latitude: 0,
        longitude: 0,
        isFavorite: undefined,
        duplicateId: undefined,
        rating: undefined,
      });
      expect(mocks.asset.updateAll).not.toHaveBeenCalled();
    });

    it('should update Assets table if visibility field is provided', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1']));

      await sut.updateAll(authStub.admin, {
        ids: ['asset-1'],
        latitude: 0,
        longitude: 0,
        visibility: AssetVisibility.Archive,
        isFavorite: false,
        duplicateId: undefined,
        rating: undefined,
      });
      expect(mocks.asset.updateAll).toHaveBeenCalled();
      expect(mocks.asset.updateAllExif).toHaveBeenCalledWith(['asset-1'], { latitude: 0, longitude: 0 });
      expect(mocks.job.queueAll).toHaveBeenCalledWith([{ name: JobName.SidecarWrite, data: { id: 'asset-1' } }]);
    });

    it('should update exif table if latitude field is provided', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1']));
      const dateTimeOriginal = new Date().toISOString();
      await sut.updateAll(authStub.admin, {
        ids: ['asset-1'],
        latitude: 30,
        longitude: 50,
        dateTimeOriginal,
        isFavorite: false,
        duplicateId: undefined,
        rating: undefined,
      });
      expect(mocks.asset.updateAll).toHaveBeenCalled();
      expect(mocks.asset.updateAllExif).toHaveBeenCalledWith(['asset-1'], {
        dateTimeOriginal,
        latitude: 30,
        longitude: 50,
      });
      expect(mocks.job.queueAll).toHaveBeenCalledWith([{ name: JobName.SidecarWrite, data: { id: 'asset-1' } }]);
    });

    it('should update Assets table if duplicateId is provided as null', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1']));

      await sut.updateAll(authStub.admin, {
        ids: ['asset-1'],
        latitude: 0,
        longitude: 0,
        isFavorite: undefined,
        duplicateId: null,
        rating: undefined,
      });
      expect(mocks.asset.updateAll).toHaveBeenCalled();
    });

    it('should update exif table if dateTimeRelative and timeZone field is provided', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1']));
      const dateTimeRelative = 35;
      const timeZone = 'UTC+2';
      mocks.asset.updateDateTimeOriginal.mockResolvedValue([
        { assetId: 'asset-1', dateTimeOriginal: new Date('2020-02-25T04:41:00'), timeZone },
      ]);
      await sut.updateAll(authStub.admin, {
        ids: ['asset-1'],
        dateTimeRelative,
        timeZone,
      });
      expect(mocks.asset.updateDateTimeOriginal).toHaveBeenCalledWith(['asset-1'], dateTimeRelative, timeZone);
      expect(mocks.job.queueAll).toHaveBeenCalledWith([{ name: JobName.SidecarWrite, data: { id: 'asset-1' } }]);
    });
  });

  describe('deleteAll', () => {
    it('should require asset delete access for all ids', async () => {
      await expect(
        sut.deleteAll(authStub.user1, {
          ids: ['asset-1'],
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.resource.send).not.toHaveBeenCalled();
    });

    it('should tell the owner about the trashed assets', async () => {
      const auth = AuthFactory.create();
      const [asset1, asset2] = [AssetFactory.create(), AssetFactory.create()];
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset1.id, asset2.id]));

      await sut.deleteAll(auth, { ids: [asset1.id, asset2.id] });

      expectResourceEvents(mocks, { userIds: [auth.user.id], changed: [Resource.assets(), ...visibilityPaths] });
    });

    it('should force delete a batch of assets', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset1', 'asset2']));

      await sut.deleteAll(authStub.user1, { ids: ['asset1', 'asset2'], force: true });

      expect(mocks.event.emit).toHaveBeenCalledWith('AssetDeleteAll', {
        assetIds: ['asset1', 'asset2'],
        userId: 'user-id',
      });
    });

    it('should soft delete a batch of assets', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset1', 'asset2']));

      await sut.deleteAll(authStub.user1, { ids: ['asset1', 'asset2'], force: false });

      expect(mocks.asset.updateAll).toHaveBeenCalledWith(['asset1', 'asset2'], {
        deletedAt: expect.any(Date),
        status: AssetStatus.Trashed,
      });
      expect(mocks.job.queue.mock.calls).toEqual([]);
    });
  });

  describe('copy', () => {
    it('should require asset copy access', async () => {
      await expect(sut.copy(AuthFactory.create(), { sourceId: newUuid(), targetId: newUuid() })).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(mocks.resource.send).not.toHaveBeenCalled();
    });

    it('should tell the owner about the copied albums, shared links, stack and favorite', async () => {
      const auth = AuthFactory.create();
      const source = AssetFactory.from({ isFavorite: true }).owner(auth.user).stack().build();
      const target = AssetFactory.from().owner(auth.user).build();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([source.id, target.id]));
      mocks.asset.getForCopy
        .mockResolvedValueOnce({ ...source, files: [] })
        .mockResolvedValueOnce({ ...target, files: [] });
      mocks.sharedLinkAsset.copySharedLinks.mockResolvedValue([]);

      await sut.copy(auth, { sourceId: source.id, targetId: target.id });

      expectResourceEvents(mocks, {
        userIds: [auth.user.id],
        changed: [
          Resource.asset(target),
          Resource.albums(),
          Resource.sharedLinks(),
          Resource.stacks(),
          Resource.assetStatistics(),
        ],
      });
    });
  });

  describe('handleAssetDeletionCheck', () => {
    beforeAll(() => {
      vi.useFakeTimers();
    });

    afterAll(() => {
      vi.useRealTimers();
    });

    it('should immediately queue assets for deletion if trash is disabled', async () => {
      const asset = AssetFactory.create();

      mocks.assetJob.streamForDeletedJob.mockReturnValue(makeStream([asset]));
      mocks.systemMetadata.get.mockResolvedValue({ trash: { enabled: false } });

      await expect(sut.handleAssetDeletionCheck()).resolves.toBe(JobStatus.Success);

      expect(mocks.assetJob.streamForDeletedJob).toHaveBeenCalledWith(new Date());
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.AssetDelete, data: { id: asset.id, deleteOnDisk: true } },
      ]);
    });

    it('should queue assets for deletion after trash duration', async () => {
      const asset = AssetFactory.create();

      mocks.assetJob.streamForDeletedJob.mockReturnValue(makeStream([asset]));
      mocks.systemMetadata.get.mockResolvedValue({ trash: { enabled: true, days: 7 } });

      await expect(sut.handleAssetDeletionCheck()).resolves.toBe(JobStatus.Success);

      expect(mocks.assetJob.streamForDeletedJob).toHaveBeenCalledWith(DateTime.now().minus({ days: 7 }).toJSDate());
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.AssetDelete, data: { id: asset.id, deleteOnDisk: true } },
      ]);
    });
  });

  describe('handleAssetDeletion', () => {
    it('should clean up files', async () => {
      const asset = AssetFactory.from()
        .file({ type: AssetFileType.Thumbnail })
        .file({ type: AssetFileType.Preview })
        .file({ type: AssetFileType.FullSize })
        .file({ type: AssetFileType.Preview, isEdited: true })
        .file({ type: AssetFileType.Thumbnail, isEdited: true })
        .build();
      mocks.assetJob.getForAssetDeletion.mockResolvedValue(getForAssetDeletion(asset));

      await sut.handleAssetDeletion({ id: asset.id, deleteOnDisk: true });

      expect(mocks.job.queue.mock.calls).toEqual([
        [
          {
            name: JobName.FileDelete,
            data: {
              files: [...asset.files.map(({ path }) => path), asset.originalPath],
            },
          },
        ],
      ]);
      expect(mocks.asset.remove).toHaveBeenCalledWith(getForAssetDeletion(asset));
    });

    it('should delete the entire stack if deleted asset was the primary asset and the stack would only contain one asset afterwards', async () => {
      const asset = AssetFactory.from()
        .stack({}, (builder) => builder.asset())
        .build();
      mocks.stack.delete.mockResolvedValue();
      mocks.assetJob.getForAssetDeletion.mockResolvedValue(getForAssetDeletion(asset));

      await sut.handleAssetDeletion({ id: asset.id, deleteOnDisk: true });

      expect(mocks.stack.delete).toHaveBeenCalledWith(asset.stackId);
    });

    it('should delete the stack when a non-primary asset is deleted and only the primary would remain', async () => {
      const asset = AssetFactory.from().build();
      const deletionAsset = {
        ...getForAssetDeletion(asset),
        stack: { id: newUuid(), primaryAssetId: newUuid(), assets: [{ id: asset.id }] },
      };
      mocks.stack.delete.mockResolvedValue();
      mocks.assetJob.getForAssetDeletion.mockResolvedValue(deletionAsset);

      await sut.handleAssetDeletion({ id: asset.id, deleteOnDisk: true });

      expect(mocks.stack.delete).toHaveBeenCalledWith(deletionAsset.stack.id);
    });

    it('should keep the stack when a non-primary asset is deleted and the primary plus another asset remain', async () => {
      const asset = AssetFactory.from().build();
      const deletionAsset = {
        ...getForAssetDeletion(asset),
        stack: { id: newUuid(), primaryAssetId: newUuid(), assets: [{ id: asset.id }, { id: newUuid() }] },
      };
      mocks.assetJob.getForAssetDeletion.mockResolvedValue(deletionAsset);

      await sut.handleAssetDeletion({ id: asset.id, deleteOnDisk: true });

      expect(mocks.stack.delete).not.toHaveBeenCalled();
      expect(mocks.stack.update).not.toHaveBeenCalled();
    });

    it.each([
      { isOffline: false, deleteOnDisk: true },
      { isOffline: true, deleteOnDisk: false },
    ])('should delete a live photo (isOffline: $isOffline)', async ({ isOffline, deleteOnDisk }) => {
      const motionAsset = AssetFactory.from({ type: AssetType.Video, visibility: AssetVisibility.Hidden }).build();
      const asset = AssetFactory.from({ livePhotoVideoId: motionAsset.id, isOffline })
        .file({ type: AssetFileType.Sidecar })
        .build();
      mocks.assetJob.getForAssetDeletion.mockResolvedValue(getForAssetDeletion(asset));
      mocks.asset.getLivePhotoCount.mockResolvedValue(0);

      await sut.handleAssetDeletion({ id: asset.id, deleteOnDisk: true });

      expect(mocks.job.queue.mock.calls).toEqual([
        [{ name: JobName.AssetDelete, data: { id: motionAsset.id, deleteOnDisk } }],
        [{ name: JobName.FileDelete, data: { files: deleteOnDisk ? [asset.files[0].path, asset.originalPath] : [] } }],
      ]);
    });

    it('should not delete a live motion part if it is being used by another asset', async () => {
      const asset = AssetFactory.create({ livePhotoVideoId: newUuid() });
      mocks.asset.getLivePhotoCount.mockResolvedValue(2);
      mocks.assetJob.getForAssetDeletion.mockResolvedValue(getForAssetDeletion(asset));

      await sut.handleAssetDeletion({ id: asset.id, deleteOnDisk: true });

      expect(mocks.job.queue.mock.calls).toEqual([
        [{ name: JobName.FileDelete, data: { files: [`/data/library/IMG_${asset.id}.jpg`] } }],
      ]);
    });

    it('should update usage', async () => {
      const asset = AssetFactory.from().exif({ fileSizeInByte: 5000 }).build();
      mocks.assetJob.getForAssetDeletion.mockResolvedValue(getForAssetDeletion(asset));
      await sut.handleAssetDeletion({ id: asset.id, deleteOnDisk: true });
      expect(mocks.user.updateUsage).toHaveBeenCalledWith(asset.ownerId, -5000);
    });

    it('should fail if asset could not be found', async () => {
      mocks.assetJob.getForAssetDeletion.mockResolvedValue(void 0);
      await expect(sut.handleAssetDeletion({ id: AssetFactory.create().id, deleteOnDisk: true })).resolves.toBe(
        JobStatus.Failed,
      );
    });
  });

  describe('getOcr', () => {
    it('should require asset read permission', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());

      await expect(sut.getOcr(authStub.admin, 'asset-1')).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.ocr.getByAssetId).not.toHaveBeenCalled();
    });

    it('should return OCR data for an asset', async () => {
      const ocr1 = factory.assetOcr({ text: 'Hello World' });
      const ocr2 = factory.assetOcr({ text: 'Test Image' });
      const asset = AssetFactory.from().exif().build();

      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1']));
      mocks.ocr.getByAssetId.mockResolvedValue([ocr1, ocr2]);
      mocks.asset.getForOcr.mockResolvedValue({ edits: [], hasEditedPreview: false, ...asset.exifInfo });

      await expect(sut.getOcr(authStub.admin, 'asset-1')).resolves.toEqual([ocr1, ocr2]);

      expect(mocks.ocr.getByAssetId).toHaveBeenCalledWith('asset-1');
      expect(mocks.asset.getForOcr).toHaveBeenCalledWith('asset-1');
    });

    it('should return empty array when no OCR data exists', async () => {
      const asset = AssetFactory.from().exif().build();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1']));
      mocks.ocr.getByAssetId.mockResolvedValue([]);
      mocks.asset.getForOcr.mockResolvedValue({ edits: [], hasEditedPreview: false, ...asset.exifInfo });

      await expect(sut.getOcr(authStub.admin, 'asset-1')).resolves.toEqual([]);

      expect(mocks.ocr.getByAssetId).toHaveBeenCalledWith('asset-1');
      expect(mocks.asset.getForOcr).toHaveBeenCalledWith('asset-1');
    });

    it('should not transform OCR coordinates when edited preview exists', async () => {
      const ocr = factory.assetOcr({
        x1: 0.8,
        y1: 0.1,
        x2: 0.9,
        y2: 0.1,
        x3: 0.9,
        y3: 0.2,
        x4: 0.8,
        y4: 0.2,
      });
      const asset = AssetFactory.from().exif().build();

      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1']));
      mocks.ocr.getByAssetId.mockResolvedValue([ocr]);
      mocks.asset.getForOcr.mockResolvedValue({
        edits: [{ action: AssetEditAction.Rotate, parameters: { angle: 90 } }],
        hasEditedPreview: true,
        ...asset.exifInfo,
      });

      await expect(sut.getOcr(authStub.admin, 'asset-1')).resolves.toEqual([ocr]);
    });

    it('should transform OCR coordinates when edited preview does not exist', async () => {
      const ocr = factory.assetOcr({
        x1: 0.1,
        y1: 0.1,
        x2: 0.2,
        y2: 0.1,
        x3: 0.2,
        y3: 0.2,
        x4: 0.1,
        y4: 0.2,
      });
      const asset = AssetFactory.from().exif().build();

      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1']));
      mocks.ocr.getByAssetId.mockResolvedValue([ocr]);
      mocks.asset.getForOcr.mockResolvedValue({
        edits: [{ action: AssetEditAction.Rotate, parameters: { angle: 90 } }],
        hasEditedPreview: false,
        ...asset.exifInfo,
      });

      const [result] = await sut.getOcr(authStub.admin, 'asset-1');

      expect(result.x1).toBeCloseTo(0.8, 5);
      expect(result.y1).toBeCloseTo(0.1, 5);
      expect(result.x2).toBeCloseTo(0.9, 5);
      expect(result.y2).toBeCloseTo(0.1, 5);
      expect(result.x3).toBeCloseTo(0.9, 5);
      expect(result.y3).toBeCloseTo(0.2, 5);
      expect(result.x4).toBeCloseTo(0.8, 5);
      expect(result.y4).toBeCloseTo(0.2, 5);
    });
  });

  describe('run', () => {
    it('should run the refresh faces job', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1']));

      await sut.run(authStub.admin, { assetIds: ['asset-1'], name: AssetJobName.REFRESH_FACES });

      expect(mocks.job.queueAll).toHaveBeenCalledWith([{ name: JobName.AssetDetectFaces, data: { id: 'asset-1' } }]);
    });

    it('should run the refresh metadata job', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1']));

      await sut.run(authStub.admin, { assetIds: ['asset-1'], name: AssetJobName.REFRESH_METADATA });

      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.AssetExtractMetadata, data: { id: 'asset-1' } },
      ]);
    });

    it('should run the refresh thumbnails job', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1']));

      await sut.run(authStub.admin, { assetIds: ['asset-1'], name: AssetJobName.REGENERATE_THUMBNAIL });

      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.AssetGenerateThumbnails, data: { id: 'asset-1' } },
      ]);
    });

    it('should queue geo-guess only for owned photos missing coordinates', async () => {
      const auth = authStub.admin;
      const asset = AssetFactory.from({
        ownerId: auth.user.id,
        type: AssetType.Image,
        visibility: AssetVisibility.Timeline,
      }).build();
      const env = mockEnvData({});
      mocks.config.getEnv.mockReturnValue({ ...env, aiGeolocation: { ...env.aiGeolocation, enabled: true } });
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      const dto = { assetIds: [asset.id], name: AssetJobName.GEO_GUESS };
      mocks.asset.getById.mockResolvedValueOnce({ ...getForAsset(asset), exifInfo: null });
      await sut.run(auth, dto);
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.AssetGeoGuess, data: { id: asset.id, ownerId: auth.user.id } },
      ]);
      const located = AssetFactory.from({ id: asset.id, ownerId: auth.user.id, type: AssetType.Image })
        .exif({ latitude: 0, longitude: 0 })
        .build();
      mocks.asset.getById.mockResolvedValueOnce(getForAsset(located));
      await expect(sut.run(auth, dto)).rejects.toThrow(BadRequestException);
      mocks.asset.getById.mockResolvedValueOnce({ ...getForAsset(asset), ownerId: newUuid() });
      await expect(sut.run(auth, dto)).rejects.toThrow(BadRequestException);
      expect(mocks.job.queueAll).toHaveBeenCalledTimes(1);
    });

    it('should run the image interpretation job at the interactive priority tier', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1']));

      await sut.run(authStub.admin, { assetIds: ['asset-1'], name: AssetJobName.INTERPRET_IMAGE });

      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.AssetInterpretImage, data: { id: 'asset-1', priority: 1 } },
      ]);
    });

    it('should run the public image interpretation job with the hosted run key', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1']));
      const { publicModel, promptVersion } = mockEnvData({}).aiImageInterpretation;

      await sut.run(authStub.admin, { assetIds: ['asset-1'], name: AssetJobName.INTERPRET_IMAGE_PUBLIC });

      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        {
          name: JobName.AssetInterpretImagePublic,
          data: {
            id: 'asset-1',
            runKey: createAiInterpretationPublicRunKey(publicModel, promptVersion),
            priority: 1,
          },
        },
      ]);
    });

    it('should reject the public image interpretation job when no public endpoint is configured', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1']));
      const env = mockEnvData({});
      mocks.config.getEnv.mockReturnValue({
        ...env,
        aiImageInterpretation: { ...env.aiImageInterpretation, publicUrl: undefined },
      });

      await expect(
        sut.run(authStub.admin, { assetIds: ['asset-1'], name: AssetJobName.INTERPRET_IMAGE_PUBLIC }),
      ).rejects.toThrowError(BadRequestException);

      expect(mocks.job.queueAll).not.toHaveBeenCalled();
    });

    it('should run the transcode video', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1']));

      await sut.run(authStub.admin, { assetIds: ['asset-1'], name: AssetJobName.TRANSCODE_VIDEO });

      expect(mocks.job.queueAll).toHaveBeenCalledWith([{ name: JobName.AssetEncodeVideo, data: { id: 'asset-1' } }]);
    });
  });

  describe('upsertMetadata', () => {
    it('should reject the server-managed AI interpretation key', async () => {
      const asset = AssetFactory.create();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));

      await expect(
        sut.upsertMetadata(authStub.admin, asset.id, {
          items: [{ key: AssetMetadataKey.AiInterpretationV1, value: { schemaVersion: 1, runs: {} } }],
        }),
      ).rejects.toThrowError('server-managed');

      expect(mocks.asset.upsertMetadata).not.toHaveBeenCalled();
    });

    it('should reject the server-managed video audio-events key', async () => {
      const asset = AssetFactory.create();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));

      await expect(
        sut.upsertMetadata(authStub.admin, asset.id, {
          items: [{ key: AssetMetadataKey.VideoAudioEventsV1, value: { schemaVersion: 1, runs: {} } }],
        }),
      ).rejects.toThrowError('server-managed');

      expect(mocks.asset.upsertMetadata).not.toHaveBeenCalled();
    });

    it('should reject the server-managed rotation-suggestion key', async () => {
      const asset = AssetFactory.create();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));

      await expect(
        sut.upsertMetadata(authStub.admin, asset.id, {
          items: [{ key: AssetMetadataKey.RotationSuggestionV1, value: { schemaVersion: 1, runs: {} } }],
        }),
      ).rejects.toThrowError('server-managed');

      expect(mocks.asset.upsertMetadata).not.toHaveBeenCalled();
    });

    it('should reject the server-managed AI geolocation key', async () => {
      const asset = AssetFactory.create();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));

      await expect(
        sut.upsertMetadata(authStub.admin, asset.id, {
          items: [{ key: AssetMetadataKey.AiGeolocationV1, value: { schemaVersion: 1, runs: {} } }],
        }),
      ).rejects.toThrowError('server-managed');

      expect(mocks.asset.upsertMetadata).not.toHaveBeenCalled();
    });

    it('should throw a bad request exception if duplicate keys are sent', async () => {
      const asset = AssetFactory.create();
      const items = [
        { key: AssetMetadataKey.MobileApp, value: { iCloudId: 'id1' } },
        { key: AssetMetadataKey.MobileApp, value: { iCloudId: 'id1' } },
      ];

      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));

      await expect(sut.upsertMetadata(authStub.admin, asset.id, { items })).rejects.toThrow(
        'Duplicate items are not allowed:',
      );

      expect(mocks.asset.upsertBulkMetadata).not.toHaveBeenCalled();
    });
  });

  describe('upsertBulkMetadata', () => {
    it('should reject the server-managed AI interpretation key', async () => {
      const asset = AssetFactory.create();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));

      await expect(
        sut.upsertBulkMetadata(authStub.admin, {
          items: [
            { assetId: asset.id, key: AssetMetadataKey.AiInterpretationV1, value: { schemaVersion: 1, runs: {} } },
          ],
        }),
      ).rejects.toThrowError('server-managed');

      expect(mocks.asset.upsertBulkMetadata).not.toHaveBeenCalled();
    });

    it('should throw a bad request exception if duplicate keys are sent', async () => {
      const asset = AssetFactory.create();
      const items = [
        { assetId: asset.id, key: AssetMetadataKey.MobileApp, value: { iCloudId: 'id1' } },
        { assetId: asset.id, key: AssetMetadataKey.MobileApp, value: { iCloudId: 'id1' } },
      ];

      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));

      await expect(sut.upsertBulkMetadata(authStub.admin, { items })).rejects.toThrow(
        'Duplicate items are not allowed:',
      );

      expect(mocks.asset.upsertBulkMetadata).not.toHaveBeenCalled();
    });
  });

  describe('getMetadataByKey', () => {
    it('should return the stored metadata item', async () => {
      const asset = AssetFactory.create();
      const item = { key: AssetMetadataKey.AiGeolocationV1, value: { runs: {} }, updatedAt: new Date('2026-01-01') };
      mocks.asset.getMetadataByKey.mockResolvedValue(item);
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));

      await expect(sut.getMetadataByKey(authStub.admin, asset.id, item.key)).resolves.toEqual(item);
    });

    it('should resolve absent metadata as an empty value instead of throwing', async () => {
      const asset = AssetFactory.create();
      mocks.asset.getMetadataByKey.mockResolvedValue(undefined);
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));

      // the web viewer polls optional keys for every asset it renders; a throw
      // here logged a 400 per asset per view
      await expect(sut.getMetadataByKey(authStub.admin, asset.id, 'ai-geolocation-v1')).resolves.toEqual({
        key: 'ai-geolocation-v1',
        value: {},
        updatedAt: new Date(0),
      });
    });
  });

  describe('deleteMetadataByKey', () => {
    it('should reject the server-managed AI interpretation key', async () => {
      const asset = AssetFactory.create();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));

      await expect(
        sut.deleteMetadataByKey(authStub.admin, asset.id, AssetMetadataKey.AiInterpretationV1),
      ).rejects.toThrowError('server-managed');

      expect(mocks.asset.deleteMetadataByKey).not.toHaveBeenCalled();
    });

    it('should reject the server-managed video audio-events key', async () => {
      const asset = AssetFactory.create();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));

      await expect(
        sut.deleteMetadataByKey(authStub.admin, asset.id, AssetMetadataKey.VideoAudioEventsV1),
      ).rejects.toThrowError('server-managed');

      expect(mocks.asset.deleteMetadataByKey).not.toHaveBeenCalled();
    });

    it('should reject the server-managed AI geolocation key', async () => {
      const asset = AssetFactory.create();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));

      await expect(
        sut.deleteMetadataByKey(authStub.admin, asset.id, AssetMetadataKey.AiGeolocationV1),
      ).rejects.toThrowError('server-managed');

      expect(mocks.asset.deleteMetadataByKey).not.toHaveBeenCalled();
    });

    it('should tell the owner about the deleted metadata', async () => {
      const auth = AuthFactory.create();
      const asset = AssetFactory.from().owner(auth.user).build();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));

      await sut.deleteMetadataByKey(auth, asset.id, AssetMetadataKey.MobileApp);

      expectResourceEvents(mocks, { userIds: [auth.user.id], changed: [Resource.asset(asset)] });
    });
  });

  describe('deleteBulkMetadata', () => {
    it('should reject the server-managed AI interpretation key', async () => {
      const asset = AssetFactory.create();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));

      await expect(
        sut.deleteBulkMetadata(authStub.admin, {
          items: [{ assetId: asset.id, key: AssetMetadataKey.AiInterpretationV1 }],
        }),
      ).rejects.toThrowError('server-managed');

      expect(mocks.asset.deleteBulkMetadata).not.toHaveBeenCalled();
    });

    it('should tell the owner about the deleted metadata', async () => {
      const auth = AuthFactory.create();
      const [asset1, asset2] = [AssetFactory.create(), AssetFactory.create()];
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset1.id, asset2.id]));

      await sut.deleteBulkMetadata(auth, {
        items: [
          { assetId: asset1.id, key: AssetMetadataKey.MobileApp },
          { assetId: asset2.id, key: AssetMetadataKey.MobileApp },
        ],
      });

      expectResourceEvents(mocks, { userIds: [auth.user.id], changed: [Resource.assets()] });
    });
  });

  describe('removeAssetEdits', () => {
    it('should tell the owner about the removed edits', async () => {
      const auth = AuthFactory.create();
      const asset = AssetFactory.from().owner(auth.user).build();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getById.mockResolvedValue(getForAsset(asset));
      mocks.assetEdit.replaceAll.mockResolvedValue([]);

      await sut.removeAssetEdits(auth, asset.id);

      expectResourceEvents(mocks, { userIds: [auth.user.id], changed: [Resource.asset(asset)] });
    });
  });

  describe('editAsset', () => {
    it('should enforce crop first', async () => {
      await expect(
        sut.editAsset(authStub.admin, 'asset-1', {
          edits: [
            {
              action: AssetEditAction.Rotate,
              parameters: { angle: 90 },
            },
            {
              action: AssetEditAction.Crop,
              parameters: { x: 0, y: 0, width: 100, height: 100 },
            },
          ],
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.assetEdit.replaceAll).not.toHaveBeenCalled();
      expect(mocks.resource.send).not.toHaveBeenCalled();
    });

    it('should tell the owner about the new edits', async () => {
      const auth = AuthFactory.create();
      const asset = AssetFactory.from({ type: AssetType.Image }).owner(auth.user).build();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getForEdit.mockResolvedValue({
        type: AssetType.Image,
        livePhotoVideoId: null,
        originalPath: '/photos/image.jpg',
        originalFileName: 'image.jpg',
        exifImageWidth: 100,
        exifImageHeight: 100,
        orientation: null,
        projectionType: null,
      });
      mocks.assetEdit.replaceAll.mockResolvedValue([]);

      await sut.editAsset(auth, asset.id, { edits: [{ action: AssetEditAction.Rotate, parameters: { angle: 90 } }] });

      expectResourceEvents(mocks, { userIds: [auth.user.id], changed: [Resource.asset(asset)] });
    });
  });

  describe('getTranscript', () => {
    const rawRunKey = 'a'.repeat(64);
    const isolatedRunKey = 'b'.repeat(64);
    const failedRunKey = 'c'.repeat(64);

    const sampleDocument = {
      schemaVersion: 2,
      runs: {
        [rawRunKey]: {
          model: 'faster-whisper-large-v3',
          promptVersion: 'video-transcription-0.2.0',
          status: 'completed',
          trigger: 'auto-interpret',
          requestedAt: '2026-11-20T00:00:00.000Z',
          finishedAt: '2026-11-20T00:00:10.000Z',
          config: { language: '' },
          language: 'id',
          segments: [{ startMs: 100, endMs: 2500, text: 'Selamat pagi' }],
          metrics: { durationMs: 950 },
        },
        [isolatedRunKey]: {
          model: 'faster-whisper-large-v3',
          promptVersion: 'video-transcription-0.2.0',
          status: 'completed',
          trigger: 'auto-interpret',
          requestedAt: '2026-11-20T00:01:00.000Z',
          finishedAt: '2026-11-20T00:01:10.000Z',
          config: { language: '', voiceIsolation: 'inworld-voice-isolator-v1' },
          producer: {
            service: 'faster-whisper-sidecar',
            model: 'faster-whisper-large-v3',
            producerVersion: 'video-transcription-producer-1.0.0',
            language: '',
            coveragePolicy: 'chunked-full-duration-v1',
            voiceIsolation: 'inworld-voice-isolator-v1',
          },
          voiceIsolation: { accepted: false },
          language: 'en',
          segments: [{ startMs: 100, endMs: 2500, text: 'Rejected hallucination' }],
        },
        [failedRunKey]: {
          model: 'faster-whisper-large-v3',
          promptVersion: 'video-transcription-0.2.0',
          status: 'failed',
          trigger: 'manual',
          requestedAt: '2026-11-20T00:02:00.000Z',
          config: { language: '' },
          segments: [],
          error: { code: 'endpoint_error', message: 'http://127.0.0.1:51908 internal error' },
        },
      },
    };

    it('should return only sanitized segments from the effective completed run for a shared link', async () => {
      const asset = AssetFactory.create();
      mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getMetadataByKey.mockResolvedValue({
        key: AssetMetadataKey.VideoTranscriptsV1,
        value: sampleDocument,
        updatedAt: new Date(),
      });

      const result = await sut.getTranscript(authStub.adminSharedLink, asset.id);

      expect(result).toEqual({
        language: 'id',
        segments: [{ startMs: 100, endMs: 2500, text: 'Selamat pagi' }],
      });
      expect(Object.keys(result).sort()).toEqual(['language', 'segments']);
      expect(mocks.asset.getMetadataByKey).toHaveBeenCalledWith(asset.id, AssetMetadataKey.VideoTranscriptsV1);
    });

    it('should hide transcript for shared link when showExif is false', async () => {
      const asset = AssetFactory.create();
      mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set([asset.id]));

      const result = await sut.getTranscript(
        { ...authStub.adminSharedLink, sharedLink: { ...authStub.adminSharedLink.sharedLink!, showExif: false } },
        asset.id,
      );

      expect(result).toEqual({ language: null, segments: [] });
      expect(mocks.asset.getMetadataByKey).not.toHaveBeenCalled();
    });

    it('should reject a shared link request for an asset outside the shared link', async () => {
      const asset = AssetFactory.create();

      await expect(sut.getTranscript(authStub.adminSharedLink, asset.id)).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.asset.getMetadataByKey).not.toHaveBeenCalled();
    });

    it('should require a valid password cookie on a password-protected shared link', async () => {
      const asset = AssetFactory.create();
      const auth = AuthFactory.from().sharedLink({ password: 'secret-password' }).build();
      mocks.crypto.hashSha256.mockReturnValue(Buffer.from('expected-digest'));

      await expect(sut.getTranscript(auth, asset.id, [])).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(sut.getTranscript(auth, asset.id, ['wrong-token'])).rejects.toBeInstanceOf(UnauthorizedException);
      expect(mocks.access.asset.checkSharedLinkAccess).not.toHaveBeenCalled();
      expect(mocks.asset.getMetadataByKey).not.toHaveBeenCalled();

      const validToken = Buffer.from('expected-digest').toString('base64');
      mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getMetadataByKey.mockResolvedValue({
        key: AssetMetadataKey.VideoTranscriptsV1,
        value: sampleDocument,
        updatedAt: new Date(),
      });

      const result = await sut.getTranscript(auth, asset.id, [validToken]);
      expect(result).toEqual({
        language: 'id',
        segments: [{ startMs: 100, endMs: 2500, text: 'Selamat pagi' }],
      });
    });

    it('should return empty segments when metadata is absent or invalid', async () => {
      const asset = AssetFactory.create();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getMetadataByKey.mockResolvedValue(undefined);

      await expect(sut.getTranscript(authStub.admin, asset.id)).resolves.toEqual({ language: null, segments: [] });

      mocks.asset.getMetadataByKey.mockResolvedValue({
        key: AssetMetadataKey.VideoTranscriptsV1,
        value: { schemaVersion: 99, runs: 'corrupt' },
        updatedAt: new Date(),
      });
      await expect(sut.getTranscript(authStub.admin, asset.id)).resolves.toEqual({ language: null, segments: [] });
    });
  });
});
