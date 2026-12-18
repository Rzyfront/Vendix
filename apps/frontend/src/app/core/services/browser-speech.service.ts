import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import {
  DEFAULT_DEVICE_VOICE_RATE,
  clampVoiceRate,
  stripMarkdownForBrowserSpeech,
} from './voice-readout.types';

export interface BrowserVoiceOption {
  voiceURI: string;
  name: string;
  lang: string;
  /** `true` = instalada en el equipo; `false` = requiere internet y envía el texto a su proveedor. */
  localService: boolean;
  isLatinSpanish: boolean;
  voice: SpeechSynthesisVoice;
}

export interface BrowserSpeakOptions {
  voiceURI?: string | null;
  rate?: number;
  /** 0 a 1 (si se pasa > 1 se trata como 0..100). */
  volume?: number;
  stripMarkdown?: boolean;
}

export type BrowserSpeakFailureReason =
  | 'unsupported'
  | 'no_spanish_voice'
  | 'empty'
  | 'cancelled'
  | 'error';

export type BrowserSpeakResult =
  | { ok: true; voice: BrowserVoiceOption }
  | { ok: false; reason: BrowserSpeakFailureReason };

/** Regiones de español latinoamericano (preferidas antes de `es-ES` y `es`). */
const LATIN_SPANISH_REGIONS = new Set([
  '419', 'co', 'mx', 'us', 'ar', 'cl', 'pe', 'ec', 've', 'bo', 'cr', 'cu',
  'do', 'gt', 'hn', 'ni', 'pa', 'pr', 'py', 'sv', 'uy',
]);

/** Prioridad dentro de LatAm (Colombia y México suelen tener mejor dicción). */
const PREFERRED_LATIN_REGIONS = ['co', '419', 'mx', 'us', 'ar', 'cl', 'pe'];

/** Chrome corta locuciones largas (~15 s): partimos en frases acotadas. */
const MAX_CHUNK_CHARS = 180;
/** Espera máxima inicial por `voiceschanged` antes de concluir que no hay voces. */
const VOICES_SETTLE_MS = 1_200;
/** Espera corta si `speak()` llega justo antes de que `getVoices()` termine de poblarse. */
const SPEAK_VOICES_WAIT_MS = 350;
/** Mínimo del reloj guardián por fragmento para que la fila nunca se trabe. */
const MIN_WATCHDOG_MS = 8_000;
/** Margen adicional sobre la duración estimada del fragmento. */
const WATCHDOG_MARGIN_MS = 5_000;
/** Estimación conservadora por carácter a velocidad 1x. */
const MS_PER_CHAR_AT_1X = 160;

export function isSpanishLang(lang: string | null | undefined): boolean {
  return /^es(?:$|[-_])/i.test((lang ?? '').trim());
}

export function isLatinSpanishLang(lang: string | null | undefined): boolean {
  const match = /^es[-_]([a-z0-9]+)$/i.exec((lang ?? '').trim());
  if (!match) return false;
  return LATIN_SPANISH_REGIONS.has(match[1].toLowerCase());
}

/**
 * Ordena voces en español: primero instaladas en el equipo (`localService`),
 * luego español latinoamericano (CO/419/MX primero), luego resto de español y
 * orden alfabético.
 */
export function sortSpanishVoices(
  rawVoices: readonly SpeechSynthesisVoice[],
): BrowserVoiceOption[] {
  const spanish = rawVoices
    .filter((voice) => isSpanishLang(voice.lang))
    .map(
      (voice): BrowserVoiceOption => ({
        voiceURI: voice.voiceURI || voice.name,
        name: voice.name,
        lang: voice.lang,
        localService: voice.localService === true,
        isLatinSpanish: isLatinSpanishLang(voice.lang),
        voice,
      }),
    );

  const regionRank = (lang: string): number => {
    const match = /^es[-_]([a-z0-9]+)$/i.exec(lang.trim());
    if (!match) return PREFERRED_LATIN_REGIONS.length + 2;
    const region = match[1].toLowerCase();
    const idx = PREFERRED_LATIN_REGIONS.indexOf(region);
    if (idx !== -1) return idx;
    if (LATIN_SPANISH_REGIONS.has(region)) return PREFERRED_LATIN_REGIONS.length;
    return PREFERRED_LATIN_REGIONS.length + 1;
  };

  return spanish.sort((a, b) => {
    if (a.localService !== b.localService) return a.localService ? -1 : 1;
    if (a.isLatinSpanish !== b.isLatinSpanish) return a.isLatinSpanish ? -1 : 1;
    const regDiff = regionRank(a.lang) - regionRank(b.lang);
    if (regDiff !== 0) return regDiff;
    return a.name.localeCompare(b.name, 'es');
  });
}

