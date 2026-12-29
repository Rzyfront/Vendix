import { provideZonelessChangeDetection, signal } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';

import { BrowserSpeechService } from '../../../core/services/browser-speech.service';
import { type VoiceUsage, VoiceUsageService } from '../../../core/services/voice-usage.service';
import type { VoiceReadoutMode } from '../../../core/services/voice-readout.types';
import { VoiceModeSelectorComponent } from './voice-mode-selector.component';

/**
 * QUI-1466 · Como dueño, quiero saber cuánto gasta y cuánto me queda antes de
 * activar una voz con IA, para que nada gaste saldo sin que yo lo decida.
 */
describe('VoiceModeSelectorComponent', () => {
  const hasSpanishVoices = signal(true);
  let fixture: ComponentFixture<VoiceModeSelectorComponent>;
  let usage: VoiceUsage | null;
  let chosen: VoiceReadoutMode[];

  const el = () => fixture.nativeElement as HTMLElement;
  const find = (id: string) => el().querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const button = (label: string) =>
    [...el().querySelectorAll('button')].find((item) => item.textContent?.trim() === label);
  const choose = async (mode: VoiceReadoutMode) => {
    find(`voice-mode-${mode}`)!.click();
    await fixture.whenStable();
  };

  beforeEach(async () => {
    hasSpanishVoices.set(true);
    usage = { enabled: true, used: 600, balance: { tokens: 6_400_000, from: 'window', paused: null }, minuteTokens: 320_000 };
    chosen = [];
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: BrowserSpeechService,
          useValue: {
            supported: signal(true),
            voicesLoaded: signal(true),
            hasSpanishVoices,
            voices: signal([]),
            resolveVoice: () => null,
            unlock: () => undefined,
          },
        },
        { provide: VoiceUsageService, useValue: { load: () => Promise.resolve(usage) } },
      ],
    });
    fixture = TestBed.createComponent(VoiceModeSelectorComponent);
    fixture.componentRef.setInput('mode', 'device');
    fixture.componentInstance.modeChange.subscribe((mode) => chosen.push(mode));
    await fixture.whenStable();
  });

  it('muestra las tres voces, con la del dispositivo primero', () => {
    const names = [...el().querySelectorAll('.vms__mode-title')].map((item) => item.textContent);
    expect(names).toEqual(['Voz del dispositivo', 'Voz de Vendix', 'Automática']);
  });

  for (const mode of ['vendix', 'auto'] as const) {
    it(`antes de activar «${mode}» dice cuánto gasta y cuánto queda`, async () => {
      await choose(mode);
      expect(chosen).toEqual([]);
      const ask = find('voice-cost-confirm')!.textContent!;
      expect(ask).toContain('gasta 1 mensaje y medio de tu saldo de IA');
      expect(ask).toContain('medio minuto por una respuesta de Vex');
      expect(ask).toContain('que alcanza para 20 min de voz');

      button('Activar')!.click();
      await fixture.whenStable();
      expect(chosen).toEqual([mode]);
      expect(find('voice-cost-confirm')).toBeNull();
    });
  }

  it('«Seguir gratis» no cambia nada', async () => {
    await choose('vendix');
    button('Seguir gratis')!.click();
    await fixture.whenStable();
    expect(chosen).toEqual([]);
    expect(find('voice-cost-confirm')).toBeNull();
  });

  it('si el plan no la incluye, no deja activarla', async () => {
    usage = { enabled: false, used: 0, balance: { tokens: 0, from: 'window', paused: 'La IA de tu tienda vuelve en 2 h.' }, minuteTokens: 320_000 };
    await choose('vendix');
    expect(find('voice-cost-confirm')!.textContent).toContain('Tu plan no incluye la Voz de Vendix');
    expect(button('Activar')!.disabled).toBeTrue();
  });

  it('sin saldo no deja activar la de Vendix, pero sí la Automática', async () => {
    usage = { enabled: true, used: 1800, balance: { tokens: 0, from: 'window', paused: 'La IA de tu tienda vuelve en 2 h.' }, minuteTokens: 320_000 };
    await choose('vendix');
    expect(find('voice-cost-confirm')!.textContent).toContain('vuelve en 2 h');
    expect(button('Activar')!.disabled).toBeTrue();
    await choose('auto');
    expect(button('Activar')!.disabled).toBeFalse();
  });

  it('si no se pudo leer el saldo lo dice y deja volver a mirarlo', async () => {
    usage = null;
    await choose('vendix');
    expect(find('voice-cost-confirm')!.textContent).toContain('No pudimos ver cuánto saldo');

    usage = { enabled: true, used: 1800, balance: { tokens: 0, from: 'window', paused: 'La IA de tu tienda vuelve en 2 h.' }, minuteTokens: 320_000 };
    button('Reintentar')!.click();
    await fixture.whenStable();
    expect(find('voice-cost-confirm')!.textContent).toContain('vuelve en 2 h');
    expect(button('Reintentar')).toBeUndefined();
    expect(button('Activar')!.disabled).toBeTrue();
    expect(chosen).toEqual([]);
  });

  it('tocar la voz que hereda de la tienda la deja fija en este equipo', async () => {
    await choose('device');
    expect(chosen).toEqual([]);
    fixture.componentRef.setInput('inherited', true);
    await choose('device');
    expect(chosen).toEqual(['device']);
  });

  it('volver a la de la tienda, si gasta, también dice antes cuánto', async () => {
    let back = 0;
    fixture.componentInstance.useStoreRequested.subscribe(() => back++);
    fixture.componentRef.setInput('inherited', false);
    fixture.componentRef.setInput('storeMode', 'vendix');
    await fixture.whenStable();
    expect(find('voice-store-choice')!.textContent).toContain('La de la tienda es «Voz de Vendix»');

    button('Usar la de la tienda')!.click();
    await fixture.whenStable();
    expect(back).toBe(0);
    expect(find('voice-cost-confirm')!.textContent).toContain('que alcanza para 20 min de voz');

    button('Activar')!.click();
    await fixture.whenStable();
    expect(back).toBe(1);
    expect(chosen).toEqual([]);
  });

  it('volver a la del dispositivo es un toque', async () => {
    fixture.componentRef.setInput('mode', 'vendix');
    await fixture.whenStable();
    await choose('device');
    expect(chosen).toEqual(['device']);
  });

  it('sin voz en español explica cómo instalarla y no cambia de voz', async () => {
    hasSpanishVoices.set(false);
    await fixture.whenStable();
    const alert = find('voice-no-spanish-alert')!;
    expect(alert.textContent).toContain('Instálala así');
    expect(alert.querySelector('button')).toBeNull();
    expect(chosen).toEqual([]);
  });

  it('dice cuál voz se usa y si es la de la tienda', async () => {
    let back = 0;
    fixture.componentInstance.useStoreRequested.subscribe(() => back++);
    fixture.componentRef.setInput('activeSource', 'device');
    fixture.componentRef.setInput('inherited', true);
    await fixture.whenStable();
    expect(find('voice-active-source')!.textContent).toContain('Voz del dispositivo · gratis');
    expect(find('voice-store-choice')!.textContent).toContain('toda la tienda');

    fixture.componentRef.setInput('inherited', false);
    fixture.componentRef.setInput('storeMode', 'device');
    await fixture.whenStable();
    button('Usar la de la tienda')!.click();
    expect(back).toBe(1);
  });
});
