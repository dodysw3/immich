import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AiInterpretationDocument } from 'src/dtos/ai-image-interpretation.dto.js';
import { AssetFileType, AssetType, AssetVisibility, JobName, JobStatus, QueueName } from 'src/enum.js';
import { AiImageInterpretationRepository } from 'src/repositories/ai-image-interpretation.repository.js';
import { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import {
  AiImageInterpretationClient,
  AiImageInterpretationClientError,
} from 'src/services/ai-image-interpretation.client.js';
import { AiImageInterpretationService } from 'src/services/ai-image-interpretation.service.js';
import { AI_GEOLOCATION_PRIORITY } from 'src/utils/ai-geolocation.js';
import {
  AI_IMAGE_INTERPRETATION_VIDEO_PROMPT_VERSION,
  createAiInterpretationPublicRunKey,
} from 'src/utils/ai-image-interpretation.js';
import { clearConfigCache } from 'src/utils/config.js';
import { AssetFactory } from 'test/factories/asset.factory.js';

const runKey = 'a'.repeat(64);
const config = {
  enabled: true,

  url: 'http://host.docker.internal:8888/v1',

  publicUrl: 'http://host.docker.internal:51900/public/v1',
  publicModel: 'mai/muse-spark-1.3-contributor',
  model: 'model-a',
  quant: 'quant-a',
  promptVersion: 'prompt-a',
  timeoutMs: 900_000,
  maxEdge: 1600,
  maxPixels: 16_000_000,
  concurrency: 1,
  reconcileStaggerMs: 5000,
  skipIfInterpreted: true,
  videoContext: false,
  discord: { webhookUrl: 'https://discord.com/api/webhooks/123/token', includeThumbnail: true },
};

const publicRunKey = createAiInterpretationPublicRunKey(config.publicModel, config.promptVersion);
const videoPromptVersion = AI_IMAGE_INTERPRETATION_VIDEO_PROMPT_VERSION;
const videoPublicRunKey = createAiInterpretationPublicRunKey(config.publicModel, videoPromptVersion);

const makeService = () => {
  const dependencies = {
    logger: { setContext: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(), log: vi.fn() },
    configRepository: {
      getEnv: vi.fn().mockReturnValue({
        aiImageInterpretation: config,
        aiInterpretSearch: { enabled: false },
        aiGeolocation: { enabled: false },
      }),
      getWorker: vi.fn(),
    },
    assetJobRepository: { getForGenerateThumbnailJob: vi.fn() },
    assetRepository: {
      // Not pending by default: a detected marker lets deliveries proceed.
      getDuplicateAnalysisState: vi.fn().mockResolvedValue({
        stackId: null,
        visibility: AssetVisibility.Timeline,
        duplicatesDetectedAt: new Date(),
      }),
      // Deliveries fetch the asset once to branch image vs video gating;
      // image is the historical default, video tests override this.
      getByIds: vi.fn().mockResolvedValue([{ type: AssetType.Image }]),
    },
    systemMetadataRepository: { get: vi.fn().mockResolvedValue({}) },
    jobRepository: {
      queue: vi.fn(),
      jobExists: vi.fn(),
      recordAiInterpretationCompletion: vi.fn().mockResolvedValue(undefined),
    },
    interpretationRepository: {
      claim: vi.fn(),
      get: vi.fn(),
      transitionToRunning: vi.fn(),
      complete: vi.fn(),
      completeCopy: vi.fn(),
      findCopySource: vi.fn().mockResolvedValue(null),
      fail: vi.fn(),
      failStale: vi.fn(),
      findDueRetries: vi.fn(),
      requeue: vi.fn(),
    },
    client: { interpret: vi.fn() },
    captioningService: { captionIfMissing: vi.fn().mockResolvedValue(undefined) },
    transcriptionService: { transcribeIfMissing: vi.fn().mockResolvedValue(undefined) },
    audioEventsService: { tagIfMissing: vi.fn().mockResolvedValue(undefined) },
  };
  const service = new AiImageInterpretationService(
    dependencies.logger as never as LoggingRepository,
    dependencies.configRepository as never as ConfigRepository,
    dependencies.assetJobRepository as never as AssetJobRepository,
    dependencies.assetRepository as never as AssetRepository,
    dependencies.systemMetadataRepository as never as SystemMetadataRepository,
    dependencies.jobRepository as never as JobRepository,
    dependencies.interpretationRepository as never as AiImageInterpretationRepository,
    dependencies.client as never as AiImageInterpretationClient,
    dependencies.captioningService as never as never,
    dependencies.transcriptionService as never as never,
    dependencies.audioEventsService as never as never,
  );
  return { service, dependencies };
};

const makeRunningAsset = (
  service: AiImageInterpretationService,
  dependencies: ReturnType<typeof makeService>['dependencies'],
) => {
  dependencies.interpretationRepository.transitionToRunning.mockResolvedValue(true);
  dependencies.interpretationRepository.get.mockResolvedValue({
    schemaVersion: 1,
    runs: { [runKey]: { model: config.model, quant: config.quant, promptVersion: config.promptVersion } },
  } as AiInterpretationDocument);
  const asset = AssetFactory.from({ type: AssetType.Image, visibility: AssetVisibility.Timeline })
    .files([AssetFileType.Preview])
    .build();
  dependencies.assetJobRepository.getForGenerateThumbnailJob.mockResolvedValue(asset);
  service_preparePreview(service);
  return { asset };
};

const service_preparePreview = (service: AiImageInterpretationService) => {
  const internals = service as never as { preparePreview: ReturnType<typeof vi.fn> };
  internals.preparePreview = vi.fn().mockResolvedValue({
    buffer: Buffer.from('preview'),
    input: { source: 'preview', width: 100, height: 80, mimeType: 'image/jpeg' },
  });
  return internals;
};

const makePublicRun = (
  service: AiImageInterpretationService,
  dependencies: ReturnType<typeof makeService>['dependencies'],
) => {
  dependencies.interpretationRepository.transitionToRunning.mockResolvedValue(true);
  dependencies.interpretationRepository.get.mockResolvedValue({
    schemaVersion: 1,
    runs: {
      [publicRunKey]: { model: config.publicModel, quant: 'hosted', promptVersion: config.promptVersion },
    },
  } as AiInterpretationDocument);
  const asset = AssetFactory.from({ type: AssetType.Image, visibility: AssetVisibility.Timeline })
    .files([AssetFileType.Preview])
    .build();
  dependencies.assetJobRepository.getForGenerateThumbnailJob.mockResolvedValue(asset);
  service_preparePreview(service);
  return { asset };
};

const enableSkipFlag = (dependencies: ReturnType<typeof makeService>['dependencies']) => {
  dependencies.configRepository.getEnv.mockReturnValue({
    aiImageInterpretation: { ...config, skipIfInterpreted: true },
    aiInterpretSearch: { enabled: false },
    aiGeolocation: { enabled: false },
  });
};

const enableVideoContext = (
  dependencies: ReturnType<typeof makeService>['dependencies'],
  options: { audioEventsInPrompt?: boolean } = {},
) => {
  dependencies.configRepository.getEnv.mockReturnValue({
    aiImageInterpretation: { ...config, skipIfInterpreted: true, videoContext: true },
    aiInterpretSearch: { enabled: false },
    aiGeolocation: { enabled: false },
    aiAudioEvents: { context: options.audioEventsInPrompt ?? false },
  });
};

// A running video delivery with the context feature on and a captioned
// LFM lane; the transcript and audio-events lanes default to "no run".
const makeVideoDelivery = (options: { audioEventsInPrompt?: boolean } = {}) => {
  const { service, dependencies } = makeService();
  enableVideoContext(dependencies, options);
  makeRunningAsset(service, dependencies);
  dependencies.assetRepository.getByIds.mockResolvedValue([{ type: AssetType.Video }]);
  dependencies.assetJobRepository.getForGenerateThumbnailJob.mockResolvedValue(
    AssetFactory.from({ type: AssetType.Video, visibility: AssetVisibility.Timeline })
      .files([AssetFileType.Preview])
      .build(),
  );
  dependencies.client.interpret.mockResolvedValue({ result: {} as never, model: config.model });
  dependencies.interpretationRepository.complete.mockResolvedValue(true);
  dependencies.captioningService.captionIfMissing.mockResolvedValue({
    durationMs: 14_900,
    config: { segmentSeconds: 5 },
    segments: [{ startMs: 0, endMs: 5000, caption: 'A man smiles inside a car.' }],
  });
  return { service, dependencies };
};

describe(AiImageInterpretationService.name, () => {
  beforeEach(() => {
    clearConfigCache();
  });

  it('claims and queues enabled image uploads with an unedited preview after duplicate analysis', async () => {
    const { service, dependencies } = makeService();
    const asset = AssetFactory.from({ type: AssetType.Image, visibility: AssetVisibility.Timeline })
      .files([AssetFileType.Preview])
      .build();
    dependencies.assetJobRepository.getForGenerateThumbnailJob.mockResolvedValue(asset);
    dependencies.interpretationRepository.claim.mockResolvedValue({ alreadyExists: false, runKey, run: {} });

    await service.onDuplicateDetectionCompleted({ assetId: asset.id });

    expect(dependencies.interpretationRepository.claim).toHaveBeenCalledWith(
      asset.id,
      {
        model: config.model,
        quant: config.quant,
        promptVersion: config.promptVersion,
      },
      expect.any(Date),
      undefined,
    );
    expect(dependencies.jobRepository.queue).toHaveBeenCalledWith({
      name: JobName.AssetInterpretImage,
      data: { id: asset.id, runKey, source: 'upload', priority: 2 },
    });
  });

  it('claims and queues video uploads through their generated preview', async () => {
    const { service, dependencies } = makeService();
    const asset = AssetFactory.from({ type: AssetType.Video, visibility: AssetVisibility.Timeline })
      .files([AssetFileType.Preview])
      .build();
    dependencies.assetJobRepository.getForGenerateThumbnailJob.mockResolvedValue(asset);
    dependencies.interpretationRepository.claim.mockResolvedValue({ alreadyExists: false, runKey, run: {} });

    await service.onDuplicateDetectionCompleted({ assetId: asset.id });

    expect(dependencies.interpretationRepository.claim).toHaveBeenCalledWith(
      asset.id,
      {
        model: config.model,
        quant: config.quant,
        promptVersion: config.promptVersion,
      },
      expect.any(Date),
      undefined,
    );
    expect(dependencies.jobRepository.queue).toHaveBeenCalledWith({
      name: JobName.AssetInterpretImage,
      data: { id: asset.id, runKey, source: 'upload', priority: 2 },
    });
  });

  it('delivers a video interpretation from its preview thumbnail', async () => {
    const { service, dependencies } = makeService();
    makeRunningAsset(service, dependencies);
    const video = AssetFactory.from({ type: AssetType.Video, visibility: AssetVisibility.Timeline })
      .files([AssetFileType.Preview])
      .build();
    dependencies.assetJobRepository.getForGenerateThumbnailJob.mockResolvedValue(video);
    dependencies.client.interpret.mockResolvedValue({ result: {} as never, model: config.model });
    dependencies.interpretationRepository.complete.mockResolvedValue(true);

    await expect(service.handleInterpretation({ id: video.id, runKey } as never)).resolves.toBe(JobStatus.Success);

    expect(dependencies.client.interpret).toHaveBeenCalledWith(Buffer.from('preview'), { model: config.model });
    expect(dependencies.interpretationRepository.complete).toHaveBeenCalled();
    expect(dependencies.interpretationRepository.fail).not.toHaveBeenCalled();
  });

  describe('video context lanes', () => {
    const beepRun = {
      durationMs: 14_900,
      events: [{ mid: '/m/02fs_r', label: 'Beep, bleep', score: 0.243, startMs: 4320, endMs: 5280 }],
    };

    it('composes tagged sounds into the video context and records the interpretation trigger', async () => {
      const { service, dependencies } = makeVideoDelivery({ audioEventsInPrompt: true });
      dependencies.audioEventsService.tagIfMissing.mockResolvedValue(beepRun);

      await expect(service.handleInterpretation({ id: 'asset-1', runKey } as never)).resolves.toBe(JobStatus.Success);

      expect(dependencies.audioEventsService.tagIfMissing).toHaveBeenCalledWith('asset-1', 'auto-interpret');
      const [, options] = dependencies.client.interpret.mock.calls[0];
      expect(options.videoContext).toContain(
        'Other sounds detected in the audio:\n[4.3-5.3s] An electronic beep is heard.',
      );
    });

    it('tags and stores events but keeps them out of the prompt while the context switch is off', async () => {
      const { service, dependencies } = makeVideoDelivery();
      dependencies.audioEventsService.tagIfMissing.mockResolvedValue(beepRun);

      await expect(service.handleInterpretation({ id: 'asset-1', runKey } as never)).resolves.toBe(JobStatus.Success);

      expect(dependencies.audioEventsService.tagIfMissing).toHaveBeenCalledWith('asset-1', 'auto-interpret');
      const [, options] = dependencies.client.interpret.mock.calls[0];
      expect(options.videoContext).toContain('[0.0-5.0s] A man smiles inside a car.');
      expect(options.videoContext).not.toContain('Other sounds');
      expect(dependencies.logger.log).toHaveBeenCalledWith(expect.stringContaining('1 audio events not in prompt'));
    });

    it('does not compose an events-only context while the context switch is off', async () => {
      const { service, dependencies } = makeVideoDelivery();
      dependencies.captioningService.captionIfMissing.mockResolvedValue(undefined);
      dependencies.audioEventsService.tagIfMissing.mockResolvedValue(beepRun);

      await expect(service.handleInterpretation({ id: 'asset-1', runKey } as never)).resolves.toBe(JobStatus.Success);

      const [, options] = dependencies.client.interpret.mock.calls[0];
      expect(options.videoContext).toBeUndefined();
    });

    it('tags only after the transcript lane settles, so speech suppression sees the transcript', async () => {
      const { service, dependencies } = makeVideoDelivery({ audioEventsInPrompt: true });
      let finishTranscript!: (run: undefined) => void;
      dependencies.transcriptionService.transcribeIfMissing.mockReturnValue(
        new Promise((resolve) => (finishTranscript = resolve)),
      );
      dependencies.audioEventsService.tagIfMissing.mockResolvedValue(beepRun);

      const delivery = service.handleInterpretation({ id: 'asset-1', runKey } as never);
      await vi.waitFor(() => expect(dependencies.transcriptionService.transcribeIfMissing).toHaveBeenCalled());
      expect(dependencies.audioEventsService.tagIfMissing).not.toHaveBeenCalled();

      finishTranscript(undefined);
      await expect(delivery).resolves.toBe(JobStatus.Success);
      expect(dependencies.audioEventsService.tagIfMissing).toHaveBeenCalledTimes(1);
    });

    it('still tags when the transcript lane rejects', async () => {
      const { service, dependencies } = makeVideoDelivery({ audioEventsInPrompt: true });
      dependencies.transcriptionService.transcribeIfMissing.mockRejectedValue(new Error('whisper down'));
      dependencies.audioEventsService.tagIfMissing.mockResolvedValue(beepRun);

      await expect(service.handleInterpretation({ id: 'asset-1', runKey } as never)).resolves.toBe(JobStatus.Success);

      const [, options] = dependencies.client.interpret.mock.calls[0];
      expect(options.videoContext).toContain('An electronic beep is heard.');
    });

    it('delivers with captions only when the audio-events lane fails', async () => {
      const { service, dependencies } = makeVideoDelivery({ audioEventsInPrompt: true });
      dependencies.audioEventsService.tagIfMissing.mockRejectedValue(new Error('yamnet down'));

      await expect(service.handleInterpretation({ id: 'asset-1', runKey } as never)).resolves.toBe(JobStatus.Success);

      const [, options] = dependencies.client.interpret.mock.calls[0];
      expect(options.videoContext).toContain('[0.0-5.0s] A man smiles inside a car.');
      expect(options.videoContext).not.toContain('Other sounds');
      expect(dependencies.interpretationRepository.fail).not.toHaveBeenCalled();
    });
  });

  it('ignores disabled mode, hidden assets, and duplicate claims', async () => {
    const { service, dependencies } = makeService();
    const asset = AssetFactory.from({ visibility: AssetVisibility.Hidden }).files([AssetFileType.Preview]).build();
    dependencies.assetJobRepository.getForGenerateThumbnailJob.mockResolvedValue(asset);

    dependencies.configRepository.getEnv.mockReturnValue({
      aiImageInterpretation: { ...config, enabled: false },
      aiInterpretSearch: { enabled: false },
      aiGeolocation: { enabled: false },
    });
    await service.onDuplicateDetectionCompleted({ assetId: asset.id });
    expect(dependencies.assetJobRepository.getForGenerateThumbnailJob).not.toHaveBeenCalled();

    dependencies.configRepository.getEnv.mockReturnValue({
      aiImageInterpretation: config,
      aiInterpretSearch: { enabled: false },
      aiGeolocation: { enabled: false },
    });
    dependencies.assetJobRepository.getForGenerateThumbnailJob.mockResolvedValue({
      ...asset,
      visibility: AssetVisibility.Timeline,
      type: AssetType.Audio,
    });
    await service.onDuplicateDetectionCompleted({ assetId: asset.id });
    expect(dependencies.interpretationRepository.claim).not.toHaveBeenCalled();

    dependencies.assetJobRepository.getForGenerateThumbnailJob.mockResolvedValue({
      ...asset,
      visibility: AssetVisibility.Timeline,
      type: AssetType.Image,
    });
    dependencies.interpretationRepository.claim.mockResolvedValue({ alreadyExists: true, runKey, run: {} });
    await service.onDuplicateDetectionCompleted({ assetId: asset.id });

    expect(dependencies.jobRepository.queue).not.toHaveBeenCalled();
  });

  it('skips duplicate deliveries, records client failures, and schedules a retry', async () => {
    const { service, dependencies } = makeService();
    dependencies.interpretationRepository.transitionToRunning.mockResolvedValue(false);

    await expect(service.handleInterpretation({ id: 'asset-1', runKey } as never)).resolves.toBe(JobStatus.Skipped);
    expect(dependencies.client.interpret).not.toHaveBeenCalled();

    dependencies.interpretationRepository.transitionToRunning.mockResolvedValue(true);
    dependencies.interpretationRepository.get.mockResolvedValue({
      schemaVersion: 1,
      runs: { [runKey]: { model: config.model, quant: config.quant, promptVersion: config.promptVersion } },
    } as AiInterpretationDocument);
    dependencies.assetJobRepository.getForGenerateThumbnailJob.mockResolvedValue(
      AssetFactory.create({ type: AssetType.Image, visibility: AssetVisibility.Timeline }),
    );
    service_preparePreview(service);
    dependencies.client.interpret.mockRejectedValue(new AiImageInterpretationClientError('timeout', 'secret details'));

    await expect(service.handleInterpretation({ id: 'asset-1', runKey } as never)).resolves.toBe(JobStatus.Success);
    expect(dependencies.interpretationRepository.fail).toHaveBeenCalledWith(
      'asset-1',
      runKey,
      { code: 'timeout', message: 'secret details' },
      expect.objectContaining({ durationMs: expect.any(Number) }),
      expect.objectContaining({ source: 'preview' }),
      expect.any(Date),
    );

    dependencies.client.interpret.mockRejectedValue(
      new AiImageInterpretationClientError('feature_disabled', 'AI interpretation is disabled'),
    );
    dependencies.interpretationRepository.fail.mockClear();
    await expect(service.handleInterpretation({ id: 'asset-1', runKey } as never)).resolves.toBe(JobStatus.Success);
    expect(dependencies.interpretationRepository.fail).toHaveBeenCalledWith(
      'asset-1',
      runKey,
      { code: 'feature_disabled', message: 'AI interpretation is disabled' },
      expect.objectContaining({ durationMs: expect.any(Number) }),
      expect.objectContaining({ source: 'preview' }),
      expect.any(Date),
    );
  });

  it('defers manual deliveries until duplicate detection has completed for the asset', async () => {
    const { service, dependencies } = makeService();
    makeRunningAsset(service, dependencies);
    dependencies.assetRepository.getDuplicateAnalysisState.mockResolvedValue({
      stackId: null,
      visibility: AssetVisibility.Timeline,
      duplicatesDetectedAt: null,
    });

    await expect(service.handleInterpretation({ id: 'asset-1', runKey } as never)).resolves.toBe(JobStatus.Success);

    expect(dependencies.interpretationRepository.fail).toHaveBeenCalledWith(
      'asset-1',
      runKey,
      { code: 'duplicates_pending', message: 'Duplicate detection has not completed yet' },
      expect.objectContaining({ durationMs: expect.any(Number) }),
    );
    expect(dependencies.client.interpret).not.toHaveBeenCalled();
    expect(dependencies.interpretationRepository.complete).not.toHaveBeenCalled();
    expect(dependencies.jobRepository.recordAiInterpretationCompletion).not.toHaveBeenCalled();
  });

  it('does not defer upload-sourced deliveries that the duplicate completion event queued', async () => {
    const { service, dependencies } = makeService();
    makeRunningAsset(service, dependencies);
    dependencies.assetRepository.getDuplicateAnalysisState.mockResolvedValue({
      stackId: null,
      visibility: AssetVisibility.Timeline,
      duplicatesDetectedAt: null,
    });
    dependencies.client.interpret.mockResolvedValue({ result: {} as never });
    dependencies.interpretationRepository.complete.mockResolvedValue(true);

    await expect(service.handleInterpretation({ id: 'asset-1', runKey, source: 'upload' } as never)).resolves.toBe(
      JobStatus.Success,
    );

    expect(dependencies.client.interpret).toHaveBeenCalled();
    expect(dependencies.interpretationRepository.fail).not.toHaveBeenCalled();
  });

  it('interprets immediately when duplicate analysis will never run for the asset', async () => {
    const { service, dependencies } = makeService();
    makeRunningAsset(service, dependencies);
    dependencies.client.interpret.mockResolvedValue({ result: {} as never });
    dependencies.interpretationRepository.complete.mockResolvedValue(true);

    // no job-status row: the non-force duplicate scan will never stream it
    dependencies.assetRepository.getDuplicateAnalysisState.mockResolvedValue(undefined);
    await expect(service.handleInterpretation({ id: 'asset-1', runKey } as never)).resolves.toBe(JobStatus.Success);

    // stacked assets are excluded from duplicate detection
    dependencies.assetRepository.getDuplicateAnalysisState.mockResolvedValue({
      stackId: 'stack-1',
      visibility: AssetVisibility.Timeline,
      duplicatesDetectedAt: null,
    });
    await expect(service.handleInterpretation({ id: 'asset-1', runKey } as never)).resolves.toBe(JobStatus.Success);

    expect(dependencies.client.interpret).toHaveBeenCalledTimes(2);
    expect(dependencies.interpretationRepository.fail).not.toHaveBeenCalled();
  });

  it('interprets immediately when duplicate detection is disabled', async () => {
    const { service, dependencies } = makeService();
    makeRunningAsset(service, dependencies);
    dependencies.client.interpret.mockResolvedValue({ result: {} as never });
    dependencies.interpretationRepository.complete.mockResolvedValue(true);
    dependencies.systemMetadataRepository.get.mockResolvedValue({
      machineLearning: { duplicateDetection: { enabled: false } },
    });

    await expect(service.handleInterpretation({ id: 'asset-1', runKey } as never)).resolves.toBe(JobStatus.Success);

    expect(dependencies.client.interpret).toHaveBeenCalled();
    expect(dependencies.assetRepository.getDuplicateAnalysisState).not.toHaveBeenCalled();
  });

  it('copies the result from an interpreted duplicate without calling the model', async () => {
    const { service, dependencies } = makeService();
    makeRunningAsset(service, dependencies);
    const copySource = {
      assetId: 'asset-2',
      runKey,
      result: { title: 'Copied result' } as never,
      input: { source: 'preview', width: 100, height: 80, mimeType: 'image/jpeg' },
      model: config.model,
      quant: config.quant,
      promptVersion: config.promptVersion,
    };
    dependencies.interpretationRepository.findCopySource.mockResolvedValue(copySource);
    dependencies.interpretationRepository.completeCopy.mockResolvedValue(true);
    dependencies.configRepository.getEnv.mockReturnValue({
      aiImageInterpretation: config,
      aiInterpretSearch: { enabled: true },
      aiGeolocation: { enabled: false },
    });

    await expect(service.handleInterpretation({ id: 'asset-1', runKey } as never)).resolves.toBe(JobStatus.Success);

    expect(dependencies.interpretationRepository.findCopySource).toHaveBeenCalledWith('asset-1', runKey);
    expect(dependencies.client.interpret).not.toHaveBeenCalled();
    expect(dependencies.interpretationRepository.complete).not.toHaveBeenCalled();
    expect(dependencies.interpretationRepository.completeCopy).toHaveBeenCalledWith(
      'asset-1',
      runKey,
      copySource,
      expect.objectContaining({ durationMs: expect.any(Number) }),
    );
    expect(dependencies.jobRepository.recordAiInterpretationCompletion).toHaveBeenCalledWith(
      'asset-1',
      runKey,
      'local',
    );
    expect(dependencies.jobRepository.queue).toHaveBeenCalledWith({
      name: JobName.AiInterpretSearchSync,
      data: { id: 'asset-1' },
    });
    expect(dependencies.jobRepository.queue).not.toHaveBeenCalledWith({
      name: JobName.SendAiInterpretationDiscordAlert,
      data: { assetId: 'asset-1', runKey },
    });
  });

  it('falls back to the model path when no duplicate sibling has a completed result', async () => {
    const { service, dependencies } = makeService();
    makeRunningAsset(service, dependencies);
    dependencies.client.interpret.mockResolvedValue({ result: {} as never });
    dependencies.interpretationRepository.complete.mockResolvedValue(true);

    await expect(service.handleInterpretation({ id: 'asset-1', runKey } as never)).resolves.toBe(JobStatus.Success);

    expect(dependencies.client.interpret).toHaveBeenCalledWith(Buffer.from('preview'), { model: config.model });
    expect(dependencies.interpretationRepository.completeCopy).not.toHaveBeenCalled();
    expect(dependencies.jobRepository.queue).toHaveBeenCalledWith({
      name: JobName.SendAiInterpretationDiscordAlert,
      data: { assetId: 'asset-1', runKey },
    });
  });

  it('re-attributes the completed run to the model the endpoint served', async () => {
    const { service, dependencies } = makeService();
    makeRunningAsset(service, dependencies);
    // The lane swapped models behind the same URL: the response names what
    // actually generated the result, and a local GGUF alias carries its own
    // quant.
    dependencies.client.interpret.mockResolvedValue({ result: {} as never, model: 'qwen4-unbound-iq4_xs' });
    dependencies.interpretationRepository.complete.mockResolvedValue(true);

    await expect(service.handleInterpretation({ id: 'asset-1', runKey } as never)).resolves.toBe(JobStatus.Success);

    expect(dependencies.interpretationRepository.complete).toHaveBeenCalledWith(
      'asset-1',
      runKey,
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ durationMs: expect.any(Number) }),
      { model: 'qwen4-unbound-iq4_xs', quant: 'IQ4_XS' },
    );
  });

  it('labels a served-name mismatch without a quant token as hosted', async () => {
    const { service, dependencies } = makeService();
    makeRunningAsset(service, dependencies);
    dependencies.client.interpret.mockResolvedValue({
      result: {} as never,
      model: 'opencode/deepseek-v4.1-flash-free',
    });
    dependencies.interpretationRepository.complete.mockResolvedValue(true);

    await expect(service.handleInterpretation({ id: 'asset-1', runKey } as never)).resolves.toBe(JobStatus.Success);

    expect(dependencies.interpretationRepository.complete).toHaveBeenCalledWith(
      'asset-1',
      runKey,
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ durationMs: expect.any(Number) }),
      { model: 'opencode/deepseek-v4.1-flash-free', quant: 'hosted' },
    );
  });

  it('claims a missing tuple for a manual delivery before running', async () => {
    const { service, dependencies } = makeService();
    const { asset } = makeRunningAsset(service, dependencies);
    dependencies.assetJobRepository.getForGenerateThumbnailJob.mockResolvedValue(asset);
    dependencies.interpretationRepository.claim.mockResolvedValue({ alreadyExists: false, runKey, run: {} });
    dependencies.client.interpret.mockResolvedValue({ result: {} as never });
    dependencies.interpretationRepository.complete.mockResolvedValue(true);

    await expect(service.handleInterpretation({ id: asset.id } as never)).resolves.toBe(JobStatus.Success);

    expect(dependencies.interpretationRepository.claim).toHaveBeenCalledWith(
      asset.id,
      {
        model: config.model,
        quant: config.quant,
        promptVersion: config.promptVersion,
      },
      expect.any(Date),
      { promptVersion: config.promptVersion },
    );
    expect(dependencies.interpretationRepository.transitionToRunning).toHaveBeenCalledWith(asset.id, runKey);
    expect(dependencies.client.interpret).toHaveBeenCalledWith(Buffer.from('preview'), { model: config.model });
    expect(dependencies.jobRepository.recordAiInterpretationCompletion).toHaveBeenCalledWith(asset.id, runKey, 'local');
    expect(dependencies.jobRepository.queue).toHaveBeenCalledWith({
      name: JobName.SendAiInterpretationDiscordAlert,
      data: { assetId: asset.id, runKey },
    });
  });

  it('queues an alert only for a newly persisted completion with a configured webhook', async () => {
    const { service, dependencies } = makeService();
    makeRunningAsset(service, dependencies);
    dependencies.client.interpret.mockResolvedValue({ result: {} as never });
    dependencies.interpretationRepository.complete.mockResolvedValue(false);

    await expect(service.handleInterpretation({ id: 'asset-1', runKey } as never)).resolves.toBe(JobStatus.Success);
    expect(dependencies.jobRepository.queue).not.toHaveBeenCalled();
    expect(dependencies.jobRepository.recordAiInterpretationCompletion).not.toHaveBeenCalled();

    dependencies.interpretationRepository.complete.mockResolvedValue(true);
    dependencies.configRepository.getEnv.mockReturnValue({
      aiImageInterpretation: { ...config, discord: { includeThumbnail: true } },
      aiInterpretSearch: { enabled: false },
      aiGeolocation: { enabled: false },
    });
    await expect(service.handleInterpretation({ id: 'asset-1', runKey } as never)).resolves.toBe(JobStatus.Success);
    expect(dependencies.jobRepository.queue).not.toHaveBeenCalled();
  });

  it('does not alter a completed interpretation when alert enqueueing fails', async () => {
    const { service, dependencies } = makeService();
    makeRunningAsset(service, dependencies);
    dependencies.client.interpret.mockResolvedValue({ result: {} as never });
    dependencies.interpretationRepository.complete.mockResolvedValue(true);
    dependencies.jobRepository.queue.mockRejectedValue(new Error('queue unavailable'));

    await expect(service.handleInterpretation({ id: 'asset-1', runKey } as never)).resolves.toBe(JobStatus.Success);

    expect(dependencies.interpretationRepository.complete).toHaveBeenCalledTimes(1);
    expect(dependencies.interpretationRepository.fail).not.toHaveBeenCalled();
    expect(dependencies.logger.error).toHaveBeenCalledWith(
      `Failed to queue Discord alert for AI interpretation asset-1/${runKey}`,
    );
  });

  it('does not alter a completed interpretation when the completion sample cannot be recorded', async () => {
    const { service, dependencies } = makeService();
    makeRunningAsset(service, dependencies);
    dependencies.client.interpret.mockResolvedValue({ result: {} as never });
    dependencies.interpretationRepository.complete.mockResolvedValue(true);
    dependencies.jobRepository.recordAiInterpretationCompletion.mockRejectedValue(new Error('redis unavailable'));

    await expect(service.handleInterpretation({ id: 'asset-1', runKey } as never)).resolves.toBe(JobStatus.Success);

    expect(dependencies.interpretationRepository.complete).toHaveBeenCalledTimes(1);
    expect(dependencies.interpretationRepository.fail).not.toHaveBeenCalled();
    expect(dependencies.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        `Failed to record AI interpretation completion sample for asset-1/${runKey}: redis unavailable`,
      ),
    );
    expect(dependencies.jobRepository.queue).toHaveBeenCalledWith({
      name: JobName.SendAiInterpretationDiscordAlert,
      data: { assetId: 'asset-1', runKey },
    });
  });

  it('prepares an orientation-correct bounded JPEG, clamps oversized previews, and rejects missing previews', async () => {
    const { service, dependencies } = makeService();
    const directory = mkdtempSync(join(tmpdir(), 'ai-interpretation-'));
    const previewPath = join(directory, 'preview.jpg');
    const tallPreviewPath = join(directory, 'tall-preview.jpg');

    try {
      const preview = await sharp({
        create: { width: 2000, height: 1000, channels: 3, background: { r: 20, g: 40, b: 60 } },
      })
        .withMetadata({ orientation: 6 })
        .jpeg()
        .toBuffer();
      writeFileSync(previewPath, preview);
      // 18 MP: above the configured 16 MP budget but far below the decode
      // ceiling, so preparePreview must clamp it to the edge limit.
      const tallPreview = await sharp({
        create: { width: 2000, height: 9000, channels: 3, background: { r: 60, g: 40, b: 20 } },
      })
        .jpeg()
        .toBuffer();
      writeFileSync(tallPreviewPath, tallPreview);
      const asset = AssetFactory.from({ type: AssetType.Image, visibility: AssetVisibility.Timeline })
        .files([{ type: AssetFileType.Preview, path: previewPath }])
        .build();
      const tallAsset = AssetFactory.from({ type: AssetType.Image, visibility: AssetVisibility.Timeline })
        .files([{ type: AssetFileType.Preview, path: tallPreviewPath }])
        .build();
      const internals = service as never as {
        preparePreview: (asset: unknown) => Promise<{ buffer: Buffer; input: { width: number; height: number } }>;
      };

      const prepared = await internals.preparePreview(asset);
      expect(prepared.input).toMatchObject({ source: 'preview', mimeType: 'image/jpeg' });
      expect(prepared.input.height).toBeGreaterThan(prepared.input.width);
      expect(Math.max(prepared.input.width, prepared.input.height)).toBe(1600);

      const clamped = await internals.preparePreview(tallAsset);
      expect(Math.max(clamped.input.width, clamped.input.height)).toBe(1600);
      expect(dependencies.logger.log).toHaveBeenCalledWith(
        expect.stringContaining('Clamping oversized AI interpretation preview (2000x9000)'),
      );

      dependencies.configRepository.getEnv.mockReturnValue({
        aiImageInterpretation: { ...config, maxPixels: 100 },
        aiInterpretSearch: { enabled: false },
        aiGeolocation: { enabled: false },
      });
      await expect(internals.preparePreview(asset)).rejects.toMatchObject({ code: 'preview_too_large' });
      await expect(internals.preparePreview({ ...asset, files: [] })).rejects.toMatchObject({
        code: 'preview_missing',
      });
      await expect(
        internals.preparePreview({
          ...asset,
          files: asset.files.map((file) => ({ ...file, path: join(directory, 'missing.jpg') })),
        }),
      ).rejects.toMatchObject({ code: 'preview_invalid' });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('reconciles stale runs and dispatches due retries', async () => {
    const { service, dependencies } = makeService();
    dependencies.interpretationRepository.failStale.mockResolvedValue(2);
    dependencies.interpretationRepository.findDueRetries.mockResolvedValue([
      // Fresh upload: retries re-enter the upload band (2)…
      { assetId: 'asset-1', runKey, assetCreatedAt: new Date() },
      // …while an old-library asset drops to the bulk band (3).
      { assetId: 'asset-2', runKey, assetCreatedAt: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) },
    ]);
    dependencies.interpretationRepository.requeue.mockResolvedValue(true);

    await expect(service.handleReconcile()).resolves.toBe(JobStatus.Success);

    expect(dependencies.interpretationRepository.failStale).toHaveBeenCalledWith(
      expect.any(Date),
      expect.any(Function),
    );
    const [, hasPendingJob] = dependencies.interpretationRepository.failStale.mock.calls[0];
    dependencies.jobRepository.jobExists.mockResolvedValueOnce(true);
    await expect(hasPendingJob('asset-1', runKey)).resolves.toBe(true);
    expect(dependencies.jobRepository.jobExists).toHaveBeenCalledWith(
      QueueName.ImageInterpretation,
      `asset-1/${runKey}`,
    );
    expect(dependencies.interpretationRepository.findDueRetries).toHaveBeenCalledWith(expect.any(Date));
    expect(dependencies.interpretationRepository.requeue).toHaveBeenCalledTimes(2);
    expect(dependencies.jobRepository.queue).toHaveBeenCalledWith({
      name: JobName.AssetInterpretImage,
      data: { id: 'asset-1', runKey, priority: 2, delayMs: 0 },
    });
    expect(dependencies.jobRepository.queue).toHaveBeenCalledWith({
      name: JobName.AssetInterpretImage,
      data: { id: 'asset-2', runKey, priority: 3, delayMs: 5000 },
    });
  });

  it('reconciles public runs through the dedicated public queue', async () => {
    const { service, dependencies } = makeService();
    dependencies.interpretationRepository.failStale.mockResolvedValue(0);
    dependencies.interpretationRepository.findDueRetries.mockResolvedValue([
      { assetId: 'asset-1', runKey: publicRunKey, assetCreatedAt: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) },
    ]);
    dependencies.interpretationRepository.requeue.mockResolvedValue(true);

    await expect(service.handleReconcile()).resolves.toBe(JobStatus.Success);

    const [, hasPendingJob] = dependencies.interpretationRepository.failStale.mock.calls[0];
    dependencies.jobRepository.jobExists.mockResolvedValueOnce(true);
    await expect(hasPendingJob('asset-1', publicRunKey)).resolves.toBe(true);
    expect(dependencies.jobRepository.jobExists).toHaveBeenCalledWith(
      QueueName.ImageInterpretationPublic,
      `asset-1/${publicRunKey}`,
    );
    expect(dependencies.jobRepository.queue).toHaveBeenCalledWith({
      name: JobName.AssetInterpretImagePublic,
      data: { id: 'asset-1', runKey: publicRunKey, priority: 1, delayMs: undefined },
    });
  });

  it('staggers main-queue retry dispatches reconcileStaggerMs apart, public runs excluded', async () => {
    const { service, dependencies } = makeService();
    dependencies.interpretationRepository.failStale.mockResolvedValue(0);
    dependencies.interpretationRepository.findDueRetries.mockResolvedValue([
      { assetId: 'asset-1', runKey, assetCreatedAt: new Date() },
      { assetId: 'asset-2', runKey, assetCreatedAt: new Date() },
      { assetId: 'asset-3', runKey: publicRunKey, assetCreatedAt: new Date() },
      { assetId: 'asset-4', runKey, assetCreatedAt: new Date() },
    ]);
    dependencies.interpretationRepository.requeue.mockResolvedValue(true);

    await expect(service.handleReconcile()).resolves.toBe(JobStatus.Success);

    // Main-queue retries dispatch 0 / 5s / 10s apart; the public run (own
    // queue, user-facing) never carries a delay and does not consume a slot.
    expect(dependencies.jobRepository.queue).toHaveBeenCalledWith({
      name: JobName.AssetInterpretImage,
      data: { id: 'asset-1', runKey, priority: 2, delayMs: 0 },
    });
    expect(dependencies.jobRepository.queue).toHaveBeenCalledWith({
      name: JobName.AssetInterpretImage,
      data: { id: 'asset-2', runKey, priority: 2, delayMs: 5000 },
    });
    expect(dependencies.jobRepository.queue).toHaveBeenCalledWith({
      name: JobName.AssetInterpretImagePublic,
      data: { id: 'asset-3', runKey: publicRunKey, priority: 1, delayMs: undefined },
    });
    expect(dependencies.jobRepository.queue).toHaveBeenCalledWith({
      name: JobName.AssetInterpretImage,
      data: { id: 'asset-4', runKey, priority: 2, delayMs: 10_000 },
    });
    expect(dependencies.logger.log).toHaveBeenCalledWith(
      'Requeued 4 due AI interpretation retry run(s) (spread over 10s)',
    );
  });

  it('skips the stagger entirely when reconcileStaggerMs is 0', async () => {
    const { service, dependencies } = makeService();
    dependencies.configRepository.getEnv.mockReturnValue({
      aiImageInterpretation: { ...config, reconcileStaggerMs: 0 },
      aiInterpretSearch: { enabled: false },
      aiGeolocation: { enabled: false },
    });
    dependencies.interpretationRepository.failStale.mockResolvedValue(0);
    dependencies.interpretationRepository.findDueRetries.mockResolvedValue([
      { assetId: 'asset-1', runKey, assetCreatedAt: new Date() },
      { assetId: 'asset-2', runKey, assetCreatedAt: new Date() },
    ]);
    dependencies.interpretationRepository.requeue.mockResolvedValue(true);

    await expect(service.handleReconcile()).resolves.toBe(JobStatus.Success);

    expect(dependencies.jobRepository.queue).toHaveBeenCalledWith({
      name: JobName.AssetInterpretImage,
      data: { id: 'asset-1', runKey, priority: 2, delayMs: 0 },
    });
    expect(dependencies.jobRepository.queue).toHaveBeenCalledWith({
      name: JobName.AssetInterpretImage,
      data: { id: 'asset-2', runKey, priority: 2, delayMs: 0 },
    });
    expect(dependencies.logger.log).toHaveBeenCalledWith('Requeued 2 due AI interpretation retry run(s)');
  });

  it('skips due retries that another trigger already requeued', async () => {
    const { service, dependencies } = makeService();
    dependencies.interpretationRepository.failStale.mockResolvedValue(0);
    dependencies.interpretationRepository.findDueRetries.mockResolvedValue([
      { assetId: 'asset-1', runKey, assetCreatedAt: new Date() },
    ]);
    dependencies.interpretationRepository.requeue.mockResolvedValue(false);

    await expect(service.handleReconcile()).resolves.toBe(JobStatus.Success);

    expect(dependencies.jobRepository.queue).not.toHaveBeenCalled();
  });

  describe('skipIfInterpreted (backlog compute saver)', () => {
    it('skips a main-queue delivery before claiming when any completed run exists for the asset', async () => {
      const { service, dependencies } = makeService();
      enableSkipFlag(dependencies);
      // A completed run from another identity (here: a public-spark run) is
      // enough to skip — model, quant, and prompt version do not matter.
      dependencies.interpretationRepository.get.mockResolvedValue({
        schemaVersion: 1,
        runs: {
          [publicRunKey]: {
            model: config.publicModel,
            quant: 'hosted',
            promptVersion: config.promptVersion,
            trigger: 'manual-public',
            requestedAt: new Date().toISOString(),
            status: 'completed',
          },
        },
      } as AiInterpretationDocument);

      await expect(service.handleInterpretation({ id: 'asset-1' } as never)).resolves.toBe(JobStatus.Skipped);

      expect(dependencies.interpretationRepository.claim).not.toHaveBeenCalled();
      expect(dependencies.interpretationRepository.transitionToRunning).not.toHaveBeenCalled();
      expect(dependencies.client.interpret).not.toHaveBeenCalled();
      expect(dependencies.interpretationRepository.complete).not.toHaveBeenCalled();
    });

    it('delivers normally when the asset only has non-completed runs', async () => {
      const { service, dependencies } = makeService();
      enableSkipFlag(dependencies);
      dependencies.interpretationRepository.get.mockResolvedValue({
        schemaVersion: 1,
        runs: {
          legacy: {
            model: 'model-old',
            quant: 'quant-old',
            promptVersion: 'prompt-old',
            trigger: 'upload',
            requestedAt: new Date().toISOString(),
            status: 'failed',
            error: { code: 'timeout', message: 'timed out' },
          },
          [runKey]: {
            model: config.model,
            quant: config.quant,
            promptVersion: config.promptVersion,
            trigger: 'upload',
            requestedAt: new Date().toISOString(),
            status: 'queued',
          },
        },
      } as AiInterpretationDocument);
      dependencies.interpretationRepository.claim.mockResolvedValue({
        alreadyExists: false,
        runKey,
        run: { model: config.model, quant: config.quant, promptVersion: config.promptVersion },
      });
      dependencies.interpretationRepository.transitionToRunning.mockResolvedValue(true);
      dependencies.assetJobRepository.getForGenerateThumbnailJob.mockResolvedValue(
        AssetFactory.from({ type: AssetType.Image, visibility: AssetVisibility.Timeline })
          .files([AssetFileType.Preview])
          .build(),
      );
      service_preparePreview(service);
      dependencies.client.interpret.mockResolvedValue({
        result: { title: 't' } as never,
        model: config.model,
        promptTokens: 1,
        completionTokens: 1,
      });
      dependencies.interpretationRepository.complete.mockResolvedValue(true);

      await expect(service.handleInterpretation({ id: 'asset-1' } as never)).resolves.toBe(JobStatus.Success);

      expect(dependencies.interpretationRepository.complete).toHaveBeenCalled();
      expect(dependencies.client.interpret).toHaveBeenCalled();
    });

    it('gates public deliveries on the flag as well', async () => {
      const { service, dependencies } = makeService();
      enableSkipFlag(dependencies);
      // A completed run from any identity is enough to skip the public
      // delivery too: multi-select "Interpret image (public)" cannot assume
      // the user knows which assets are already interpreted.
      dependencies.interpretationRepository.get.mockResolvedValue({
        schemaVersion: 1,
        runs: {
          [runKey]: {
            model: config.model,
            quant: config.quant,
            promptVersion: config.promptVersion,
            trigger: 'upload',
            requestedAt: new Date().toISOString(),
            status: 'completed',
          },
        },
      } as AiInterpretationDocument);

      await expect(service.handleInterpretationPublic({ id: 'asset-1', runKey: publicRunKey } as never)).resolves.toBe(
        JobStatus.Skipped,
      );

      expect(dependencies.interpretationRepository.claim).not.toHaveBeenCalled();
      expect(dependencies.interpretationRepository.transitionToRunning).not.toHaveBeenCalled();
      expect(dependencies.client.interpret).not.toHaveBeenCalled();
    });

    it('still delivers public runs for assets without completed runs while the flag is on', async () => {
      const { service, dependencies } = makeService();
      enableSkipFlag(dependencies);
      dependencies.interpretationRepository.get.mockResolvedValue({
        schemaVersion: 1,
        runs: {
          [publicRunKey]: {
            model: config.publicModel,
            quant: 'hosted',
            promptVersion: config.promptVersion,
            trigger: 'manual-public',
            requestedAt: new Date().toISOString(),
            status: 'queued',
          },
        },
      } as AiInterpretationDocument);
      dependencies.assetJobRepository.getForGenerateThumbnailJob.mockResolvedValue(
        AssetFactory.from({ type: AssetType.Image, visibility: AssetVisibility.Timeline })
          .files([AssetFileType.Preview])
          .build(),
      );
      service_preparePreview(service);
      dependencies.interpretationRepository.claim.mockResolvedValue({
        alreadyExists: false,
        runKey: publicRunKey,
        run: { model: config.publicModel, quant: 'hosted', promptVersion: config.promptVersion },
      });
      dependencies.interpretationRepository.transitionToRunning.mockResolvedValue(true);
      dependencies.client.interpret.mockResolvedValue({
        result: { title: 't' } as never,
        model: config.publicModel,
        promptTokens: 1,
        completionTokens: 1,
      });
      dependencies.interpretationRepository.complete.mockResolvedValue(true);

      await expect(service.handleInterpretationPublic({ id: 'asset-1', runKey: publicRunKey } as never)).resolves.toBe(
        JobStatus.Success,
      );

      expect(dependencies.client.interpret).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ url: config.publicUrl }),
      );
      expect(dependencies.jobRepository.recordAiInterpretationCompletion).toHaveBeenCalledWith(
        'asset-1',
        publicRunKey,
        'public',
      );
    });

    it('leaves due retries un-requeued for already-interpreted assets but requeues the rest', async () => {
      const { service, dependencies } = makeService();
      enableSkipFlag(dependencies);
      dependencies.interpretationRepository.failStale.mockResolvedValue(0);
      dependencies.interpretationRepository.findDueRetries.mockResolvedValue([
        { assetId: 'asset-interpreted', runKey, assetCreatedAt: new Date() },
        { assetId: 'asset-fresh', runKey, assetCreatedAt: new Date() },
      ]);
      dependencies.interpretationRepository.get
        .mockResolvedValueOnce({
          schemaVersion: 1,
          runs: {
            other: {
              model: 'model-old',
              quant: 'quant-old',
              promptVersion: 'prompt-old',
              trigger: 'upload',
              requestedAt: new Date().toISOString(),
              status: 'completed',
            },
          },
        } as AiInterpretationDocument)
        .mockResolvedValueOnce({
          schemaVersion: 1,
          runs: {
            [runKey]: {
              model: config.model,
              quant: config.quant,
              promptVersion: config.promptVersion,
              trigger: 'upload',
              requestedAt: new Date().toISOString(),
              status: 'failed',
              error: { code: 'timeout', message: 'timed out' },
            },
          },
        } as AiInterpretationDocument);
      dependencies.interpretationRepository.requeue.mockResolvedValue(true);

      await expect(service.handleReconcile()).resolves.toBe(JobStatus.Success);

      expect(dependencies.interpretationRepository.requeue).toHaveBeenCalledTimes(1);
      expect(dependencies.jobRepository.queue).toHaveBeenCalledTimes(1);
      expect(dependencies.jobRepository.queue).toHaveBeenCalledWith({
        name: JobName.AssetInterpretImage,
        data: { id: 'asset-fresh', runKey, priority: 2, delayMs: 0 },
      });
    });

    it('re-interprets a video with a completed older-version run through the public lane on the forked video runKey', async () => {
      const { service, dependencies } = makeService();
      enableSkipFlag(dependencies);
      enableVideoContext(dependencies);
      dependencies.assetRepository.getByIds.mockResolvedValue([{ type: AssetType.Video }]);
      // A completed thumbnail-only (base prompt version) run exists — exactly
      // the M1-era state that must yield to the enriched video-context version.
      dependencies.interpretationRepository.get.mockResolvedValue({
        schemaVersion: 1,
        runs: {
          [publicRunKey]: {
            model: config.publicModel,
            quant: 'hosted',
            promptVersion: config.promptVersion,
            trigger: 'manual-public',
            requestedAt: new Date().toISOString(),
            status: 'completed',
          },
          // The run the delivery claims (created by the claim below in real
          // life); the document lookup after transitionToRunning needs it.
          [videoPublicRunKey]: {
            model: config.publicModel,
            quant: 'hosted',
            promptVersion: videoPromptVersion,
            trigger: 'manual-public',
            requestedAt: new Date().toISOString(),
            status: 'queued',
          },
        },
      } as AiInterpretationDocument);
      dependencies.assetJobRepository.getForGenerateThumbnailJob.mockResolvedValue(
        AssetFactory.from({ type: AssetType.Video, visibility: AssetVisibility.Timeline })
          .files([AssetFileType.Preview])
          .build(),
      );
      service_preparePreview(service);
      dependencies.interpretationRepository.claim.mockResolvedValue({
        alreadyExists: false,
        runKey: videoPublicRunKey,
        run: { model: config.publicModel, quant: 'hosted', promptVersion: videoPromptVersion },
      });
      dependencies.interpretationRepository.transitionToRunning.mockResolvedValue(true);
      dependencies.client.interpret.mockResolvedValue({
        result: { title: 't' } as never,
        model: config.publicModel,
        promptTokens: 1,
        completionTokens: 1,
      });
      dependencies.interpretationRepository.complete.mockResolvedValue(true);

      await expect(service.handleInterpretationPublic({ id: 'asset-1', runKey: publicRunKey } as never)).resolves.toBe(
        JobStatus.Success,
      );

      // The delivery must claim AND transition on the forked video identity —
      // transitioning on the enqueue-time base key is what silently no-op'd
      // public video deliveries before the fix.
      expect(dependencies.interpretationRepository.claim).toHaveBeenCalledWith(
        'asset-1',
        { model: config.publicModel, quant: 'hosted', promptVersion: videoPromptVersion },
        expect.any(Date),
        { trigger: 'manual-public' },
      );
      expect(dependencies.interpretationRepository.transitionToRunning).toHaveBeenCalledWith(
        'asset-1',
        videoPublicRunKey,
      );
      expect(dependencies.client.interpret).toHaveBeenCalled();
    });

    it('still skips a video whose current interpretation version already completed', async () => {
      const { service, dependencies } = makeService();
      enableSkipFlag(dependencies);
      enableVideoContext(dependencies);
      dependencies.assetRepository.getByIds.mockResolvedValue([{ type: AssetType.Video }]);
      dependencies.interpretationRepository.get.mockResolvedValue({
        schemaVersion: 1,
        runs: {
          [videoPublicRunKey]: {
            model: config.publicModel,
            quant: 'hosted',
            promptVersion: videoPromptVersion,
            trigger: 'manual-public',
            requestedAt: new Date().toISOString(),
            status: 'completed',
          },
        },
      } as AiInterpretationDocument);

      await expect(service.handleInterpretationPublic({ id: 'asset-1', runKey: publicRunKey } as never)).resolves.toBe(
        JobStatus.Skipped,
      );

      expect(dependencies.interpretationRepository.claim).not.toHaveBeenCalled();
      expect(dependencies.interpretationRepository.transitionToRunning).not.toHaveBeenCalled();
    });

    it('claims the forked video prompt version for private manual deliveries on older-version videos', async () => {
      const { service, dependencies } = makeService();
      enableSkipFlag(dependencies);
      enableVideoContext(dependencies);
      dependencies.assetRepository.getByIds.mockResolvedValue([{ type: AssetType.Video }]);
      dependencies.interpretationRepository.get.mockResolvedValue({
        schemaVersion: 1,
        runs: {
          [runKey]: {
            model: config.model,
            quant: config.quant,
            promptVersion: config.promptVersion,
            trigger: 'upload',
            requestedAt: new Date().toISOString(),
            status: 'completed',
          },
        },
      } as AiInterpretationDocument);
      dependencies.assetJobRepository.getForGenerateThumbnailJob.mockResolvedValue(
        AssetFactory.from({ type: AssetType.Video, visibility: AssetVisibility.Timeline })
          .files([AssetFileType.Preview])
          .build(),
      );
      service_preparePreview(service);
      dependencies.interpretationRepository.claim.mockResolvedValue({
        alreadyExists: false,
        runKey,
        run: { model: config.model, quant: config.quant, promptVersion: videoPromptVersion },
      });
      dependencies.interpretationRepository.transitionToRunning.mockResolvedValue(true);
      dependencies.client.interpret.mockResolvedValue({
        result: { title: 't' } as never,
        model: config.model,
        promptTokens: 1,
        completionTokens: 1,
      });
      dependencies.interpretationRepository.complete.mockResolvedValue(true);

      await expect(service.handleInterpretation({ id: 'asset-1' } as never)).resolves.toBe(JobStatus.Success);

      expect(dependencies.interpretationRepository.claim).toHaveBeenCalledWith(
        'asset-1',
        { model: config.model, quant: config.quant, promptVersion: videoPromptVersion },
        expect.any(Date),
        { promptVersion: videoPromptVersion },
      );
    });

    it('requeues a video retry whose own version has not completed even when older versions did', async () => {
      const { service, dependencies } = makeService();
      enableSkipFlag(dependencies);
      dependencies.interpretationRepository.failStale.mockResolvedValue(0);
      dependencies.interpretationRepository.findDueRetries.mockResolvedValue([
        // Failed enrichment run behind a completed thumbnail-only run: the
        // version-scoped gate must let reconcile requeue it.
        {
          assetId: 'asset-video',
          runKey: videoPublicRunKey,
          assetCreatedAt: new Date(),
          assetType: AssetType.Video,
          promptVersion: videoPromptVersion,
        },
        // Same-version completion already exists: keep the compute saver.
        {
          assetId: 'asset-video-done',
          runKey: videoPublicRunKey,
          assetCreatedAt: new Date(),
          assetType: AssetType.Video,
          promptVersion: videoPromptVersion,
        },
      ]);
      dependencies.interpretationRepository.get
        .mockResolvedValueOnce({
          schemaVersion: 1,
          runs: {
            [publicRunKey]: {
              model: config.publicModel,
              quant: 'hosted',
              promptVersion: config.promptVersion,
              trigger: 'manual-public',
              requestedAt: new Date().toISOString(),
              status: 'completed',
            },
          },
        } as AiInterpretationDocument)
        .mockResolvedValueOnce({
          schemaVersion: 1,
          runs: {
            [videoPublicRunKey]: {
              model: config.publicModel,
              quant: 'hosted',
              promptVersion: videoPromptVersion,
              trigger: 'manual-public',
              requestedAt: new Date().toISOString(),
              status: 'completed',
            },
          },
        } as AiInterpretationDocument);
      dependencies.interpretationRepository.requeue.mockResolvedValue(true);

      await expect(service.handleReconcile()).resolves.toBe(JobStatus.Success);

      expect(dependencies.interpretationRepository.requeue).toHaveBeenCalledTimes(1);
      expect(dependencies.jobRepository.queue).toHaveBeenCalledWith({
        name: JobName.AssetInterpretImagePublic,
        data: { id: 'asset-video', runKey: videoPublicRunKey, priority: 1, delayMs: undefined },
      });
    });
  });

  describe('public (hosted model) runs', () => {
    it('claims the hosted identity, routes to the public endpoint, and never copies from duplicates', async () => {
      const { service, dependencies } = makeService();
      makePublicRun(service, dependencies);
      // A duplicate sibling with a completed (local) result must be ignored.
      dependencies.interpretationRepository.findCopySource.mockResolvedValue({
        assetId: 'asset-2',
        runKey,
        result: {} as never,
        model: config.model,
        quant: config.quant,
        promptVersion: config.promptVersion,
      });
      // Duplicate analysis still pending: the public run does not wait on it.
      dependencies.assetRepository.getDuplicateAnalysisState.mockResolvedValue({
        stackId: null,
        visibility: AssetVisibility.Timeline,
        duplicatesDetectedAt: null,
      });
      dependencies.interpretationRepository.claim.mockResolvedValue({
        alreadyExists: false,
        runKey: publicRunKey,
        run: {},
      } as never);
      dependencies.client.interpret.mockResolvedValue({ result: {} as never, model: config.publicModel });
      dependencies.interpretationRepository.complete.mockResolvedValue(true);

      await expect(service.handleInterpretation({ id: 'asset-1', runKey: publicRunKey } as never)).resolves.toBe(
        JobStatus.Success,
      );

      expect(dependencies.interpretationRepository.claim).toHaveBeenCalledWith(
        'asset-1',
        { model: config.publicModel, quant: 'hosted', promptVersion: config.promptVersion },
        expect.any(Date),
        { trigger: 'manual-public' },
      );
      expect(dependencies.interpretationRepository.findCopySource).not.toHaveBeenCalled();
      expect(dependencies.client.interpret).toHaveBeenCalledWith(Buffer.from('preview'), {
        model: config.publicModel,
        url: config.publicUrl,
        backendLabel: 'public-spark',
      });
      expect(dependencies.interpretationRepository.fail).not.toHaveBeenCalled();
    });

    it('skips without claiming when the asset is not eligible', async () => {
      const { service, dependencies } = makeService();
      dependencies.assetJobRepository.getForGenerateThumbnailJob.mockResolvedValue(
        AssetFactory.from({ visibility: AssetVisibility.Hidden }).build(),
      );

      await expect(service.handleInterpretation({ id: 'asset-1', runKey: publicRunKey } as never)).resolves.toBe(
        JobStatus.Skipped,
      );

      expect(dependencies.interpretationRepository.claim).not.toHaveBeenCalled();
      expect(dependencies.interpretationRepository.transitionToRunning).not.toHaveBeenCalled();
    });

    it('handles deliveries on the dedicated public queue with the hosted identity', async () => {
      const { service, dependencies } = makeService();
      makePublicRun(service, dependencies);
      dependencies.interpretationRepository.claim.mockResolvedValue({
        alreadyExists: false,
        runKey: publicRunKey,
        run: {},
      } as never);
      dependencies.client.interpret.mockResolvedValue({ result: {} as never, model: config.publicModel });
      dependencies.interpretationRepository.complete.mockResolvedValue(true);

      await expect(
        service.handleInterpretationPublic({ id: 'asset-1', runKey: publicRunKey, priority: 1 } as never),
      ).resolves.toBe(JobStatus.Success);

      expect(dependencies.interpretationRepository.claim).toHaveBeenCalledWith(
        'asset-1',
        { model: config.publicModel, quant: 'hosted', promptVersion: config.promptVersion },
        expect.any(Date),
        { trigger: 'manual-public' },
      );
      expect(dependencies.client.interpret).toHaveBeenCalledWith(Buffer.from('preview'), {
        model: config.publicModel,
        url: config.publicUrl,
        backendLabel: 'public-spark',
      });
    });

    it('derives the public run key when a public job arrives without one', async () => {
      const { service, dependencies } = makeService();
      makePublicRun(service, dependencies);
      dependencies.interpretationRepository.claim.mockResolvedValue({
        alreadyExists: false,
        runKey: publicRunKey,
        run: {},
      } as never);
      dependencies.client.interpret.mockResolvedValue({ result: {} as never, model: config.publicModel });
      dependencies.interpretationRepository.complete.mockResolvedValue(true);

      await expect(service.handleInterpretationPublic({ id: 'asset-1' } as never)).resolves.toBe(JobStatus.Success);

      expect(dependencies.interpretationRepository.claim).toHaveBeenCalledWith(
        'asset-1',
        { model: config.publicModel, quant: 'hosted', promptVersion: config.promptVersion },
        expect.any(Date),
        { trigger: 'manual-public' },
      );
      expect(dependencies.interpretationRepository.claim.mock.calls[0][0]).toBe('asset-1');
      expect(dependencies.interpretationRepository.transitionToRunning).toHaveBeenCalledWith('asset-1', publicRunKey);
    });

    it('skips a public delivery while another one is still running', async () => {
      const { service, dependencies } = makeService();
      makePublicRun(service, dependencies);
      dependencies.interpretationRepository.claim.mockResolvedValue({
        alreadyExists: true,
        runKey: publicRunKey,
        run: { status: 'running' },
      } as never);

      await expect(service.handleInterpretation({ id: 'asset-1', runKey: publicRunKey } as never)).resolves.toBe(
        JobStatus.Skipped,
      );

      expect(dependencies.client.interpret).not.toHaveBeenCalled();
    });

    it('skips a public delivery when the same model+prompt run already completed', async () => {
      const { service, dependencies } = makeService();
      makePublicRun(service, dependencies);
      dependencies.interpretationRepository.claim.mockResolvedValue({
        alreadyExists: true,
        runKey: publicRunKey,
        run: { status: 'completed' },
      } as never);

      await expect(service.handleInterpretation({ id: 'asset-1', runKey: publicRunKey } as never)).resolves.toBe(
        JobStatus.Skipped,
      );

      expect(dependencies.interpretationRepository.transitionToRunning).not.toHaveBeenCalled();
      expect(dependencies.client.interpret).not.toHaveBeenCalled();
    });

    it('routes local runs to the local endpoint even when a public endpoint is configured', async () => {
      const { service, dependencies } = makeService();
      makeRunningAsset(service, dependencies);
      dependencies.client.interpret.mockResolvedValue({ result: {} as never, model: config.model });
      dependencies.interpretationRepository.complete.mockResolvedValue(true);

      await expect(service.handleInterpretation({ id: 'asset-1', runKey } as never)).resolves.toBe(JobStatus.Success);

      expect(dependencies.client.interpret).toHaveBeenCalledWith(Buffer.from('preview'), { model: config.model });
      expect(dependencies.interpretationRepository.claim).not.toHaveBeenCalled();
    });
  });
});

