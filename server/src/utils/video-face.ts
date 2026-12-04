// Pure video-face discovery core: sampling plans, within-video identity
// grouping, and consolidation. No I/O — the scan job and the dry-run CLI both
// drive these functions. Deterministic: same inputs and config produce the
// same outputs.

export interface VideoFaceScanConfig {
  // analyzed-frame cap per run
  framesBudget: number;
  // never bisect or sample below this spacing
  minGapMs: number;
  // consecutive samples with no new identity (and all gaps < minGapMs) that end a run early
  saturation: number;
  // within-video grouping threshold (cosine distance); 0.55 is the
  // cross-video-verified default — 0.6 + exemplar merge false-merges on 480p
  groupThreshold: number;
  // second-stage merge of clusters whose best exemplars are within threshold
  exemplarMerge: boolean;
  // crowd guard: max identities kept per video (best N by quality)
  identitiesCap: number;
  // cumulative wall-clock deadline per run, including decode
  deadlineMs: number;
  // detection gates
  minScore: number;
  minFaceSizePx: number;
  // single-sighting identities below this quality are flagged, not published
  singleSightingMinPx: number;
  singleSightingMinScore: number;
  // blur-aware sampling: lookahead window per sample slot (0 disables the burst
  // and falls back to the single-frame grab), candidate spacing, and cap
  sharpnessWindowMs: number;
  sharpnessStepMs: number;
  sharpnessMaxCandidates: number;
  // adaptive gap-bisection weights (used only when policy = 'adaptive')
  wDiff: number;
  wFace: number;
  wEmpty: number;
}

export const VIDEO_FACE_DEFAULT_CONFIG: VideoFaceScanConfig = {
  framesBudget: 32,
  minGapMs: 1500,
  saturation: 6,
  groupThreshold: 0.55,
  exemplarMerge: true,
  identitiesCap: 30,
  deadlineMs: 120_000,
  minScore: 0.5,
  minFaceSizePx: 22,
  singleSightingMinPx: 60,
  singleSightingMinScore: 0.8,
  sharpnessWindowMs: 1000,
  sharpnessStepMs: 200,
  sharpnessMaxCandidates: 5,
  wDiff: 3,
  wFace: 1.5,
  wEmpty: 0.7,
};

export type SampleReason = 'seed' | 'gap' | 'burst';

export interface SampledFrame {
  timeMs: number;
  reason: SampleReason;
  // detections accepted by the gates, embeddings normalized
  detections: VideoFaceDetectionCore;
}

export interface VideoFaceDetectionCore {
  score: number;
  sizePx: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  imageWidth: number;
  imageHeight: number;
  embedding: number[];
  // Laplacian-variance sharpness of the face crop (undefined = unknown; the
  // bench-parity caches have no pixel data, so it must stay optional)
  sharpness?: number;
}

export interface VideoFaceIdentity {
  identityKey: string;
  firstObservedMs: number;
  lastObservedMs: number;
  sightingCount: number;
  bestFrameMs: number;
  bestScore: number;
  bestSizePx: number;
  bestQuality: number;
  bestEmbedding: number[];
  flagged: boolean;
  droppedByCrowdGuard?: boolean;
  sightings: {
    timeMs: number;
    score: number;
    sizePx: number;
    sharpness?: number;
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    imageWidth: number;
    imageHeight: number;
  }[];
}

/** Uniform seed plan: budget frames at midpoint spacing across the timeline. */
export function planUniformSamples(durationMs: number, budget: number): { timeMs: number; reason: SampleReason }[] {
  const n = Math.max(1, Math.min(budget, Math.floor(durationMs / 1000) || 1));
  const points: { timeMs: number; reason: SampleReason }[] = [];
  for (let i = 0; i < n; i++) {
    points.push({ timeMs: Math.round((durationMs * (i + 0.5)) / n), reason: 'seed' });
  }
  return points;
}

export interface GapBisectState {
  sampled: { timeMs: number; identityKeys: Set<string> }[];
  durationMs: number;
}