/**
 * Divide textos largos en fragmentos naturales (≤ `MAX_CHUNK_CHARS`) para
 * evitar el corte silencioso de Chrome en lecturas largas.
 */
export function splitTextForSpeech(
  text: string,
  maxChars = MAX_CHUNK_CHARS,
): string[] {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return [];
  if (normalized.length <= maxChars) return [normalized];

  const chunks: string[] = [];
  let remaining = normalized;
  while (remaining.length > maxChars) {
    const slice = remaining.slice(0, maxChars + 1);
    let cut = -1;
    for (const sep of ['. ', '? ', '! ', '; ', ': ', ', ']) {
      const idx = slice.lastIndexOf(sep);
      if (idx >= Math.floor(maxChars * 0.4)) {
        cut = Math.max(cut, idx + sep.length);
      }
    }
    if (cut === -1) {
      const space = slice.lastIndexOf(' ');
      cut = space > 0 ? space : maxChars;
    }
    const piece = remaining.slice(0, cut).trim();
    if (piece) chunks.push(piece);
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

/**
 * QUI-1298 — servicio único de voz del equipo (`window.speechSynthesis`)
 * compartido por KDS, Vex, Vexi del panel, confirmaciones de voz de Vexi y
 * cualquier módulo futuro que hable.
 *
 * Contempla las particularidades reales de los navegadores:
 * - `getVoices()` llega vacío al inicio y se completa con `voiceschanged`.
 * - Chrome corta lecturas largas y a veces queda pausado.
 * - iPad/iOS requiere un toque previo (`unlock()`).
 * - Un reloj guardián por fragmento impide que la fila se trabe si `onend` no llega.
 * - Nunca lee en otro idioma si el equipo no tiene voces en español.
 */
@Injectable({ providedIn: 'root' })
export class BrowserSpeechService {
  private readonly destroyRef = inject(DestroyRef);

  private readonly _supported = signal(this.detectSupport());
  private readonly _voices = signal<BrowserVoiceOption[]>([]);
  private readonly _voicesLoaded = signal(false);
  private readonly _speaking = signal(false);

  readonly supported = this._supported.asReadonly();
  readonly voices = this._voices.asReadonly();
  readonly voicesLoaded = this._voicesLoaded.asReadonly();
  readonly speaking = this._speaking.asReadonly();
  readonly hasSpanishVoices = computed(() => this._voices().length > 0);
  readonly recommendedVoice = computed(() => this._voices()[0] ?? null);

  private generation = 0;
  private unlocked = false;
  private activeTimer: ReturnType<typeof setTimeout> | null = null;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private activeResolve: (() => void) | null = null;

  constructor() {
    if (!this._supported()) {
      this._voicesLoaded.set(true);
      return;
    }

    this.refreshVoices();
    const synth = this.getSynth();
    const onVoicesChanged = () => this.refreshVoices(true);
    synth?.addEventListener?.('voiceschanged', onVoicesChanged);

    // Algunos navegadores (Safari/headless o equipos sin voces) nunca disparan
    // `voiceschanged`: marcamos cargado tras una espera corta.
    this.settleTimer = setTimeout(() => {
      this.refreshVoices(true);
    }, VOICES_SETTLE_MS);

    this.destroyRef.onDestroy(() => {
      synth?.removeEventListener?.('voiceschanged', onVoicesChanged);
      if (this.settleTimer) clearTimeout(this.settleTimer);
      this.stop();
    });
  }

  /** Relee el catálogo de voces del navegador (solo español, ordenadas). */
  refreshVoices(markLoadedIfEmpty = false): BrowserVoiceOption[] {
    const synth = this.getSynth();
    if (!synth || typeof synth.getVoices !== 'function') {
      this._voices.set([]);
      this._voicesLoaded.set(true);
      return [];
    }
    const raw = synth.getVoices() ?? [];
    const sorted = sortSpanishVoices(raw);
    this._voices.set(sorted);
    if (raw.length > 0 || markLoadedIfEmpty) {
      this._voicesLoaded.set(true);
      if (this.settleTimer) {
        clearTimeout(this.settleTimer);
        this.settleTimer = null;
      }
    }
    return sorted;
  }

  /** Busca una voz por `voiceURI` o devuelve la recomendada en español. */
  resolveVoice(voiceURI?: string | null): BrowserVoiceOption | null {
    const list = this._voices().length ? this._voices() : this.refreshVoices();
    if (!list.length) return null;
    if (voiceURI) {
      const exact = list.find((v) => v.voiceURI === voiceURI);
      if (exact) return exact;
    }
    return list[0];
  }

  /**
   * Desbloquea `speechSynthesis` en iPad/iOS Safari dentro del gesto de toque
   * del usuario (clic en «Voz encendida», «Probar voz», «Escuchar», etc.).
   */
  unlock(): void {
    const synth = this.getSynth();
    if (!synth || !this._supported()) return;
    try {
      if (synth.paused) synth.resume();
      if (!this.unlocked && !synth.speaking) {
        const silent = new SpeechSynthesisUtterance(' ');
        silent.volume = 0;
        silent.lang = 'es-CO';
        synth.speak(silent);
      }
      this.unlocked = true;
    } catch {
      // No crítico: algunos navegadores restringen el utterance vacío.
    }
  }

  /** ¿Está hablando ahora mismo (propio o nativo)? */
  isSpeaking(): boolean {
    const synth = this.getSynth();
    return this._speaking() || synth?.speaking === true;
  }

  /**
   * Lee `text` con una voz en español del equipo. Nunca lee en otro idioma si
   * no hay voces en español. Resuelve siempre (nunca traba la fila).
   */
  async speak(
    rawText: string,
    options: BrowserSpeakOptions = {},
  ): Promise<BrowserSpeakResult> {
    if (!this._supported()) return { ok: false, reason: 'unsupported' };

    const cleaned = options.stripMarkdown
      ? stripMarkdownForBrowserSpeech(rawText)
      : (rawText ?? '').replace(/\s+/g, ' ').trim();
    if (!cleaned) return { ok: false, reason: 'empty' };

    const voice = await this.waitForVoice(options.voiceURI);
    if (!voice) return { ok: false, reason: 'no_spanish_voice' };

    this.stop();
    const myGen = ++this.generation;
    const rate = clampVoiceRate(options.rate ?? DEFAULT_DEVICE_VOICE_RATE);
    const volume = this.normalizeVolume(options.volume);
    const chunks = splitTextForSpeech(cleaned);
    if (!chunks.length) return { ok: false, reason: 'empty' };

    this._speaking.set(true);
    try {
      for (const chunk of chunks) {
        if (myGen !== this.generation) {
          return { ok: false, reason: 'cancelled' };
        }
        const ok = await this.speakChunk(chunk, voice, rate, volume, myGen);
        if (myGen !== this.generation) {
          return { ok: false, reason: 'cancelled' };
        }
        if (!ok) {
          return { ok: false, reason: 'error' };
        }
      }
      return { ok: true, voice };
    } finally {
      if (myGen === this.generation) {
        this._speaking.set(false);
      }
    }
  }

  /**
   * Lectura estricta para confirmaciones por voz de Vexi (`VexiVoiceConsentService`):
   * falla explícitamente si el navegador no puede leer el código audible, para
   * no omitir nunca la lectura del reto.
   */
  async speakConsent(text: string): Promise<void> {
    const synth = this.getSynth();
    if (!this._supported() || !synth) {
      throw new Error('No hay lectura audible disponible. Usa Aprobar.');
    }
    this.stop();
    const myGen = ++this.generation;
    const voice = await this.waitForVoice(null);
    const chunks = splitTextForSpeech(text);
    if (!chunks.length) {
      throw new Error('No se pudo leer la acción y el código. Usa Aprobar.');
    }
    this._speaking.set(true);
    try {
      for (const chunk of chunks) {
        if (myGen !== this.generation) {
          throw new Error('Lectura interrumpida.');
        }
        const ok = await this.speakChunk(chunk, voice, 1, 1, myGen, 'es-CO');
        if (myGen !== this.generation) {
          throw new Error('Lectura interrumpida.');
        }
        if (!ok) {
          throw new Error('No se pudo leer la acción y el código. Usa Aprobar.');
        }
      }
    } finally {
      if (myGen === this.generation) {
        this._speaking.set(false);
      }
    }
  }

  /** Detiene cualquier lectura en curso y limpia el reloj guardián. */
  stop(): void {
    this.generation++;
    this.clearActiveTimer();
    const pendingResolve = this.activeResolve;
    this.activeResolve = null;
    try {
      this.getSynth()?.cancel();
    } catch {
      // Ignorado: algunos entornos lanzan si no había síntesis activa.
    }
    this._speaking.set(false);
    pendingResolve?.();
  }

  private async waitForVoice(
    voiceURI?: string | null,
  ): Promise<BrowserVoiceOption | null> {
    const existing = this.resolveVoice(voiceURI);
    if (existing) return existing;
    if (this._voicesLoaded()) return null;

    await new Promise<void>((resolve) => {
      const synth = this.getSynth();
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        synth?.removeEventListener?.('voiceschanged', onChanged);
        resolve();
      };
      const onChanged = () => {
        this.refreshVoices();
        finish();
      };
      const timer = setTimeout(() => {
        this.refreshVoices(true);
        finish();
      }, SPEAK_VOICES_WAIT_MS);
      synth?.addEventListener?.('voiceschanged', onChanged);
    });

    return this.resolveVoice(voiceURI);
  }

  private speakChunk(
    text: string,
    voiceOption: BrowserVoiceOption | null,
    rate: number,
    volume: number,
    gen: number,
    fallbackLang = 'es-CO',
  ): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const synth = this.getSynth();
      if (!synth) {
        resolve(false);
        return;
      }

      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        this.clearActiveTimer();
        if (this.activeResolve === onStop) this.activeResolve = null;
        resolve(ok);
      };

      const onStop = () => finish(false);
      this.activeResolve = onStop;

      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = voiceOption?.lang ?? fallbackLang;
      if (voiceOption) {
        try {
          utterance.voice = voiceOption.voice;
        } catch {
          // Algunos navegadores rechazan una voz que dejó de existir; mantiene el idioma.
        }
      }
      utterance.rate = rate;
      utterance.volume = volume;

      const watchdogMs = Math.max(
        MIN_WATCHDOG_MS,
        Math.round((text.length * MS_PER_CHAR_AT_1X) / rate) + WATCHDOG_MARGIN_MS,
      );
      this.activeTimer = setTimeout(() => {
        try {
          synth.cancel();
        } catch {
          // noop
        }
        // El guardián evita que la fila se trabe si el navegador no dispara `onend`.
        finish(true);
      }, watchdogMs);

      utterance.onend = () => finish(gen === this.generation);
      utterance.onerror = (event: SpeechSynthesisErrorEvent) => {
        const err = event?.error;
        if (err === 'canceled' || err === 'interrupted') {
          finish(false);
          return;
        }
        finish(false);
      };

      try {
        if (synth.paused) synth.resume();
        synth.speak(utterance);
        // En algunos Chrome de escritorio la síntesis nace pausada tras cancelar.
        if (synth.paused) synth.resume();
      } catch {
        finish(false);
      }
    });
  }

  private clearActiveTimer(): void {
    if (this.activeTimer) {
      clearTimeout(this.activeTimer);
      this.activeTimer = null;
    }
  }

  private normalizeVolume(volume?: number): number {
    if (volume === undefined || !Number.isFinite(volume)) return 1;
    const normalized = volume > 1 ? volume / 100 : volume;
    return Math.max(0, Math.min(1, normalized));
  }

  private detectSupport(): boolean {
    return (
      typeof window !== 'undefined' &&
      typeof window.speechSynthesis !== 'undefined' &&
      typeof SpeechSynthesisUtterance !== 'undefined'
    );
  }

  private getSynth(): SpeechSynthesis | null {
    return typeof window !== 'undefined' && window.speechSynthesis
      ? window.speechSynthesis
      : null;
  }
}
