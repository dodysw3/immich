import { Injectable } from '@nestjs/common';
import { ExifDateTime, WriteTags, exiftool } from 'exiftool-vendored';
import ffmpeg, { FfprobeData, FfprobeStream } from 'fluent-ffmpeg';
import { camelCase, upperFirst } from 'lodash-es';
import { Duration } from 'luxon';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import sharp, { Sharp } from 'sharp';
import { ORIENTATION_TO_SHARP_ROTATION } from 'src/constants.js';
import { Exif } from 'src/database.js';
import { AssetEditActionItem } from 'src/dtos/editing.dto.js';
import {
  AacProfile,
  Av1Profile,
  ColorMatrix,
  ColorPrimaries,
  ColorTransfer,
  Colorspace,
  DvProfile,
  DvSignalCompatibility,
  H264Profile,
  HevcProfile,
  ImageEffort,
  ImageFormat,
  LogLevel,
  RawExtractedFormat,
} from 'src/enum.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import type {
  Bitmap,
  DecodeToBufferOptions,
  GenerateThumbhashOptions,
  GenerateThumbnailOptions,
  ImageDimensions,
  ProbeOptions,
  TranscodeCommand,
  TransformOptions,
  VideoInfo,
  VideoPacketInfo,
} from 'src/types.js';
import { handlePromiseError } from 'src/utils/misc.js';
import { createAffineMatrix } from 'src/utils/transform.js';

const probe = (input: string, options: string[]): Promise<FfprobeData> =>
  new Promise((resolve, reject) =>
    ffmpeg.ffprobe(input, options, (error, data) => (error ? reject(error) : resolve(data))),
  );

const pascalCase = (str: string) => upperFirst(camelCase(str.toLowerCase()));

const IMAGE_EFFORT: Partial<Record<ImageFormat, Record<ImageEffort, number>>> = {
  [ImageFormat.Jxl]: {
    [ImageEffort.Low]: 3,
    [ImageEffort.Medium]: 5,
    [ImageEffort.High]: 7,
    [ImageEffort.Max]: 9,
  },
  [ImageFormat.Webp]: {
    [ImageEffort.Low]: 2,
    [ImageEffort.Medium]: 4,
    [ImageEffort.High]: 5,
    [ImageEffort.Max]: 6,
  },
};

type ProgressEvent = {
  frames: number;
  currentFps: number;
  currentKbps: number;
  targetSize: number;
  timemark: string;
  percent?: number;
};

export type ExtractResult = {
  buffer: Buffer;
  format: RawExtractedFormat;
};

@Injectable()
export class MediaRepository {
  constructor(private logger: LoggingRepository) {
    this.logger.setContext(MediaRepository.name);
    // eslint-disable-next-line import-x/no-named-as-default-member
    sharp.concurrency(0);
    // eslint-disable-next-line import-x/no-named-as-default-member
    sharp.cache({ files: 0 });
  }

  /**

  @param input file path to the input image
  @returns ExtractResult if succeeded, or null if failed
  */
  async extract(input: string): Promise<ExtractResult | null> {
    for (const { tag, format } of [
      { tag: 'JpgFromRaw2', format: RawExtractedFormat.Jpeg },
      { tag: 'JpgFromRaw', format: RawExtractedFormat.Jpeg },
      { tag: 'PreviewJXL', format: RawExtractedFormat.Jxl },
      { tag: 'PreviewImage', format: RawExtractedFormat.Jpeg },
    ]) {
      try {
        const buffer = await exiftool.extractBinaryTagToBuffer(tag, input);
        this.logger.debug(`Successfully extracted ${tag} buffer from image`);
        return { buffer, format };
      } catch (error: any) {
        this.logger.debug(`Could not extract ${tag} buffer from image: ${error}`);
      }
    }
    return null;
  }

  async writeExif(tags: Partial<Exif>, output: string): Promise<boolean> {
    try {
      const tagsToWrite: WriteTags = {
        ExifImageWidth: tags.exifImageWidth,
        ExifImageHeight: tags.exifImageHeight,
        DateTimeOriginal: tags.dateTimeOriginal && ExifDateTime.fromMillis(tags.dateTimeOriginal.getTime()),
        ModifyDate: tags.modifyDate && ExifDateTime.fromMillis(tags.modifyDate.getTime()),
        TimeZone: tags.timeZone,
        GPSLatitude: tags.latitude,
        GPSLongitude: tags.longitude,
        ProjectionType: tags.projectionType,
        City: tags.city,
        Country: tags.country,
        Make: tags.make,
        Model: tags.model,
        LensModel: tags.lensModel,
        Fnumber: tags.fNumber?.toFixed(1),
        FocalLength: tags.focalLength?.toFixed(1),
        ISO: tags.iso,
        ExposureTime: tags.exposureTime,
        ProfileDescription: tags.profileDescription,
        ColorSpace: tags.colorspace,
        Rating: tags.rating === null ? 0 : tags.rating,
        // specially convert Orientation to numeric Orientation# for exiftool
        'Orientation#': tags.orientation ? Number(tags.orientation) : undefined,
      };

      await exiftool.write(output, tagsToWrite, {
        ignoreMinorErrors: true,
        writeArgs: ['-overwrite_original'],
      });
      return true;
    } catch (error: any) {
      this.logger.warn(`Could not write exif data to image: ${error.message}`);
      return false;
    }
  }

