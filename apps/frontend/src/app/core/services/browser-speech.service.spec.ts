import { computed, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  BrowserSpeechService,
  sortSpanishVoices,
  splitTextForSpeech,
} from './browser-speech.service';
import { stripMarkdownForBrowserSpeech } from './voice-readout.types';

function makeVoice(
  name: string,
  lang: string,
  localService: boolean,
): SpeechSynthesisVoice {
  return {
    voiceURI: `${name}::${lang}`,
    name,
    lang,
    localService,
    default: false,
  } as SpeechSynthesisVoice;
}

describe('BrowserSpeechService (QUI-1298)', () => {
  describe('sortSpanishVoices', () => {
    it('filtra solo español y propone primero instaladas en el equipo y luego español latino', () => {
      const sorted = sortSpanishVoices([
        makeVoice('English US', 'en-US', true),
        makeVoice('Google Español (en línea)', 'es-US', false),
        makeVoice('Mónica', 'es-ES', true),
        makeVoice('Paulina', 'es-MX', true),
        makeVoice('Soledad', 'es-CO', true),
        makeVoice('Google España', 'es-ES', false),
      ]);

      expect(sorted.map((v) => v.name)).toEqual([
        'Soledad',
        'Paulina',
        'Mónica',
        'Google Español (en línea)',
        'Google España',
      ]);
      expect(sorted[0].localService).toBeTrue();
      expect(sorted[0].isLatinSpanish).toBeTrue();
      expect(sorted[3].localService).toBeFalse();
    });
  });

  describe('splitTextForSpeech y stripMarkdownForBrowserSpeech', () => {
    it('parte textos largos en fragmentos acotados sin romper palabras', () => {
      const longText = `${'Este es un pedido largo con varios platos de la cocina. '.repeat(6)}`;
      const chunks = splitTextForSpeech(longText, 120);
      expect(chunks.length).toBeGreaterThan(2);
      for (const chunk of chunks) {
        expect(chunk.length).toBeLessThanOrEqual(120);
      }
    });

    it('limpia markdown antes de leer respuestas de Vex o Vexi', () => {
      expect(
        stripMarkdownForBrowserSpeech('**Ventas de hoy**: `120` en [ver reporte](https://x)\n- Café'),
      ).toBe('Ventas de hoy: 120 en ver reporte Café');
    });
  });

  describe('ciclo de vida y reproducción', () => {
    let originalSynth: PropertyDescriptor | undefined;
    let originalUtterance: typeof SpeechSynthesisUtterance | undefined;
    let listeners: Map<string, Set<() => void>>;
    let fakeVoices: SpeechSynthesisVoice[];
    /** `navigator.userActivation` de la página: el navegador headless nunca recibió un toque. */
    let activation: { hasBeenActive: boolean };
    let spokenUtterances: Array<{
      text: string;
      lang: string;
      voice: SpeechSynthesisVoice | null;
      rate: number;
      volume: number;
      onend: ((ev: SpeechSynthesisEvent) => void) | null;
      onerror: ((ev: SpeechSynthesisErrorEvent) => void) | null;
    }>;
    let fakeSynth: {
      speaking: boolean;
      paused: boolean;
      getVoices: jasmine.Spy;
      speak: jasmine.Spy;
      cancel: jasmine.Spy;
      resume: jasmine.Spy;
      addEventListener: jasmine.Spy;
      removeEventListener: jasmine.Spy;
    };

    beforeEach(() => {
      activation = { hasBeenActive: true };
      Object.defineProperty(navigator, 'userActivation', {
        configurable: true,
        get: () => activation,
      });
      originalSynth = Object.getOwnPropertyDescriptor(window, 'speechSynthesis');
      originalUtterance = (window as unknown as { SpeechSynthesisUtterance?: typeof SpeechSynthesisUtterance }).SpeechSynthesisUtterance;
      class FakeUtterance {
        lang = '';
        voice: SpeechSynthesisVoice | null = null;
        rate = 1;
        volume = 1;
        onend: ((ev: SpeechSynthesisEvent) => void) | null = null;
        onerror: ((ev: SpeechSynthesisErrorEvent) => void) | null = null;
        constructor(public text: string) {}
      }
      (window as unknown as { SpeechSynthesisUtterance: unknown }).SpeechSynthesisUtterance = FakeUtterance;
      listeners = new Map();
      fakeVoices = [];
      spokenUtterances = [];
      fakeSynth = {
        speaking: false,
        paused: false,
        getVoices: jasmine.createSpy('getVoices').and.callFake(() => fakeVoices),
        speak: jasmine.createSpy('speak').and.callFake((u: FakeUtterance) => {
          spokenUtterances.push(u);
          if (u.volume === 0) return; // unlock silencioso
          fakeSynth.speaking = true;
          queueMicrotask(() => {
            fakeSynth.speaking = false;
            u.onend?.(new Event('end') as SpeechSynthesisEvent);
          });
        }),
        cancel: jasmine.createSpy('cancel').and.callFake(() => {
          fakeSynth.speaking = false;
        }),
        resume: jasmine.createSpy('resume'),
        addEventListener: jasmine.createSpy('addEventListener').and.callFake((ev: string, fn: () => void) => {
          if (!listeners.has(ev)) listeners.set(ev, new Set());
          listeners.get(ev)!.add(fn);
        }),
        removeEventListener: jasmine.createSpy('removeEventListener').and.callFake((ev: string, fn: () => void) => {
          listeners.get(ev)?.delete(fn);
        }),
      };
      Object.defineProperty(window, 'speechSynthesis', {
        configurable: true,
        value: fakeSynth,
      });

      TestBed.configureTestingModule({
        providers: [provideZonelessChangeDetection(), BrowserSpeechService],
      });
    });

    afterEach(() => {
      delete (navigator as unknown as { userActivation?: unknown }).userActivation;
      if (originalSynth) {
        Object.defineProperty(window, 'speechSynthesis', originalSynth);
      }
      if (originalUtterance) {
        (window as unknown as { SpeechSynthesisUtterance: typeof SpeechSynthesisUtterance }).SpeechSynthesisUtterance = originalUtterance;
      }
    });

    it('espera voiceschanged cuando getVoices llega vacío al inicio', () => {
      const service = TestBed.inject(BrowserSpeechService);
      expect(service.voices().length).toBe(0);

      fakeVoices = [makeVoice('Soledad', 'es-CO', true), makeVoice('Samantha', 'en-US', true)];
      listeners.get('voiceschanged')?.forEach((fn) => fn());

      expect(service.voicesLoaded()).toBeTrue();
      expect(service.hasSpanishVoices()).toBeTrue();
      expect(service.recommendedVoice()?.name).toBe('Soledad');
    });

    it('sin voces en español devuelve no_spanish_voice y nunca lee en otro idioma', async () => {
      fakeVoices = [makeVoice('Samantha', 'en-US', true)];
      const service = TestBed.inject(BrowserSpeechService);
      service.refreshVoices(true);

      const res = await service.speak('Nuevo pedido para Andrea');
      expect(res).toEqual({ ok: false, reason: 'no_spanish_voice' });
      expect(fakeSynth.speak).not.toHaveBeenCalled();
    });

    it('habla con la voz en español elegida, respetando velocidad y volumen', async () => {
      fakeVoices = [
        makeVoice('Soledad', 'es-CO', true),
        makeVoice('Mónica', 'es-ES', true),
      ];
      const service = TestBed.inject(BrowserSpeechService);
      service.refreshVoices(true);

      const res = await service.speak('Pedido listo: la hamburguesa BBQ de Andrea', {
        voiceURI: 'Mónica::es-ES',
        rate: 1.2,
        volume: 0.7,
      });

      expect(res.ok).toBeTrue();
      expect(spokenUtterances.length).toBe(1);
      expect(spokenUtterances[0].voice?.name).toBe('Mónica');
      expect(spokenUtterances[0].rate).toBeCloseTo(1.2, 1);
      expect(spokenUtterances[0].volume).toBeCloseTo(0.7, 2);
    });

    it('si stop() se llama en medio de una lectura, corta y devuelve cancelled', async () => {
      fakeVoices = [makeVoice('Soledad', 'es-CO', true)];
      fakeSynth.speak.and.callFake((u: SpeechSynthesisUtterance) => {
        spokenUtterances.push(u);
        fakeSynth.speaking = true;
      });
      const service = TestBed.inject(BrowserSpeechService);
      service.refreshVoices(true);

      const pending = service.speak('Nuevo pedido para la mesa 4');
      await Promise.resolve();
      // Pedida pero aún sin sonar: «habla», y todavía no se oye.
      expect(service.speaking()).toBeTrue();
      expect(service.isAudible()).toBeFalse();
      (spokenUtterances[0] as unknown as { onstart: () => void }).onstart();
      expect(service.isAudible()).toBeTrue();
      service.stop();
      expect(service.isAudible()).toBeFalse();

      const res = await pending;
      expect(res).toEqual({ ok: false, reason: 'cancelled' });
      expect(fakeSynth.cancel).toHaveBeenCalled();
      expect(service.speaking()).toBeFalse();
    });

    it('resolveVoice se puede leer dentro de un computed: no escribe signals (NG0600)', () => {
      const service = TestBed.inject(BrowserSpeechService);
      // Chrome carga las voces después de crear el servicio.
      fakeVoices = [makeVoice('Soledad', 'es-CO', true)];
      const chosen = TestBed.runInInjectionContext(() =>
        computed(() => service.resolveVoice(null)?.name ?? null),
      );

      expect(() => chosen()).not.toThrow();
      expect(chosen()).toBe('Soledad');
    });

    describe('sonido bloqueado por el navegador (sin un toque en la página)', () => {
      /** Lecturas con sonido, sin el enunciado silencioso de `unlock()`. */
      const audible = () => spokenUtterances.filter((u) => u.volume > 0);

      beforeEach(() => {
        fakeVoices = [makeVoice('Soledad', 'es-CO', true)];
      });

      it('página recién abierta sin toques: devuelve blocked sin intentar, y tras unlock() lee', async () => {
        activation.hasBeenActive = false;
        const service = TestBed.inject(BrowserSpeechService);
        service.refreshVoices(true);

        expect(service.needsUserGesture()).toBeTrue();
        expect(await service.speak('Nuevo pedido para Andrea')).toEqual({ ok: false, reason: 'blocked' });
        expect(fakeSynth.speak).not.toHaveBeenCalled();

        service.unlock();
        expect(service.needsUserGesture()).toBeFalse();
        expect((await service.speak('Nuevo pedido para Andrea')).ok).toBeTrue();
        expect(audible().map((u) => u.text)).toEqual(['Nuevo pedido para Andrea']);
      });

      it('Chrome responde not-allowed: devuelve blocked y no vuelve a intentar hasta un unlock()', async () => {
        fakeSynth.speak.and.callFake((u: (typeof spokenUtterances)[number]) => {
          spokenUtterances.push(u);
          if (u.volume === 0) return;
          queueMicrotask(() => u.onerror?.({ error: 'not-allowed' } as SpeechSynthesisErrorEvent));
        });
        const service = TestBed.inject(BrowserSpeechService);
        service.refreshVoices(true);

        expect(await service.speak('Pedido listo: la sopa de la mesa 4')).toEqual({ ok: false, reason: 'blocked' });
        expect(service.needsUserGesture()).toBeTrue();
        expect(await service.speak('Pedido listo: la sopa de la mesa 4')).toEqual({ ok: false, reason: 'blocked' });
        expect(audible().length).toBe(1);

        service.unlock();
        expect(service.needsUserGesture()).toBeFalse();
      });

      it('iPad: una frase que nunca empezó, sin desbloqueo previo, cuenta como bloqueada y no como leída', async () => {
        jasmine.clock().install();
        try {
          fakeSynth.speak.and.callFake((u: (typeof spokenUtterances)[number]) => {
            spokenUtterances.push(u); // iOS sin toque: ni onstart, ni onend, ni onerror
          });
          const service = TestBed.inject(BrowserSpeechService);
          service.refreshVoices(true);

          const pending = service.speak('Nuevo pedido para la mesa 4');
          for (let i = 0; i < 10; i++) await Promise.resolve();
          jasmine.clock().tick(60_000);

          expect(await pending).toEqual({ ok: false, reason: 'blocked' });
          expect(service.needsUserGesture()).toBeTrue();
        } finally {
          jasmine.clock().uninstall();
        }
      });
    });
  });
});
