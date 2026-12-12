import { getQueueToken } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import { ModuleRef, Reflector } from '@nestjs/core';
import { DelayedError, JobsOptions, Queue, UnrecoverableError, Worker, type Job } from 'bullmq';
import { Redis } from 'ioredis';
import { setTimeout } from 'node:timers/promises';
import { JOBS_CLEAN_BATCH_SIZE } from 'src/constants.js';
import { JobConfig } from 'src/decorators.js';
import { QueueJobResponseDto, QueueJobSearchDto } from 'src/dtos/queue.dto.js';
import { ImmichWorker, JobName, JobStatus, MetadataKey, QueueCleanType, QueueJobStatus, QueueName } from 'src/enum.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import type { JobCounts, JobItem, JobOf } from 'src/types.js';
import {
  AI_INTERPRETATION_RATE_WINDOW_MINUTES,
  AI_INTERPRETATION_RATE_WINDOW_MS,
  createAiInterpretationJobId,
  type AiInterpretationLane,
} from 'src/utils/ai-image-interpretation.js';
import { ImmichStartupError, getKeyByValue, getMethodNames } from 'src/utils/misc.js';
import {
  LIVE_VIDEO_TRANSCRIPTION_PRIORITY,
  TranscriptionDeferred,
  isPermanentTranscriptionError,
  transcriptionDeferralDelay,
} from 'src/utils/transcription-admission.js';

type JobMapItem = {
  jobName: JobName;
  queueName: QueueName;
  handler: (job: JobOf<any>) => Promise<JobStatus>;
  label: string;
};

const WORKER_WATCH_INTERVAL_MS = 30_000;
// Per-lane sorted sets of AI interpretation completion timestamps (score =
// epoch ms), shared through Redis so each lane's rate reflects aggregate
// throughput of every worker, not just the process reading it. Local and
// public-spark completions are kept apart: their serving speeds differ by an
// order of magnitude, and a blended rate makes both lanes' ETAs wrong.
const AI_INTERPRETATION_COMPLETIONS_KEYS: Record<AiInterpretationLane, string> = {
  local: 'immich:ai-interpretation:completions:local',
  public: 'immich:ai-interpretation:completions:public',
};

/**
Keyset cursor for the voice-isolation backlog sweep. Kept in Redis so an
hourly run resumes after the last asset it examined instead of rescanning (and
re-enqueuing) the head of the library; cleared when the sweep reaches the end.
*/
const VOICE_ISOLATION_BACKFILL_CURSOR_KEY = 'immich:voice-isolation:backfill:cursor';

@Injectable()
export class JobRepository {
  private workers: Partial<Record<QueueName, Worker>> = {};
  private handlers: Partial<Record<JobName, JobMapItem>> = {};
  private workerWatcher?: ReturnType<typeof setInterval>;
  private microservicesPresent = true;

  constructor(
    private moduleRef: ModuleRef,
    private configRepository: ConfigRepository,
    private eventRepository: EventRepository,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(JobRepository.name);
  }

  setup(services: (new (...args: any[]) => unknown)[]) {
    const reflector = this.moduleRef.get(Reflector, { strict: false });

    // discovery
    for (const Service of services) {
      const instance = this.moduleRef.get<any>(Service);
      for (const methodName of getMethodNames(instance)) {
        const handler = instance[methodName];
        const config = reflector.get<JobConfig>(MetadataKey.JobConfig, handler);
        if (!config) {
          continue;
        }

        const { name: jobName, queue: queueName } = config;
        const label = `${Service.name}.${handler.name}`;

        // one handler per job
        if (Object.hasOwn(this.handlers, jobName)) {
          const jobKey = getKeyByValue(JobName, jobName);
          const errorMessage = `Failed to add job handler for ${label}`;
          this.logger.error(
            `${errorMessage}. JobName.${jobKey} is already handled by ${this.handlers[jobName]!.label}.`,
          );
          throw new ImmichStartupError(errorMessage);
        }

        this.handlers[jobName] = {
          label,
          jobName,
          queueName,
          handler: handler.bind(instance),
        };

        this.logger.verbose(`Added job handler: ${jobName} => ${label}`);
      }
    }

    // no missing handlers
    for (const [jobKey, jobName] of Object.entries(JobName)) {
      const item = this.handlers[jobName];
      if (!item) {
        const errorMessage = `Failed to find job handler for Job.${jobKey} ("${jobName}")`;
        this.logger.error(
          `${errorMessage}. Make sure to add the @OnJob({ name: JobName.${jobKey}, queue: QueueName.XYZ }) decorator for the new job.`,
        );
        throw new ImmichStartupError(errorMessage);
      }
    }
  }

