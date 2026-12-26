import { DatabaseConnectionParams } from '@immich/sql-tools';
import { RegisterQueueOptions } from '@nestjs/bullmq';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { QueueOptions } from 'bullmq';
import { Request, Response } from 'express';
import { HelmetOptions } from 'helmet';
import { RedisOptions } from 'ioredis';
import { CLS_ID, ClsModuleOptions } from 'nestjs-cls';
import { OpenTelemetryModuleOptions } from 'nestjs-otel/lib/interfaces/index.js';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_ENV_PREFIX, CONFIG_FILE_ENV, DEPRECATED_CONFIG_VARIABLES, IWorker, citiesFile } from 'src/constants.js';
import { Telemetry } from 'src/decorators.js';
import { EnvSchema } from 'src/dtos/env.dto.js';
import {
  DatabaseExtension,
  ImmichEnvironment,
  ImmichHeader,
  ImmichTelemetry,
  ImmichWorker,
  LogFormat,
  LogLevel,
  QueueName,
} from 'src/enum.js';
import type { VectorExtension } from 'src/types.js';
import { applyCspHashes } from 'src/utils/helmet.js';
import { ROTATION_SUGGESTION_DEFAULT_THRESHOLD } from 'src/utils/rotation-suggestion.js';

export interface EnvData {
  host?: string;
  port: number;
  environment: ImmichEnvironment;
  configFile?: string;
  configOverrides: Record<string, string>;
  deprecatedConfigVariables: { name: string; replacement: string }[];
  logLevel?: LogLevel;
  logFormat?: LogFormat;

  buildMetadata: {
    build?: string;
    buildUrl?: string;
    buildImage?: string;
    buildImageUrl?: string;
    repository?: string;
    repositoryUrl?: string;
    sourceRef?: string;
    sourceCommit?: string;
    sourceUrl?: string;
    thirdPartySourceUrl?: string;
    thirdPartyBugFeatureUrl?: string;
    thirdPartyDocumentationUrl?: string;
    thirdPartySupportUrl?: string;
  };

  bull: {
    config: QueueOptions;
    queues: RegisterQueueOptions[];
  };

  cls: {
    config: ClsModuleOptions;
  };

  helmet: {
    config?: HelmetOptions;
  };

  database: {
    config: DatabaseConnectionParams;
    skipMigrations: boolean;
    vectorExtension?: VectorExtension;
  };

  licensePublicKey: {
    client: string;
    server: string;
  };

  versionCheck: {
    url: string;
  };

  network: {
    trustedProxies: string[];
    apiKeyAllowedNetworks: string[];
  };

  otel: OpenTelemetryModuleOptions;

  resourcePaths: {
    lockFile: string;
    geodata: {
      dateFile: string;
      admin1: string;
      admin2: string;
      cities500: string;
      countryInfo: string;
      naturalEarthCountriesPath: string;
    };
    web: {
      root: string;
      indexHtml: string;
    };
    corePlugin: string;
  };

  redis: RedisOptions;

  setup: {
    allow: boolean;
  };

  telemetry: {
    apiPort: number;
    microservicesPort: number;
    metrics: Set<ImmichTelemetry>;
  };

  storage: {
    ignoreMountCheckErrors: boolean;
    mediaLocation?: string;
  };

  workers: ImmichWorker[];

  plugins: {
    external: {
      allow: boolean;
      installFolder?: string;
    };
  };

  pdf: {
    enabled: boolean;
    ocrEnabled: boolean;
    ocrProvider: 'immich' | 'unlimited-ocr';
    maxPagesPerDoc: number;
    maxFileSizeMb: number | null;
    minEmbeddedTextLength: number;
    unlimitedOcr: {
      url?: string;
      apiKey?: string;
      timeoutMs: number;
    };
  };

  aiImageInterpretation: {
    enabled: boolean;
    url?: string;
    apiKey?: string;
    model: string;
    quant: string;
    publicUrl?: string;
    publicModel: string;
    publicConcurrency: number;
    promptVersion: string;
    timeoutMs: number;
    maxEdge: number;
    maxPixels: number;
    concurrency: number;
    reconcileStaggerMs: number;
    skipIfInterpreted: boolean;
    /** Videos interpret with caption/transcript prompt context (experiment 2). */
    videoContext: boolean;
    discord: {
      webhookUrl?: string;
      includeThumbnail: boolean;
    };
  };

  queueWatchdog: {
    discordWebhookUrl?: string;
  };

  aiInterpretSearch: {
    enabled: boolean;
    url?: string;
    apiKey?: string;
    model: string;
    timeoutMs: number;
    minScore: number;
  };

  // Suggest-only AI rotation (RightWayUp ONNX in the ML container). Default
  // off: enable per deployment after the ML image ships the model.
  orientationSuggestion: {
    enabled: boolean;
    modelTier: 'fast' | 'balanced';
    /** Snapped-class confidence floor; below it the run records an abstention. */
    threshold: number;
  };

  // AI geolocation: resolve an interpretation's place identification to
  // coordinates and fill the asset's location when it has none
  // (ai-geolocation-v1). See openspec change add-ai-geolocation.
  aiGeolocation: {
    enabled: boolean;
    /** `preview` records resolutions only; `apply` also writes them to the asset. */
    mode: 'preview' | 'apply';
    /** Lowest identification confidence that may be resolved. */
    minConfidence: 'high' | 'medium' | 'low';
    /** Accept region-level (province/state) matches instead of recording them as too coarse. */
    allowRegion: boolean;
    /** Second resolution tier for names the offline gazetteer cannot match (landmarks, venues). */
    wikidata: {
      enabled: boolean;
      url: string;
      timeoutMs: number;
    };
    concurrency: number;
  };

