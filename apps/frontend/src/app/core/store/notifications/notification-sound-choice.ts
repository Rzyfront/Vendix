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

/** What the person chose on this device (QUI-1395); `null` = as the store. */
export interface PersonalNoticeSound {
  enabled: boolean;
  volume: number | null;
  sound_id: string | null;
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

/**
 * `sound` of a live SSE event (S6.3), validated: `{ id: null }` is a silent
 * flow, `{ id }` its sound, anything else (absent, malformed) = no flow
 * sound, so the store default plays as before.
 */
export function parseNoticeSound(value: unknown): { id: string | null } | undefined {
  if (!value || typeof value !== 'object' || !('id' in value)) return undefined;
  const id = (value as { id: unknown }).id;
  if (id === null) return { id: null };
  return typeof id === 'string' && id ? { id } : undefined;
}

/**
 * What the `playSound$` effect runs for each live notice: picks the
 * sound, finds it in the catalog and plays it at the store volume. Audio
 * never breaks the notice flow: any failure is swallowed.
 *
 * The store decides whether a notice rings and which ones have their own tone.
 * The person may silence this device, change its volume and replace only the
 * general tone of the store (QUI-1395).
 */
export async function playNoticeSound(
  event: { sound?: { id: string | null } | null },
  settings: (NoticeSoundSettings & { sound_volume?: number | null }) | null | undefined,
  deps: {
    loadCatalog: () => Promise<readonly CatalogSound[]>;
    play: (id: string, url: string, volume: number) => Promise<unknown>;
  },
  personal?: PersonalNoticeSound | null,
): Promise<void> {
  const chosen = noticeSoundId(event, settings);
  if (!settings || !chosen || personal?.enabled === false) return;
  const soundId = chosen === settings.sound_id ? (personal?.sound_id ?? chosen) : chosen;
  try {
    const sound = catalogSoundFor(await deps.loadCatalog(), soundId, settings);
    if (!sound) return;
    await deps.play(sound.id, sound.url, personal?.volume ?? settings.sound_volume ?? 70);
  } catch {
    // Silent fail: never break the notice flow because of audio.
  }
}