  startWorkers() {
    const { bull } = this.configRepository.getEnv();
    for (const queueName of Object.values(QueueName)) {
      this.logger.debug(`Starting worker for queue: ${queueName}`);
      this.workers[queueName] = new Worker(queueName, (job, token) => this.processWorkerJob(queueName, job, token), {
        ...bull.config,
        concurrency: 1,
        name: ImmichWorker.Microservices,
      });
    }
  }

  private async processWorkerJob(queueName: QueueName, job: Job, token?: string) {
    try {
      await this.eventRepository.emit('JobRun', queueName, job as JobItem);
    } catch (error) {
      if (job.name === JobName.AssetTranscribeVideo && isPermanentTranscriptionError(error)) {
        throw new UnrecoverableError(error.message);
      }
      if (job.name !== JobName.AssetTranscribeVideo || !(error instanceof TranscriptionDeferred) || !token) {
        throw error;
      }
      const delay = transcriptionDeferralDelay(error.reason, job.attemptsStarted);
      await job.moveToDelayed(Date.now() + delay, token);
      throw new DelayedError();
    }
  }

  watchWorkers() {
    this.workerWatcher ??= setInterval(() => void this.checkWorkers(), WORKER_WATCH_INTERVAL_MS);
  }

  teardown() {
    if (!this.workerWatcher) {
      return;
    }

    clearInterval(this.workerWatcher);
    this.workerWatcher = undefined;
  }

  private async checkWorkers() {
    let isPresent: boolean;
    try {
      const suffix = `:w:${ImmichWorker.Microservices}`;
      const workers = await this.getQueue(QueueName.BackgroundTask).getWorkers();
      isPresent = workers.some((worker) => worker.rawname?.endsWith(suffix));
    } catch {
      return;
    }

    if (this.microservicesPresent !== isPresent) {
      if (isPresent) {
        this.logger.log('Microservices worker connected.');
      } else {
        this.logger.warn(
          'No microservices worker is connected. Background jobs will not be processed until one is running.',
        );
      }
    }
    this.microservicesPresent = isPresent;
  }

  async run({ name, data }: JobItem) {
    const item = this.handlers[name as JobName];
    if (!item) {
      this.logger.warn(`Skipping unknown job: "${name}"`);
      return JobStatus.Skipped;
    }

    return item.handler(data);
  }

  setConcurrency(queueName: QueueName, concurrency: number) {
    const worker = this.workers[queueName];
    if (!worker) {
      this.logger.warn(`Unable to set queue concurrency, worker not found: '${queueName}'`);
      return;
    }

    worker.concurrency = concurrency;
  }

  async isActive(name: QueueName): Promise<boolean> {
    const queue = this.getQueue(name);
    const count = await queue.getActiveCount();
    return count > 0;
  }

  async isPaused(name: QueueName): Promise<boolean> {
    return this.getQueue(name).isPaused();
  }

  async hasWaitingLiveTranscription(): Promise<boolean> {
    const queue = this.getQueue(QueueName.VideoTranscription);
    if (await queue.isPaused()) {
      return false;
    }
    const counts = await queue.getCountsPerPriority([LIVE_VIDEO_TRANSCRIPTION_PRIORITY]);
    return (counts[LIVE_VIDEO_TRANSCRIPTION_PRIORITY] ?? 0) > 0;
  }

  pause(name: QueueName) {
    return this.getQueue(name).pause();
  }

  resume(name: QueueName) {
    return this.getQueue(name).resume();
  }

  empty(name: QueueName) {
    return this.getQueue(name).drain();
  }

  async clear(name: QueueName, type: QueueCleanType) {
    const queue = this.getQueue(name);
    let total = 0;
    let removed: string[];
    do {
      removed = await queue.clean(0, JOBS_CLEAN_BATCH_SIZE, type);
      total += removed.length;
    } while (removed.length === JOBS_CLEAN_BATCH_SIZE);

    return total;
  }

