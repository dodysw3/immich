import { AssetType, AssetVisibility, JobStatus, SystemMetadataKey } from 'src/enum.js';
import { VideoFaceService } from 'src/services/video-face.service.js';
import { makeStream } from 'test/utils.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const unitVec = (axis: number) => {
  const v = Array.from({ length: 8 }, () => 0);
  v[axis] = 1;
  return v;
};

describe(VideoFaceService.name, () => {
  let sut: VideoFaceService;
  let mocks: {
    access: any;
    config: any;
    logger: any;
    systemMetadata: any;
    crypto: any;
    job: any;
    media: any;
    machineLearning: any;
    person: any;
    search: any;
    videoFace: any;
  };

  beforeEach(() => {
    mocks = {
      access: {},
      config: {
        getEnv: vi.fn().mockReturnValue({
          videoFaceScan: {
            enabled: true,
            onCaption: true,
            framesBudget: 4,
            deadlineMs: 60_000,
            groupThreshold: 0.55,
            exemplarMerge: true,
            minGapMs: 1500,
            saturation: 6,
            identitiesCap: 30,
            concurrency: 1,
          },
        }),
      },
      logger: {
        setContext: vi.fn(),
        log: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
      },
      systemMetadata: {
        get: vi.fn().mockResolvedValue({
          machineLearning: {
            enabled: true,
            facialRecognition: { enabled: true, maxDistance: 0.45, modelName: 'buffalo_l' },
          },
        }),
        set: vi.fn(),
      },
      crypto: {
        randomUUID: vi.fn(),
      },
      job: {
        queue: vi.fn(),
        queueAll: vi.fn(),
      },
      media: {
        probe: vi.fn(),
        grabVideoFrame: vi.fn(),
      },
      machineLearning: {
        setup: vi.fn(),
        detectFaces: vi.fn(),
      },
      person: {
        refreshFaces: vi.fn(),
      },
      search: {
        searchFaces: vi.fn(),
      },
      videoFace: {
        getScanAsset: vi.fn(),
        createRun: vi.fn(),
        finishRun: vi.fn(),
        getPublishedFaceIds: vi.fn(),
        persistIdentities: vi.fn(),
        linkAssetFace: vi.fn(),
        streamUnlinkedFaces: vi.fn(),
        getMatchedPersonGroupsForAsset: vi.fn(),
        getBestSighting: vi.fn(),
      },
    };

    sut = new VideoFaceService(
      mocks.access,
      mocks.config,
      mocks.logger,
      mocks.systemMetadata,
      mocks.crypto,
      mocks.job,
      mocks.media,
      mocks.machineLearning,
      mocks.person,
      mocks.search,
      mocks.videoFace,
    );
  });

  describe('handleAssetVideoFaceScan (Option A2 match-only publishing)', () => {
    it('publishes only matched identities and never queues FacialRecognition for unmatched faces', async () => {
      const assetId = '11111111-1111-4111-8111-111111111111';
      const personGroupId = '22222222-2222-4222-8222-222222222222';
      const fileCreatedAt = new Date('2026-11-01T00:00:00.000Z');

      mocks.videoFace.getScanAsset.mockResolvedValue({
        id: assetId,
        type: AssetType.Video,
        visibility: AssetVisibility.Timeline,
        ownerId: 'owner-1',
        originalPath: '/tmp/test.mp4',
        fileCreatedAt,
        clusterGroupId: 'cluster-1',
      });
      mocks.videoFace.createRun.mockResolvedValue('run-1');
      mocks.videoFace.getPublishedFaceIds.mockResolvedValue(['old-published-face']);
      mocks.videoFace.persistIdentities.mockResolvedValue(
        new Map([
          ['v0', 'vf-matched'],
          ['v1', 'vf-unmatched'],
        ]),
      );
      mocks.media.probe.mockResolvedValue({ format: { duration: 4 } });
      mocks.media.grabVideoFrame.mockImplementation((_p: string, sec: number) => Promise.resolve(sec));
      mocks.machineLearning.detectFaces.mockResolvedValue({
        imageWidth: 1280,
        imageHeight: 720,
        faces: [
          {
            score: 0.95,
            boundingBox: { x1: 10, y1: 10, x2: 110, y2: 110 },
            embedding: unitVec(0),
          },
          {
            score: 0.9,
            boundingBox: { x1: 200, y1: 10, x2: 300, y2: 110 },
            embedding: unitVec(1),
          },
        ],
      });
      mocks.search.searchFaces.mockImplementation(({ embedding }: { embedding: string }) => {
        if (embedding === `[${unitVec(0).join(',')}]`) {
          return Promise.resolve([{ id: 'existing-face', personGroupId, distance: 0.2 }]);
        }
        return Promise.resolve([]);
      });
      mocks.crypto.randomUUID.mockReturnValue('new-face-id');

      const status = await sut.handleAssetVideoFaceScan({ id: assetId });

      expect(status).toBe(JobStatus.Success);
      expect(mocks.search.searchFaces).toHaveBeenCalledWith(
        expect.objectContaining({
          hasPerson: true,
          minBirthDate: fileCreatedAt,
        }),
      );
      expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
        [
          expect.objectContaining({
            id: 'new-face-id',
            assetId,
            personGroupId,
          }),
        ],
        ['old-published-face'],
        [{ faceId: 'new-face-id', embedding: `[${unitVec(0).join(',')}]` }],
      );
      expect(mocks.videoFace.linkAssetFace).toHaveBeenCalledTimes(1);
      expect(mocks.videoFace.linkAssetFace).toHaveBeenCalledWith('vf-matched', 'new-face-id');
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
    });
  });

  describe('handleVideoFaceRematch', () => {
    it('promotes unlinked faces matching an existing person, deduplicates per (asset, person), and links after refreshFaces', async () => {
      const personA = 'aaaa1111-1111-4111-8111-111111111111';
      const personAlreadyOnAsset = 'bbbb2222-2222-4222-8222-222222222222';
      const assetId = 'cccc3333-3333-4333-8333-333333333333';

      mocks.systemMetadata.get.mockImplementation((key: SystemMetadataKey) => {
        if (key === SystemMetadataKey.VideoFaceRematchState) {
          return Promise.resolve();
        }
        return Promise.resolve({
          machineLearning: {
            enabled: true,
            facialRecognition: { enabled: true, maxDistance: 0.45, modelName: 'buffalo_l' },
          },
        });
      });

      mocks.videoFace.streamUnlinkedFaces.mockReturnValue(
        makeStream([
          {
            id: 'vf-1',
            assetId,
            bestFrameMs: 1000,
            bestScore: 0.95,
            bestSizePx: 120,
            embedding: unitVec(0),
            fileCreatedAt: new Date('2026-11-01T00:00:00.000Z'),
            clusterGroupId: 'cluster-1',
          },
          {
            id: 'vf-2',
            assetId,
            bestFrameMs: 2000,
            bestScore: 0.8,
            bestSizePx: 60,
            embedding: unitVec(0),
            fileCreatedAt: new Date('2026-11-01T00:00:00.000Z'),
            clusterGroupId: 'cluster-1',
          },
          {
            id: 'vf-3',
            assetId,
            bestFrameMs: 3000,
            bestScore: 0.9,
            bestSizePx: 100,
            embedding: unitVec(1),
            fileCreatedAt: new Date('2026-11-01T00:00:00.000Z'),
            clusterGroupId: 'cluster-1',
          },
          {
            id: 'vf-4',
            assetId,
            bestFrameMs: 4000,
            bestScore: 0.9,
            bestSizePx: 100,
            embedding: unitVec(2),
            fileCreatedAt: new Date('2026-11-01T00:00:00.000Z'),
            clusterGroupId: 'cluster-1',
          },
        ]),
      );
      mocks.videoFace.getMatchedPersonGroupsForAsset.mockResolvedValue(new Set([personAlreadyOnAsset]));
      mocks.videoFace.getBestSighting.mockResolvedValue({
        timeMs: 1000,
        x1: 10,
        y1: 20,
        x2: 130,
        y2: 140,
        imageWidth: 1920,
        imageHeight: 1080,
      });
      mocks.search.searchFaces.mockImplementation(({ embedding }: { embedding: string }) => {
        if (embedding === `[${unitVec(0).join(',')}]`) {
          return Promise.resolve([{ id: 'f-a', personGroupId: personA, distance: 0.25 }]);
        }
        if (embedding === `[${unitVec(1).join(',')}]`) {
          return Promise.resolve([{ id: 'f-b', personGroupId: personAlreadyOnAsset, distance: 0.25 }]);
        }
        return Promise.resolve([]);
      });
      mocks.crypto.randomUUID.mockReturnValue('promoted-face-id');

      const callOrder: string[] = [];
      mocks.person.refreshFaces.mockImplementation(() => {
        callOrder.push('refreshFaces');
        return Promise.resolve();
      });
      mocks.videoFace.linkAssetFace.mockImplementation(() => {
        callOrder.push('linkAssetFace');
        return Promise.resolve();
      });

      const status = await sut.handleVideoFaceRematch({ nightly: true });

      expect(status).toBe(JobStatus.Success);
      expect(mocks.videoFace.streamUnlinkedFaces).toHaveBeenCalledWith(undefined);
      expect(callOrder).toEqual(['refreshFaces', 'linkAssetFace']);
      expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
        [
          {
            id: 'promoted-face-id',
            assetId,
            imageWidth: 1920,
            imageHeight: 1080,
            boundingBoxX1: 10,
            boundingBoxY1: 20,
            boundingBoxX2: 130,
            boundingBoxY2: 140,
            frameTimeMs: 1000,
            personGroupId: personA,
          },
        ],
        [],
        [{ faceId: 'promoted-face-id', embedding: `[${unitVec(0).join(',')}]` }],
      );
      expect(mocks.videoFace.linkAssetFace).toHaveBeenCalledWith('vf-1', 'promoted-face-id');
      expect(mocks.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.VideoFaceRematchState, {
        lastRun: expect.any(String),
        lastWeeklyRun: expect.any(String),
        lastFullRun: expect.any(String),
      });
    });

    it('passes the 7-day updatedAfter cutoff on daily nightly runs', async () => {
      vi.useFakeTimers();
      try {
        const now = new Date(2026, 11, 8, 0, 0, 0); // Tuesday
        vi.setSystemTime(now);
        const state = {
          lastRun: new Date(2026, 11, 7, 0, 0, 0).toISOString(),
          lastWeeklyRun: new Date(2026, 11, 5, 0, 0, 0).toISOString(),
          lastFullRun: new Date(2026, 11, 1, 0, 0, 0).toISOString(),
        };
        mocks.systemMetadata.get.mockImplementation((key: SystemMetadataKey) => {
          if (key === SystemMetadataKey.VideoFaceRematchState) {
            return Promise.resolve(state);
          }
          return Promise.resolve({
            machineLearning: {
              enabled: true,
              facialRecognition: { enabled: true, maxDistance: 0.45, modelName: 'buffalo_l' },
            },
          });
        });
        mocks.videoFace.streamUnlinkedFaces.mockReturnValue(makeStream([]));

        await sut.handleVideoFaceRematch({ nightly: true });

        expect(mocks.videoFace.streamUnlinkedFaces).toHaveBeenCalledWith(
          new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000),
        );
        expect(mocks.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.VideoFaceRematchState, {
          lastRun: now.toISOString(),
          lastWeeklyRun: state.lastWeeklyRun,
          lastFullRun: state.lastFullRun,
        });
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
