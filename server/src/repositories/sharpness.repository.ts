import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { computeLaplacianVariance } from 'src/utils/video-face.js';

export type LaplacianJob = { luma: Buffer; width: number; height: number; tileGrid?: number };

/**
All video-face scan jobs share the microservices' single worker thread, and the
pure-JS Laplacian scoring of burst candidates (up to 5 per sampled frame at
360px) plus per-detection face crops is enough pixel math to pace the whole
queue: at concurrency 24 the thread sat at ~60% while ffmpeg, disk, ML and
Postgres were all idle, and per-frame wall time inflated 5x (measured
2026-12-05). This pool runs the scoring on dedicated threads instead, keeping
the exact same math (and therefore sharpness values) as the inline call.
Falls back to inline computation in tests or if the worker file is missing.
*/
const POOL_SIZE = 4;

type Pending = { resolve: (scores: number[]) => void; reject: (error: Error) => void };

class SharpnessPool {
  private workers: { worker: Worker; outstanding: number }[] = [];
  private pending = new Map<number, Pending>();
  private seq = 0;
  private disabled = process.env.NODE_ENV === 'test';

  async score(jobs: LaplacianJob[]): Promise<number[]> {
    if (jobs.length === 0) {
      return [];
    }

    if (this.disabled) {
      return jobs.map((job) => computeLaplacianVariance(job.luma, job.width, job.height, job.tileGrid));
    }

    if (this.workers.length === 0) {
      this.spawn();
      if (this.workers.length === 0) {
        this.disabled = true;
        return jobs.map((job) => computeLaplacianVariance(job.luma, job.width, job.height, job.tileGrid));
      }
    }

    // least-outstanding first; the message payload is cloned, not transferred,
    // so a fallback after a worker failure can still recompute inline
    let entry = this.workers[0];
    for (const other of this.workers) {
      if (other.outstanding < entry.outstanding) {
        entry = other;
      }
    }
    const id = ++this.seq;
    entry.outstanding++;

    try {
      return await new Promise<number[]>((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        entry.worker.postMessage({ id, jobs });
      });
    } catch {
      this.disabled = true;
      this.rejectAll(new Error('sharpness pool disabled'));
      return jobs.map((job) => computeLaplacianVariance(job.luma, job.width, job.height, job.tileGrid));
    } finally {
      entry.outstanding--;
    }
  }

  private spawn() {
    const workerFile = join(dirname(import.meta.filename), 'sharpness.worker.js');
    if (!existsSync(workerFile)) {
      this.disabled = true;
      return;
    }

    for (let i = 0; i < POOL_SIZE; i++) {
      const worker = new Worker(workerFile);
      const entry = { worker, outstanding: 0 };

      worker.on('message', (msg: { id: number; scores: number[] }) => {
        const pending = this.pending.get(msg.id);
        if (!pending) {
          return;
        }
        this.pending.delete(msg.id);
        pending.resolve(msg.scores);
      });
      worker.on('error', (error: Error) => this.disableAndReject(error));
      worker.on('exit', () => {
        if (this.pending.size === 0) {
          return;
        }
        this.disableAndReject(new Error('sharpness worker exited'));
      });
      this.workers.push(entry);
    }
  }
  private disableAndReject(error: Error) {
    if (this.disabled) {
      return;
    }
    this.disabled = true;
    this.rejectAll(error);
  }

  private rejectAll(error: Error) {
    for (const pending of this.pending.values()) {
      pending.reject(error);
    }
    this.pending.clear();
    this.workers = [];
  }
}

export const sharpnessPool = new SharpnessPool();