  async getJobCounts(name: QueueName): Promise<JobCounts> {
    // Priority-enqueued jobs live in BullMQ's 'prioritized' zset, not the 'wait'
    // list, so they must be folded into 'waiting' for dashboards/ETAs to see the
    // true backlog.
    const counts = (await this.getQueue(name).getJobCounts(
      'active',
      'completed',
      'failed',
      'delayed',
      'waiting',
      'prioritized',
    )) as unknown as JobCounts & { prioritized: number };
    return { ...counts, waiting: counts.waiting + counts.prioritized };
  }

  async recordAiInterpretationCompletion(
    assetId: string,
    runKey: string,
    lane: AiInterpretationLane,
    completedAt = new Date(),
  ): Promise<void> {
    const client = await this.getRedisClient();
    const key = AI_INTERPRETATION_COMPLETIONS_KEYS[lane];
    await client.zadd(key, completedAt.getTime(), `${completedAt.getTime()}:${assetId}:${runKey}`);
    await client.pexpire(key, AI_INTERPRETATION_RATE_WINDOW_MS * 2);
  }

  /** Completions per minute over the trailing rate window, for one lane. */
  async getAiInterpretationCompletionRate(lane: AiInterpretationLane, now = new Date()): Promise<number> {
    const client = await this.getRedisClient();
    const key = AI_INTERPRETATION_COMPLETIONS_KEYS[lane];
    const windowStart = now.getTime() - AI_INTERPRETATION_RATE_WINDOW_MS;
    await client.zremrangebyscore(key, '-inf', `(${windowStart}`);
    const count = await client.zcount(key, windowStart, '+inf');
    return count / AI_INTERPRETATION_RATE_WINDOW_MINUTES;
  }

  async getVoiceIsolationBackfillCursor(): Promise<string | undefined> {
    const client = await this.getRedisClient();
    return (await client.get(VOICE_ISOLATION_BACKFILL_CURSOR_KEY)) ?? undefined;
  }

  /** Null clears the cursor, so the next sweep starts from the library head. */
  async setVoiceIsolationBackfillCursor(cursor: string | null): Promise<void> {
    const client = await this.getRedisClient();
    if (cursor === null) {
      await client.del(VOICE_ISOLATION_BACKFILL_CURSOR_KEY);
      return;
    }
    await client.set(VOICE_ISOLATION_BACKFILL_CURSOR_KEY, cursor);
  }

  // BullMQ 6 exposes the shared Redis connection through its backend.
  private getRedisClient(): Promise<Redis> {
    return this.getQueue(QueueName.ImageInterpretation).getBackend().client as unknown as Promise<Redis>;
  }

  private getQueueName(name: JobName) {
    return (this.handlers[name] as JobMapItem).queueName;
  }

  async queueAll(items: JobItem[]): Promise<void> {
    if (items.length === 0) {
      return;
    }

    const promises = [];
    const itemsByQueue = {} as Record<string, (JobItem & { data: any; options: JobsOptions | undefined })[]>;
    for (const item of items) {
      const queueName = this.getQueueName(item.name);
      const job = {
        name: item.name,
        data: item.data || {},
        options: this.getJobOptions(item) || undefined,
      } as JobItem & { data: any; options: JobsOptions | undefined };

      if (job.options?.jobId || job.options?.deduplication) {
        // need to use add() instead of addBulk() for jobId/deduplication to take effect
        if (await this.promoteInterpretationJob(item)) {
          continue;
        }
        promises.push(this.getQueue(queueName).add(item.name, item.data, job.options));
      } else {
        itemsByQueue[queueName] ||= [];
        itemsByQueue[queueName].push(job);
      }
    }

    for (const [queueName, jobs] of Object.entries(itemsByQueue)) {
      const queue = this.getQueue(queueName as QueueName);
      promises.push(queue.addBulk(jobs));
    }

    await Promise.all(promises);
  }

  async queue(item: JobItem): Promise<void> {
    return this.queueAll([item]);
  }