  // Place-name → coordinate fallback for the Add-Location search, used only
  // when the offline geodata_places gazetteer returns nothing. Default is the
  // public Nominatim endpoint (usage policy: ≤1 request/second, attribution).
  geocode: {
    enabled: boolean;
    url: string;
    timeoutMs: number;
  };

  // User-curated place profiles: a set of exemplar photos of one physical
  // place whose shared fingerprint (CLIP centroid + LLM descriptor) finds
  // other photos of that place. The descriptor call rides a dedicated
  // OpenAI-compatible lane that accepts free-form output (unlike the
  // prompt-1.2.0 hybrid, whose adapters 502 non-contract responses).
  placeProfiles: {
    enabled: boolean;
    pattern: {
      url?: string;
      apiKey?: string;
      model?: string;
      maxImages: number;
      timeoutMs: number;
    };
  };

  // Speech-transcript search lane (pure SQL over transcript passages); the flag
  // gates the public search mode so the rollout can enable it separately from
  // transcription inference and indexing.
  transcriptionSearch: {
    enabled: boolean;
  };

  // Experimental LFM3-VL-2B video-captioning lane (manual trigger only).
  aiVideoCaptioning: {
    enabled: boolean;
    url?: string;
    apiKey?: string;
    model: string;
    timeoutMs: number;
    segmentSeconds: number;
    framesPerSegment: number;
    /** Adaptive change-driven windows; segmentSeconds doubles as the call-count ceiling. */
    adaptive: boolean;
    probeFps: number;
    minSegmentSeconds: number;
    maxSegmentSeconds: number;
    changeBudget: number;
    cutThreshold: number;
    frameEdge: number;
    maxDurationSec: number;
    language: string;
    concurrency: number;
  };

  // Experimental faster-whisper CPU sidecar for video speech transcription
  // (chained from the AI interpretation job, stores video-transcripts-v1).
  aiVideoTranscription: {
    enabled: boolean;
    url?: string;
    model: string;
    timeoutMs: number;
    /** ISO 639-1 hint; empty = auto-detect. */
    language: string;
    maxDurationSec: number;
    /** Bounded chunk window for full-duration processing. */
    chunkDurationSec: number;
    /** Overlap between adjacent chunk extraction windows (boundary dedup). */
    chunkOverlapSec: number;
    /** Worker concurrency; the sidecar serializes inference, so keep at 1. */
    concurrency: number;
    /** Voice-isolator sidecar (gated second pass); unset = pass disabled. */
    voiceIsolationUrl?: string;
    /** Opt in to shared GPU admission and queue yielding. */
    dualGpu?: boolean;
    /** Kill switch: queue new passes and serve accepted isolated runs. */
    voiceIsolationEnabled: boolean;
    voiceIsolationPrimary?: boolean;
    /** Pre-decode evidence gate in primary mode: skip provably useless isolation. */
    voiceIsolationPrimaryGate: boolean;
    /** Min YAMNet Speech score to justify isolating a no-speech clip. */
    voiceIsolationMinSpeechScore: number;
    /** Gate v2: sustained speech required for an empty first pass. */
    voiceIsolationMinSpeechMs: number;
    /** Gate v2: speech must be at least this multiple of music/singing duration. */
    voiceIsolationMusicDominanceRatio: number;
    /** Gate v2: compare speech against music/singing evidence at all. */
    voiceIsolationMusicExclusion: boolean;
    /** Max assets the backlog sweep schedules per run. */
    voiceIsolationBackfillBudget: number;
  };

  // YAMNet audio-event tagging sidecar (chained from the AI interpretation job
  // after the transcript lane, stores video-audio-events-v1).
  aiAudioEvents: {
    enabled: boolean;
    /** Feed stored events into the interpretation prompt (off: tagging + overlay only). */
    context: boolean;
    url?: string;
    /** Minimum frame score for an event; part of the run identity. */
    threshold: number;
    maxDurationSec: number;
    timeoutMs: number;
  };

  videoFaceScan: {
    enabled: boolean;
    // chain a face scan from video captioning when the asset was never scanned
    onCaption: boolean;
    // analyzed-frame cap per run (resource contract; dry-run CLI can exceed)
    framesBudget: number;
    // cumulative wall-clock deadline per run, including decode
    deadlineMs: number;
    // within-video grouping threshold (0.55 = cross-video-verified default)
    groupThreshold: number;
    exemplarMerge: boolean;
    minGapMs: number;
    saturation: number;
    identitiesCap: number;
    // Bull worker concurrency for the videoFaceScan queue
    concurrency: number;
    // blur-aware local lookahead window (0 disables burst grab)
    sharpnessWindowMs: number;
    sharpnessStepMs: number;
    sharpnessMaxCandidates: number;
  };

  noColor: boolean;
  nodeVersion?: string;
}