/**
Adaptive gap bisection: next sample = midpoint of the highest-priority
unsampled gap. Priority = length x (signatures differ ? wDiff : 1) x
(gap has any faces ? wFace : wEmpty). Deterministic tie-break: earliest gap.
*/
export function nextSampleByGap(
  state: GapBisectState,
  cfg: VideoFaceScanConfig,
): { timeMs: number; reason: SampleReason } | null {
  const times = state.sampled.map((s) => s.timeMs).sort((a, b) => a - b);
  const bounds = [0, ...times, state.durationMs];
  let best: { mid: number; priority: number } | null = null;
  for (let i = 0; i < bounds.length - 1; i++) {
    const start = bounds[i];
    const end = bounds[i + 1];
    const length = end - start;
    if (length < 2 * cfg.minGapMs) {
      continue; // cannot fit a new sample with min spacing
    }
    // interior gaps sit between two sampled points; edge gaps against 0/duration
    const before = i > 0 ? state.sampled.find((s) => s.timeMs === start) : undefined;
    const after = i + 1 < bounds.length - 1 ? state.sampled.find((s) => s.timeMs === end) : undefined;
    const sigDiffers = before && after && !setsEqual(before.identityKeys, after.identityKeys) ? cfg.wDiff : 1;
    const anyFaces = before?.identityKeys.size || after?.identityKeys.size ? cfg.wFace : cfg.wEmpty;
    const priority = length * sigDiffers * anyFaces;
    const mid = Math.round((start + end) / 2);
    if (!best || priority > best.priority || (priority === best.priority && mid < best.mid)) {
      best = { mid, priority };
    }
  }
  return best ? { timeMs: best.mid, reason: 'gap' } : null;
}

/**
Saturation stop: last `saturation` samples contributed no new identity AND
every gap between consecutive samples is below minGapMs. Either condition
failing keeps the run going — new identities can appear at the very end of
the timeline (bench: 10 identities in the final 2.4s of a 23s video).
*/
export function shouldStopForSaturation(
  history: { timeMs: number; newIdentityKeys: string[] }[],
  cfg: VideoFaceScanConfig,
): boolean {
  if (history.length < cfg.saturation) {
    return false;
  }
  const tail = history.slice(-cfg.saturation);
  if (tail.some((s) => s.newIdentityKeys.length > 0)) {
    return false;
  }
  const times = history.map((s) => s.timeMs).sort((a, b) => a - b);
  const gaps = times.slice(1).map((t, i) => t - times[i]);
  return gaps.every((g) => g < cfg.minGapMs);
}

export interface GroupInput {
  timeMs: number;
  detections: VideoFaceDetectionCore[];
}

function normalize(embedding: number[]): number[] {
  const norm = Math.sqrt(embedding.reduce((sum, v) => sum + v * v, 0));
  return norm === 0 ? embedding : embedding.map((v) => v / norm);
}

export function cosineDistance(a: number[], b: number[]): number {
  let dot = 0;
  // eslint-disable-next-line unicorn/prefer-iterator-zip -- server TS lib types IteratorObject helpers but not the static Iterator.zip
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    dot += a[i] * b[i];
  }
  return 1 - dot;
}

interface WorkingIdentity {
  sum: number[];
  count: number;
  members: { timeMs: number; det: VideoFaceDetectionCore }[];
}

/**
Quality score for ranking sightings of an identity and deduplicating matched
identities. When face-crop sharpness is measured, scales size*score by
ln(e + sharpness) so motion-blurred boxes lose to crisp frames without letting
tiny noisy faces beat large sharp ones; degrades to size*score when sharpness
is absent (bench caches / unit tests without pixel data).
*/
export function exemplarQuality(det: { sizePx: number; score: number; sharpness?: number }): number {
  const base = det.sizePx * det.score;
  if (det.sharpness === undefined) {
    return base;
  }
  return base * Math.log(Math.E + Math.max(0, det.sharpness));
}

function regionLaplacianVariance(
  luma: Uint8Array,
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): number {
  let sum = 0;
  let sumSq = 0;
  let count = 0;
  for (let y = y0; y < y1; y++) {
    const row = y * width;
    for (let x = x0; x < x1; x++) {
      const i = row + x;
      const v = -4 * luma[i] + luma[i - width] + luma[i + width] + luma[i - 1] + luma[i + 1];
      sum += v;
      sumSq += v * v;
      count += 1;
    }
  }
  if (count === 0) {
    return 0;
  }
  const mean = sum / count;
  return Math.max(0, sumSq / count - mean * mean);
}

