import { createZodDto } from '@immich/nestjs-standard-schema/zod';
import z from 'zod';

const VideoTranscriptSegmentResponseSchema = z
  .object({
    startMs: z.int().nonnegative().describe('Segment start offset in milliseconds'),
    endMs: z.int().positive().describe('Segment end offset in milliseconds'),
    text: z.string().describe('Transcribed speech text'),
  })
  .describe('Single speech transcript segment')
  .meta({ id: 'VideoTranscriptSegmentResponseDto' });

export const VideoTranscriptResponseSchema = z
  .object({
    language: z.string().nullish().default(null).describe('Detected language code (ISO 639-1), if known'),
    segments: z.array(VideoTranscriptSegmentResponseSchema).describe('Ordered speech transcript segments'),
  })
  .describe('Sanitized speech transcript for a video asset')
  .meta({ id: 'VideoTranscriptResponseDto' });

export class VideoTranscriptResponseDto extends createZodDto(VideoTranscriptResponseSchema) {}