const productionKeys = {
  client:
    'LS0tLS1CRUdJTiBQVUJMSUMgS0VZLS0tLS0KTUlJQklqQU5CZ2txaGtpRzl3MEJBUUVGQUFPQ0FROEFNSUlCQ2dLQ0FRRUF2LzdTMzJjUkE1KysxTm5WRHNDTQpzcFAvakpISU1xT0pYRm5oNE53QTJPcHorUk1mZGNvOTJQc09naCt3d1FlRXYxVTJjMnBqelRpUS8ybHJLcS9rCnpKUmxYd2M0Y1Vlc1FETUpPRitQMnFPTlBiQUprWHZDWFlCVUxpdENJa29Md2ZoU0dOanlJS2FSRGhkL3ROeU4KOCtoTlJabllUMWhTSWo5U0NrS3hVQ096YXRQVjRtQ0RlclMrYkUrZ0VVZVdwOTlWOWF6dkYwRkltblRXcFFTdwpjOHdFWmdPTWg0c3ZoNmFpY3dkemtQQ3dFTGFrMFZhQkgzMUJFVUNRTGI5K0FJdEhBVXRKQ0t4aGI1V2pzMXM5CmJyWGZpMHZycGdjWi82RGFuWTJxZlNQem5PbXZEMkZycmxTMXE0SkpOM1ZvN1d3LzBZeS95TWNtelRXWmhHdWgKVVFJREFRQUIKLS0tLS1FTkQgUFVCTElDIEtFWS0tLS0tDQo=',
  server:
    'LS0tLS1CRUdJTiBQVUJMSUMgS0VZLS0tLS0KTUlJQklqQU5CZ2txaGtpRzl3MEJBUUVGQUFPQ0FROEFNSUlCQ2dLQ0FRRUFvcG5ZRGEwYS9kVTVJZUc3NGlFRQpNd2RBS2pzTmN6TGRDcVJkMVo5eTVUMndqTzdlWUlPZUpUc2wzNTBzUjBwNEtmU1VEU1h2QzlOcERwYzF0T0tsCjVzaEMvQXhwdlFBTENva0Y0anQ4dnJyZDlmQ2FYYzFUcVJiT21uaGl1Z0Q2dmtyME8vRmIzVURpM1UwVHZoUFAKbFBkdlNhd3pMcldaUExmbUhWVnJiclNLbW45SWVTZ3kwN3VrV1RJeUxzY2lOcnZuQnl3c0phUmVEdW9OV1BCSApVL21vMm1YYThtNHdNV2hpWGVoaUlPUXFNdVNVZ1BlQ3NXajhVVngxQ0dsUnpQREEwYlZOUXZlS1hXVnhjRUk2ClVMRWdKeTJGNDlsSDArYVlDbUJmN05FcjZWUTJXQjk1ZXZUS1hLdm4wcUlNN25nRmxjVUF3NmZ1VjFjTkNUSlMKNndJREFRQUIKLS0tLS1FTkQgUFVCTElDIEtFWS0tLS0tDQo=',
};

const stagingKeys = {
  client:
    'LS0tLS1CRUdJTiBQVUJMSUMgS0VZLS0tLS0KTUlJQklqQU5CZ2txaGtpRzl3MEJBUUVGQUFPQ0FROEFNSUlCQ2dLQ0FRRUFuSUNyTm5jbGpPSC9JdTNtWVVaRQp0dGJLV1c3OGRuajl5M0U2ekk3dU1NUndEckdYWFhkTGhkUDFxSWtlZHh0clVVeUpCMWR4R04yQW91S082MlNGCldrbU9PTmNGQlRBWFZTdjhUNVY0S0VwWnFQYWEwaXpNaGxMaE5sRXEvY1ZKdllrWlh1Z2x6b1o3cG1nbzFSdHgKam1iRm5NNzhrYTFRUUJqOVdLaEw2eWpWRUl2MDdVS0lKWHBNTnNuS2g1V083MjZhYmMzSE9udTlETjY5VnFFRQo3dGZrUnRWNmx2U1NzMkFVMngzT255cHA4ek53b0lPTWRibGsyb09aWWROZzY0Y3l2SzJoU0FlU3NVMFRyOVc5Ckgra0Y5QlNCNlk0QXl0QlVkSmkrK2pMSW5HM2Q5cU9ieFVzTlYrN05mRkF5NjJkL0xNR0xSOC9OUFc0U0s3c0MKRlFJREFRQUIKLS0tLS1FTkQgUFVCTElDIEtFWS0tLS0tDQo=',
  server:
    'LS0tLS1CRUdJTiBQVUJMSUMgS0VZLS0tLS0KTUlJQklqQU5CZ2txaGtpRzl3MEJBUUVGQUFPQ0FROEFNSUlCQ2dLQ0FRRUE3Sy8yd3ZLUS9NdU8ydi9MUm5saAoyUy9zTHhDOGJiTEw1UUlKOGowQ3BVZW40YURlY2dYMUpKUmtGNlpUVUtpNTdTbEhtS3RSM2JOTzJmdTBUUVg5Ck5WMEJzVzllZVB0MmlTMWl4VVFmTzRObjdvTjZzbEtac01qd29RNGtGRGFmM3VHTlZJc0dMb3UxVWRLUVhpeDEKUlRHcXVTb3NZVjNWRlk3Q1hGYTVWaENBL3poVXNsNGFuVXp3eEF6M01jUFVlTXBaenYvbVZiQlRKVzBPSytWZgpWQUJvMXdYMkVBanpBekVHVzQ3Vko4czhnMnQrNHNPaHFBNStMQjBKVzlORUg5QUpweGZzWE4zSzVtM00yNUJVClZXcTlRYStIdHRENnJ0bnAvcUFweXVkWUdwZk9HYTRCUlZTR1MxMURZM0xrb2FlRzYwUEU5NHpoYjduOHpMWkgKelFJREFRQUIKLS0tLS1FTkQgUFVCTElDIEtFWS0tLS0tDQo=',
};

const WORKER_TYPES = new Set(Object.values(ImmichWorker));
const TELEMETRY_TYPES = new Set(Object.values(ImmichTelemetry));

const asSet = <T>(value: string | undefined, defaults: T[]) => {
  const values = (value || '').replaceAll(/\s/g, '').split(',').filter(Boolean);
  return new Set(values.length === 0 ? defaults : (values as T[]));
};