/**
3x3 Laplacian variance on a single-channel grayscale buffer. When `tileGrid` is
set (e.g. 4 for full video frames), splits the frame into a grid and averages
the top 25% sharpest tiles so a sharp close-up face on a smooth wall is not
outscored by a busier background while camera-pan blur still collapses all tiles.
*/
export function computeLaplacianVariance(
  luma: Uint8Array,
  width: number,
  height: number,
  tileGrid?: number,
): number {
  if (width < 3 || height < 3 || luma.length < width * height) {
    return 0;
  }
  const innerW = width - 2;
  const innerH = height - 2;
  if (!tileGrid || tileGrid <= 1 || innerW < tileGrid * 2 || innerH < tileGrid * 2) {
    return regionLaplacianVariance(luma, width, 1, 1, width - 1, height - 1);
  }
  const variances: number[] = [];
  for (let gy = 0; gy < tileGrid; gy++) {
    const y0 = 1 + Math.floor((gy * innerH) / tileGrid);
    const y1 = 1 + Math.floor(((gy + 1) * innerH) / tileGrid);
    for (let gx = 0; gx < tileGrid; gx++) {
      const x0 = 1 + Math.floor((gx * innerW) / tileGrid);
      const x1 = 1 + Math.floor(((gx + 1) * innerW) / tileGrid);
      variances.push(regionLaplacianVariance(luma, width, x0, y0, x1, y1));
    }
  }
  variances.sort((a, b) => b - a);
  const topCount = Math.max(1, Math.ceil(variances.length / 4));
  let total = 0;
  for (let i = 0; i < topCount; i++) {
    total += variances[i];
  }
  return total / topCount;
}

/**
Pick the closest sharp frame from a chronological burst of candidates: keeps
candidate 0 when it is already near the window peak (no temporal drift), or
otherwise advances to the earliest candidate on the sharp plateau.
*/
export function pickSharpCandidate<T extends { sharpness: number }>(
  candidates: T[],
  keepFirstRatio = 0.75,
  targetRatio = 0.85,
): T {
  if (candidates.length === 0) {
    throw new Error('pickSharpCandidate requires at least one candidate');
  }
  let maxSharpness = candidates[0].sharpness;
  for (let i = 1; i < candidates.length; i++) {
    if (candidates[i].sharpness > maxSharpness) {
      maxSharpness = candidates[i].sharpness;
    }
  }
  if (maxSharpness <= 0 || candidates[0].sharpness >= keepFirstRatio * maxSharpness) {
    return candidates[0];
  }
  const threshold = targetRatio * maxSharpness;
  for (const candidate of candidates) {
    if (candidate.sharpness >= threshold) {
      return candidate;
    }
  }
  return candidates[0];
}

