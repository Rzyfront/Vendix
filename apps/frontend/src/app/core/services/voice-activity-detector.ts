/**
 * QUI-1540 · Decide, a partir del volumen del micrófono, cuándo empieza y
 * cuándo termina de hablar la persona. No graba ni envía nada: recibe audio y
 * avisa. Corre en el navegador, sin descargas ni servicios.
 *
 * El límite no es fijo: sale de lo que suena en el lugar durante los últimos
 * segundos. Además del volumen exige que suene a voz (tono entre 70 y 400 Hz y
 * volumen que sube y baja), para que un golpe o una licuadora no gasten IA.
 */

export type VoiceSensitivity = 'low' | 'normal' | 'high';

export const VOICE_SENSITIVITIES: readonly VoiceSensitivity[] = ['low', 'normal', 'high'];

export function isVoiceSensitivity(value: unknown): value is VoiceSensitivity {
  return VOICE_SENSITIVITIES.includes(value as VoiceSensitivity);
}

/** Todo el audio del modo en vivo viaja a esta frecuencia: suficiente para voz. */
export const VOICE_SAMPLE_RATE = 16_000;
const FRAME_MS = 20;
export const VOICE_FRAME_SAMPLES = (VOICE_SAMPLE_RATE * FRAME_MS) / 1000;

/** Cuántas veces más fuerte que el ambiente debe sonar la voz, y su mínimo absoluto. */
const SENSITIVITY: Record<VoiceSensitivity, { over: number; min: number }> = {
  low: { over: 2.4, min: 0.016 },
  normal: { over: 1.7, min: 0.009 },
  high: { over: 1.3, min: 0.005 },
};

/** Voz necesaria para empezar, dentro de `START_WINDOW_MS`. */
export const START_VOICE_MS = 200;
/** Encima de la voz de Vex se pide más: ahí un error lo callaría. */
const START_OVER_SPEAKER_MS = 300;
const START_WINDOW_MS = 460;
/** Parte de esa voz que debe tener tono. */
const START_PITCHED_MS = 100;
/** Silencio que cierra el mensaje. */
export const END_SILENCE_MS = 1200;
/** Pausa que ya deja adelantar el pedazo dicho, sin cerrar el mensaje. */
const CLIP_SILENCE_MS = 500;
const MIN_CLIP_VOICE_MS = 600;
/** Audio anterior a la detección: la primera palabra no se corta. */
export const PRE_ROLL_MS = 400;
/** Sobre la voz de Vex se guarda menos, para no arrastrar lo que él decía. */
const PRE_ROLL_OVER_SPEAKER_MS = 200;
const TAIL_MS = 240;
/** El servidor recibe hasta 1 MB por pedazo: 28 s a 16 kHz. */
const MAX_CLIP_MS = 28_000;
const MAX_PHRASE_MS = 120_000;
/** Un ruido suelto en la pausa no la reinicia; seguir hablando sí. */
const RESUME_MS = 80;
const RESUME_WINDOW_MS = 200;
/** Ventana con la que se conoce el ruido del lugar. */
const AMBIENT_MS = 6000;
/** Si el ruido paró hace este rato, el límite baja sin esperar toda la ventana. */
const QUIET_AGAIN_MS = 1500;
const CALIBRATION_MS = 400;
/** Eco que hay que oír antes de dejar que alguien interrumpa a Vex. */
const ECHO_LEARN_MS = 600;
const ECHO_OVER = 1.4;
/**
 * Entre sílabas la voz baja hasta el ruido del lugar. Si ni sus momentos más
 * suaves bajan, no es una persona: arrancó un motor, una licuadora o la música.
 */
const FLAT_RATIO = 0.3;
const FLAT_OVER_AMBIENT = 2;
const FLAT_AFTER_MS = 700;
const FLAT_WINDOW_MS = 3000;
/** Cada mensaje que resultó vacío sube el límite; uno con texto lo devuelve. */
const MAX_PENALTY = 2.2;

export interface VoiceActivityEvents {
  /** Alguien empezó a hablar. `over_speaker`: mientras el equipo sonaba. */
  started(over_speaker: boolean): void;
  /** Un pedazo listo para pasar a texto. Cada audio sale una sola vez. */
  clip(samples: Float32Array): void;
  /** Terminó. `accepted: false` = era ruido y no salió ningún pedazo. */
  ended(accepted: boolean): void;
}