  async copyTagGroup(tagGroup: string, source: string, target: string): Promise<boolean> {
    try {
      await exiftool.write(
        target,
        {},
        {
          ignoreMinorErrors: true,
          writeArgs: ['-TagsFromFile', source, `-${tagGroup}:all>${tagGroup}:all`, '-overwrite_original'],
        },
      );
      return true;
    } catch (error: any) {
      this.logger.warn(`Could not copy tag data to image: ${error.message}`);
      return false;
    }
  }

  async decodeImage(input: string | Buffer, options: DecodeToBufferOptions): Promise<Bitmap> {
    const decoded = await this.getImageDecodingPipeline(input, options).raw().toBuffer({ resolveWithObject: true });
    return await this.transform(decoded, options);
  }

  private edit(pipeline: Sharp, edits: AssetEditActionItem[]): Sharp {
    const crop = edits.find((edit) => edit.action === 'crop');
    if (crop) {
      pipeline = pipeline.extract({
        left: Math.round(crop.parameters.x),
        top: Math.round(crop.parameters.y),
        width: Math.round(crop.parameters.width),
        height: Math.round(crop.parameters.height),
      });
    }

    const affineEditOperations = edits.filter((edit) => edit.action !== 'crop');
    if (affineEditOperations.length > 0) {
      const { a, b, c, d } = createAffineMatrix(affineEditOperations);
      pipeline = pipeline.affine([
        [a, b],
        [c, d],
      ]);
    }

    return pipeline;
  }

  async generateThumbnail(image: Bitmap, options: GenerateThumbnailOptions, output: string): Promise<void> {
    const transformed = await this.transform(image, options);
    await this.tag(transformed, options.colorspace)
      .toFormat(options.format, {
        quality: options.quality,
        // this is default in libvips (except the threshold is 90), but we need to set it manually in sharp
        chromaSubsampling: options.quality >= 80 ? '4:4:4' : '4:2:0',
        progressive: options.progressive,
        effort: IMAGE_EFFORT[options.format]?.[options.effort],
        decodingTier: options.decodingTier,
      })
      .toFile(output);
  }

  private getImageDecodingPipeline(input: string | Buffer, options: DecodeToBufferOptions) {
    // some invalid images can still be processed by sharp, but we want to fail on them by default to avoid crashes
    let pipeline = this.encoded(input, options.processInvalidImages ? 'none' : 'error')
      .pipelineColorspace(this.getPipelineColorspace(options.colorspace))
      .withIccProfile(options.colorspace);

    const { angle, flip, flop } = options.orientation ? ORIENTATION_TO_SHARP_ROTATION[options.orientation] : {};
    pipeline = pipeline.rotate(angle);
    if (flip) {
      pipeline = pipeline.flip();
    }

    if (flop) {
      pipeline = pipeline.flop();
    }

    return pipeline;
  }

  private getPipelineColorspace(colorspace: string) {
    return colorspace === Colorspace.Srgb ? 'srgb' : 'rgb16';
  }

  /* Resamples in linear light; averaging gamma-encoded values darkens the result and loses detail. `colorspace`
   * always has a sRGB transfer function and scRGB applies no primaries matrix, so linearising as sRGB is exact. */
  private transform(image: Bitmap, { size, fit = 'outside', edits = [] }: TransformOptions): Promise<Bitmap> {
    if (!size && edits.length === 0) {
      return Promise.resolve(image);
    }

    return this.edit(this.raw(image).pipelineColorspace('scrgb'), edits)
      .resize(size, size, { fit, withoutEnlargement: true })
      .raw()
      .toBuffer({ resolveWithObject: true });
  }

  private raw({ data, info: raw }: Bitmap) {
    return sharp(data, { raw, limitInputChannels: false, limitInputPixels: false, unlimited: true });
  }

