import { Logger } from '@nestjs/common';
import { DEFAULT_SYNTHESIS_CONCURRENCY } from './vexi-speech.constants';
import { SpeechMarkdownFilter } from './vexi-speech.markdown';
import { VexiSpeechSegmenter } from './vexi-speech.segmenter';
import type { CachedAudio, SpeechCacheParams } from './vexi-speech.cache';
import { estimateSpeechSeconds } from './vexi-speech.duration';

/**
 * One synthesized piece of the answer.
 *
 * `index` is the playback order, claimed when the segment is cut — not when its
 * audio arrives. Synthesis completes out of order (a four-word segment beats a
 * forty-word one), so without an index assigned at cut time the listener would
 * hear the answer shuffled.
 */
export interface VexiAudioFrame {
  type: 'audio';
  index: number;
  audio_base64: string;
  content_type: string;
  /**
   * True for the human filler that covers the thinking window. The client needs
   * to tell them apart: a filler may be dropped if real content somehow beat it,
   * and it must never be written into the captions as part of the answer.
   */
  filler?: boolean;
}

/**
 * A latency measurement, in milliseconds from the moment the stream opened.
 *
 * Only the marks the server can actually observe. `release→text` and
 * `audio_playing` are deliberately absent: the server does not know when the mic
 * button came up, nor when a buffer reached the speaker. The client owns those
 * two and joins them to these by turn.
 */
export interface VexiTimingFrame {
  type: 'timing';
  mark: TimingMark;
  ms: number;
}

export type TimingMark =
  | 'first_token'
  | 'first_segment'
  | 'first_audio'
  | 'last_audio';

/**
 * A notice about the voice of this turn (T14): the answer goes out as text and
 * the client shows `message` instead of the speaker.
 *
 * - `voice_quota_exhausted`: the agent's monthly readout seconds ran out.
 * - `voice_not_in_plan`: the plan does not include this agent's voice.
 */
export interface VexiVoiceNoticeFrame {
  type: 'voice_notice';
  code: 'voice_quota_exhausted' | 'voice_not_in_plan';
  message: string;
}

/**
 * Closing report of a spoken turn, emitted after its last audio frame.
 *
 * `complete: false` means at least one segment could not be synthesized (the
 * provider kept failing after the retries): the audio the client holds is a
 * fragment of the answer. The client must not keep it as the message's audio —
 * «Escuchar» has to synthesize again from the full text instead of replaying
 * the fragment.
 */
export interface VexiVoiceStatusFrame {
  type: 'voice_status';
  complete: boolean;
  lost_segments: number;
}

export type VexiVoiceFrame =
  | VexiAudioFrame
  | VexiTimingFrame
  | VexiVoiceNoticeFrame
  | VexiVoiceStatusFrame;

/** A segment the provider could not synthesize, with why. */
export interface LostSegment {
  index: number;
  reason: string;
}

/**
 * What `synthesize` returns when the provider failed for good (after its
 * retries). Distinct from `null`, which means the segment had nothing
 * speakable: an empty segment is not a loss, a provider failure is.
 */
export interface SynthesisLoss {
  lost: true;
  reason: string;
}

export function isSynthesisLoss(value: unknown): value is SynthesisLoss {
  return (
    !!value &&
    typeof value === 'object' &&
    (value as { lost?: unknown }).lost === true
  );
}

/**
 * Receives the duration of every segment the provider generated for the
 * listener (cache hits, fillers and interrupted audio excluded), keyed by its playback index so the
 * consumer can dedupe. Fire-and-forget: it must never throw into the turn.
 */
export type VoiceMeter = (seconds: number, index: number) => void;

/** What `synthesize` returns: the audio plus what the voice quota needs. */
export type MeteredAudio = CachedAudio & {
  generated?: boolean;
  seconds?: number;
};

/** What a turn tells, and hears from, the synthesis of one segment. */
export interface SynthesisSignals {
  /**
   * The provider refused for too many requests at once. Resolves when this
   * segment may try again: the earliest ones go first.
   */
  onRateLimited?: () => Promise<void>;
  /**
   * Resolves when the segment starts to sound (`true`) or never will
   * (`false`): the audio is charged then. Absent = charged when it arrives.
   */
  heard?: Promise<boolean>;
}

/**
 * The subset of `VexiSpeechService` a turn needs.
 *
 * Declared as an interface rather than importing the service so the orchestration
 * can be tested against a stub, and so there is no import cycle between the
 * service that creates turns and the turn that calls back into it.
 */
