import { Mocked, vitest } from 'vitest';
import { MediaRepository } from 'src/repositories/media.repository.js';
import type { RepositoryInterface } from 'src/types.js';

export const newMediaRepositoryMock = (): Mocked<RepositoryInterface<MediaRepository>> => {
  return {
    generateThumbnail: vitest.fn().mockImplementation(() => Promise.resolve()),
    grabVideoFrame: vitest.fn().mockResolvedValue(0),
    grabVideoFrameBurst: vitest.fn().mockResolvedValue([]),
    getVideoStreamDurationMs: vitest.fn().mockResolvedValue(null),
    extractVideoFrames: vitest.fn().mockResolvedValue([]),
    extractVideoAudio: vitest.fn().mockResolvedValue(null),
    extractVideoAudioChunk: vitest.fn().mockResolvedValue('/tmp/audio-chunk.wav'),
    extractVideoFingerprintData: vitest.fn().mockResolvedValue({ frames: [], audio: null }),
    writeExif: vitest.fn().mockImplementation(() => Promise.resolve()),
    copyTagGroup: vitest.fn().mockImplementation(() => Promise.resolve()),
    generateThumbhash: vitest.fn().mockResolvedValue(Buffer.from('')),
    decodeImage: vitest.fn().mockResolvedValue({ [Symbol.dispose]: vitest.fn() }),
    getEmbeddedImages: vitest.fn().mockResolvedValue([]),
    probe: vitest.fn(),
    probePackets: vitest.fn().mockResolvedValue({
      totalDuration: 0,
      packetCount: 0,
      outputFrames: 0,
      keyframePts: [],
      keyframeAccDuration: [],
      keyframeOwnDuration: [],
    }),
    transcode: vitest.fn(),
    getVideoFrame: vitest.fn().mockResolvedValue(Buffer.from('')),
    getImageMetadata: vitest.fn().mockResolvedValue({ width: 0, height: 0 }),
  };
};
