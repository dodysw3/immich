import { parentPort } from 'node:worker_threads';
import { computeLaplacianVariance } from 'src/utils/video-face.js';

type LaplacianMessage = {
  id: number;
  jobs: { luma: Buffer; width: number; height: number; tileGrid?: number }[];
};

const port = parentPort;
if (!port) {
  process.exit(1);
}

port.on('message', (msg: LaplacianMessage) => {
  const scores = msg.jobs.map((job) => computeLaplacianVariance(job.luma, job.width, job.height, job.tileGrid));
  port.postMessage({ id: msg.id, scores });
});
