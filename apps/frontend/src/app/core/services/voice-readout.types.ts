/**
 * QUI-1298 — contrato compartido de lectura en voz para todo módulo del panel
 * (KDS, Vex, Vexi del panel y módulos futuros).
 */

export type VoiceReadoutMode = 'vendix' | 'device' | 'auto';

export type ActiveVoiceSource = 'vendix' | 'device';

export interface VoiceReadoutPrefs {
  mode: VoiceReadoutMode;
  /** `null` = la voz en español recomendada para este equipo. */
  voiceURI: string | null;
  /** Velocidad de lectura del equipo (0.7 a 1.5; 1 = normal). */
  rate: number;
  /** Volumen de 0 a 100. */
  volume: number;
}

export interface VoiceModeOption {
  id: VoiceReadoutMode;
  label: string;
  description: string;
}

export const VOICE_MODE_OPTIONS: readonly VoiceModeOption[] = [
  {
    id: 'vendix',
    label: 'Voz Vendix',
    description:
      'Más natural e igual en todos los equipos. Gasta el saldo de IA de tu plan.',
  },
  {
    id: 'device',
    label: 'Voz de este equipo',
    description:
      'Gratuita, usa la voz de tu navegador o equipo. No gasta minutos del plan y puede sonar más robótica.',
  },
  {
    id: 'auto',
    label: 'Automática',
    description:
      'Usa la voz Vendix y pasa a la de este equipo cuando se acaban los minutos o la de Vendix falla.',
  },
];

export const DEFAULT_DEVICE_VOICE_RATE = 1;
export const MIN_DEVICE_VOICE_RATE = 0.7;
export const MAX_DEVICE_VOICE_RATE = 1.5;
export const DEFAULT_VOICE_VOLUME = 80;

export const NO_SPANISH_VOICE_MESSAGE =
  'Este equipo no tiene voces en español disponibles. Puedes cambiar a Voz Vendix para oír los avisos.';

export const UNSUPPORTED_BROWSER_SPEECH_MESSAGE =
  'Este navegador no tiene lectura en voz propia. Puedes usar la voz Vendix.';

export const ONLINE_VOICE_NOTICE =
  'Esta voz necesita internet y envía el texto a su proveedor.';

export function isVoiceReadoutMode(value: unknown): value is VoiceReadoutMode {
  return value === 'vendix' || value === 'device' || value === 'auto';
}

export function clampVoiceRate(rate: number): number {
  if (!Number.isFinite(rate)) return DEFAULT_DEVICE_VOICE_RATE;
  const clamped = Math.max(
    MIN_DEVICE_VOICE_RATE,
    Math.min(MAX_DEVICE_VOICE_RATE, rate),
  );
  return Math.round(clamped * 10) / 10;
}

export function clampVoiceVolume(volume: number): number {
  if (!Number.isFinite(volume)) return DEFAULT_VOICE_VOLUME;
  return Math.max(0, Math.min(100, Math.round(volume)));
}

export function activeVoiceSourceLabel(source: ActiveVoiceSource): string {
  return source === 'vendix' ? 'Voz Vendix' : 'Voz de este equipo';
}

/**
 * Aviso del modo automático al pasar a la voz de este equipo. `reason` es el
 * aviso de voz del servidor (puede venir con punto final): nunca sale «..».
 */
export function autoFallbackNotice(reason?: string | null): string {
  const cause = (reason ?? '').trim().replace(/[.\s]+$/, '');
  return cause
    ? `${cause}. Leyendo con la voz de este equipo.`
    : 'No se pudo usar la voz Vendix; leyendo con la voz de este equipo.';
}

/**
 * Limpia markdown básico antes de pasarlo a `speechSynthesis` (respuestas de
 * Vex y Vexi), para no leer asteriscos, bloques de código ni URLs crudas.
 */
export function stripMarkdownForBrowserSpeech(raw: string): string {
  return (raw ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/[*_~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