  /**
  Tier-1 "interpret now" for an asset that is already queued (e.g. by the bulk
  script): the bare-assetId job id is deterministic, so a plain add() would be
  dropped as a duplicate and the photo would stay behind the backlog. Re-score
  the waiting job to priority 1 instead. Jobs in any other state (active,
  completed, failed) are left alone — the follow-up add() no-ops on those
  duplicates exactly as before.
  */
  private async promoteInterpretationJob(item: JobItem): Promise<boolean> {
    if (item.name !== JobName.AssetInterpretImage || item.data.priority !== 1) {
      return false;
    }
    const jobId = item.data.runKey ? createAiInterpretationJobId(item.data.id, item.data.runKey) : item.data.id;
    const job = await this.getQueue(QueueName.ImageInterpretation).getJob(jobId);
    if (!job) {
      return false;
    }
    // BullMQ's declared JobState omits 'paused', but getState can return it.
    const state = (await job.getState()) as string;
    if (!['waiting', 'prioritized', 'paused'].includes(state)) {
      return false;
    }
    await job.changePriority({ priority: item.data.priority });
    this.logger.log(`Promoted queued AI interpretation job ${jobId} to priority ${item.data.priority}`);
    return true;
  }

  async waitForQueueCompletion(...queues: QueueName[]): Promise<void> {
    const getPending = async () => {
      const results = await Promise.all(queues.map(async (name) => ({ pending: await this.isActive(name), name })));
      return results.filter(({ pending }) => pending).map(({ name }) => name);
    };

    let pending = await getPending();

    while (pending.length > 0) {
      this.logger.verbose(`Waiting for ${pending[0]} queue to stop...`);
      await setTimeout(1000);
      pending = await getPending();
    }
  }

  async searchJobs(name: QueueName, dto: QueueJobSearchDto): Promise<QueueJobResponseDto[]> {
    const jobs = await this.getQueue(name).getJobs(dto.status ?? Object.values(QueueJobStatus), 0, 1000);
    return jobs.map((job) => {
      const { id, name, timestamp, data } = job;
      return { id, name: name as JobName, timestamp, data };
    });
  }

  async jobExists(queue: QueueName, jobId: string): Promise<boolean> {
    return (await this.getQueue(queue).getJob(jobId)) !== undefined;
  }

