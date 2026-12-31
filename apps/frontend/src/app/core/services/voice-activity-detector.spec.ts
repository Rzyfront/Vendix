import {
  VOICE_SAMPLE_RATE,
  VoiceActivityDetector,
  VoiceResampler,
  encodeVoiceWav,
} from './voice-activity-detector';
import { engine, join, knock, quiet, steadyVoice, voice } from './voice-activity.fixtures';

const seconds = (samples: Float32Array) => samples.length / VOICE_SAMPLE_RATE;

describe('VoiceActivityDetector (QUI-1540)', () => {
  let log: string[];
  let clips: Float32Array[];
  let detector: VoiceActivityDetector;
  const hear = (audio: Float32Array, speaker = false) => {
    for (let at = 0; at < audio.length; at += 341)
      detector.push(audio.slice(at, at + 341), speaker);
  };

  beforeEach(() => {
    log = [];
    clips = [];
    detector = new VoiceActivityDetector({
      started: (over) => log.push(over ? 'started-over' : 'started'),
      clip: (samples) => {
        clips.push(samples);
        log.push('clip');
      },
      ended: (accepted) => log.push(accepted ? 'ended' : 'discarded'),
    });
    hear(quiet(1000));
  });

  it('empieza con la voz, termina tras 1,2 s de silencio y guarda lo anterior a la detección', () => {
    hear(voice(400));
    expect(log).toEqual(['started']);
    hear(quiet(1000));
    expect(log).toEqual(['started']);
    hear(quiet(400));
    expect(log).toEqual(['started', 'clip', 'ended']);
    // 400 ms de voz más lo que sonó antes: la primera palabra no se corta.
    expect(seconds(clips[0])).toBeGreaterThan(0.75);
  });

  it('una pausa para pensar no corta el mensaje, y lo dicho antes ya se adelantó', () => {
    hear(voice(1500));
    hear(quiet(800));
    expect(log).toEqual(['started', 'clip']);
    hear(voice(1500));
    hear(quiet(1500));
    expect(log).toEqual(['started', 'clip', 'clip', 'ended']);
    // Cada audio sale una sola vez: no se paga dos veces.
    expect(clips.reduce((total, clip) => total + seconds(clip), 0)).toBeLessThan(4.9);
  });

  it('el silencio, un golpe y un motor no salen a transcribir', () => {
    hear(quiet(5000));
    hear(knock());
    hear(quiet(2000));
    hear(engine(6000));
    hear(quiet(3000));
    expect(clips.length).toBe(0);
    expect(log.filter((entry) => entry !== 'started' && entry !== 'discarded')).toEqual([]);
  });

  it('el límite sube con el ruido del lugar y baja cuando se calla', () => {
    const before = detector.threshold(false);
    hear(engine(4000, 0.05));
    const noisy = detector.threshold(false);
    expect(noisy).toBeGreaterThan(before * 2);
    hear(quiet(4000));
    expect(detector.threshold(false)).toBeLessThan(noisy / 2);
  });

  it('«Baja» pide hablar más fuerte que «Alta»', () => {
    const limit = (sensitivity: 'low' | 'normal' | 'high') => {
      detector.sensitivity = sensitivity;
      return detector.threshold(false);
    };
    expect(limit('low')).toBeGreaterThan(limit('normal'));
    expect(limit('normal')).toBeGreaterThan(limit('high'));
  });

  it('no se activa con la voz de Vex, y sí cuando la persona habla por encima', () => {
    hear(voice(6000, 0.05), true);
    expect(log).toEqual([]);
    hear(voice(1200, 0.4), true);
    expect(log).toEqual(['started-over']);
  });

  it('un aviso o una espera no enseñan cuánto eco entra: la voz de Vex no pasa por una persona', () => {
    const push = (audio: Float32Array, voiced: boolean) => {
      for (let at = 0; at < audio.length; at += 341)
        detector.push(audio.slice(at, at + 341), true, voiced);
    };
    push(quiet(3000), false);
    push(steadyVoice(4000, 0.06), true);
    expect(log).toEqual([]);
    // Otra espera larga no borra lo aprendido.
    push(quiet(8000), false);
    push(steadyVoice(4000, 0.06), true);
    expect(log).toEqual([]);
    push(steadyVoice(1200, 0.4), true);
    expect(log).toEqual(['started-over']);
  });

  it('un mensaje vacío sube el límite y uno con texto lo devuelve', () => {
    const before = detector.threshold(false);
    detector.feedback(false);
    expect(detector.threshold(false)).toBeGreaterThan(before);
    detector.feedback(true);
    expect(detector.threshold(false)).toBe(before);
  });

  it('un pedazo nunca pasa del tamaño que recibe el servidor', () => {
    for (let i = 0; i < 40; i++) hear(voice(1000));
    hear(quiet(1500));
    expect(clips.length).toBeGreaterThan(1);
    for (const clip of clips) expect(encodeVoiceWav(clip).size).toBeLessThan(1024 * 1024);
  });
});

describe('audio del modo en vivo', () => {
  it('baja a 16 kHz sin perder duración entre bloques', () => {
    for (const rate of [44_100, 48_000]) {
      const resampler = new VoiceResampler(rate);
      let total = 0;
      for (let i = 0; i < 100; i++) total += resampler.push(new Float32Array(rate / 100)).length;
      expect(Math.abs(total - VOICE_SAMPLE_RATE)).toBeLessThanOrEqual(1);
    }
  });

  it('arma un WAV que el servidor sabe leer', async () => {
    const wav = encodeVoiceWav(join(quiet(100), voice(100)));
    expect(wav.type).toBe('audio/wav');
    const view = new DataView(await wav.arrayBuffer());
    expect(view.getUint32(24, true)).toBe(VOICE_SAMPLE_RATE);
    expect(view.getUint32(40, true)).toBe(wav.size - 44);
  });
});