// A delivery that completes, with geolocation on; `asset` replaces the default one.
const completeInterpretation = (asset?: ReturnType<AssetFactory['build']>) => {
  const { service, dependencies } = makeService();
  const running = makeRunningAsset(service, dependencies);
  if (asset) {
    dependencies.assetJobRepository.getForGenerateThumbnailJob.mockResolvedValue(asset);
  }
  dependencies.client.interpret.mockResolvedValue({ result: {} as never });
  dependencies.interpretationRepository.complete.mockResolvedValue(true);
  dependencies.configRepository.getEnv.mockReturnValue({
    aiImageInterpretation: config,
    aiInterpretSearch: { enabled: false },
    aiGeolocation: { enabled: true },
  });
  return { service, dependencies, asset: asset ?? running.asset };
};

// The interpretation hands the place name it found to the geolocation queue;
// it never resolves anything itself and never fails because of it.
describe('AI geolocation trigger', () => {
  it('queues a geolocation attempt for an asset without coordinates', async () => {
    const { service, dependencies, asset } = completeInterpretation();

    await expect(service.handleInterpretation({ id: asset.id, runKey } as never)).resolves.toBe(JobStatus.Success);

    expect(dependencies.jobRepository.queue).toHaveBeenCalledWith({
      name: JobName.AssetGeolocate,
      data: { id: asset.id, source: 'interpretation', priority: AI_GEOLOCATION_PRIORITY.live },
    });
  });

  it('queues nothing for an asset that already has coordinates', async () => {
    const located = AssetFactory.from({ type: AssetType.Image, visibility: AssetVisibility.Timeline })
      .exif({ latitude: 48.8566, longitude: 2.3522 })
      .files([AssetFileType.Preview])
      .build();
    const { service, dependencies, asset } = completeInterpretation(located);

    await expect(service.handleInterpretation({ id: asset.id, runKey } as never)).resolves.toBe(JobStatus.Success);

    expect(dependencies.jobRepository.queue).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: JobName.AssetGeolocate }),
    );
  });

  it('queues nothing while geolocation is disabled', async () => {
    const { service, dependencies, asset } = completeInterpretation();
    dependencies.configRepository.getEnv.mockReturnValue({
      aiImageInterpretation: config,
      aiInterpretSearch: { enabled: false },
      aiGeolocation: { enabled: false },
    });

    await expect(service.handleInterpretation({ id: asset.id, runKey } as never)).resolves.toBe(JobStatus.Success);

    expect(dependencies.jobRepository.queue).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: JobName.AssetGeolocate }),
    );
  });

  it('never fails the interpretation when the geolocation attempt cannot be queued', async () => {
    const { service, dependencies, asset } = completeInterpretation();
    dependencies.jobRepository.queue.mockImplementation((item: { name: JobName }) =>
      item.name === JobName.AssetGeolocate ? Promise.reject(new Error('queue unavailable')) : undefined,
    );

    await expect(service.handleInterpretation({ id: asset.id, runKey } as never)).resolves.toBe(JobStatus.Success);

    expect(dependencies.interpretationRepository.complete).toHaveBeenCalled();
    expect(dependencies.logger.error).toHaveBeenCalledWith(`Failed to queue AI geolocation for ${asset.id}/${runKey}`);
  });
});