  private getJobOptions(item: JobItem): JobsOptions | null {
    switch (item.name) {
      case JobName.NotifyAlbumUpdate: {
        return {
          jobId: `${item.data.id}/${item.data.recipientId}`,
          delay: item.data?.delay,
        };
      }
      case JobName.StorageTemplateMigrationSingle: {
        return { jobId: item.data.id };
      }
      case JobName.PersonGenerateThumbnail: {
        return { priority: 1 };
      }
      case JobName.FacialRecognitionQueueAll: {
        return { deduplication: { id: JobName.FacialRecognitionQueueAll } };
      }
      case JobName.VideoFaceRematch: {
        return { deduplication: { id: JobName.VideoFaceRematch } };
      }
      case JobName.FacialRecognition: {
        // Recurring silent DB connection deaths used to kill in-flight
        // recognition jobs outright; attempts:1 meant those faces were dropped
        // until the next queue sweep. Retry transient failures with backoff —
        // handleRecognizeFaces is idempotent (assigned faces skip, person
        // updates converge) and the withLock timeout bounds each attempt.
        return { attempts: 3, backoff: { type: 'exponential', delay: 10_000 } };
      }
      case JobName.VersionCheck: {
        return { deduplication: { id: JobName.VersionCheck } };
      }
      case JobName.DatabaseBackup: {
        return { deduplication: { id: JobName.DatabaseBackup } };
      }
      case JobName.PdfProcess: {
        return {
          jobId: item.data.id,
          attempts: 3,
          backoff: { type: 'exponential', delay: 5000 },
        };
      }
      case JobName.PdfProcessQueueAll: {
        return { jobId: JobName.PdfProcessQueueAll };
      }
      case JobName.AssetInterpretImage:
      case JobName.AssetInterpretImagePublic: {
        return {
          jobId: item.data.runKey ? createAiInterpretationJobId(item.data.id, item.data.runKey) : item.data.id,
          priority: item.data.priority,
          delay: item.data.delayMs,
        };
      }
      case JobName.AssetInterpretationReconcile: {
        return { deduplication: { id: JobName.AssetInterpretationReconcile } };
      }
      case JobName.AssetGeoGuess: {
        // Don't let a queued automatic preview swallow an explicit request.
        return { jobId: `geo-guess-${item.data.id}`, priority: 1, removeOnComplete: true, removeOnFail: true };
      }
      case JobName.AssetGeolocate: {
        // Deduped by assetId (jobId) so a live trigger and a backfill cannot
        // both hold the same asset; the tier rides BullMQ priority. Failed
        // jobs are dropped rather than retained: a lingering failed job would
        // permanently swallow every future queue attempt for that assetId.
        return {
          jobId: item.data.id,
          priority: item.data.priority,
          attempts: 3,
          removeOnFail: true,
          backoff: { type: 'exponential', delay: 10_000 },
        };
      }
      case JobName.AssetGeolocationQueueAll: {
        return { deduplication: { id: JobName.AssetGeolocationQueueAll } };
      }
      case JobName.AssetOrientationSuggestion: {
        // Deduped by assetId so an upload trigger and a backfill cannot both
        // hold the same asset in flight; the tier rides BullMQ priority.
        // Failed jobs are dropped rather than retained (unlike the global
        // removeOnFail default): a lingering failed job would permanently
        // swallow every future queue attempt for that assetId. Failures are
        // stateless here — nothing is persisted until inference succeeds.
        return {
          jobId: item.data.id,
          priority: item.data.priority,
          attempts: 3,
          removeOnFail: true,
          backoff: { type: 'exponential', delay: 5000 },
        };
      }
      case JobName.AssetOrientationSuggestionQueueAll: {
        return { jobId: JobName.AssetOrientationSuggestionQueueAll };
      }
      case JobName.SendAiInterpretationDiscordAlert: {
        return {
          jobId: `discord/${item.data.assetId}/${item.data.runKey}`,
          attempts: 5,
          backoff: { type: 'exponential', delay: 5000 },
        };
      }
      case JobName.AiInterpretSearchSync: {
        // Embedding endpoint outages retry with backoff; once attempts are
        // exhausted the reconcile sweep re-covers the missing row anyway.
        return {
          attempts: 3,
          backoff: { type: 'exponential', delay: 10_000 },
        };
      }
      case JobName.AiInterpretSearchReconcile: {
        return { deduplication: { id: JobName.AiInterpretSearchReconcile } };
      }
      case JobName.TranscriptionReconcile: {
        return { deduplication: { id: JobName.TranscriptionReconcile } };
      }
      case JobName.VoiceIsolationBackfill: {
        // One sweep per hour/trigger; the admin endpoint nudges the same job.
        return { deduplication: { id: JobName.VoiceIsolationBackfill } };
      }
      case JobName.TranscriptIndexSync: {
        // Pure DB work; retry transient lock conflicts.
        return { jobId: item.data.id, attempts: 3, backoff: { type: 'exponential', delay: 5000 } };
      }
      case JobName.TranscriptIndexReconcile: {
        return { deduplication: { id: JobName.TranscriptIndexReconcile } };
      }
      case JobName.AssetTranscribeVideo: {
        // One job per asset (jobId dedup). Sidecar outages retry with backoff;
        // chunked progress makes every retry resume instead of restarting.
        // Failed jobs are dropped rather than retained: durable failure state
        // (and the 24h retry cooldown / terminal media-error gate) lives in
        // asset_metadata, whereas a retained failed job with jobId = assetId
        // permanently swallows every later queue() call for that asset.
        return {
          jobId: item.data.id,
          priority: item.data.priority,
          attempts: 3,
          removeOnFail: true,
          backoff: { type: 'exponential', delay: 10_000 },
        };
      }
      default: {
        return null;
      }
    }
  }

  private getQueue(queue: QueueName): Queue {
    return this.moduleRef.get<Queue>(getQueueToken(queue), { strict: false });
  }

  /** @deprecated */
  // todo: remove this when asset notifications no longer need it.
  public async removeJob(name: JobName, jobID: string): Promise<void> {
    const existingJob = await this.getQueue(this.getQueueName(name)).getJob(jobID);
    if (existingJob) {
      await existingJob.remove();
    }
  }
}
