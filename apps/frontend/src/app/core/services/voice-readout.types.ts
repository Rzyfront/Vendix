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

/**
 * QUI-1466 · La voz de siempre en todo Vendix. Las otras dos gastan saldo de IA:
 * solo suenan si alguien las activó, en la tienda o en su equipo.
 */
export const DEFAULT_VOICE_MODE: VoiceReadoutMode = 'device';

export const VOICE_MODE_OPTIONS: readonly VoiceModeOption[] = [
  {
    id: 'device',
    label: 'Voz del dispositivo',
    description: 'Gratis. Es la de siempre: usa la voz que ya trae el equipo.',
  },
  {
    id: 'vendix',
    label: 'Voz de Vendix',
    description: 'Más natural. Gasta saldo de IA: los minutos de voz de tu plan.',
  },
  {
    id: 'auto',
    label: 'Automática',
    description:
      'Usa la de Vendix mientras haya saldo y después la del dispositivo. También gasta saldo de IA.',
  },
];

export const DEFAULT_DEVICE_VOICE_RATE = 1;
export const MIN_DEVICE_VOICE_RATE = 0.7;
export const MAX_DEVICE_VOICE_RATE = 1.5;
export const DEFAULT_VOICE_VOLUME = 80;

export const NO_SPANISH_VOICE_MESSAGE =
  'Este equipo no tiene una voz en español. Instálala en los ajustes del equipo: los pasos están donde se elige la voz.';

export const UNSUPPORTED_BROWSER_SPEECH_MESSAGE =
  'Este navegador no puede leer en voz alta. Abre Vendix en Chrome, Edge o Safari para usar la voz del dispositivo.';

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
  return source === 'vendix' ? 'Voz de Vendix' : 'Voz del dispositivo';
}

/** El nombre de cada opción, igual en todas las pantallas. */
export function voiceModeLabel(mode: VoiceReadoutMode): string {
  return VOICE_MODE_OPTIONS.find((option) => option.id === mode)?.label ?? '';
}

/** Cuál voz se está usando, en una línea: «Voz del dispositivo · gratis». */
export function voiceInUseLabel(mode: VoiceReadoutMode, source: ActiveVoiceSource): string {
  // Solo la automática cambia de voz sola; en las otras manda lo elegido.
  const current = mode === 'auto' ? source : mode;
  const label = activeVoiceSourceLabel(current);
  const cost = current === 'vendix' ? 'gasta saldo de IA' : 'gratis';
  return mode === 'auto' ? `Automática · ${label} · ${cost}` : `${label} · ${cost}`;
}

/** Dónde se instala una voz en español en este equipo. */
export function spanishVoiceSteps(userAgent: string, touchPoints = 0): string {
  // El iPad se presenta como Mac; se reconoce por la pantalla táctil.
  if (/iPhone|iPad|iPod/i.test(userAgent) || (/Macintosh/i.test(userAgent) && touchPoints > 1))
    return 'En el iPhone o iPad: Ajustes › Accesibilidad › Leer y decir › Voces › Español, y descarga una voz.';
  if (/Android/i.test(userAgent))
    return 'En Android: Ajustes › Accesibilidad › Salida de texto a voz › Instalar datos de voz › Español.';
  if (/CrOS/i.test(userAgent))
    return 'En Chromebook: Configuración › Accesibilidad › Texto a voz, y agrega una voz en español.';
  if (/Windows/i.test(userAgent))
    return 'En Windows: Configuración › Hora e idioma › Voz › Administrar voces › Agregar voces › Español.';
  if (/Macintosh/i.test(userAgent))
    return 'En Mac: Ajustes del Sistema › Accesibilidad › Contenido leído › Voz del sistema › Administrar voces › Español.';
  return 'Busca «texto a voz» en los ajustes del equipo y agrega una voz en español.';
}

/**
 * Aviso del modo automático al pasar a la voz de este equipo. `reason` es el
 * aviso de voz del servidor (puede venir con punto final): nunca sale «..».
 */
export function autoFallbackNotice(reason?: string | null): string {
  const cause = (reason ?? '').trim().replace(/[.\s]+$/, '');
  return cause
    ? `${cause}. Leyendo con la voz del dispositivo.`
    : 'No se pudo usar la Voz de Vendix; leyendo con la voz del dispositivo.';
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
