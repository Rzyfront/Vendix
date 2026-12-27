import { HttpClient } from '@angular/common/http';
import { Injectable, computed, inject, signal } from '@angular/core';
import { Store } from '@ngrx/store';
import { firstValueFrom } from 'rxjs';

import { environment } from '../../../environments/environment';
import { vexPreferencesSynced } from '../store/auth/auth.actions';
import { selectUserSettings } from '../store/auth/auth.selectors';

export type VexAvatarSize = 'small' | 'medium' | 'large' | 'xlarge';
/** Cuándo dice Vex en voz alta que terminó. */
export type VexVoiceNotice = 'voice_mode' | 'always' | 'never';

export interface VexPreferences {
  size_desktop: VexAvatarSize;
  /** Celular y tableta. */
  size_mobile: VexAvatarSize;
  voice_notice: VexVoiceNotice;
  /** No decir datos personales ni valores en voz alta. */
  voice_discreet: boolean;
}

export const DEFAULT_VEX_PREFERENCES: Readonly<VexPreferences> = {
  size_desktop: 'medium',
  size_mobile: 'medium',
  voice_notice: 'voice_mode',
  voice_discreet: false,
};

/** Cuánto crece el muñequito; «Mediano» es el de siempre. */
export const VEX_AVATAR_SCALES: Readonly<Record<VexAvatarSize, number>> = {
  small: 0.8,
  medium: 1,
  large: 1.35,
  xlarge: 1.75,
};

/** Lo desconocido vuelve a fábrica: la cuenta guarda solo lo que cambia. */
export function normalizeVexPreferences(value: unknown): VexPreferences {
  const raw = (value && typeof value === 'object' ? value : {}) as Partial<
    Record<keyof VexPreferences, unknown>
  >;
  const size = (option: unknown): VexAvatarSize =>
    typeof option === 'string' && Object.hasOwn(VEX_AVATAR_SCALES, option)
      ? (option as VexAvatarSize)
      : 'medium';
  return {
    size_desktop: size(raw.size_desktop),
    size_mobile: size(raw.size_mobile),
    voice_notice:
      raw.voice_notice === 'always' || raw.voice_notice === 'never'
        ? raw.voice_notice
        : 'voice_mode',
    voice_discreet: raw.voice_discreet === true,
  };
}

/**
 * QUI-1446 · Cómo ve y oye a Vex cada persona (`user_settings.config.vex`). Lo
 * guardado vive en la sesión; lo recién elegido se ve antes de que responda la
 * cuenta y, si no se pudo guardar, vuelve a como estaba.
 */
@Injectable({ providedIn: 'root' })
export class VexPreferencesService {
  private readonly http = inject(HttpClient);
  private readonly store = inject(Store, { optional: true });

  private readonly settings = this.store?.selectSignal?.(selectUserSettings);
  private readonly saved = computed(() =>
    normalizeVexPreferences(this.settings?.()?.config?.vex),
  );
  private readonly chosen = signal<Partial<VexPreferences>>({});
  /** Cuántas veces se ha elegido algo en esta sesión. */
  private choices = 0;
  /** En fila: dos toques seguidos llegan a la cuenta en su orden. */
  private queue: Promise<unknown> = Promise.resolve();

  readonly preferences = computed<VexPreferences>(() => ({
    ...this.saved(),
    ...this.chosen(),
  }));

  /** Guarda solo lo que cambia. Rechaza si la cuenta no lo guardó. */
  async save(changes: Partial<VexPreferences>): Promise<void> {
    this.choices++;
    this.chosen.update((current) => ({ ...current, ...changes }));
    const sent = this.queue.then(() =>
      firstValueFrom(
        this.http.patch<{ data?: { vex?: unknown } }>(
          `${environment.apiUrl}/auth/vex-preferences`,
          changes,
        ),
      ),
    );
    this.queue = sent.catch(() => undefined);
    try {
      const response = await sent;
      this.store?.dispatch(
        vexPreferencesSynced({
          vex: normalizeVexPreferences(response.data?.vex),
        }),
      );
    } finally {
      // Lo que se haya vuelto a elegir mientras tanto sigue mandando.
      this.chosen.update((current) => {
        const next = { ...current };
        for (const key of Object.keys(changes) as (keyof VexPreferences)[])
          if (next[key] === changes[key]) delete next[key];
        return next;
      });
    }
  }

  /**
   * Antes de pedir los ajustes a la cuenta; con la respuesta se llama a lo que
   * devuelve, y queda al día lo elegido en otro equipo. Si mientras tanto se
   * eligió algo aquí, esa respuesta ya es vieja y se ignora.
   */
  beginSync(): (value: unknown) => void {
    const at = this.choices;
    return (value) => {
      if (at !== this.choices) return;
      this.store?.dispatch(
        vexPreferencesSynced({ vex: normalizeVexPreferences(value) }),
      );
    };
  }
}
