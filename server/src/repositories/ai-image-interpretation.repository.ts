import { Injectable } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import {
  AiInterpretationDocument,
  AiInterpretationDocumentSchema,
  AiInterpretationError,
  AiInterpretationInput,
  AiInterpretationMetrics,
  AiInterpretationRun,
  MuseInterpretationResult,
} from 'src/dtos/ai-image-interpretation.dto.js';
import { AssetMetadataKey, AssetType, AssetVisibility } from 'src/enum.js';
import { DB } from 'src/schema/index.js';
import { createAiInterpretationRunKey, interpretationRetryDelayMs } from 'src/utils/ai-image-interpretation.js';

export type AiInterpretationIdentity = {
  model: string;
  quant: string;
  promptVersion: string;
};

export type AiInterpretationClaimOptions = {
  trigger?: 'upload' | 'manual-public' | 'script';
};

export type AiInterpretationClaim =
  | { alreadyExists: true; runKey: string; run: AiInterpretationRun }
  | { alreadyExists: false; runKey: string; run: AiInterpretationRun };

export type AiInterpretationCopySource = {
  assetId: string;
  runKey: string;
  result: MuseInterpretationResult;
  input?: AiInterpretationInput;
  model: string;
  quant: string;
  promptVersion: string;
};

@Injectable()
export class AiImageInterpretationRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  async get(assetId: string): Promise<AiInterpretationDocument | null> {
    const row = await this.db
      .selectFrom('asset_metadata')
      .select('value')
      .where('assetId', '=', assetId)
      .where('key', '=', AssetMetadataKey.AiInterpretationV1)
      .executeTakeFirst();