const resolveHelmetFile = (helmetFile: 'true' | 'false' | string | undefined, webRoot: string) => {
  if (helmetFile === 'false') {
    return;
  }

  helmetFile = !helmetFile || helmetFile === 'true' ? join(import.meta.dirname, '..', '..', 'helmet.json') : helmetFile;

  let config: HelmetOptions;
  try {
    config = JSON.parse(readFileSync(helmetFile).toString()) as HelmetOptions;
  } catch (error) {
    throw new Error(`Failed to read helmet file: ${helmetFile}`, { cause: error });
  }

  const contentSecurityPolicy = config.contentSecurityPolicy;
  if (!contentSecurityPolicy || typeof contentSecurityPolicy === 'boolean' || !contentSecurityPolicy.directives) {
    return config;
  }

  // merge with csp build-time metadata
  const manifestFile = join(webRoot, '.csp.json');

  if (!existsSync(join(webRoot, 'index.html')) || !existsSync(manifestFile)) {
    return config;
  }

  let manifest: Record<string, string[]>;
  try {
    manifest = JSON.parse(readFileSync(manifestFile).toString()) as Record<string, string[]>;
  } catch (error) {
    throw new Error(`Failed to read CSP manifest: ${manifestFile}`, { cause: error });
  }

  const directives = applyCspHashes(contentSecurityPolicy.directives, manifest);

  return { ...config, contentSecurityPolicy: { ...contentSecurityPolicy, directives } };
};

