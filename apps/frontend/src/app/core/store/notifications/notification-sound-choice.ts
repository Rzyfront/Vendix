/**
 * QUI-1196 · Which sound a live notice plays (S1.4), apart from the effect so
 * it is tested without a browser.
 *
 * - The store muted every sound (`sound_muted`): none.
 * - The event carries the flow sound (`sound`): that one; `{ id: null }` is a
 *   silent flow («Sin sonido», or «Por defecto» in a store without sound).
 * - An event without `sound` (other emitters): the store default, as before.
 * - A flow sound no longer in the catalog falls back to the store default.
 */
export interface NoticeSoundSettings {
  sound_muted?: boolean | null;
  sound_id?: string | null;
}

export interface CatalogSound {
  id: string;
  url: string;
}

export function noticeSoundId(
  event: { sound?: { id: string | null } | null },
  settings: NoticeSoundSettings | null | undefined,
): string | null {
  if (!settings || settings.sound_muted) return null;
  const id = event.sound ? event.sound.id : settings.sound_id;
  return id ?? null;
}

export function catalogSoundFor<T extends CatalogSound>(
  catalog: readonly T[],
  soundId: string,
  settings: NoticeSoundSettings,
): T | null {
  return catalog.find((s) => s.id === soundId) ?? catalog.find((s) => s.id === settings.sound_id) ?? null;
}