export interface SpeechSource {
  synthesize(
    text: string,
    params: SpeechCacheParams,
    currency?: string,
    /** Asked when the audio arrives: `false` = nobody hears it, not charged. */
    wanted?: () => boolean,
    signals?: SynthesisSignals,
  ): Promise<MeteredAudio | SynthesisLoss | null>;
  pickFiller(previous?: string | null): string;
  fillerAudio(
    phrase: string,
    params: SpeechCacheParams,
  ): Promise<CachedAudio | null>;
}

interface QueuedSegment {
  index: number;
  text: string;
}

/** A segment already generated that nobody has heard yet. */
interface UnheardSegment {
  /** How long it sounds; known once its audio arrives. */
  seconds: number;
  timer?: ReturnType<typeof setTimeout>;
  settle: (heard: boolean) => void;
}

/**
 * Synthesizes one spoken turn *alongside* the text stream instead of inside it.
 *
 * The shape matters. Synthesizing in line — `await` a segment's audio before
 * emitting the next token — would make the voice mode slower than the chat: the
 * captions would arrive behind the audio they describe. So the jobs run loose and
 * drop their results into a tray, and the text loop empties that tray without
 * ever blocking on it (`drain()`). What yields to the event loop is the `await`
 * the text loop already performs on the model, so no timer is involved.
 *
 * One instance per turn: the segmenter's budget grows with the segments emitted
 * and the timing marks are relative to this turn's start.
 */
export class VexiSpeechTurn {
  private readonly logger = new Logger(VexiSpeechTurn.name);
  private readonly segmenter = new VexiSpeechSegmenter();
  /** Cleans markdown over the whole answer before the segmenter cuts it. */
  private readonly markdown = new SpeechMarkdownFilter();

  /** Cut, indexed, waiting for a prefetch slot. */
  private readonly queue: QueuedSegment[] = [];
  /** In flight, keyed by index so `settle()` can race them. */
  private readonly active = new Map<number, Promise<void>>();
  /** Synthesized, waiting for the text loop to pass by and pick them up. */
  private readonly ready: VexiAudioFrame[] = [];
  /** Synthesized frames keyed by cut index, for strictly ordered emission. */
  private readonly orderedReady = new Map<number, VexiAudioFrame>();
  /** Indices whose synthesis returned null/threw so ordered emission never stalls. */
  private readonly skipped = new Set<number>();
  /** Segments the provider never produced, in the order they were given up. */
  private readonly lost: LostSegment[] = [];
  /** Segments that reached audio (provider or cache). */
  private synthesized = 0;
  /** The closing diagnostic line is written once per turn. */
  private reported = false;

  private nextIndex = 0;
  private nextOrderedIndex = 0;
  private aborted = false;
  /** Nothing else is generated or handed over; what was sent still sounds. */
  private closed = false;
  /** Closed before its last segment: what sounded is a fragment. */
  private unfinished = false;
  private fillerPhrase: string | null = null;
  /** Jobs allowed at once now; a provider that limits requests lowers it. */
  private limit: number;
  /** Segments whose charge waits until they sound (`chargeWhenHeard`). */
  private readonly unheard = new Map<number, UnheardSegment>();
  /** When the listener finishes hearing what was already sent (epoch ms). */
  private playsUntil = 0;
  private notifyArrival: () => void = () => undefined;
  private arrival: Promise<void> = Promise.resolve();
  private readonly marks = new Map<TimingMark, number>();

  constructor(
    private readonly source: SpeechSource,
    private readonly params: SpeechCacheParams,
    private readonly startedAt: number = Date.now(),
    /**
     * Store currency, for the spoken rendering of amounts. Held on the turn
     * rather than looked up per segment: it cannot change mid-answer, and the
     * synthesis path is the one place where an extra query is unaffordable.
     */
    private readonly currency?: string,
    /** Per-agent voice quota (T14); absent = nothing is metered. */
    private readonly meter?: VoiceMeter,
    /**
     * Synthesis jobs this turn may have in flight. Comes from configuration
     * (`metadata.speech.max_concurrency`).
     */
    concurrency: number = DEFAULT_SYNTHESIS_CONCURRENCY,
    /**
     * QUI-1541 — a live answer is generated ahead of the voice: each segment is
     * metered and charged when it starts to sound, so an interruption never
     * costs what was not heard.
     */
    private readonly chargeWhenHeard = false,
  ) {
    this.limit = Math.max(1, Math.floor(concurrency) || 1);
    this.armArrival();
  }

