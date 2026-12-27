/**
 * QUI-1446 · Cómo ve y oye cada persona al muñequito de Vex
 * (`user_settings.config.vex`). Solo se guarda lo que se aparta de fábrica.
 * El tamaño se elige aparte para computador y para celular o tableta.
 */
export const VEX_PREFERENCES_CONFIG_KEY = 'vex';

export const VEX_AVATAR_SIZES = ['small', 'medium', 'large', 'xlarge'] as const;
/** Cuándo dice en voz alta que terminó. */
export const VEX_VOICE_NOTICES = ['voice_mode', 'always', 'never'] as const;

export interface VexPreferences {
  size_desktop: (typeof VEX_AVATAR_SIZES)[number];
  size_mobile: (typeof VEX_AVATAR_SIZES)[number];
  voice_notice: (typeof VEX_VOICE_NOTICES)[number];
  /** No decir datos personales ni valores en voz alta. */
  voice_discreet: boolean;
}

export const DEFAULT_VEX_PREFERENCES: Readonly<VexPreferences> = {
  size_desktop: 'medium',
  size_mobile: 'medium',
  voice_notice: 'voice_mode',
  voice_discreet: false,
};

/** Aplica los cambios sobre lo guardado; un valor desconocido vuelve a fábrica. */
export function mergeVexPreferences(
  stored: unknown,
  changes: Partial<VexPreferences>,
): VexPreferences {
  const saved =
    stored && typeof stored === 'object' && !Array.isArray(stored)
      ? (stored as Partial<VexPreferences>)
      : {};
  const pick = <K extends keyof VexPreferences>(
    key: K,
    allowed: readonly VexPreferences[K][],
  ): VexPreferences[K] =>
    allowed.find((option) => option === (changes[key] ?? saved[key])) ??
    DEFAULT_VEX_PREFERENCES[key];

  return {
    size_desktop: pick('size_desktop', VEX_AVATAR_SIZES),
    size_mobile: pick('size_mobile', VEX_AVATAR_SIZES),
    voice_notice: pick('voice_notice', VEX_VOICE_NOTICES),
    voice_discreet: pick('voice_discreet', [true, false]),
  };
}

/** Lo que se guarda: solo lo distinto de fábrica; `null` si no queda nada. */
export function toStoredVexPreferences(
  preferences: VexPreferences,
): Partial<VexPreferences> | null {
  const changed = Object.entries(preferences).filter(
    ([key, value]) =>
      value !== DEFAULT_VEX_PREFERENCES[key as keyof VexPreferences],
  );
  return changed.length
    ? (Object.fromEntries(changed) as Partial<VexPreferences>)
    : null;
}
