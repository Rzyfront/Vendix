import { Injectable, inject, signal } from '@angular/core';

import { SubscriptionAccessService } from './subscription-access.service';

/** Segundos de voz con IA de la tienda este mes. `cap: null` = sin límite. */
export interface VoiceUsage {
  enabled: boolean;
  used: number;
  cap: number | null;
}

/** «12 min»; con menos de diez, un decimal. */
export function formatVoiceMinutes(seconds: number): string {
  const minutes = Math.max(0, seconds) / 60;
  if (seconds > 0 && minutes < 1) return 'menos de 1 min';
  const shown = minutes < 10 ? Math.round(minutes * 10) / 10 : Math.round(minutes);
  return `${shown.toLocaleString('es-CO', { maximumFractionDigits: 1 })} min`;
}

/**
 * Lo que gasta la Voz de Vendix. El plan cuenta los segundos de audio que se
 * generan: a unas 15 letras por segundo, una respuesta corta de Vex es cerca de
 * medio minuto y un aviso de cocina, unos 4 segundos.
 */
export const VOICE_COST_MESSAGE =
  'Cada minuto que hable gasta 1 minuto de voz de tu plan. Más o menos: medio minuto por una respuesta de Vex y 4 segundos por un aviso de cocina.';

/** ¿Sonaría hoy la Voz de Vendix? Si no se pudo leer el saldo, se deja intentar. */
export function hasVoiceBalance(usage: VoiceUsage | null): boolean {
  return !usage || (usage.enabled && (usage.cap === null || usage.used < usage.cap));
}

/** Cuánto queda este mes. `null` = no se pudo leer. */
export function voiceBalanceMessage(usage: VoiceUsage | null): string {
  if (!usage) return 'No pudimos ver cuánto saldo de voz queda este mes.';
  if (!usage.enabled) return 'Tu plan no incluye la Voz de Vendix.';
  if (usage.cap === null) return 'Tu plan no tiene límite de voz.';
  const left = usage.cap - usage.used;
  return left > 0
    ? `Quedan ${formatVoiceMinutes(left)} de ${formatVoiceMinutes(usage.cap)} este mes, para toda la tienda.`
    : 'Ya se gastó el saldo de voz de este mes.';
}

/** QUI-1466 · Saldo de voz con IA. Se pide solo cuando alguien lo va a ver. */
@Injectable({ providedIn: 'root' })
export class VoiceUsageService {
  private readonly access = inject(SubscriptionAccessService);

  readonly usage = signal<VoiceUsage | null>(null);

  async load(): Promise<VoiceUsage | null> {
    const report = await this.access.getAiUsageReport().catch(() => null);
    const meters = [
      ...(report?.agent_usage?.vex?.meters ?? []),
      ...(report?.agent_usage?.vexi?.meters ?? []),
    ].filter((meter) => meter.kind === 'voice_seconds');
    // Los dos agentes gastan del mismo saldo: basta el que lo tenga incluido.
    const meter = meters.find((item) => item.enabled) ?? meters[0];
    const usage = meter ? { enabled: meter.enabled, used: meter.used, cap: meter.cap } : null;
    this.usage.set(usage);
    return usage;
  }
}
