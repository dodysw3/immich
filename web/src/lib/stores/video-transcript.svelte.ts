import { authManager } from '#lib/managers/auth-manager.svelte.ts';
import { CancellableTask } from '#lib/utils/cancellable-task.ts';
import { getAssetTranscript, type VideoTranscriptSegmentResponseDto } from '@immich/sdk';

export type VideoTranscriptSegment = VideoTranscriptSegmentResponseDto;

class VideoTranscriptManager {
  #language = $state<string | null>(null);
  #segments = $state<VideoTranscriptSegment[]>([]);
  showOverlay = $state(true);
  #loader = new CancellableTask();
  #cleared = false;

  get language() {
    return this.#language;
  }

  get segments(): VideoTranscriptSegment[] {
    return this.#segments;
  }

  get hasTranscript() {
    return this.#segments.length > 0;
  }

  /** Segment covering the given playback time, if any. */
  segmentAt(timeMs: number): VideoTranscriptSegment | undefined {
    return this.#segments.find((segment) => timeMs >= segment.startMs && timeMs < segment.endMs);
  }

  async getAssetTranscripts(id: string) {
    if (this.#cleared) {
      await this.#loader.reset();
      this.#cleared = false;
    }
    await this.#loader.execute(async () => {
      try {
        const transcript = await getAssetTranscript({ ...authManager.params, id });
        this.#language = transcript.language ?? null;
        this.#segments = transcript.segments;
      } catch {
        // No transcript for this asset — not an error for the UI.
        this.#language = null;
        this.#segments = [];
      }
    }, false);
  }

  clear() {
    this.#cleared = true;
    this.#language = null;
    this.#segments = [];
  }

  toggleOverlay() {
    this.showOverlay = !this.showOverlay;
  }
}

export const videoTranscriptManager = new VideoTranscriptManager();
