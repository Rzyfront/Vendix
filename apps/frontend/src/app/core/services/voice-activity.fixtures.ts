import { VOICE_SAMPLE_RATE } from './voice-activity-detector';

/** Audio inventado para probar el modo en vivo sin micrófono (QUI-1540). */
let seed = 7;
const noise = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return (seed / 4294967296) * 2 - 1;
};

const build = (ms: number, at: (seconds: number) => number) =>
  Float32Array.from({ length: Math.round((ms * VOICE_SAMPLE_RATE) / 1000) }, (_, i) =>
    at(i / VOICE_SAMPLE_RATE),
  );

/** Cuarto casi callado. */
export const quiet = (ms: number) => build(ms, () => noise() * 0.001);

/** Voz: tono de 140 Hz con armónicos, en sílabas que bajan casi a silencio. */
export const voice = (ms: number, loud = 0.2) =>
  build(ms, (t) => {
    const syllable = Math.max(0.01, Math.sin(Math.PI * ((t * 4) % 1)) ** 1.5);
    let sample = 0;
    for (let h = 1; h <= 8; h++) sample += Math.sin(2 * Math.PI * 140 * h * t) / h;
    return sample * loud * 0.5 * syllable + noise() * 0.001;
  });

/** Voz seguida, como la de Vex por el altavoz: entre sílabas casi no baja. */
export const steadyVoice = (ms: number, loud = 0.2) =>
  build(ms, (t) => {
    const syllable = 0.45 + 0.55 * Math.sin(Math.PI * ((t * 5) % 1));
    let sample = 0;
    for (let h = 1; h <= 8; h++) sample += Math.sin(2 * Math.PI * 180 * h * t) / h;
    return sample * loud * 0.5 * syllable + noise() * 0.001;
  });

/** Motor parejo, con tono y sin sílabas. */
export const engine = (ms: number, loud = 0.2) =>
  build(ms, (t) => (Math.sign(Math.sin(2 * Math.PI * 110 * t)) + noise()) * loud * 0.5);

/** Golpe seco: loza, una puerta. */
export const knock = () => build(300, (t) => noise() * 0.6 * Math.exp(-t * 40));

export function join(...parts: Float32Array[]): Float32Array {
  const all = new Float32Array(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return all;
}