  /**
   * The filler that covers the thinking window.
   *
   * Emitted first and unconditionally rather than gated by `FILLER_GRACE_MS`,
   * because a gate needs to know the future and latency hiding needs the present:
   * by the time the server could prove the answer was fast, the moment the filler
   * was meant to cover has already passed. So the server offers it and the
   * **client** decides whether to play it — the client is the only side that knows
   * what is actually audible right now.
   *
   * Must be called before the first `push()`. Index 0 is what puts it ahead of
   * every content segment in the playback order, and after content has been cut
   * that index is already spent.
   */
  async filler(previous?: string | null): Promise<VexiAudioFrame | null> {
    if (this.nextIndex !== 0) {
      // Loud rather than silently out of order: a filler that plays after the
      // answer is worse than no filler at all.
      this.logger.warn(
        'Filler requested after content was already segmented; skipping it.',
      );
      return null;
    }

    const phrase = this.source.pickFiller(previous);
    const audio = await this.source.fillerAudio(phrase, this.params);
    if (!audio) return null;

    this.fillerPhrase = phrase;
    const index = this.nextIndex++;
    this.nextOrderedIndex = this.nextIndex;
    this.playsUntil = Date.now() + this.secondsOf(audio, phrase) * 1000;
    return this.frame(index, audio, true);
  }

  /** The filler actually used, so the next turn can avoid repeating it. */
  usedFiller(): string | null {
    return this.fillerPhrase;
  }

  /** Feeds streamed text; cuts and enqueues whatever became speakable. */
  push(text: string): void {
    if (!text) return;
    // Marked even when aborted: the token did arrive, and the measurement is
    // about the model's latency, not about whether anyone was still listening.
    this.mark('first_token');
    if (this.closed) return;

    // Letter by letter, like the segmenter: a live answer and «Escuchar» must
    // clean and cut the same text the same way.
    for (const letter of text) {
      const clean = this.markdown.push(letter);
      if (!clean) continue;
      for (const segment of this.segmenter.push(clean)) this.enqueue(segment);
    }
    this.pump();
  }

  /** End of turn: the remainder is spoken even if it never closed a sentence. */
  flush(): void {
    if (this.closed) return;

    const clean = this.markdown.flush();
    if (clean) {
      for (const segment of this.segmenter.push(clean)) this.enqueue(segment);
    }
    for (const segment of this.segmenter.flush()) this.enqueue(segment);
    this.pump();
  }

  /** Segments the provider could not synthesize on this turn. */
  lostSegments(): LostSegment[] {
    return [...this.lost];
  }

  /**
   * True when every segment that had something to say reached audio. Only a
   * complete turn may be offered as the message's reusable audio.
   */
  isComplete(): boolean {
    return !this.aborted && !this.unfinished && this.lost.length === 0;
  }

  /** Nothing left to generate, to hand over or to charge. */
  isOver(): boolean {
    return this.aborted || (this.reported && !this.unheard.size);
  }

  /** Closing report for the client; emit after the last audio frame. */
  status(): VexiVoiceStatusFrame {
    return {
      type: 'voice_status',
      complete: this.isComplete(),
      lost_segments: this.lost.length,
    };
  }

  /**
   * Hands over every frame finished since the last call. Never blocks — that is
   * the whole point: the text loop passes through here between tokens and must
   * not wait on a provider round trip.
   */
  drain(): VexiAudioFrame[] {
    return this.ready.splice(0, this.ready.length);
  }

  /**
   * Hands over every contiguous ready frame starting at `nextOrderedIndex`,
   * advancing past segments whose synthesis failed or cleaned down to empty.
   * Non-blocking: holds later indices until earlier ones settle so the wire
   * always delivers segments in playback order.
   */
  drainOrdered(): VexiAudioFrame[] {
    const out: VexiAudioFrame[] = [];
    while (true) {
      if (this.skipped.has(this.nextOrderedIndex)) {
        this.skipped.delete(this.nextOrderedIndex);
        this.nextOrderedIndex++;
        continue;
      }
      const frame = this.orderedReady.get(this.nextOrderedIndex);
      if (!frame) break;
      this.orderedReady.delete(this.nextOrderedIndex);
      this.nextOrderedIndex++;
      this.scheduleHeard(frame.index);
      out.push(frame);
    }
    return out;
  }

  /**
   * Hands over the audio that gets ready while the text loop waits for `next`
   * (a slow token, a whole tool call), and then answers what `next` did. The
   * first words are heard as soon as they exist, not with the next token.
   */
  async *during<T>(next: Promise<T>): AsyncGenerator<VexiAudioFrame, T> {
    let settled = false;
    const done = next.then(
      () => void (settled = true),
      () => void (settled = true),
    );
    for (;;) {
      const arrival = this.arrival;
      for (const frame of this.drainOrdered()) yield frame;
      if (settled) return await next;
      await Promise.race([done, arrival]);
    }
  }