export function median(values: number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
Group detections into within-video identities.

Greedy centroid clustering in chronological order; two detections from the
same decoded frame (same timeMs) never merge into one identity. Optional
second stage merges clusters whose best exemplars (max exemplarQuality) are
within the threshold — halves splits at 0.55 without false merges.
*/
export function groupDetections(frames: GroupInput[], cfg: VideoFaceScanConfig): VideoFaceIdentity[] {
  const identities: WorkingIdentity[] = [];

  const sorted = [...frames].sort((a, b) => a.timeMs - b.timeMs);
  for (const frame of sorted) {
    for (const det of frame.detections) {
      if (det.score < cfg.minScore || det.sizePx < cfg.minFaceSizePx) {
        continue;
      }
      const emb = normalize(det.embedding);
      let best: WorkingIdentity | null = null;
      let bestD = Infinity;
      for (const identity of identities) {
        if (identity.members.some((m) => m.timeMs === frame.timeMs)) {
          continue; // same-frame rule: one identity, one face per frame
        }
        const centroid = identity.sum.map((v) => v / identity.count);
        const d = cosineDistance(emb, centroid);
        if (!(d < bestD)) {
          continue;
        }

        bestD = d;
        best = identity;
      }
      if (best && bestD < cfg.groupThreshold) {
        best.sum = best.sum.map((v, i) => v + emb[i]);
        best.count += 1;
        best.members.push({ timeMs: frame.timeMs, det });
      } else {
        identities.push({ sum: emb, count: 1, members: [{ timeMs: frame.timeMs, det }] });
      }
    }
  }

  const exemplar = (identity: WorkingIdentity) => {
    let best = identity.members[0];
    let bestQ = exemplarQuality(best.det);
    for (const m of identity.members) {
      const q = exemplarQuality(m.det);
      if (!(q > bestQ)) {
        continue;
      }

      best = m;
      bestQ = q;
    }
    return best;
  };

  if (cfg.exemplarMerge) {
    let changed = true;
    while (changed) {
      changed = false;
      outer: for (let i = 0; i < identities.length; i++) {
        for (let j = i + 1; j < identities.length; j++) {
          // same-frame rule applies to the merge pass too: clusters that both
          // have a face from one frame are two different people
          const framesI = new Set(identities[i].members.map((m) => m.timeMs));
          if (identities[j].members.some((m) => framesI.has(m.timeMs))) {
            continue;
          }
          const a = exemplar(identities[i]);
          const b = exemplar(identities[j]);
          if (cosineDistance(normalize(a.det.embedding), normalize(b.det.embedding)) < cfg.groupThreshold) {
            identities[i] = {
              sum: identities[i].sum.map((v, k) => v + identities[j].sum[k]),
              count: identities[i].count + identities[j].count,
              members: [...identities[i].members, ...identities[j].members],
            };
            identities.splice(j, 1);
            changed = true;
            break outer;
          }
        }
      }
    }
  }

  const consolidated = identities.map((identity) => {
    const times = identity.members.map((m) => m.timeMs);
    const best = exemplar(identity);
    const singleSighting =
      identity.count === 1 && best.det.sizePx < cfg.singleSightingMinPx && best.det.score < cfg.singleSightingMinScore;
    return {
      identityKey: '', // assigned by caller (stable per asset)
      droppedByCrowdGuard: false,
      firstObservedMs: Math.min(...times),
      lastObservedMs: Math.max(...times),
      sightingCount: identity.count,
      bestFrameMs: best.timeMs,
      bestScore: best.det.score,
      bestSizePx: best.det.sizePx,
      bestQuality: exemplarQuality(best.det),
      bestEmbedding: normalize(best.det.embedding),
      flagged: singleSighting,
      sightings: identity.members
        .map((m) => ({
          timeMs: m.timeMs,
          score: m.det.score,
          sizePx: m.det.sizePx,
          sharpness: m.det.sharpness,
          x1: m.det.x1,
          y1: m.det.y1,
          x2: m.det.x2,
          y2: m.det.y2,
          imageWidth: m.det.imageWidth,
          imageHeight: m.det.imageHeight,
        }))
        .sort((a, b) => a.timeMs - b.timeMs),
    } satisfies VideoFaceIdentity;
  }) as VideoFaceIdentity[];

  // crowd guard: keep the best N by exemplar quality, drop the rest
  consolidated.sort((a, b) => b.bestQuality - a.bestQuality);
  for (let i = 0; i < consolidated.length; i++) {
    consolidated[i].droppedByCrowdGuard = i >= cfg.identitiesCap;
  }
  return consolidated.filter((c) => !c.droppedByCrowdGuard);
}

/**
Assign stable identity keys: order identities by first observation (then
quality) so the same video + config yields the same keys on re-run.
*/
export function assignIdentityKeys(identities: VideoFaceIdentity[]): VideoFaceIdentity[] {
  const sorted = [...identities].sort(
    (a, b) => a.firstObservedMs - b.firstObservedMs || b.bestQuality - a.bestQuality,
  );
  return sorted.map((identity, i) => ({ ...identity, identityKey: `v${i}` }));
}

/** sha256-ready stable stringification of the resolved config for hashing. */
export function configFingerprint(cfg: VideoFaceScanConfig, modelVersions: string): string {
  return JSON.stringify({ cfg: { ...cfg }, modelVersions });
}

function setsEqual(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) {
    return false;
  }
  for (const v of a) {
    if (!b.has(v)) {
      return false;
    }
  }
  return true;
}