interface Frame {
  samples: Float32Array;
  level: number;
  loud: boolean;
  pitched: boolean;
  /** Dónde contarla si pasa y no era el comienzo de una voz. */
  unlearned?: number[];
}

/** Valor bajo el cual queda la fracción `at` de la lista. */
export function percentile(values: readonly number[], at: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * at))];
}

/**
 * ¿Se repite como una voz? Autocorrelación entre 70 y 400 Hz sobre 40 ms,
 * tomando una de cada dos muestras: barato y suficiente para decidir.
 */
export function hasVoicePitch(samples: Float32Array): boolean {
  const n = samples.length >> 1;
  const half = new Float32Array(n);
  let energy = 0;
  for (let i = 0; i < n; i++) {
    half[i] = (samples[2 * i] + samples[2 * i + 1]) / 2;
    energy += half[i] * half[i];
  }
  if (energy === 0) return false;
  const rate = VOICE_SAMPLE_RATE / 2;
  for (let lag = Math.floor(rate / 400); lag <= Math.ceil(rate / 70) && lag < n; lag++) {
    let cross = 0;
    let a = 0;
    let b = 0;
    for (let i = 0; i + lag < n; i++) {
      cross += half[i] * half[i + lag];
      a += half[i] * half[i];
      b += half[i + lag] * half[i + lag];
    }
    if (cross > 0.6 * Math.sqrt(a * b)) return true;
  }
  return false;
}

export class VoiceActivityDetector {
  sensitivity: VoiceSensitivity = 'normal';

  private rest: Float32Array = new Float32Array(0);
  private previous: Float32Array = new Float32Array(VOICE_FRAME_SAMPLES);
  private hp_in = 0;
  private hp_out = 0;
  private level = 0;
  private penalty = 1;

  private readonly ambient: number[] = [];
  private readonly echo: number[] = [];
  /** Audio reciente, por si alguien empieza a hablar. */
  private recent: Frame[] = [];

  /** Mensaje en curso; `null` = nadie habla. */
  private phrase: {
    frames: Frame[];
    levels: number[];
    peak: number;
    total: number;
    silence: number;
    /** Voz que aún no ha salido en un pedazo. */
    voice: number;
    pitched: number;
    clips: number;
  } | null = null;

  constructor(private readonly events: VoiceActivityEvents) {}

  get speaking(): boolean {
    return this.phrase !== null;
  }

  /** Ya oyó el lugar lo suficiente para distinguir una voz. */
  get ready(): boolean {
    return this.ambient.length * FRAME_MS >= CALIBRATION_MS;
  }

  /**
   * `speaker`: el equipo está sonando (Vex o un aviso). Lo que se oiga entonces
   * es eco hasta que alguien suene claramente por encima.
   *
   * `voice`: de verdad se oye una voz. Solo ahí se aprende cuánto eco entra: en
   * un aviso o una espera casi no hay, y la voz de Vex pasaría por una persona.
   */
  push(samples: Float32Array, speaker: boolean, voice = speaker): void {
    let data = samples;
    if (this.rest.length) {
      data = new Float32Array(this.rest.length + samples.length);
      data.set(this.rest);
      data.set(samples, this.rest.length);
    }
    let at = 0;
    for (; at + VOICE_FRAME_SAMPLES <= data.length; at += VOICE_FRAME_SAMPLES)
      this.frame(data.slice(at, at + VOICE_FRAME_SAMPLES), speaker, voice);
    this.rest = data.slice(at);
  }

  /** Olvida lo que se estaba diciendo, sin avisar. Conserva el ruido del lugar. */
  drop(): void {
    this.phrase = null;
    this.recent = [];
    this.rest = new Float32Array(0);
    this.level = 0;
  }

  /** Para otra conversación: puede ser en otro lugar. */
  reset(): void {
    this.drop();
    this.ambient.length = 0;
    this.echo.length = 0;
    this.penalty = 1;
  }

  /** Lo que se tomó por voz no decía nada, o sí: ajusta el límite. */
  feedback(had_text: boolean): void {
    this.penalty = had_text ? 1 : Math.min(MAX_PENALTY, this.penalty * 1.25);
  }