  /** Waits for the queue and everything in flight, so `drain()` returns it all. */
  async settle(): Promise<void> {
    while (this.active.size || (!this.closed && this.queue.length)) {
      this.pump();
      // Aborted with a queue that will never start: nothing left to await.
      if (!this.active.size) break;
      await Promise.race(this.active.values());
    }
    this.report();
  }

  /**
   * Yields every remaining frame in strict ascending index order as jobs
   * complete, instead of holding the whole answer until the last segment
   * finishes and bursting them out of order.
   */
  async *settleOrdered(): AsyncGenerator<VexiAudioFrame> {
    for (const frame of this.drainOrdered()) yield frame;

    while (!this.closed && (this.active.size || this.queue.length)) {
      this.pump();
      if (!this.active.size) break;
      // Also wakes up on an interruption: what is in flight is not awaited.
      await Promise.race([this.arrival, ...this.active.values()]);
      for (const frame of this.drainOrdered()) yield frame;
    }

    if (this.closed) return;

    // Defensive tail flush: if anything remains in orderedReady after all jobs
    // finished, emit in ascending index order so no segment is ever stranded.
    if (this.orderedReady.size) {
      const remaining = [...this.orderedReady.keys()].sort((a, b) => a - b);
      for (const index of remaining) {
        const frame = this.orderedReady.get(index);
        this.orderedReady.delete(index);
        this.scheduleHeard(index);
        if (frame) yield frame;
      }
      this.nextOrderedIndex = this.nextIndex;
    }
    this.report();
  }

  /**
   * Stops spending on a turn nobody is listening to.
   *
   * Drops the queue and refuses new work. Calls already in flight are **not**
   * interrupted — `AIEngineService.runSpeech()` takes no `AbortSignal`, so there
   * is nothing to signal. The saving is still most of the cost, and what was
   * generated ahead but never sounded is not charged (`chargeWhenHeard`).
   */
  abort(): void {
    this.aborted = true;
    for (const index of [...this.unheard.keys()]) this.settleHeard(index, false);
    this.close();
  }

  /**
   * The turn is over, also when it failed halfway: what was not handed over
   * never will be, so it is neither generated nor charged. What was already
   * sent keeps sounding and is charged as it does. Harmless after a full turn.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unfinished = !this.reported;
    for (const [index, segment] of [...this.unheard])
      if (!segment.timer) this.settleHeard(index, false);
    this.signalArrival();
    this.queue.length = 0;
    this.orderedReady.clear();
    this.skipped.clear();
    this.report();
  }

  /**
   * One diagnostic line per spoken turn: which provider and model read it and
   * how many segments made it. Counts and timings only — never the text, which
   * is the user's business data.
   *
   * `segments_total` counts every cut segment; the ones neither ok nor failed
   * cleaned down to nothing speakable (or were dropped by an abort).
   */
  report(): void {
    if (this.reported) return;
    this.reported = true;
    this.logger.log(
      [
        'Speech turn',
        `provider=${this.params.provider ?? 'app_default'}`,
        `model_id=${this.params.model}`,
        `segments_total=${this.nextIndex}`,
        `segments_ok=${this.synthesized}`,
        `segments_failed=${this.lost.length}`,
        `ms_total=${this.since()}`,
        `complete=${this.isComplete()}`,
        ...(this.aborted ? ['aborted=true'] : []),
      ].join(' '),
    );
  }

  /** The marks observed on this turn, in the order they were reached. */
  timings(): VexiTimingFrame[] {
    return [...this.marks].map(([mark, ms]) => ({
      type: 'timing' as const,
      mark,
      ms,
    }));
  }

  private enqueue(text: string): void {
    this.mark('first_segment');
    // Index claimed here, at cut time, for the reason on `VexiAudioFrame.index`.
    this.queue.push({ index: this.nextIndex++, text });
  }

  /**
   * Starts jobs up to the current limit, always the earliest segments first.
   *
   * Bounded so a long answer does not fire twenty calls that a barge-in then
   * throws away (see `DEFAULT_SYNTHESIS_CONCURRENCY`).
   */
  private pump(): void {
    while (
      !this.closed &&
      this.active.size < this.limit &&
      this.queue.length
    ) {
      const job = this.queue.shift()!;
      const promise = this.run(job).finally(() => {
        this.active.delete(job.index);
        // Refill the slot this job just freed.
        this.pump();
        this.signalArrival();
      });
      this.active.set(job.index, promise);
    }
  }

