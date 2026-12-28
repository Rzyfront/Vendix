import { Injectable, inject, signal } from '@angular/core';

import { approxAiMessagesText } from '../utils/ai-messages';
import { type AiPoolStatusView, SubscriptionAccessService } from './subscription-access.service';

/** Lo que queda del saldo único de IA de la tienda (QUI-1477). */
export interface VoiceBalance {
  /** Tokens que quedan en el tope que se llena primero, o en la recarga. */
  tokens: number;
  from: 'window' | 'week' | 'month' | 'topup';
  /** La IA está en pausa: por qué y cuándo vuelve. */
  paused: string | null;
}

/** La voz con IA de la tienda: gasta el mismo saldo que el chat y las imágenes. */
export interface VoiceUsage {
  /** El plan trae la Voz de Vendix. */
  enabled: boolean;
  /** Segundos que se han hablado este mes. */
  used: number;
  balance: VoiceBalance;
  /** Tokens que gasta un minuto hoy; `null` = no se pudo leer. */
  minuteTokens: number | null;
}

/** «12 min»; con menos de diez, un decimal. */
export function formatVoiceMinutes(seconds: number): string {
  const minutes = Math.max(0, seconds) / 60;
  if (seconds > 0 && minutes < 1) return 'menos de 1 min';
  const shown = minutes < 10 ? Math.round(minutes * 10) / 10 : Math.round(minutes);
  return `${shown.toLocaleString('es-CO', { maximumFractionDigits: 1 })} min`;
}

/**
 * Lo que gasta la Voz de Vendix, en mensajes. A unas 15 letras por segundo, una
 * respuesta corta de Vex es cerca de medio minuto y un aviso de cocina, unos 4
 * segundos.
 */
export function voiceCostMessage(usage: VoiceUsage | null | undefined): string {
  const tokens = usage?.minuteTokens;
  const spends = tokens
    ? `Cada minuto que hable gasta ${approxAiMessagesText(tokens)} de tu saldo de IA, el mismo del chat y las imágenes.`
    : 'Gasta el mismo saldo de IA del chat y las imágenes.';
  return `${spends} Más o menos: medio minuto por una respuesta de Vex y 4 segundos por un aviso de cocina.`;
}

/** ¿Sonaría hoy la Voz de Vendix? Si no se pudo leer el saldo, se deja intentar. */
export function hasVoiceBalance(usage: VoiceUsage | null): boolean {
  return !usage || (usage.enabled && usage.balance.paused === null);
}

const BALANCE_FROM: Record<VoiceBalance['from'], string> = {
  window: 'en el tope de 5 horas',
  week: 'en el tope de la semana',
  month: 'este mes',
  topup: 'en tu recarga',
};

/** Cuánto queda para toda la IA de la tienda. `null` = no se pudo leer. */
export function voiceBalanceMessage(usage: VoiceUsage | null): string {
  if (!usage) return 'No pudimos ver cuánto saldo de IA queda.';
  if (!usage.enabled) return 'Tu plan no incluye la Voz de Vendix.';
  const { tokens, from, paused } = usage.balance;
  if (paused !== null) return paused;
  const spoken = usage.minuteTokens
    ? `, que alcanza para ${formatVoiceMinutes((tokens / usage.minuteTokens) * 60)} de voz`
    : '';
  return `Saldo de IA de toda la tienda ${BALANCE_FROM[from]}: ${approxAiMessagesText(tokens)}${spoken}.`;
}

function balanceOf(pool: AiPoolStatusView): VoiceBalance | null {
  if (pool.source === 'topup') {
    return { tokens: pool.topup_tokens ?? 0, from: 'topup', paused: null };
  }
  const [first] = pool.windows
    .map((window) => ({ tokens: Math.max(0, window.tokens_cap - window.tokens_used), from: window.key }))
    .sort((a, b) => a.tokens - b.tokens);
  if (!first) return null;
  const paused =
    pool.level === 'paused'
      ? (pool.paused_message ?? 'Tu tienda se quedó sin saldo de IA por ahora.')
      : null;
  return { ...first, paused };
}

/** QUI-1466 · Voz con IA y su saldo. Se pide solo cuando alguien lo va a ver. */
@Injectable({ providedIn: 'root' })
export class VoiceUsageService {
  private readonly access = inject(SubscriptionAccessService);

  readonly usage = signal<VoiceUsage | null>(null);

  async load(): Promise<VoiceUsage | null> {
    const [report, rates] = await Promise.all([
      this.access.getAiUsageReport().catch(() => null),
      this.access.getAiPoolRates(),
    ]);
    const meters = [
      ...(report?.agent_usage?.vex?.meters ?? []),
      ...(report?.agent_usage?.vexi?.meters ?? []),
    ].filter((meter) => meter.kind === 'voice_seconds');
    // Los dos agentes hablan por la misma tienda: basta el que tenga la voz.
    const meter = meters.find((item) => item.enabled) ?? meters[0];
    const balance = report?.ai_pool ? balanceOf(report.ai_pool) : null;
    const usage =
      meter && balance
        ? {
            enabled: meter.enabled,
            used: meter.used,
            balance,
            minuteTokens: rates.find((rate) => rate.kind === 'voice')?.tokens ?? null,
          }
        : null;
    this.usage.set(usage);
    return usage;
  }
}