const getEnv = (): EnvData => {
  const { configOverrides, deprecatedConfigVariables } = getConfigOverrides();
  const parseResult = EnvSchema.safeParse({
    ...process.env,
    IMMICH_CONFIG_LOGGING_LEVEL: configOverrides.IMMICH_CONFIG_LOGGING_LEVEL,
  });
  if (!parseResult.success) {
    const messages = ['Invalid environment variables: '];
    for (const issue of parseResult.error.issues) {
      const path = issue.path.join('.');
      messages.push(`  - [${path}] ${issue.message}`);
    }
    throw new Error(messages.join('\n'));
  }
  const dto = parseResult.data;

  const includedWorkers = asSet(dto.IMMICH_WORKERS_INCLUDE, [ImmichWorker.Api, ImmichWorker.Microservices]);
  const excludedWorkers = asSet(dto.IMMICH_WORKERS_EXCLUDE, []);
  const workers = [...includedWorkers.difference(excludedWorkers)];
  for (const worker of workers) {
    if (!WORKER_TYPES.has(worker)) {
      throw new Error(`Invalid worker(s) found: ${workers.join(',')}`);
    }
  }

  const environment = dto.IMMICH_ENV || ImmichEnvironment.Production;
  const isProd = environment === ImmichEnvironment.Production;
  const buildFolder = dto.IMMICH_BUILD_DATA || '/build';
  const folders = {
    geodata: join(buildFolder, 'geodata'),
    web: join(buildFolder, 'www'),
  };

  let redisConfig = {
    host: dto.REDIS_HOSTNAME || 'redis',
    port: dto.REDIS_PORT || 6379,
    db: dto.REDIS_DBINDEX || 0,
    username: dto.REDIS_USERNAME || undefined,
    password: dto.REDIS_PASSWORD || undefined,
    path: dto.REDIS_SOCKET || undefined,
  };

  const redisUrl = dto.REDIS_URL;
  if (redisUrl && redisUrl.startsWith('ioredis://')) {
    try {
      redisConfig = JSON.parse(Buffer.from(redisUrl.slice(10), 'base64').toString());
    } catch (error) {
      throw new Error('Failed to decode redis options', { cause: error });
    }
  }

  const includedTelemetries =
    dto.IMMICH_TELEMETRY_INCLUDE === 'all'
      ? new Set(Object.values(ImmichTelemetry))
      : asSet<ImmichTelemetry>(dto.IMMICH_TELEMETRY_INCLUDE, []);

  const excludedTelemetries = asSet<ImmichTelemetry>(dto.IMMICH_TELEMETRY_EXCLUDE, []);
  const telemetries = includedTelemetries.difference(excludedTelemetries);
  for (const telemetry of telemetries) {
    if (!TELEMETRY_TYPES.has(telemetry)) {
      throw new Error(`Invalid telemetry found: ${telemetry}`);
    }
  }

  const databaseConnection: DatabaseConnectionParams = dto.DB_URL
    ? { connectionType: 'url', url: dto.DB_URL }
    : {
        connectionType: 'parts',
        host: dto.DB_HOSTNAME || 'database',
        port: dto.DB_PORT || 5432,
        username: dto.DB_USERNAME || 'postgres',
        password: dto.DB_PASSWORD || 'postgres',
        database: dto.DB_DATABASE_NAME || 'immich',
        ssl: dto.DB_SSL_MODE || undefined,
      };

  let vectorExtension: VectorExtension | undefined;
  if (dto.DB_VECTOR_EXTENSION) {
    switch (dto.DB_VECTOR_EXTENSION) {
      case 'pgvector': {
        vectorExtension = DatabaseExtension.Vector;
        break;
      }
      case 'vectorchord': {
        vectorExtension = DatabaseExtension.VectorChord;
        break;
      }
    }
  }

  return {
    host: dto.IMMICH_HOST,
    port: dto.IMMICH_PORT || 2283,
    environment,
    configFile: dto.IMMICH_CONFIG_FILE,
    configOverrides,
    deprecatedConfigVariables,
    logLevel: dto.IMMICH_CONFIG_LOGGING_LEVEL,
    logFormat: dto.IMMICH_LOG_FORMAT || LogFormat.Console,

    buildMetadata: {
      build: dto.IMMICH_BUILD,
      buildUrl: dto.IMMICH_BUILD_URL,
      buildImage: dto.IMMICH_BUILD_IMAGE,
      buildImageUrl: dto.IMMICH_BUILD_IMAGE_URL,
      repository: dto.IMMICH_REPOSITORY,
      repositoryUrl: dto.IMMICH_REPOSITORY_URL,
      sourceRef: dto.IMMICH_SOURCE_REF,
      sourceCommit: dto.IMMICH_SOURCE_COMMIT,
      sourceUrl: dto.IMMICH_SOURCE_URL,
      thirdPartySourceUrl: dto.IMMICH_THIRD_PARTY_SOURCE_URL,
      thirdPartyBugFeatureUrl: dto.IMMICH_THIRD_PARTY_BUG_FEATURE_URL,
      thirdPartyDocumentationUrl: dto.IMMICH_THIRD_PARTY_DOCUMENTATION_URL,
      thirdPartySupportUrl: dto.IMMICH_THIRD_PARTY_SUPPORT_URL,
    },

    bull: {
      config: {
        prefix: 'immich_bull',
        connection: { ...redisConfig },
        defaultJobOptions: {
          attempts: 1,
          removeOnComplete: true,
          removeOnFail: false,
        },
      },
      queues: Object.values(QueueName).map((name) => ({ name })),
    },

    cls: {
      config: {
        middleware: {
          mount: true,
          generateId: true,
          setup: (cls, req: Request, res: Response) => {
            const cid = req.header(ImmichHeader.CorrelationId) || cls.get(CLS_ID);
            cls.set(CLS_ID, cid);
            res.header(ImmichHeader.CorrelationId, cid);
          },
        },
      },
    },

    database: {
      config: databaseConnection,
      skipMigrations: dto.DB_SKIP_MIGRATIONS ?? false,
      vectorExtension,
    },

    helmet: {
      config: resolveHelmetFile(dto.IMMICH_HELMET_FILE, folders.web),
    },

    licensePublicKey: isProd ? productionKeys : stagingKeys,

    versionCheck: {
      url: isProd ? 'https://version.immich.cloud/version' : 'https://version.dev.immich.cloud/version',
    },

    network: {
      trustedProxies: dto.IMMICH_TRUSTED_PROXIES ?? ['linklocal', 'uniquelocal'],
      apiKeyAllowedNetworks: dto.IMMICH_API_KEY_ALLOWED_NETWORKS ?? ['loopback', 'uniquelocal', '100.64.0.0/10'],
    },

    otel: {
      metrics: {
        hostMetrics: telemetries.has(ImmichTelemetry.Host),
      },
    },

    redis: redisConfig,

    resourcePaths: {
      lockFile: join(buildFolder, 'build-lock.json'),
      geodata: {
        dateFile: join(folders.geodata, 'geodata-date.txt'),
        admin1: join(folders.geodata, 'admin1CodesASCII.txt'),
        admin2: join(folders.geodata, 'admin2Codes.txt'),
        cities500: join(folders.geodata, citiesFile),
        countryInfo: join(folders.geodata, 'countryInfo.txt'),
        naturalEarthCountriesPath: join(folders.geodata, 'ne_10m_admin_0_countries.geojson'),
      },
      web: {
        root: folders.web,
        indexHtml: join(folders.web, 'index.html'),
      },
      corePlugin: join(buildFolder, 'plugins', 'immich-plugin-core'),
    },

    setup: {
      allow: dto.IMMICH_ALLOW_SETUP ?? true,
    },

    storage: {
      ignoreMountCheckErrors: !!dto.IMMICH_IGNORE_MOUNT_CHECK_ERRORS,
      mediaLocation: dto.IMMICH_MEDIA_LOCATION,
    },

    telemetry: {
      apiPort: dto.IMMICH_API_METRICS_PORT || 8081,
      microservicesPort: dto.IMMICH_MICROSERVICES_METRICS_PORT || 8082,
      metrics: telemetries,
    },

    workers,

    plugins: {
      external: {
        allow: dto.IMMICH_ALLOW_EXTERNAL_PLUGINS ?? false,
        installFolder: dto.IMMICH_PLUGINS_INSTALL_FOLDER,
      },
    },

    pdf: {
      enabled: dto.PDF_ENABLE ?? true,
      ocrEnabled: dto.PDF_OCR_ENABLE ?? true,
      ocrProvider: dto.PDF_OCR_PROVIDER || 'immich',
      maxPagesPerDoc: dto.PDF_MAX_PAGES_PER_DOC || 250,
      maxFileSizeMb: dto.PDF_MAX_FILE_SIZE_MB || null,
      minEmbeddedTextLength: dto.PDF_MIN_EMBEDDED_TEXT_LENGTH || 10,
      unlimitedOcr: {
        url: dto.UNLIMITED_OCR_URL,
        apiKey: dto.UNLIMITED_OCR_API_KEY,
        timeoutMs: dto.UNLIMITED_OCR_TIMEOUT_MS || 120_000,
      },
    },

    aiImageInterpretation: {
      enabled: dto.IMMICH_AI_IMAGE_INTERPRETATION_ENABLED ?? false,
      url: dto.IMMICH_AI_IMAGE_INTERPRETATION_URL,
      apiKey: dto.IMMICH_AI_IMAGE_INTERPRETATION_API_KEY,
      model: dto.IMMICH_AI_IMAGE_INTERPRETATION_MODEL || 'vision-model',
      quant: dto.IMMICH_AI_IMAGE_INTERPRETATION_QUANT || 'unspecified',
      // Manual-only "Interpret image (public)" endpoint: a hosted router model
      // the user explicitly sends individual images to (training consent is
      // per-image by construction). Unset = the menu action is rejected.
      publicUrl: dto.IMMICH_AI_IMAGE_INTERPRETATION_PUBLIC_URL,
      publicModel: dto.IMMICH_AI_IMAGE_INTERPRETATION_PUBLIC_MODEL || 'mai/muse-spark-1.3-contributor',
      // Matches the im-ai-remote adapter's spark slot cap: public jobs must
      // never occupy the main interpretation pool that serves local+remote.
      publicConcurrency: dto.IMMICH_AI_IMAGE_INTERPRETATION_PUBLIC_CONCURRENCY || 8,
      promptVersion: dto.IMMICH_AI_IMAGE_INTERPRETATION_PROMPT_VERSION || 'image-interpretation-1.2.0',
      timeoutMs: dto.IMMICH_AI_IMAGE_INTERPRETATION_TIMEOUT_MS || 15 * 60 * 1000,
      maxEdge: dto.IMMICH_AI_IMAGE_INTERPRETATION_MAX_EDGE || 1600,
      maxPixels: dto.IMMICH_AI_IMAGE_INTERPRETATION_MAX_PIXELS || 16_000_000,
      concurrency: dto.IMMICH_AI_IMAGE_INTERPRETATION_CONCURRENCY || 1,
      // Spacing between retry dispatches within one reconcile pass. Keeps a
      // requeued batch under the remote lane's per-minute ceiling (im-ai-remote
      // enforces its own rpm cap and every overflow 503 evicts the lane from
      // the proxy for 60s). 0 disables the spread.
      reconcileStaggerMs: dto.IMMICH_AI_IMAGE_INTERPRETATION_RECONCILE_STAGGER_MS ?? 5000,
      // Backlog-sweep compute saver: while on, ALL deliveries skip any asset
      // that already carries a completed interpretation run (any model,
      // quant, or prompt version) — "Interpret image (public)" included,
      // since multi-select cannot assume the user knows which assets are
      // already interpreted. Turn off to let re-interpretation through.
      skipIfInterpreted: dto.IMMICH_AI_IMAGE_INTERPRETATION_SKIP_IF_INTERPRETED ?? true,
      // Experiment 2: videos chain caption+transcript runs into the
      // interpretation prompt (forked video promptVersion keys the runs).
      videoContext: dto.IMMICH_AI_IMAGE_INTERPRETATION_VIDEO_CONTEXT ?? false,
      discord: {
        webhookUrl: dto.IMMICH_AI_IMAGE_INTERPRETATION_DISCORD_WEBHOOK_URL,
        includeThumbnail: dto.IMMICH_AI_IMAGE_INTERPRETATION_DISCORD_INCLUDE_THUMBNAIL ?? false,
      },
    },

    queueWatchdog: {
      discordWebhookUrl: dto.IMMICH_QUEUE_WATCHDOG_DISCORD_WEBHOOK_URL,
    },

    aiInterpretSearch: {
      enabled: dto.IMMICH_AI_INTERPRET_SEARCH_ENABLED ?? false,
      url: dto.IMMICH_AI_INTERPRET_SEARCH_URL,
      apiKey: dto.IMMICH_AI_INTERPRET_SEARCH_API_KEY,
      model: dto.IMMICH_AI_INTERPRET_SEARCH_MODEL || 'bge-m3-Q8_0',
      timeoutMs: dto.IMMICH_AI_INTERPRET_SEARCH_TIMEOUT_MS || 30_000,
      minScore: dto.IMMICH_AI_INTERPRET_SEARCH_MIN_SCORE ?? 0.4,
    },

    transcriptionSearch: {
      enabled: dto.IMMICH_TRANSCRIPTION_SEARCH_ENABLED ?? false,
    },

    orientationSuggestion: {
      enabled: dto.IMMICH_ORIENTATION_ENABLED ?? false,
      modelTier: dto.IMMICH_ORIENTATION_MODEL_TIER ?? 'fast',
      threshold: dto.IMMICH_ORIENTATION_THRESHOLD ?? ROTATION_SUGGESTION_DEFAULT_THRESHOLD,
    },

    aiGeolocation: {
      enabled: dto.IMMICH_AI_GEOLOCATION_ENABLED ?? true,
      mode: dto.IMMICH_AI_GEOLOCATION_MODE ?? 'apply',
      minConfidence: dto.IMMICH_AI_GEOLOCATION_MIN_CONFIDENCE ?? 'high',
      allowRegion: dto.IMMICH_AI_GEOLOCATION_ALLOW_REGION ?? false,
      wikidata: {
        enabled: dto.IMMICH_AI_GEOLOCATION_WIKIDATA_ENABLED ?? true,
        url: dto.IMMICH_AI_GEOLOCATION_WIKIDATA_URL || 'https://query.wikidata.org/sparql',
        timeoutMs: dto.IMMICH_AI_GEOLOCATION_WIKIDATA_TIMEOUT_MS || 20_000,
      },
      concurrency: dto.IMMICH_AI_GEOLOCATION_CONCURRENCY || 2,
    },

    geocode: {
      enabled: dto.IMMICH_GEOCODE_FALLBACK_ENABLED ?? true,
      url: dto.IMMICH_GEOCODE_URL || 'https://nominatim.openstreetmap.org/search',
      timeoutMs: dto.IMMICH_GEOCODE_TIMEOUT_MS || 8000,
    },

    placeProfiles: {
      enabled: dto.IMMICH_PLACE_PROFILES_ENABLED ?? true,
      pattern: {
        url: dto.IMMICH_AI_PLACE_PATTERN_URL,
        apiKey: dto.IMMICH_AI_PLACE_PATTERN_API_KEY,
        model: dto.IMMICH_AI_PLACE_PATTERN_MODEL,
        maxImages: dto.IMMICH_AI_PLACE_PATTERN_MAX_IMAGES || 12,
        timeoutMs: dto.IMMICH_AI_PLACE_PATTERN_TIMEOUT_MS || 120_000,
      },
    },

    // Experimental video captioning via the local LFM3-Omni-2B lane (:51902).
    // Manual trigger only (asset viewer menu); metadata lands in
    // asset_metadata under the separate `video-captions-v1` key so it can be
    // wiped or reverted without touching ai-interpretation-v1.
    aiVideoCaptioning: {
      enabled: dto.IMMICH_AI_VIDEO_CAPTIONING_ENABLED ?? true,
      url: dto.IMMICH_AI_VIDEO_CAPTIONING_URL,
      apiKey: dto.IMMICH_AI_VIDEO_CAPTIONING_API_KEY,
      model: dto.IMMICH_AI_VIDEO_CAPTIONING_MODEL || 'lfm3-omni-2b',
      timeoutMs: dto.IMMICH_AI_VIDEO_CAPTIONING_TIMEOUT_MS || 120_000,
      segmentSeconds: dto.IMMICH_AI_VIDEO_CAPTIONING_SEGMENT_SECONDS || 5,
      framesPerSegment: dto.IMMICH_AI_VIDEO_CAPTIONING_FRAMES_PER_SEGMENT || 3,
      // Adaptive (change-driven) windows: probe at probeFps, merge static
      // stretches up to maxSegmentSeconds, split bursts down to
      // minSegmentSeconds (2026-11-08 bench-tuned defaults). segmentSeconds
      // stays the fixed-grid call-count ceiling in adaptive mode.
      adaptive: dto.IMMICH_AI_VIDEO_CAPTIONING_ADAPTIVE ?? false,
      probeFps: dto.IMMICH_AI_VIDEO_CAPTIONING_PROBE_FPS || 2,
      minSegmentSeconds: dto.IMMICH_AI_VIDEO_CAPTIONING_MIN_SEGMENT_SECONDS || 2,
      maxSegmentSeconds: dto.IMMICH_AI_VIDEO_CAPTIONING_MAX_SEGMENT_SECONDS || 20,
      changeBudget: dto.IMMICH_AI_VIDEO_CAPTIONING_CHANGE_BUDGET || 40,
      cutThreshold: dto.IMMICH_AI_VIDEO_CAPTIONING_CUT_THRESHOLD || 35,
      frameEdge: dto.IMMICH_AI_VIDEO_CAPTIONING_FRAME_EDGE || 672,
      maxDurationSec: dto.IMMICH_AI_VIDEO_CAPTIONING_MAX_DURATION_SEC || 300,
      language: dto.IMMICH_AI_VIDEO_CAPTIONING_LANGUAGE || 'en',
      concurrency: dto.IMMICH_AI_VIDEO_CAPTIONING_CONCURRENCY || 1,
    },

    // Experiment 2: faster-whisper CPU sidecar transcribing video speech into
    // asset_metadata `video-transcripts-v1`; chained from the interpretation
    // job alongside the GPU captioning lane, never fatal to it.
    aiVideoTranscription: {
      enabled: dto.IMMICH_AI_VIDEO_TRANSCRIPTION_ENABLED ?? false,
      url: dto.IMMICH_AI_VIDEO_TRANSCRIPTION_URL,
      model: dto.IMMICH_AI_VIDEO_TRANSCRIPTION_MODEL || 'faster-whisper-large-v3',
      timeoutMs: dto.IMMICH_AI_VIDEO_TRANSCRIPTION_TIMEOUT_MS || 600_000,
      language: dto.IMMICH_AI_VIDEO_TRANSCRIPTION_LANGUAGE || '',
      maxDurationSec: dto.IMMICH_AI_VIDEO_TRANSCRIPTION_MAX_DURATION_SEC || 300,
      chunkDurationSec: dto.IMMICH_AI_VIDEO_TRANSCRIPTION_CHUNK_SEC || 300,
      chunkOverlapSec: dto.IMMICH_AI_VIDEO_TRANSCRIPTION_CHUNK_OVERLAP_SEC || 2,
      concurrency: dto.IMMICH_AI_VIDEO_TRANSCRIPTION_CONCURRENCY || 1,
      voiceIsolationUrl: dto.IMMICH_AI_VIDEO_TRANSCRIPTION_VOICE_ISOLATION_URL,
      dualGpu: dto.IMMICH_AI_VIDEO_TRANSCRIPTION_DUAL_GPU ?? false,
      voiceIsolationPrimary: dto.IMMICH_AI_VIDEO_TRANSCRIPTION_VOICE_ISOLATION_PRIMARY,
      voiceIsolationPrimaryGate: dto.IMMICH_AI_VIDEO_TRANSCRIPTION_VOICE_ISOLATION_PRIMARY_GATE ?? false,
      voiceIsolationEnabled:
        dto.IMMICH_AI_VIDEO_TRANSCRIPTION_VOICE_ISOLATION_ENABLED ??
        dto.IMMICH_AI_VIDEO_TRANSCRIPTION_VOICE_ISOLATION_URL !== undefined,
      voiceIsolationMinSpeechScore: dto.IMMICH_AI_VIDEO_TRANSCRIPTION_VOICE_ISOLATION_MIN_SPEECH ?? 0.8,
      voiceIsolationMinSpeechMs: dto.IMMICH_AI_VIDEO_TRANSCRIPTION_VOICE_ISOLATION_MIN_SPEECH_MS ?? 600,
      voiceIsolationMusicDominanceRatio: dto.IMMICH_AI_VIDEO_TRANSCRIPTION_VOICE_ISOLATION_MUSIC_DOMINANCE_RATIO ?? 1,
      voiceIsolationMusicExclusion: dto.IMMICH_AI_VIDEO_TRANSCRIPTION_VOICE_ISOLATION_MUSIC_EXCLUSION ?? true,
      voiceIsolationBackfillBudget: dto.IMMICH_AI_VIDEO_TRANSCRIPTION_VOICE_ISOLATION_BACKFILL_BUDGET ?? 200,
    },

    // YAMNet ONNX sidecar tagging environmental sound (water, beeps, a baby
    // off-camera) into asset_metadata `video-audio-events-v1`; chained from
    // the interpretation job, never fatal to it. The sidecar floor is 0.05, so
    // thresholds below that would silently behave like 0.05. `context` gates
    // only the prompt section: the 2026-11-10 gate showed the first wording
    // surfacing nothing, so events are stored and shown in the viewer while
    // the prompt rendering is re-benched.
    aiAudioEvents: {
      enabled: dto.IMMICH_AI_AUDIO_EVENTS_ENABLED ?? false,
      context: dto.IMMICH_AI_AUDIO_EVENTS_CONTEXT ?? false,
      url: dto.IMMICH_AI_AUDIO_EVENTS_URL,
      threshold: dto.IMMICH_AI_AUDIO_EVENTS_THRESHOLD ?? 0.15,
      maxDurationSec: dto.IMMICH_AI_AUDIO_EVENTS_MAX_DURATION_SEC || 300,
      timeoutMs: dto.IMMICH_AI_AUDIO_EVENTS_TIMEOUT_MS || 60_000,
    },

    // Multi-frame video face discovery. Manual per-video trigger only; the
    // queue runs at concurrency 1. Thresholds are bench-tuned (see
    // immich-app/video-face-bench): 0.55+exemplar-merge keeps full recall on
    // both verified corpus videos; 0.6+merge false-merges on 480p without the
    // same-frame guard.
    videoFaceScan: {
      enabled: dto.IMMICH_VIDEO_FACE_SCAN_ENABLED ?? true,
      onCaption: dto.IMMICH_VIDEO_FACE_SCAN_ON_CAPTION ?? true,
      framesBudget: dto.IMMICH_VIDEO_FACE_SCAN_FRAMES_BUDGET || 64,
      deadlineMs: dto.IMMICH_VIDEO_FACE_SCAN_DEADLINE_MS || 120_000,
      groupThreshold: dto.IMMICH_VIDEO_FACE_SCAN_GROUP_THRESHOLD ?? 0.55,
      exemplarMerge: dto.IMMICH_VIDEO_FACE_SCAN_EXEMPLAR_MERGE ?? true,
      minGapMs: dto.IMMICH_VIDEO_FACE_SCAN_MIN_GAP_MS || 1500,
      saturation: dto.IMMICH_VIDEO_FACE_SCAN_SATURATION || 6,
      identitiesCap: dto.IMMICH_VIDEO_FACE_SCAN_IDENTITIES_CAP || 30,
      concurrency: dto.IMMICH_VIDEO_FACE_SCAN_CONCURRENCY || 1,
      sharpnessWindowMs: dto.IMMICH_VIDEO_FACE_SCAN_SHARPNESS_WINDOW_MS ?? 1000,
      sharpnessStepMs: dto.IMMICH_VIDEO_FACE_SCAN_SHARPNESS_STEP_MS || 200,
      sharpnessMaxCandidates: dto.IMMICH_VIDEO_FACE_SCAN_SHARPNESS_MAX_CANDIDATES || 5,
    },

    noColor: !!dto.NO_COLOR,
  };
};