    return row ? this.parseDocument(row.value) : null;
  }

  async claim(
    assetId: string,
    identity: AiInterpretationIdentity,
    requestedAt = new Date(),
    options?: AiInterpretationClaimOptions,
  ): Promise<AiInterpretationClaim> {
    const runKey = createAiInterpretationRunKey(identity.model, identity.quant, identity.promptVersion);
    const run: AiInterpretationRun = {
      ...identity,
      status: 'queued',
      trigger: options?.trigger ?? 'upload',
      requestedAt: requestedAt.toISOString(),
    };

    return this.db.transaction().execute(async (tx) => {
      await this.lockFirstInsert(tx, assetId);
      const existing = await this.getLocked(tx, assetId);
      const document = existing ?? { schemaVersion: 1 as const, runs: {} };
      const existingRun = document.runs[runKey];
      if (existingRun) {
        // A failed run never blocks a new trigger: the claim resets it to
        // `queued` (preserving the attempt history) so manual interpretations
        // and upload-driven retries stay possible. Queued, running, and
        // completed runs remain single-delivery.
        if (existingRun.status !== 'failed') {
          return { alreadyExists: true, runKey, run: existingRun };
        }

        const requeued: AiInterpretationRun = {
          ...existingRun,
          status: 'queued',
          trigger: options?.trigger ?? existingRun.trigger,
          requestedAt: requestedAt.toISOString(),
          startedAt: undefined,
          nextAttemptAt: undefined,
        };
        document.runs[runKey] = requeued;
        await this.save(tx, assetId, document);
        return { alreadyExists: false, runKey, run: requeued };
      }

      document.runs[runKey] = run;
      await this.save(tx, assetId, document);
      return { alreadyExists: false, runKey, run };
    });
  }

  async transitionToRunning(assetId: string, runKey: string, startedAt = new Date()): Promise<boolean> {
    const next = await this.updateRun(assetId, runKey, (run) => {
      if (run.status !== 'queued') {
        return;
      }

      return { ...run, status: 'running', startedAt: startedAt.toISOString() };
    });
    return next !== null;
  }

  async complete(
    assetId: string,
    runKey: string,
    input: AiInterpretationInput,
    result: MuseInterpretationResult,
    metrics: AiInterpretationMetrics,
    served?: { model: string; quant: string },
    finishedAt = new Date(),
  ): Promise<boolean> {
    const next = await this.updateRun(assetId, runKey, (run) => {
      if (run.status !== 'running') {
        return;
      }

      // The claim records the configured identity; `served` overwrites it with
      // what actually generated this result (a hybrid-proxy router backend), so
      // provenance surfaces (record, Discord, detail panel) name the true model.
      const identity =
        served && (served.model !== run.model || served.quant !== run.quant)
          ? { model: served.model, quant: served.quant }
          : {};

      return {
        ...run,
        ...identity,
        status: 'completed',
        finishedAt: finishedAt.toISOString(),
        input,
        result,
        metrics,
        error: undefined,
        nextAttemptAt: undefined,
      };
    });
    return next !== null;
  }

  // A duplicate sibling with a completed run makes the LLM call redundant: the
  // group members show the same visual content, so the result can be copied.
  // Same-identity runs (same model/quant/promptVersion) win over more recent
  // ones so the copied result stays semantically aligned with the claiming run.
  async findCopySource(assetId: string, runKey: string): Promise<AiInterpretationCopySource | null> {
    const asset = await this.db.selectFrom('asset').select('duplicateId').where('id', '=', assetId).executeTakeFirst();
    if (!asset?.duplicateId) {
      return null;
    }

    const rows = await this.db
      .selectFrom('asset_metadata')
      .select(['asset_metadata.assetId', 'asset_metadata.value'])
      .innerJoin('asset', 'asset.id', 'asset_metadata.assetId')
      .where('asset.duplicateId', '=', asset.duplicateId)
      .where('asset.deletedAt', 'is', null)
      .where('asset_metadata.key', '=', AssetMetadataKey.AiInterpretationV1)
      .where('asset_metadata.assetId', '!=', assetId)
      .execute();

    const pick = (
      best: (AiInterpretationCopySource & { finishedAt: string }) | null,
      candidate: AiInterpretationCopySource & { finishedAt: string },
    ) => (!best || candidate.finishedAt > best.finishedAt ? candidate : best);

    let sameIdentity: (AiInterpretationCopySource & { finishedAt: string }) | null = null;
    let mostRecent: (AiInterpretationCopySource & { finishedAt: string }) | null = null;
    for (const row of rows) {
      let document: AiInterpretationDocument;
      try {
        document = this.parseDocument(row.value);
      } catch {
        continue;
      }

      for (const [sourceRunKey, run] of Object.entries(document.runs)) {
        if (run.status !== 'completed' || !run.result) {
          continue;
        }

        const candidate: AiInterpretationCopySource & { finishedAt: string } = {
          assetId: row.assetId,
          runKey: sourceRunKey,
          result: run.result,
          input: run.input,
          model: run.model,
          quant: run.quant,
          promptVersion: run.promptVersion,
          finishedAt: run.finishedAt ?? run.requestedAt,
        };
        mostRecent = pick(mostRecent, candidate);
        if (sourceRunKey === runKey) {
          sameIdentity = pick(sameIdentity, candidate);
        }
      }
    }

    const source = sameIdentity ?? mostRecent;
    if (!source) {
      return null;
    }

    const { finishedAt: _, ...copySource } = source;
    return copySource;
  }

  async completeCopy(
    assetId: string,
    runKey: string,
    source: AiInterpretationCopySource,
    metrics: AiInterpretationMetrics,
    finishedAt = new Date(),
  ): Promise<boolean> {
    const next = await this.updateRun(assetId, runKey, (run) => {
      if (run.status !== 'running') {
        return;
      }

      return {
        ...run,
        // The copy carries the source run's result, so its identity follows the
        // model that actually generated that result (the source's served
        // attribution), not the request-hint identity this run was claimed
        // under.
        ...((run.model !== source.model || run.quant !== source.quant) && { model: source.model, quant: source.quant }),
        status: 'completed',
        finishedAt: finishedAt.toISOString(),
        input: source.input,
        result: source.result,
        metrics,
        copiedFrom: {
          assetId: source.assetId,
          runKey: source.runKey,
          model: source.model,
          quant: source.quant,
          promptVersion: source.promptVersion,
          copiedAt: finishedAt.toISOString(),
        },
        error: undefined,
        nextAttemptAt: undefined,
      };
    });
    return next !== null;
  }

  async fail(
    assetId: string,
    runKey: string,
    error: AiInterpretationError,
    metrics?: AiInterpretationMetrics,
    input?: AiInterpretationInput,
    finishedAt = new Date(),
  ): Promise<AiInterpretationRun | null> {
    return this.updateRun(assetId, runKey, (run) => {
      if (run.status === 'completed' || run.status === 'failed') {
        return;
      }

      const attempts = (run.attempts ?? 0) + 1;
      return {
        ...run,
        status: 'failed',
        finishedAt: finishedAt.toISOString(),
        input,
        error,
        metrics,
        result: undefined,
        attempts,
        nextAttemptAt: new Date(finishedAt.getTime() + interpretationRetryDelayMs(attempts)).toISOString(),
      };
    });
  }

  async requeue(assetId: string, runKey: string, requestedAt = new Date()): Promise<boolean> {
    const next = await this.updateRun(assetId, runKey, (run) => {
      if (run.status !== 'failed') {
        return;
      }

      return {
        ...run,
        status: 'queued',
        requestedAt: requestedAt.toISOString(),
        startedAt: undefined,
        nextAttemptAt: undefined,
      };
    });
    return next !== null;
  }

  async findDueRetries(
    cutoff: Date,
  ): Promise<
    Array<{ assetId: string; runKey: string; assetCreatedAt: Date; assetType: AssetType; promptVersion: string }>
  > {
    const rows = await this.db
      .selectFrom('asset_metadata')
      .innerJoin('asset', 'asset.id', 'asset_metadata.assetId')
      .select(['asset_metadata.assetId', 'asset_metadata.value', 'asset.createdAt', 'asset.type'])
      .where('asset_metadata.key', '=', AssetMetadataKey.AiInterpretationV1)
      // Deliver refuses trashed (the job fetch filters deletedAt) and hidden
      // assets outright, so retrying their runs is guaranteed preview_missing
      // churn; leaving them failed keeps the retry past-due, and the next
      // pass picks them back up after a restore or un-hide.
      .where('asset.deletedAt', 'is', null)
      .where('asset.visibility', '!=', AssetVisibility.Hidden)
      .execute();

    const due: Array<{
      assetId: string;
      runKey: string;
      assetCreatedAt: Date;
      assetType: AssetType;
      promptVersion: string;
    }> = [];
    for (const row of rows) {
      const document = this.parseDocument(row.value);
      for (const [runKey, run] of Object.entries(document.runs)) {
        if (run.status === 'failed' && run.nextAttemptAt && new Date(run.nextAttemptAt) <= cutoff) {
          due.push({
            assetId: row.assetId,
            runKey,
            assetCreatedAt: row.createdAt,
            assetType: row.type,
            promptVersion: run.promptVersion,
          });
        }
      }
    }

    return due;
  }

  async failStale(
    runningCutoff: Date,
    hasPendingJob: (assetId: string, runKey: string) => Promise<boolean>,
    finishedAt = new Date(),
  ): Promise<number> {
    const rows = await this.db
      .selectFrom('asset_metadata')
      .select(['assetId', 'value'])
      .where('key', '=', AssetMetadataKey.AiInterpretationV1)
      .execute();

    let count = 0;
    for (const row of rows) {
      const document = this.parseDocument(row.value);
      for (const [runKey, run] of Object.entries(document.runs)) {
        // Running runs hang only when the worker died mid-inference. Queued
        // runs legitimately wait behind a busy queue however long the backlog
        // takes, so they are only failed once their BullMQ job is actually
        // gone (e.g. queue state wiped) — nothing else would ever deliver them.
        const isStale = run.status === 'running' && new Date(run.startedAt ?? run.requestedAt) < runningCutoff;
        const isOrphaned = !isStale && run.status === 'queued' && !(await hasPendingJob(row.assetId, runKey));
        if (!isStale && !isOrphaned) {
          continue;
        }
        const updated = await this.fail(
          row.assetId,
          runKey,
          isStale
            ? { code: 'stale_run', message: 'Interpretation run expired before completion' }
            : { code: 'job_lost', message: 'Interpretation job was lost before delivery' },
          undefined,
          undefined,
          finishedAt,
        );
        count += updated ? 1 : 0;
      }
    }

    return count;
  }

  private async updateRun(
    assetId: string,
    runKey: string,
    update: (run: AiInterpretationRun) => AiInterpretationRun | undefined,
  ): Promise<AiInterpretationRun | null> {
    return this.db.transaction().execute(async (tx) => {
      const document = await this.getLocked(tx, assetId);
      const current = document?.runs[runKey];
      if (!document || !current) {
        return null;
      }

      const next = update(current);
      if (!next) {
        return null;
      }

      document.runs[runKey] = next;
      await this.save(tx, assetId, document);
      return next;
    });
  }

  private async lockFirstInsert(tx: Kysely<DB>, assetId: string): Promise<void> {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${assetId}:${AssetMetadataKey.AiInterpretationV1}`}, 0))`.execute(
      tx,
    );
  }

  private getLocked(tx: Kysely<DB>, assetId: string) {
    return tx
      .selectFrom('asset_metadata')
      .select('value')
      .where('assetId', '=', assetId)
      .where('key', '=', AssetMetadataKey.AiInterpretationV1)
      .forUpdate()
      .executeTakeFirst()
      .then((row) => (row ? this.parseDocument(row.value) : null));
  }

  private async save(tx: Kysely<DB>, assetId: string, document: AiInterpretationDocument): Promise<void> {
    await tx
      .insertInto('asset_metadata')
      .values({ assetId, key: AssetMetadataKey.AiInterpretationV1, value: document })
      .onConflict((oc) => oc.columns(['assetId', 'key']).doUpdateSet((eb) => ({ value: eb.ref('excluded.value') })))
      .execute();
  }

  private parseDocument(value: unknown): AiInterpretationDocument {
    return AiInterpretationDocumentSchema.parse(value);
  }
}