  /**
   * The provider refused a call for too many at once: ask for fewer. The calls
   * already open wait for their place too, or they would all retry together.
   */
  private async slowDown(index: number): Promise<void> {
    this.limit = Math.max(1, this.limit - 1);
    const ahead = () => [...this.active.keys()].filter((i) => i < index).length;
    while (!this.closed && ahead() >= this.limit) await this.arrival;
  }

  /** Wakes whoever waits for audio; the next wait needs a new arrival. */
  private signalArrival(): void {
    this.notifyArrival();
    this.armArrival();
  }

  private armArrival(): void {
    this.arrival = new Promise((resolve) => (this.notifyArrival = resolve));
  }

  private async run(job: QueuedSegment): Promise<void> {
    const heard = this.chargeWhenHeard
      ? new Promise<boolean>((settle) =>
          this.unheard.set(job.index, { seconds: 0, settle }),
        )
      : undefined;
    try {
      const audio = await this.source.synthesize(
        job.text,
        this.params,
        this.currency,
        () => !this.closed,
        {
          onRateLimited: () => this.slowDown(job.index),
          ...(heard ? { heard } : {}),
        },
      );
      // Nothing speakable after cleaning: not a loss, just nothing to say.
      if (!audio) {
        this.skipped.add(job.index);
        return;
      }
      // The provider failed for good. The rest of the turn is still read; the
      // gap is recorded so the turn is never offered as complete audio.
      if (isSynthesisLoss(audio)) {
        this.loseSegment(job.index, audio.reason);
        return;
      }

      // Audio nobody hears is neither metered nor charged (QUI-1477).
      if (this.closed) {
        this.skipped.add(job.index);
        return;
      }
      const seconds = audio.generated ? (audio.seconds ?? 0) : 0;
      if (seconds > 0) {
        if (!heard) this.measure(seconds, job.index);
        else
          void heard.then((sounded) => {
            if (sounded) this.measure(seconds, job.index);
          });
      }
      const unheard = this.unheard.get(job.index);
      if (unheard)
        unheard.seconds = seconds || this.secondsOf(audio, job.text);

      this.synthesized++;
      this.mark('first_audio');
      this.marks.set('last_audio', this.since());
      const frame = this.frame(job.index, audio, false);
      this.ready.push(frame);
      this.orderedReady.set(job.index, frame);
    } catch (error) {
      // `synthesize` is documented not to throw, but a throw here would reach
      // `settle()` as an unhandled rejection and take the whole SSE turn down
      // over a piece of audio.
      this.loseSegment(job.index, `threw: ${(error as Error).message}`);
    } finally {
      // Lost or empty: it will never sound.
      if (!this.orderedReady.has(job.index)) this.settleHeard(job.index, false);
    }
  }

  private measure(seconds: number, index: number): void {
    try {
      this.meter?.(seconds, index);
    } catch (error) {
      this.logger.warn(
        `Voice meter threw for segment ${index}: ${(error as Error).message}`,
      );
    }
  }

  /**
   * The segment leaves for the listener, who plays them one after another: it
   * starts to sound when the ones sent before it end.
   */
  private scheduleHeard(index: number): void {
    const segment = this.unheard.get(index);
    if (!segment) return;
    const now = Date.now();
    const startsAt = Math.max(now, this.playsUntil);
    this.playsUntil = startsAt + segment.seconds * 1000;
    if (startsAt === now) {
      this.settleHeard(index, true);
      return;
    }
    segment.timer = setTimeout(
      () => this.settleHeard(index, true),
      startsAt - now,
    );
    segment.timer.unref?.();
  }

  private settleHeard(index: number, heard: boolean): void {
    const segment = this.unheard.get(index);
    if (!segment) return;
    this.unheard.delete(index);
    clearTimeout(segment.timer);
    segment.settle(heard);
  }

  private secondsOf(audio: CachedAudio, text: string): number {
    return estimateSpeechSeconds(
      audio.audioBase64,
      audio.contentType,
      text,
      this.params.speed,
    );
  }

  private loseSegment(index: number, reason: string): void {
    this.skipped.add(index);
    this.lost.push({ index, reason });
    this.logger.warn(`Speech segment ${index} lost: ${reason}`);
  }

  private frame(
    index: number,
    audio: CachedAudio,
    filler: boolean,
  ): VexiAudioFrame {
    return {
      type: 'audio',
      index,
      audio_base64: audio.audioBase64,
      content_type: audio.contentType,
      ...(filler ? { filler: true } : {}),
    };
  }

  /** First write wins: these mark when something *first* happened. */
  private mark(mark: TimingMark): void {
    if (!this.marks.has(mark)) this.marks.set(mark, this.since());
  }

  private since(): number {
    return Date.now() - this.startedAt;
  }
}