  private encoded(image: string | Buffer, failOn: 'none' | 'error') {
    return sharp(image, { failOn, limitInputChannels: false, limitInputPixels: false, unlimited: true });
  }

  /** Re-attaches the profile, converting nothing: the pixels are already in that colourspace. */
  private tag(image: Bitmap, colorspace: string): Sharp {
    return this.raw(image).pipelineColorspace(this.getPipelineColorspace(colorspace)).withIccProfile(colorspace);
  }

  async generateThumbhash(image: Bitmap, options: GenerateThumbhashOptions): Promise<Buffer> {
    const { rgbaToThumbHash } = await import('thumbhash');

    const transformed = await this.transform(image, { edits: options.edits, fit: 'inside', size: 100 });

    const { data, info } = await sharp(transformed.data, { raw: transformed.info })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    return Buffer.from(rgbaToThumbHash(info.width, info.height, data));
  }

  /**
  Duration of the first VIDEO stream in milliseconds, or null when the container
  does not expose a stream duration (common outside MP4) or probing fails. The
  container duration can overshoot the video track when audio runs longer
  (Google Photos edits), making tail seeks yield no packets (ffmpeg exit 234).
  */
  async getVideoStreamDurationMs(input: string): Promise<number | null> {
    const args = [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=duration',
      '-of',
      'csv=p=0',
      input,
    ];
    return await new Promise<number | null>((resolve) => {
      const proc = spawn('ffprobe', args, { stdio: ['ignore', 'pipe', 'ignore'] });
      let stdout = '';
      proc.stdout.on('data', (chunk) => (stdout += chunk.toString()));
      proc.on('error', () => resolve(null));
      proc.on('close', (code) => {
        if (code !== 0) {
          resolve(null);
          return;
        }
        const sec = Number(stdout.trim().split('\n', 1)[0]);
        resolve(Number.isFinite(sec) && sec > 0 ? Math.round(sec * 1000) : null);
      });
    });
  }

  /**
  Grab one frame near `seekSec` via input-side seek (O(K) over the run, not
  O(duration)) for video face scanning. -copyts keeps the output
  presentation timestamp so showinfo reports the frame's true timeline
  position; the caller must use the returned actualSec, not the request.
  */
  async grabVideoFrame(input: string, seekSec: number, outputPath: string, maxSide = 1440): Promise<number> {
    const args = [
      '-hide_banner',
      '-loglevel',
      'info',
      '-copyts',
      '-y',
      '-ss',
      String(seekSec),
      '-i',
      input,
      '-frames:v',
      '1',
      '-vf',
      `scale='min(${maxSide},iw)':-2,showinfo`,
      '-f',
      'mjpeg',
      outputPath,
    ];
    return await new Promise<number>((resolve, reject) => {
      const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      proc.stderr.on('data', (chunk) => (stderr += chunk.toString()));
      proc.on('error', reject);
      proc.on('close', (code) => {
        const match = stderr
          .matchAll(/pts_time:([0-9.]+)/g)
          .map((m) => Number(m[1]))
          .toArray();
        const actual = match[0];
        if (code !== 0 || actual === undefined) {
          reject(new Error(`ffmpeg grab at ${seekSec}s failed (code ${code})`));
          return;
        }
        resolve(actual);
      });
    });
  }

  /**
  Grab up to `maxFrames` candidate frames spaced by at least `stepSec` within
  `[seekSec, seekSec + windowSec]` in a single ffmpeg decode pass. Input-side
  `-ss` and `-t` precede `-i` (required with `-copyts` so output muxing keeps
  the real presentation timestamps reported by `showinfo`). `select` always
  emits the first decoded frame and avoids `fps` dropping frames on VFR or
  truncated streams.
  */
  async grabVideoFrameBurst(
    input: string,
    seekSec: number,
    windowSec: number,
    stepSec: number,
    maxFrames: number,
    outputDir: string,
    prefix: string,
    maxSide = 1440,
  ): Promise<{ path: string; actualSec: number }[]> {
    const pattern = join(outputDir, `${prefix}-%02d.jpg`);
    const args = [
      '-hide_banner',
      '-loglevel',
      'info',
      '-copyts',
      '-y',
      '-ss',
      String(seekSec),
      '-t',
      String(windowSec),
      '-i',
      input,
      '-fps_mode',
      'passthrough',
      '-vf',
      `select='isnan(prev_selected_t)+gte(t-prev_selected_t,${stepSec})',scale='min(${maxSide},iw)':-2,showinfo`,
      '-frames:v',
      String(maxFrames),
      '-f',
      'image2',
      pattern,
    ];
    const ptsList = await new Promise<number[]>((resolve, reject) => {
      const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      proc.stderr.on('data', (chunk) => (stderr += chunk.toString()));
      proc.on('error', reject);
      proc.on('close', (code) => {
        if (code !== 0) {
          reject(new Error(`ffmpeg burst grab at ${seekSec}s failed (code ${code})`));
          return;
        }
        const matches = stderr
          .matchAll(/pts_time:([0-9.]+)/g)
          .map((m) => Number(m[1]))
          .toArray();
        resolve(matches);
      });
    });

    const dirEntries = await fs.readdir(outputDir);
    const entries = dirEntries.filter((name) => name.startsWith(`${prefix}-`) && name.endsWith('.jpg')).sort();
    const count = Math.min(entries.length, ptsList.length);
    const frames: { path: string; actualSec: number }[] = [];
    for (let i = 0; i < count; i++) {
      frames.push({ path: join(outputDir, entries[i]), actualSec: ptsList[i] });
    }
    return frames;
  }

