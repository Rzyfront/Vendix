import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { type AiPoolStatusView, SubscriptionAccessService } from './subscription-access.service';
import {
  VoiceUsageService,
  hasVoiceBalance,
  voiceBalanceMessage,
  voiceCostMessage,
} from './voice-usage.service';

/**
 * QUI-1477 · Como dueño, antes de activar la Voz de Vendix quiero saber que gasta
 * el saldo único de IA y cuánto me queda, para no creer que es ilimitada.
 */
describe('VoiceUsageService', () => {
  const window = (key: 'window' | 'week' | 'month', cap: number, used = 0) => ({
    key,
    tokens_cap: cap,
    tokens_used: used,
    approx_messages_cap: 0,
    approx_messages_used: 0,
    percent: 0,
    level: 'ok' as const,
    resets_at: null,
  });
  const pool = (over: Partial<AiPoolStatusView> = {}): AiPoolStatusView => ({
    tier: 'esencial',
    tier_label: null,
    tier_icon: null,
    windows: [window('window', 10_000_000, 400_000), window('week', 22_500_000), window('month', 50_000_000)],
    level: 'ok',
    paused_by: null,
    paused_until: null,
    warning: null,
    ...over,
  });

  /** Como responde el servidor: el medidor de voz ya no trae tope. */
  const load = (ai_pool: AiPoolStatusView | undefined, enabled = true) => {
    const meter = {
      capability_key: 'vex.voice_readout',
      kind: 'voice_seconds',
      label: 'Lectura en voz',
      unit: 'seconds',
      period: 'monthly',
      used: 600,
      cap: null,
      enabled,
    };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: SubscriptionAccessService,
          useValue: {
            getAiUsageReport: () =>
              Promise.resolve({ agent_usage: { vex: { enabled, meters: [meter] } }, ...(ai_pool && { ai_pool }) }),
            getAiPoolRates: () =>
              Promise.resolve([{ kind: 'voice', unit: 'minute', tokens: 320_000, approx_messages: 1.6 }]),
          },
        },
      ],
    });
    return TestBed.inject(VoiceUsageService).load();
  };

  it('dice cuánto gasta un minuto y cuánto queda en el tope que se llena primero', async () => {
    const usage = await load(pool());
    expect(voiceCostMessage(usage)).toContain('Cada minuto que hable gasta 1 mensaje y medio de tu saldo de IA');
    const balance = voiceBalanceMessage(usage);
    expect(balance).toContain('en el tope de 5 horas: unos 48 mensajes');
    expect(balance).toContain('30 min de voz');
    expect(balance).not.toContain('no tiene límite');
    expect(hasVoiceBalance(usage)).toBeTrue();
  });

  it('con la IA en pausa dice cuándo vuelve y no ofrece la voz', async () => {
    const usage = await load(pool({ level: 'paused', paused_message: 'La IA vuelve en 2 h.' }));
    expect(voiceBalanceMessage(usage)).toBe('La IA vuelve en 2 h.');
    expect(hasVoiceBalance(usage)).toBeFalse();
  });

  it('con el plan lleno y una recarga, la recarga paga la voz', async () => {
    const usage = await load(pool({ level: 'paused', source: 'topup', topup_tokens: 40_000_000 }));
    expect(voiceBalanceMessage(usage)).toContain('en tu recarga: unos 200 mensajes');
    expect(hasVoiceBalance(usage)).toBeTrue();
  });

  it('un plan sin voz lo dice', async () => {
    const usage = await load(pool(), false);
    expect(voiceBalanceMessage(usage)).toContain('no incluye la Voz de Vendix');
    expect(hasVoiceBalance(usage)).toBeFalse();
  });

  it('si no se pudo leer el saldo lo dice y no inventa el gasto', async () => {
    const usage = await load(undefined);
    expect(usage).toBeNull();
    expect(voiceBalanceMessage(usage)).toContain('No pudimos ver');
    expect(voiceCostMessage(usage)).toContain('Gasta el mismo saldo de IA');
  });
});
