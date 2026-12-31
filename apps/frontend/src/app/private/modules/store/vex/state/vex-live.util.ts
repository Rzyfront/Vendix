import type { VexiReading } from '../../../../../core/services/vexi-voice-pipeline.service';
import { stripMarkdownForBrowserSpeech } from '../../../../../core/services/voice-readout.types';

/** Palabras sin tildes, mayúsculas ni signos. */
function words(text: string): string[] {
  return (
    text
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .match(/[a-z0-9]+/g) ?? []
  );
}

/**
 * Con menos palabras, la persona pudo repetir a propósito algo que dijo Vex:
 * solo es eco si copia lo que él leía en ese momento.
 */
const MIN_ECHO_WORDS = 5;
/** Un pedazo de palabra más corto que esto se parece a cualquiera. */
const MIN_CUT_WORD = 3;

/**
 * ¿Es la propia voz de Vex, oída por el micrófono? `spoken`: toda la respuesta.
 * `reading`: el tramo que leía cuando el micrófono oyó a alguien. Vex se calla
 * apenas se oye algo, así que su eco casi siempre queda en 2 a 4 palabras.
 */
export function soundsLikeEcho(heard: string, spoken: string, reading = ''): boolean {
  const said = words(heard);
  if (said.length < 2) return false;
  if (said.length < MIN_ECHO_WORDS) return copies(said, words(reading));
  const pairs = (list: string[]) => list.slice(1).map((word, index) => `${list[index]} ${word}`);
  const known = new Set(pairs(words(spoken)));
  const repeated = pairs(said).filter((pair) => known.has(pair)).length;
  return repeated / (said.length - 1) >= 0.8;
}

/** Las mismas palabras seguidas; la primera y la última pueden venir cortadas. */
function copies(said: string[], source: string[]): boolean {
  const last = said.length - 1;
  const same = (word: string, at: number, full: string) =>
    word === full ||
    (word.length >= MIN_CUT_WORD &&
      ((at === 0 && full.endsWith(word)) || (at === last && full.startsWith(word))));
  return source.some(
    (_, from) =>
      from + last < source.length && said.every((word, at) => same(word, at, source[from + at])),
  );
}

/** Letras por segundo de una lectura lenta (cifras, pausas) y de una rápida. */
const SLOW_READING = 7;
const FAST_READING = 20;
/** El eco empieza antes de que el detector lo confirme y el altavoz suena con retraso. */
const HEARD_BEFORE_MS = 2500;
const HEARD_AFTER_MS = 500;

/** Lo que podía estar sonando en ese punto de la lectura de `answer`. */
export function readingWindow(reading: VexiReading, answer: string): string {
  const { heard_ms, rate } = reading;
  const plain = stripMarkdownForBrowserSpeech(reading.text ?? answer);
  const chars = (ms: number, per_second: number) =>
    Math.max(0, Math.round((ms / 1000) * per_second * rate));
  const to = chars(heard_ms + HEARD_AFTER_MS, FAST_READING);
  const from = Math.min(
    chars(heard_ms - HEARD_BEFORE_MS, SLOW_READING),
    // Si la lectura fue más lenta de lo previsto, al menos cuenta el final.
    Math.max(0, plain.length - chars(HEARD_BEFORE_MS, FAST_READING)),
  );
  const end = plain.indexOf(' ', to);
  const current = plain.slice(plain.lastIndexOf(' ', from) + 1, end < 0 ? undefined : end);
  if (heard_ms >= HEARD_BEFORE_MS) return current;
  const before = stripMarkdownForBrowserSpeech(reading.before);
  return `${before.slice(-chars(HEARD_BEFORE_MS, FAST_READING))} ${current}`;
}

/** Lo que los transcriptores inventan cuando solo oyen ruido o música. */
const INVENTED =
  /^(subtitulos (realizados )?por|subtitulado por|gracias por ver|suscribete|no olvides suscribirte|musica$|aplausos$)/;

/** `false`: no dice nada y no se le envía a Vex. */
export function isUsableTranscript(text: string): boolean {
  const said = words(text).join(' ');
  return said.length > 0 && !INVENTED.test(said);
}