  /**
  Sample frames for video captioning: one ffmpeg pass at the requested fps,
  downscaled so the long edge is at most `maxEdge`. Frames land in
  `outputDir` as frame_%05d.jpg in timeline order; frame N sits at
  (N-1)/fps seconds from the start (the fps filter emits exact nominal pts).
  `durationSec` caps the decode window for videos longer than the captioning
  budget.
  */
  async extractVideoFrames(
    input: string,
    outputDir: string,
    options: { fps: number; maxEdge: number; durationSec?: number },
  ): Promise<string[]> {
    const { fps, maxEdge, durationSec } = options;
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', input];
    if (durationSec !== undefined && durationSec > 0) {
      args.push('-t', String(durationSec));
    }
    args.push('-vf', `fps=${fps},scale='min(${maxEdge},iw)':-2`, '-q:v', '4', join(outputDir, 'frame_%05d.jpg'));
    await new Promise<void>((resolve, reject) => {
      const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      proc.stderr.on('data', (chunk) => (stderr += chunk.toString()));
      proc.on('error', reject);
      proc.on('close', (code) => {
        if (code === 0) {
          resolve();
          return;
        }
        reject(new Error(`ffmpeg frame extraction failed (code ${code}): ${stderr.slice(-500)}`));
      });
    });
    const entries = await fs.readdir(outputDir);
    const files = entries.filter((file) => /^frame_\d{5}\.jpg$/.test(file)).sort();
    return files.map((file) => join(outputDir, file));
  }

  /**
  Extract the audio track for omni video captioning as one 16 kHz mono s16
  WAV covering the same (capped) window as the frame extraction; the service
  slices it per segment. Returns null when the video has no audio stream or
  extraction fails — captioning then runs visual-only.
  */
  async extractVideoAudio(
    input: string,
    outputDir: string,
    options: { durationSec?: number } = {},
  ): Promise<string | null> {
    const audioPath = join(outputDir, 'audio.wav');
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', input];
    if (options.durationSec !== undefined && options.durationSec > 0) {
      args.push('-t', String(options.durationSec));
    }
    args.push('-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', audioPath);
    try {
      await new Promise<void>((resolve, reject) => {
        const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
        let stderr = '';
        proc.stderr.on('data', (chunk) => (stderr += chunk.toString()));
        proc.on('error', reject);
        proc.on('close', (code) => {
          if (code === 0) {
            resolve();
            return;
          }
          // ffmpeg exits non-zero with "does not contain any stream" when the
          // source has no audio — the expected no-audio path.
          reject(new Error(`ffmpeg audio extraction failed (code ${code}): ${stderr.slice(-300)}`));
        });
      });
    } catch (error) {
      this.logger.debug(`Video captioning audio extraction skipped: ${error instanceof Error ? error.message : error}`);
      return null;
    }
    const stats = await fs.stat(audioPath).catch(() => null);
    return stats && stats.size > 44 ? audioPath : null;
  }