  /** Límite que hay que superar ahora mismo. */
  threshold(speaker: boolean): number {
    const { over, min } = SENSITIVITY[this.sensitivity];
    const lately = Math.max(0, ...this.ambient.slice(-QUIET_AGAIN_MS / FRAME_MS));
    const noise = Math.min(percentile(this.ambient, 0.9), lately * 1.2);
    const base = Math.max(min, noise * over) * this.penalty;
    return speaker ? Math.max(base, percentile(this.echo, 0.95) * ECHO_OVER) : base;
  }

  private frame(samples: Float32Array, speaker: boolean, voice: boolean): void {
    this.level = this.level * 0.5 + this.loudness(samples) * 0.5;
    const both = new Float32Array(VOICE_FRAME_SAMPLES * 2);
    both.set(this.previous);
    both.set(samples, VOICE_FRAME_SAMPLES);
    this.previous = samples;

    const start = this.threshold(speaker && !this.phrase);
    // Ya hablando, basta con menos: las sílabas suaves también son del mensaje.
    const limit = this.phrase ? Math.max(start * 0.7, this.phrase.peak * 0.08) : start;
    const loud = this.level > limit;
    const frame: Frame = {
      samples,
      level: this.level,
      loud,
      pitched: loud && hasVoicePitch(both),
    };
    if (this.phrase) this.follow(frame);
    else this.wait(frame, speaker, voice);
  }

  private wait(frame: Frame, speaker: boolean, voice: boolean): void {
    const calibrated = speaker ? this.echo.length * FRAME_MS >= ECHO_LEARN_MS : this.ready;
    const heard = !speaker ? this.ambient : voice ? this.echo : null;
    // Lo que sonó fuerte puede ser el comienzo de una voz: solo cuenta como
    // ruido del lugar cuando ya pasó y no lo era. Si no, la voz se tapa sola.
    if (heard) {
      if (frame.loud && calibrated) frame.unlearned = heard;
      else this.learn(heard, frame.level);
    }

    this.recent.push(frame);
    const keep = (START_WINDOW_MS + PRE_ROLL_MS) / FRAME_MS;
    if (this.recent.length > keep) {
      const past = this.recent.shift()!;
      if (past.unlearned) this.learn(past.unlearned, past.level);
    }
    if (!calibrated || !frame.loud) return;

    const from = Math.max(0, this.recent.length - START_WINDOW_MS / FRAME_MS);
    const window = this.recent.slice(from);
    const loud = window.filter((f) => f.loud).length * FRAME_MS;
    const pitched = window.filter((f) => f.pitched).length * FRAME_MS;
    if (loud < (speaker ? START_OVER_SPEAKER_MS : START_VOICE_MS) || pitched < START_PITCHED_MS)
      return;

    const onset = from + window.findIndex((f) => f.loud);
    const before = (speaker ? PRE_ROLL_OVER_SPEAKER_MS : PRE_ROLL_MS) / FRAME_MS;
    const frames = this.recent.slice(Math.max(0, onset - before));
    this.recent = [];
    this.phrase = {
      frames,
      levels: window.filter((f) => f.loud).map((f) => f.level),
      peak: Math.max(...window.map((f) => f.level)),
      total: frames.length * FRAME_MS,
      silence: 0,
      voice: loud,
      pitched,
      clips: 0,
    };
    this.events.started(speaker);
  }

  private follow(frame: Frame): void {
    const phrase = this.phrase!;
    phrase.frames.push(frame);
    phrase.total += FRAME_MS;
    phrase.peak = Math.max(frame.level, phrase.peak * 0.998);
    if (frame.loud) {
      phrase.voice += FRAME_MS;
      if (frame.pitched) phrase.pitched += FRAME_MS;
    }

    const back = phrase.frames.slice(-RESUME_WINDOW_MS / FRAME_MS);
    const talking = back.filter((f) => f.loud).length * FRAME_MS >= RESUME_MS;
    phrase.silence = talking ? 0 : phrase.silence + FRAME_MS;
    if (talking) {
      phrase.levels.push(frame.level);
      if (phrase.levels.length > FLAT_WINDOW_MS / FRAME_MS) phrase.levels.shift();
      if (phrase.levels.length * FRAME_MS >= FLAT_WINDOW_MS && this.isFlat()) return this.reject();
    }

    if (phrase.silence >= END_SILENCE_MS || phrase.total >= MAX_PHRASE_MS) return this.finish();
    const length = phrase.frames.length * FRAME_MS;
    if (
      (phrase.silence >= CLIP_SILENCE_MS && phrase.voice >= MIN_CLIP_VOICE_MS) ||
      length >= MAX_CLIP_MS
    )
      this.emitClip();
  }

