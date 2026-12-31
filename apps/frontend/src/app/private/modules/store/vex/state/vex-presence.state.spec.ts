import { VexMessage } from '../models/vex.models';
import {
  VEX_PRESENCE_ICONS,
  VEX_WAVE_SHAPE,
  VexPresenceInputs,
  formatVexElapsed,
  isVexPendingPlaceholder,
  resolveSpokenMessageId,
  vexAvatarEndsThread,
  resolveVexPresence,
  toVexVoiceMoment,
  vexPresenceLabel,
  vexWaveBarScale,
} from './vex-presence.state';

const IDLE: VexPresenceInputs = {
  recording: false,
  preparing: false,
  received: false,
  transcribing: false,
  voice_speaking: false,
  agent_typing: false,
  streaming_text: false,
  tool_running: false,
  typing: false,
};

const state = (patch: Partial<VexPresenceInputs>) =>
  resolveVexPresence({ ...IDLE, ...patch });

describe('resolveVexPresence', () => {
  it('is silent when nothing happens', () => {
    expect(state({})).toBe('silent');
  });

  it('listens to text while the person types', () => {
    expect(state({ typing: true })).toBe('listening_text');
  });

  it('listens to voice while dictating, over everything else', () => {
    expect(
      state({
        recording: true,
        voice_speaking: true,
        agent_typing: true,
        typing: true,
      }),
    ).toBe('listening_voice');
  });

  it('thinks from the send until the first text', () => {
    expect(state({ agent_typing: true })).toBe('thinking');
  });

  it('tells apart preparing, transcribing, received and thinking', () => {
    expect(state({ preparing: true })).toBe('preparing_mic');
    expect(state({ preparing: true, recording: true })).toBe('listening_voice');
    expect(state({ transcribing: true })).toBe('transcribing');
    expect(state({ received: true, agent_typing: true })).toBe('received');
    expect(state({ received: true, agent_typing: true, voice_speaking: true })).toBe('speaking');
  });

  it('every spoken moment has its own text and its own icon', () => {
    const moments = ['preparing_mic', 'listening_voice', 'transcribing', 'received', 'thinking', 'speaking', 'live_ready', 'live_muted'] as const;
    expect(new Set(moments.map((m) => vexPresenceLabel(m, true))).size).toBe(moments.length);
    expect(new Set(moments.map((m) => VEX_PRESENCE_ICONS[m])).size).toBe(moments.length);
    expect(toVexVoiceMoment('silent')).toBeNull();
    expect(toVexVoiceMoment('listening_text')).toBeNull();
  });

  it('a live conversation always says how the microphone is when nothing else happens', () => {
    expect(state({ live: 'ready' })).toBe('live_ready');
    expect(state({ live: 'muted', typing: true })).toBe('live_muted');
    expect(state({ live: 'ready', agent_typing: true })).toBe('thinking');
    expect(state({ live: 'ready', recording: true })).toBe('listening_voice');
  });

  it('keeps thinking while a tool runs even after text arrived', () => {
    expect(
      state({ agent_typing: true, streaming_text: true, tool_running: true }),
    ).toBe('thinking');
  });

  it('speaks while the text streams', () => {
    expect(state({ agent_typing: true, streaming_text: true })).toBe('speaking');
  });

  it('speaks when reading aloud, before thinking and typing', () => {
    expect(
      state({ voice_speaking: true, agent_typing: true, typing: true }),
    ).toBe('speaking');
  });

  it('prefers thinking over listening_text', () => {
    expect(state({ agent_typing: true, typing: true })).toBe('thinking');
  });
});

describe('formatVexElapsed', () => {
  it('formats mm:ss', () => {
    expect(formatVexElapsed(0)).toBe('00:00');
    expect(formatVexElapsed(65)).toBe('01:05');
    expect(formatVexElapsed(600)).toBe('10:00');
  });

  it('is safe with bad input', () => {
    expect(formatVexElapsed(-3)).toBe('00:00');
    expect(formatVexElapsed(Number.NaN)).toBe('00:00');
  });
});

describe('resolveSpokenMessageId', () => {
  const thread = ['m-1', 'm-2', 'm-3'];

  it('highlights the message that is being read, not the last one', () => {
    expect(resolveSpokenMessageId(true, 'm-2', thread)).toBe('m-2');
  });

  it('highlights nothing when no audio is playing', () => {
    expect(resolveSpokenMessageId(false, 'm-2', thread)).toBeNull();
  });

  it('highlights nothing when the spoken message is not on screen', () => {
    expect(resolveSpokenMessageId(true, 'm-9', thread)).toBeNull();
    expect(resolveSpokenMessageId(true, null, thread)).toBeNull();
  });
});

describe('vexWaveBarScale', () => {
  it('keeps the bars at their floor in silence', () => {
    for (const weight of VEX_WAVE_SHAPE) {
      expect(vexWaveBarScale(0, weight)).toBe(0.15);
    }
  });

  it('grows with the microphone volume', () => {
    const quiet = vexWaveBarScale(0.2, 1);
    const loud = vexWaveBarScale(0.8, 1);
    expect(loud).toBeGreaterThan(quiet);
    expect(vexWaveBarScale(1, 1)).toBe(1);
  });

  it('draws the center bar taller than the edges at the same volume', () => {
    expect(vexWaveBarScale(0.6, 1)).toBeGreaterThan(vexWaveBarScale(0.6, 0.45));
  });

  it('is safe with bad input', () => {
    expect(vexWaveBarScale(Number.NaN, 1)).toBe(0.15);
    expect(vexWaveBarScale(7, 1)).toBe(1);
    expect(vexWaveBarScale(-2, 1)).toBe(0.15);
  });
});

describe('where the Vex avatar is', () => {
  const at = new Date('2026-12-01T12:00:00Z');
  const user: VexMessage = { id: 'u', role: 'user', content: 'Hola', created_at: at };
  const answer: VexMessage = { id: 'a', role: 'agent', content: 'Hola', created_at: at };
  const thinking: VexMessage = { id: 'p', role: 'agent', content: '', streaming: true, created_at: at };

  it('an answer with nothing to show yet is a placeholder; one with text, tools or an error is not', () => {
    expect(isVexPendingPlaceholder(thinking)).toBeTrue();
    expect(isVexPendingPlaceholder({ ...thinking, content: 'Ya' })).toBeFalse();
    expect(
      isVexPendingPlaceholder({
        ...thinking,
        tool_steps: [{ id: 't', name: 'read_sales', status: 'running' }],
      }),
    ).toBeFalse();
    expect(isVexPendingPlaceholder({ ...thinking, error: 'Falló' })).toBeFalse();
    expect(isVexPendingPlaceholder(answer)).toBeFalse();
  });

  it('the thread ends with the avatar only when its last drawn message is Vex’s', () => {
    expect(vexAvatarEndsThread([])).toBeFalse();
    expect(vexAvatarEndsThread([answer, user])).toBeFalse();
    expect(vexAvatarEndsThread([user, answer])).toBeTrue();
    expect(vexAvatarEndsThread([user, answer, user, thinking])).toBeFalse();
    expect(vexAvatarEndsThread([user, thinking])).toBeFalse();
  });
});
