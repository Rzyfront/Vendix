import { provideZonelessChangeDetection } from '@angular/core';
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
      service.stop();

      const res = await pending;
      expect(res).toEqual({ ok: false, reason: 'cancelled' });
      expect(fakeSynth.cancel).toHaveBeenCalled();
      expect(service.speaking()).toBeFalse();
    });
  });
});