  private finish(): void {
    const phrase = this.phrase!;
    // Con un pedazo ya enviado, la cola solo sale si alcanzó a decir algo más.
    this.emitClip();
    if (!this.phrase) return;
    this.phrase = null;
    if (!phrase.clips) this.teach(phrase.levels);
    this.events.ended(phrase.clips > 0);
  }

  private emitClip(): void {
    const phrase = this.phrase!;
    const { frames, voice, pitched } = phrase;
    let sent = frames.length - TAIL_MS / FRAME_MS;
    if (voice >= START_VOICE_MS / 2 && pitched >= START_PITCHED_MS / 2) {
      if (!phrase.clips && this.isFlat()) return this.reject();
      const last = frames.reduce((at, frame, index) => (frame.loud ? index : at), 0);
      const used = frames.slice(0, last + 1 + TAIL_MS / FRAME_MS);
      sent = used.length;
      const samples = new Float32Array(used.length * VOICE_FRAME_SAMPLES);
      used.forEach((frame, index) => samples.set(frame.samples, index * VOICE_FRAME_SAMPLES));
      phrase.clips++;
      this.events.clip(samples);
    }
    // El siguiente pedazo sigue justo donde quedó este.
    phrase.frames = frames.slice(Math.max(0, sent));
    phrase.voice = 0;
    phrase.pitched = 0;
  }

  private isFlat(): boolean {
    const levels = this.phrase!.levels;
    if (levels.length * FRAME_MS < FLAT_AFTER_MS) return false;
    const softest = percentile(levels, 0.1);
    return (
      softest > percentile(levels, 0.9) * FLAT_RATIO &&
      softest > percentile(this.ambient, 0.9) * FLAT_OVER_AMBIENT
    );
  }

  /** Era un ruido parejo: desde ya es parte del ruido del lugar. */
  private reject(): void {
    const { clips, levels } = this.phrase!;
    this.phrase = null;
    this.teach(levels);
    this.events.ended(clips > 0);
  }

  private teach(levels: readonly number[]): void {
    for (const level of levels) this.learn(this.ambient, level);
  }

  private learn(window: number[], level: number): void {
    window.push(level);
    if (window.length > AMBIENT_MS / FRAME_MS) window.shift();
  }

  /** Volumen (RMS) sin los graves del lugar: motores, viento, golpes a la mesa. */
  private loudness(samples: Float32Array): number {
    let sum = 0;
    for (const sample of samples) {
      this.hp_out = 0.95 * (this.hp_out + sample - this.hp_in);
      this.hp_in = sample;
      sum += this.hp_out * this.hp_out;
    }
    return Math.sqrt(sum / samples.length);
  }
}

/**
 * Baja el audio del micrófono (44,1 o 48 kHz según el equipo) a 16 kHz,
 * promediando. Guarda el sobrante entre llamadas: no quedan cortes.
 */
export class VoiceResampler {
  private readonly step: number;
  private filled = 0;
  private sum = 0;

  constructor(input_rate: number) {
    this.step = input_rate / VOICE_SAMPLE_RATE;
  }

  push(input: Float32Array): Float32Array {
    if (this.step === 1) return input;
    const output: number[] = [];
    for (const sample of input) {
      let left = 1;
      while (this.filled + left >= this.step) {
        const part = this.step - this.filled;
        output.push((this.sum + sample * part) / this.step);
        left -= part;
        this.filled = 0;
        this.sum = 0;
      }
      this.sum += sample * left;
      this.filled += left;
    }
    return Float32Array.from(output);
  }
}

/** WAV mono de 16 bits. Sube una voz lejana hasta un volumen fácil de entender. */
export function encodeVoiceWav(samples: Float32Array): Blob {
  let peak = 0;
  for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
  const gain = peak > 0 ? Math.min(8, Math.max(1, 0.7 / peak)) : 1;
  const view = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const text = (at: number, value: string) =>
    [...value].forEach((char, index) => view.setUint8(at + index, char.charCodeAt(0)));
  text(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, VOICE_SAMPLE_RATE, true);
  view.setUint32(28, VOICE_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  samples.forEach((sample, index) =>
    view.setInt16(44 + index * 2, Math.max(-1, Math.min(1, sample * gain)) * 0x7fff, true),
  );
  return new Blob([view.buffer], { type: 'audio/wav' });
}
