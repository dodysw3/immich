import { Injectable } from '@nestjs/common';
import { Agent, fetch as undiciFetch } from 'undici';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import {
  PLACE_PATTERN_SYSTEM_PROMPT,
  buildPlacePatternUserContent,
  parsePlacePatternResponse,
  type PlacePatternResult,
} from 'src/utils/place-profile.js';

type CompletionResponse = {
  model?: string;
  choices?: Array<{ message?: { content?: string | Array<{ type?: string; text?: string }> } }>;
};

// Same serving-stack contract as the captioning/interpretation clients: local
// llama-servers generate the whole completion before sending bytes, so undici
// socket timeouts stay off; the per-request AbortController is the deadline.
const patternDispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0 });

export class PlacePatternClientError extends Error {
  constructor(
    readonly code: 'timeout' | 'network_error' | 'endpoint_error' | 'invalid_output' | 'not_configured',
    message: string,
  ) {
    super(message);
    this.name = PlacePatternClientError.name;
  }
}

export type PatternPhoto = {
  label: string;
  /** Full base64 data URI of the prepared JPEG preview; omitted in text-only mode. */
  dataUri?: string;
  /** The photo's latest AI interpretation text, when one exists. */
  interpretation?: string;
};

const PATTERN_MAX_OUTPUT_TOKENS = 1024;

/**
Writes a place profile's descriptor: the overlapping visual characteristics of
several photos taken at one physical place. Rides a dedicated
OpenAI-compatible lane — NEVER the prompt-1.2.0 hybrid (:51900), whose hosted
adapters 502 any response that is not a contract-compliant interpretation.
Request shape follows the video-captioning client's proven multi-image layout
(interleaved text/image_url content parts, temperature 0.2, no response_format).
*/
@Injectable()
export class PlacePatternClient {
  constructor(
    private configRepository: ConfigRepository,
    private logger: LoggingRepository,
  ) {}

  async generatePattern(photos: PatternPhoto[]): Promise<PlacePatternResult & { servedModel?: string }> {
    const config = this.configRepository.getEnv().placeProfiles.pattern;
    if (!config.url) {
      throw new PlacePatternClientError('not_configured', 'IMMICH_AI_PLACE_PATTERN_URL is not set');
    }

    const withImages = photos.filter((photo) => photo.dataUri);
    const textOnly = photos.filter((photo) => !photo.dataUri);
    if (withImages.length === 0 && textOnly.every((photo) => !photo.interpretation)) {
      throw new PlacePatternClientError('invalid_output', 'No previews or interpretations to fingerprint');
    }

    const content: Array<Record<string, unknown>> = [];
    for (const photo of withImages) {
      content.push(
        { type: 'text', text: `Photo ${photo.label}:` },
        { type: 'image_url', image_url: { url: photo.dataUri } },
        ...(photo.interpretation ? [{ type: 'text', text: photo.interpretation }] : []),
      );
    }
    for (const photo of textOnly) {
      content.push({
        type: 'text',
        text: `Photo ${photo.label}: ${photo.interpretation ?? '(no description available)'}`,
      });
    }
    // the photos array is empty here (labels/instructions were pushed above),
    // so this appends exactly the closing instruction
    content.push(...buildPlacePatternUserContent([]));

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), config.timeoutMs);
    const startedAt = Date.now();

    let payload: CompletionResponse;
    try {
      const response = await undiciFetch(`${config.url.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        signal: controller.signal,
        dispatcher: patternDispatcher,
        headers: {
          'Content-Type': 'application/json',
          ...(config.apiKey && { Authorization: `Bearer ${config.apiKey}` }),
        },
        body: JSON.stringify({
          model: config.model,
          max_tokens: PATTERN_MAX_OUTPUT_TOKENS,
          temperature: 0.2,
          messages: [
            { role: 'system', content: PLACE_PATTERN_SYSTEM_PROMPT },
            { role: 'user', content },
          ],
        }),
      });

      if (!response.ok) {
        throw new PlacePatternClientError('endpoint_error', `place pattern endpoint returned HTTP ${response.status}`);
      }
      payload = (await response.json()) as CompletionResponse;
    } catch (error) {
      if (error instanceof PlacePatternClientError) {
        throw error;
      }
      if ((error as Error)?.name === 'AbortError' || (error as { code?: string })?.code === 'ABORT_ERR') {
        throw new PlacePatternClientError('timeout', 'place pattern request timed out');
      }
      throw new PlacePatternClientError('network_error', 'place pattern request failed');
    } finally {
      clearTimeout(timeout);
    }

    const raw = payload.choices?.[0]?.message?.content;
    const text = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw.map((part) => part.text ?? '').join('') : '';
    try {
      const result = parsePlacePatternResponse(text);
      this.logger.debug(
        `place pattern descriptor completed in ${Date.now() - startedAt}ms (model: ${payload.model ?? 'unknown'})`,
      );
      return { ...result, servedModel: payload.model };
    } catch {
      throw new PlacePatternClientError('invalid_output', 'place pattern response was not usable JSON');
    }
  }
}