const getConfigOverrides = () => {
  const configOverrides: Record<string, string> = {};
  const deprecatedConfigVariables = Object.entries(DEPRECATED_CONFIG_VARIABLES)
    .filter(([name]) => process.env[name])
    .map(([name, replacement]) => ({ name, replacement }));

  for (const { name, replacement } of deprecatedConfigVariables) {
    configOverrides[replacement] = process.env[name]!;
  }

  if (process.env.IMMICH_LOG_LEVEL) {
    configOverrides.IMMICH_CONFIG_LOGGING_ENABLED = 'true';
  }

  for (const [name, value] of Object.entries(process.env)) {
    if (name.startsWith(CONFIG_ENV_PREFIX) && name !== CONFIG_FILE_ENV && value) {
      configOverrides[name] = value;
    }
  }

  return { configOverrides, deprecatedConfigVariables };
};

let cached: EnvData | undefined;

@Injectable()
@Telemetry({ enabled: false })
export class ConfigRepository {
  constructor(@Inject(IWorker) @Optional() private worker?: ImmichWorker) {}

  getEnv() {
    if (!cached) {
      cached = getEnv();
    }

    return cached;
  }

  isDev() {
    return this.getEnv().environment === ImmichEnvironment.Development;
  }

  isProduction() {
    return this.getEnv().environment === ImmichEnvironment.Production;
  }

  getWorker() {
    return this.worker;
  }
}

export const clearEnvCache = () => (cached = undefined);