  /**
  Extract one bounded audio chunk for full-duration video transcription: a
  16 kHz mono s16 WAV covering [startSec, startSec + durationSec) via input
  seek. Strict, unlike `extractVideoAudio`: the caller already probed an
  audio stream, so a failure here is a retryable error, never silence.
  Throws on ffmpeg failure; a header-only WAV (possible at stream edges) is
  returned as-is for the sidecar to judge.
  */
  async extractVideoAudioChunk(
    input: string,
    outputDir: string,
    options: { startSec: number; durationSec: number; sampleRate?: number },
  ): Promise<string> {
    // 16 kHz s16 is the ASR lane; the voice-isolator lane needs the source's
    // 48 kHz so the model keeps the band it was trained on.
    const sampleRate = options.sampleRate ?? 16_000;
    const audioPath = join(
      outputDir,
      `audio-chunk-${options.startSec.toFixed(3)}${sampleRate === 16_000 ? '' : `-${sampleRate}hz`}.wav`,
    );
    const args = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-y',
      '-ss',
      String(Math.max(0, options.startSec)),
      '-i',
      input,
      '-t',
      String(options.durationSec),
      '-vn',
      '-ac',
      '1',
      '-ar',
      String(sampleRate),
      '-c:a',
      'pcm_s16le',
      audioPath,
    ];
    await new Promise<void>((resolve, reject) => {
      const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      proc.stderr.on('data', (chunk) => (stderr += chunk.toString()));
      proc.on('error', reject);
      proc.on('close', (code) => {
        if (code === 0) {
          resolve();
          return;
        }
        reject(new Error(`ffmpeg audio chunk extraction failed (code ${code}): ${stderr.slice(-300)}`));
      });
    });
    await fs.access(audioPath);
    return audioPath;
  }

  /**
  Raw fingerprint data for near-duplicate video detection (DuplicateService):
  `frameCount` frames downscaled to 9x8 grayscale rawvideo (72 bytes each, in
  timeline order, ready for dHash) plus up to `maxAudioSec` of 8 kHz mono
  s16le PCM for the audio envelope. Videos up to ~2 minutes decode in one
  fps-filter pass; longer ones use per-frame input seeks to avoid a full
  decode. Throws when the frame pass fails (missing file, undecodable
  stream) — callers treat that as "no physical evidence". Audio returns null
  on failure or when the source has no audio track (the expected quiet path).
  */
  async extractVideoFingerprintData(
    input: string,
    options: { frameCount: number; durationSec: number; maxAudioSec: number },
  ): Promise<{ frames: Buffer[]; audio: Buffer | null }> {
    const { frameCount, durationSec, maxAudioSec } = options;
    const frames: Buffer[] = [];
    if (durationSec > 0 && durationSec <= 120) {
      const fps = Math.max(frameCount / Math.max(durationSec, 0.5), 1);
      const args = [
        '-hide_banner',
        '-loglevel',
        'error',
        '-nostdin',
        '-i',
        input,
        '-an',
        '-sn',
        '-dn',
        '-map',
        '0:v:0',
        '-vf',
        `fps=${fps.toFixed(4)},scale=9:8,format=gray`,
        '-frames:v',
        String(frameCount),
        '-f',
        'rawvideo',
        '-',
      ];
      const raw = await new Promise<Buffer>((resolve, reject) => {
        const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
        const chunks: Buffer[] = [];
        let stderr = '';
        proc.stdout.on('data', (chunk) => {
          chunks.push(chunk as Buffer);
        });
        proc.stderr.on('data', (chunk) => (stderr += chunk.toString()));
        proc.on('error', reject);
        proc.on('close', (code) => {
          if (code === 0) {
            resolve(Buffer.concat(chunks));
            return;
          }
          reject(new Error(`ffmpeg fingerprint frame pass failed (code ${code}): ${stderr.slice(-300)}`));
        });
      });
      for (let offset = 0; offset + 72 <= raw.length; offset += 72) {
        frames.push(raw.subarray(offset, offset + 72));
      }
    } else if (durationSec > 0) {
      for (let i = 0; i < frameCount; i++) {
        const at = (durationSec * (i + 0.5)) / frameCount;
        try {
          const raw = await new Promise<Buffer>((resolve, reject) => {
            const args = [
              '-hide_banner',
              '-loglevel',
              'error',
              '-nostdin',
              '-ss',
              at.toFixed(3),
              '-i',
              input,
              '-an',
              '-sn',
              '-dn',
              '-map',
              '0:v:0',
              '-frames:v',
              '1',
              '-vf',
              'scale=9:8,format=gray',
              '-f',
              'rawvideo',
              '-',
            ];
            const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
            const chunks: Buffer[] = [];
            let stderr = '';
            proc.stdout.on('data', (chunk) => {
              chunks.push(chunk as Buffer);
            });
            proc.stderr.on('data', (chunk) => (stderr += chunk.toString()));
            proc.on('error', reject);
            proc.on('close', (code) => {
              if (code === 0) {
                resolve(Buffer.concat(chunks));
                return;
              }
              reject(new Error(`ffmpeg fingerprint seek pass failed at ${at}s (code ${code}): ${stderr.slice(-300)}`));
            });
          });
          if (raw.length >= 72) {
            frames.push(raw.subarray(0, 72));
          }
        } catch {
          // seek past EOF, undecodable frame — keep the frames we have
        }
      }
    }

    let audio: Buffer | null;
    try {
      audio = await new Promise<Buffer>((resolve, reject) => {
        const args = [
          '-hide_banner',
          '-loglevel',
          'error',
          '-nostdin',
          '-i',
          input,
          '-vn',
          '-sn',
          '-dn',
          '-map',
          '0:a:0?',
          '-t',
          String(maxAudioSec),
          '-ac',
          '1',
          '-ar',
          '8000',
          '-f',
          's16le',
          '-',
        ];
        const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
        const chunks: Buffer[] = [];
        let stderr = '';
        proc.stdout.on('data', (chunk) => {
          chunks.push(chunk as Buffer);
        });
        proc.stderr.on('data', (chunk) => (stderr += chunk.toString()));
        proc.on('error', reject);
        proc.on('close', (code) => {
          if (code === 0) {
            resolve(Buffer.concat(chunks));
            return;
          }
          reject(new Error(`ffmpeg fingerprint audio pass failed (code ${code}): ${stderr.slice(-300)}`));
        });
      });
      if (audio.length < 8000 * 2) {
        audio = null; // <1s of audio — no usable envelope
      }
    } catch {
      audio = null;
    }

    return { frames, audio };
  }

  async probe(input: string, options?: ProbeOptions): Promise<VideoInfo> {
    const results = await probe(input, options?.countFrames ? ['-count_packets'] : []); // gets frame count quickly: https://stackoverflow.com/a/28376817
    return {
      format: {
        formatName: results.format.format_name,
        formatLongName: results.format.format_long_name,
        duration: this.parseFloat(results.format.duration),
        bitrate: this.parseInt(results.format.bit_rate),
        isFragmented: this.isFragmented(results),
      },
      videoStreams: results.streams
        .filter((stream) => stream.codec_type === 'video' && !stream.disposition?.attached_pic)
        .sort((a, b) => this.compareStreams(a, b))
        .map((stream) => {
          const height = this.parseInt(stream.height);
          const dar = this.getDar(stream.display_aspect_ratio);
          return {
            index: stream.index,
            height,
            width: dar ? Math.round(height * dar) : this.parseInt(stream.width),
            codecName: stream.codec_name === 'h265' ? 'hevc' : (stream.codec_name ?? null),
            profile: this.parseVideoProfile(stream.codec_name, stream.profile as string | undefined) ?? null,
            level: this.parseOptionalInt(stream.level),
            frameCount: this.parseInt(options?.countFrames ? stream.nb_read_packets : stream.nb_frames),
            frameRate: this.parseFrameRate(stream.avg_frame_rate ?? stream.r_frame_rate),
            timeBase: this.parseRational(stream.time_base)?.den ?? null,
            rotation: this.parseInt(stream.rotation),
            bitrate: this.parseInt(stream.bit_rate),
            pixelFormat: stream.pix_fmt || 'yuv420p',
            colorPrimaries: this.parseEnum(ColorPrimaries, stream.color_primaries) ?? ColorPrimaries.Unknown,
            colorMatrix: this.parseEnum(ColorMatrix, stream.color_space) ?? ColorMatrix.Unknown,
            colorTransfer: this.parseEnum(ColorTransfer, stream.color_transfer) ?? ColorTransfer.Unknown,
            dvProfile: this.parseOptionalInt(stream.dv_profile) as DvProfile | null,
            dvLevel: this.parseOptionalInt(stream.dv_level),
            dvBlSignalCompatibilityId: this.parseOptionalInt(
              stream.dv_bl_signal_compatibility_id,
            ) as DvSignalCompatibility | null,
          };
        }),
      audioStreams: results.streams
        .filter((stream) => stream.codec_type === 'audio' && stream.codec_name !== 'unknown')
        .sort((a, b) => this.compareStreams(a, b))
        .map((stream) => ({
          index: stream.index,
          codecName: stream.codec_name ?? null,
          profile:
            stream.codec_name === 'aac' ? this.parseEnum(AacProfile, stream.profile as string | undefined) : null,
          bitrate: this.parseInt(stream.bit_rate),
        })),
    };
  }

  /**
  Needed for accurate segments, especially when remuxing, seeking and/or VFR is involved.
  Scanning packets for keyframes in JS is much faster than -skip_frame nokey since it avoids decoding the video.
  */
  probePackets(input: string, streamIndex: number): Promise<VideoPacketInfo | null> {
    const ffprobe = spawn(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        String(streamIndex),
        '-show_entries',
        'packet=pts,duration,flags',
        '-of',
        'csv=p=0',
        input,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    let totalDuration = 0;
    const keyframePts: number[] = [];
    const keyframeAccDuration: number[] = [];
    const keyframeOwnDuration: number[] = [];
    const postDiscard: { pts: number; duration: number }[] = [];
    const parseLine = (line: string) => {
      if (!line) {
        return;
      }
      const [ptsStr, durationStr, flags] = line.split(',', 3);
      const pts = Number.parseInt(ptsStr);
      const duration = Number.parseInt(durationStr);
      if (Number.isNaN(pts) || Number.isNaN(duration) || !flags) {
        return;
      }
      // Discarded packets don't contribute to packet count, but still contribute to video duration
      totalDuration += duration;
      if (flags[1] !== 'D') {
        postDiscard.push({ pts, duration });
      }

      if (flags[0] !== 'K') {
        return;
      }

      keyframePts.push(pts);
      keyframeAccDuration.push(totalDuration);
      // VFR content can have variable duration keyframes,
      // so we need to track their duration separately for accurate segment boundaries.
      // Non-keyframes are accounted for in totalDuration.
      keyframeOwnDuration.push(duration);
    };

    let stderr = '';
    let remainder = '';
    ffprobe.stderr.setEncoding('utf8');
    ffprobe.stderr.on('data', (chunk: string) => (stderr += chunk));
    ffprobe.stdout.setEncoding('utf8');
    ffprobe.stdout.on('data', (chunk: string) => {
      const lines = chunk.split('\n');
      lines[0] = remainder + lines[0];
      remainder = lines.pop() as string;
      for (const line of lines) {
        parseLine(line);
      }
    });

    return new Promise<VideoPacketInfo | null>((resolve, reject) => {
      ffprobe.on('error', reject);
      ffprobe.on('close', (code) => {
        if (code !== 0) {
          return reject(new Error(`ffprobe exited with code ${code}: ${stderr.trim()}`));
        }
        parseLine(remainder);
        if (postDiscard.length === 0) {
          return resolve(null);
        }

        resolve({
          totalDuration,
          packetCount: postDiscard.length,
          outputFrames: this.cfrOutputFrames(postDiscard, postDiscard.length / totalDuration),
          keyframePts,
          keyframeAccDuration,
          keyframeOwnDuration,
        });
      });
    });
  }

  transcode(input: string, output: string | Writable, options: TranscodeCommand): Promise<void> {
    if (!options.twoPass) {
      return new Promise((resolve, reject) => {
        this.configureFfmpegCall(input, output, options)
          .on('error', reject)
          .on('end', () => resolve())
          .run();
      });
    }

    if (typeof output !== 'string') {
      throw new TypeError('Two-pass transcoding does not support writing to a stream');
    }

    // two-pass allows for precise control of bitrate at the cost of running twice
    // recommended for vp9 for better quality and compression
    return new Promise((resolve, reject) => {
      // first pass output is not saved as only the .log file is needed
      this.configureFfmpegCall(input, '/dev/null', options)
        .addOptions('-pass', '1')
        .addOptions('-passlogfile', output)
        .addOptions('-f null')
        .on('error', reject)
        .on('end', () => {
          // second pass
          this.configureFfmpegCall(input, output, options)
            .addOptions('-pass', '2')
            .addOptions('-passlogfile', output)
            .on('error', reject)
            .on('end', () => handlePromiseError(fs.unlink(`${output}-0.log`), this.logger))
            .on('end', () => handlePromiseError(fs.rm(`${output}-0.log.mbtree`, { force: true }), this.logger))
            .on('end', () => resolve())
            .run();
        })
        .run();
    });
  }

  async getImageMetadata(input: string | Buffer): Promise<ImageDimensions & { isTransparent: boolean }> {
    const { width = 0, height = 0, hasAlpha = false } = await sharp(input, { unlimited: true }).metadata();
    return { width, height, isTransparent: hasAlpha };
  }

  private configureFfmpegCall(input: string, output: string | Writable, options: TranscodeCommand) {
    const ffmpegCall = ffmpeg(input, { niceness: 10 })
      .inputOptions(options.inputOptions)
      .outputOptions(options.outputOptions)
      .output(output)
      .on('start', (command: string) => this.logger.debug(command))
      .on('error', (error, _, stderr) => this.logger.error(stderr || error));

    const { frameCount, percentInterval } = options.progress;
    const frameInterval = Math.ceil(frameCount / (100 / percentInterval));
    if (this.logger.isLevelEnabled(LogLevel.Debug) && frameCount && frameInterval) {
      let lastProgressFrame: number = 0;
      ffmpegCall.on('progress', (progress: ProgressEvent) => {
        if (progress.frames - lastProgressFrame < frameInterval) {
          return;
        }

        lastProgressFrame = progress.frames;
        const percent = ((progress.frames / frameCount) * 100).toFixed(2);
        const ms = progress.currentFps ? Math.floor((frameCount - progress.frames) / progress.currentFps) * 1000 : 0;
        const duration = ms ? Duration.fromMillis(ms).rescale().toHuman({ unitDisplay: 'narrow' }) : '';
        const outputText = output instanceof Writable ? 'stream' : output.split('/').pop();
        this.logger.debug(
          `Transcoding ${percent}% done${duration ? `, estimated ${duration} remaining` : ''} for output ${outputText}`,
        );
      });
    }

    return ffmpegCall;
  }

  private isFragmented({ format, streams }: FfprobeData): boolean {
    const video = streams.find((stream) => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
    return format.format_long_name === 'QuickTime / MOV' && !!video && this.parseInt(video.nb_frames) === 0;
  }

  private parseInt(value: string | number | undefined): number {
    return Number.parseInt(value as string) || 0;
  }

  private parseFloat(value: string | number | undefined): number {
    // eslint-disable-next-line unicorn/prefer-number-coercion
    return Number.parseFloat(value as string) || 0;
  }

  private parseOptionalInt(value: string | number | undefined): number | null {
    const parsed = Number.parseInt(value as string);
    return Number.isNaN(parsed) ? null : parsed;
  }

  private parseEnum<E extends Record<string, number | string>>(enumObj: E, value?: string) {
    return value && typeof value === 'string'
      ? ((enumObj[pascalCase(value)] as Extract<E[keyof E], number> | undefined) ?? null)
      : null;
  }

  /** Parse a rational like "60000/1001" or "1/600" into `{ num, den }`. */
  private parseRational(value: string | undefined): { num: number; den: number } | null {
    if (value) {
      const [num, den = 1] = value.split('/').map(Number);
      if (num && den) {
        return { num, den };
      }
    }
    return null;
  }

  private parseFrameRate(value: string | undefined): number | null {
    const r = this.parseRational(value);
    return r ? r.num / r.den : null;
  }

  private getDar(dar: string | undefined): number {
    if (dar) {
      const [darW, darH] = dar.split(':').map(Number);
      if (darW && darH) {
        return darW / darH;
      }
    }

    return 0;
  }

  private parseVideoProfile(codec?: string, profile?: string) {
    switch (codec) {
      case 'h264': {
        return this.parseEnum(H264Profile, profile);
      }
      case 'h265':
      case 'hevc': {
        return this.parseEnum(HevcProfile, profile);
      }
      case 'av1': {
        return this.parseEnum(Av1Profile, profile);
      }
      default: {
        return null;
      }
    }
  }

  private compareStreams(a: FfprobeStream, b: FfprobeStream): number {
    const d = (b.disposition?.default ?? 0) - (a.disposition?.default ?? 0);
    if (d !== 0) {
      return d;
    }
    return this.parseInt(b.bit_rate) - this.parseInt(a.bit_rate);
  }

  /* Ported from https://code.ffmpeg.org/FFmpeg/FFmpeg/src/commit/5c44245878e235ae64fe87fb9877644856d33d1d/fftools/ffmpeg_filter.c
   * SPDX-License-Identifier: LGPL-2.1-or-later
   * Copyright (c) FFmpeg authors and contributors — https://ffmpeg.org/
   * Modifications: TS port operating on probe-derived packet metadata rather than decoded AVFrames. */
  private cfrOutputFrames(packets: { pts: number; duration: number }[], slotsPerTick: number) {
    packets.sort((a, b) => a.pts - b.pts);
    const firstPts = packets[0].pts;
    let outputFrames = 0;
    let nextPts = 0;
    const history = [0, 0, 0];
    for (const pkt of packets) {
      const syncIpts = (pkt.pts - firstPts) * slotsPerTick;
      const duration = pkt.duration * slotsPerTick;
      let delta0 = syncIpts - nextPts;
      const delta = delta0 + duration;

      if (delta0 < 0 && delta > 0) {
        delta0 = 0;
      }

      let nb = 1;
      let nbPrev = 0;
      if (delta < -1.1) {
        nb = 0;
      } else if (delta > 1.1) {
        nb = Math.round(delta);
        if (delta0 > 1.1) {
          nbPrev = Math.round(delta0 - 0.6);
        }
      }
      outputFrames += nb;
      nextPts += nb;
      history[2] = history[1];
      history[1] = history[0];
      history[0] = nbPrev;
    }
    const median = history.sort((a, b) => a - b)[1];
    return outputFrames + median;
  }
}
