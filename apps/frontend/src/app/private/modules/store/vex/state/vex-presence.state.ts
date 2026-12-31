import type { VexMessage } from '../models/vex.models';
import { VEX_COPY } from '../vex-copy';

/**
 * Presence of Vex: what it is doing right now, from the person's point of
 * view. ONE pure function maps every source signal to ONE state, so the header
 * badge, the composer chip and the thread can never disagree.
 */
export type VexPresenceState =
  | 'listening_text'
  | 'preparing_mic'
  | 'listening_voice'
  | 'transcribing'
  | 'received'
  | 'thinking'
  | 'speaking'
  /** Live conversation: the microphone is open and nobody is talking. */
  | 'live_ready'
  | 'live_muted'
  | 'silent';

export interface VexPresenceInputs {
  /** The microphone is opening: what is said now is NOT recorded yet. */
  preparing: boolean;
  /** Dictation is capturing the microphone (`pipeline.recording()`). */
  recording: boolean;
  /** The dictated audio is being turned into text (`pipeline.state() === 'transcribing'`). */
  transcribing: boolean;
  /** What was said is already text and was just sent (`VEX_RECEIVED_MS`). */
  received: boolean;
  /** Vex is reading an answer aloud (`pipeline.speaking()`). */
  voice_speaking: boolean;
  /** A turn is in flight (`store.is_agent_typing()`). */
  agent_typing: boolean;
  /** The answer already has text (or blocks) on screen. */
  streaming_text: boolean;
  /** A tool of the turn is running (reading data, preparing a plan…). */
  tool_running: boolean;
  /** The person pressed a key in the composer less than `VEX_TYPING_IDLE_MS` ago. */
  typing: boolean;
  /** Live conversation with nothing else going on (QUI-1540). */
  live?: 'ready' | 'muted' | null;
}

/** Silence after the last keystroke before "listening" goes back to "silent". */
export const VEX_TYPING_IDLE_MS = 1200;

/** How long «Mensaje recibido» stays before «Pensando». */
export const VEX_RECEIVED_MS = 1200;

/**
 * Priority: listening_voice > preparing_mic > transcribing > speaking (voice)
 * > received > thinking > speaking (writing) > live > listening_text > silent.
 */
export function resolveVexPresence(input: VexPresenceInputs): VexPresenceState {
  if (input.recording) return 'listening_voice';
  if (input.preparing) return 'preparing_mic';
  if (input.transcribing) return 'transcribing';
  if (input.voice_speaking) return 'speaking';
  if (input.received) return 'received';
  if (input.agent_typing && (!input.streaming_text || input.tool_running))
    return 'thinking';
  if (input.agent_typing) return 'speaking';
  // Before the keyboard: an open microphone is always said.
  if (input.live) return input.live === 'muted' ? 'live_muted' : 'live_ready';
  if (input.typing) return 'listening_text';
  return 'silent';
}

/** Name of each state, the same in the status line and in the voice indicator. */
export function vexPresenceLabel(
  state: VexPresenceState,
  reading_aloud: boolean,
): string {
  const copy = VEX_COPY.presence;
  if (state === 'speaking')
    return reading_aloud ? copy.speaking_voice : copy.speaking_writing;
  return copy[state];
}

/** The moments of a spoken turn: the only states the voice indicator draws. */
export type VexVoiceMoment = Exclude<VexPresenceState, 'listening_text' | 'silent'>;

export function toVexVoiceMoment(state: VexPresenceState): VexVoiceMoment | null {
  return state === 'listening_text' || state === 'silent' ? null : state;
}

/** Icon per state: with the text and the color, three ways to tell them apart. */
export const VEX_PRESENCE_ICONS: Record<VexPresenceState, string> = {
  listening_text: 'message-square',
  preparing_mic: 'loader-2',
  listening_voice: 'mic',
  transcribing: 'file-text',
  received: 'check',
  thinking: 'brain',
  speaking: 'volume-2',
  live_ready: 'headphones',
  live_muted: 'mic-off',
  silent: 'moon',
};

/** `mm:ss` of an elapsed number of seconds (never negative). */
export function formatVexElapsed(total_seconds: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(total_seconds) ? total_seconds : 0));
  const minutes = Math.floor(safe / 60);
  const seconds = safe % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

/**
 * Message to highlight as "being read aloud": the one whose audio is playing,
 * and only while it plays and is still on screen. Never a guess — when the
 * spoken message is not in the open thread, nothing is highlighted.
 */
export function resolveSpokenMessageId(
  voice_speaking: boolean,
  spoken_message_id: string | null,
  thread_message_ids: readonly string[],
): string | null {
  if (!voice_speaking || !spoken_message_id) return null;
  return thread_message_ids.includes(spoken_message_id)
    ? spoken_message_id
    : null;
}

/** Relative height of each of the seven bars of the listening wave (center tallest). */
export const VEX_WAVE_SHAPE = [0.45, 0.7, 0.9, 1, 0.9, 0.7, 0.45] as const;

/** Same wave, wide enough to fill the voice indicator. */
export const VEX_STAGE_WAVE_SHAPE = [
  0.3, 0.5, 0.4, 0.7, 0.55, 0.85, 0.65, 1, 0.75, 0.9, 1, 0.9, 0.75, 1, 0.65,
  0.85, 0.55, 0.7, 0.4, 0.5, 0.3,
] as const;

/**
 * `scaleY` of one wave bar for a microphone level (0..1): a quiet room leaves
 * the bars at their floor, speech lifts them in proportion to the volume.
 */
export function vexWaveBarScale(level: number, weight: number): number {
  const safe = Number.isFinite(level) ? Math.min(1, Math.max(0, level)) : 0;
  const floor = 0.15;
  return Math.round((floor + (1 - floor) * safe * weight) * 100) / 100;
}

/**
 * An answer that has nothing to show yet (Vex is still thinking): the thread
 * does not draw it, so its avatar and a second loader never appear next to the
 * status line, which already says «Pensando» with the animated mark.
 */
export function isVexPendingPlaceholder(message: VexMessage): boolean {
  return (
    message.role === 'agent' &&
    !!message.streaming &&
    !message.content &&
    !message.blocks?.length &&
    !message.tool_steps?.length &&
    !message.plan &&
    !message.error
  );
}

/**
 * True when the last message the thread draws is Vex's: its avatar is already
 * on screen right above the status line, so the line must not repeat it.
 */
export function vexAvatarEndsThread(messages: readonly VexMessage[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (isVexPendingPlaceholder(message)) continue;
    return message.role === 'agent';
  }
  return false;
}
