import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { DOCUMENT } from '@angular/common';

/** Nivel de «Tamaño de la interfaz» (`user_settings.config.preferences.ui_scale`). */
export type UiScaleLevel = 'small' | 'compact' | 'medium' | 'normal' | 'large';

export interface UiScaleOption {
  level: UiScaleLevel;
  label: string;
  /** Debe coincidir con `--ui-scale` de ese nivel en styles.scss. */
  factor: number;
}

/** De menor a mayor: el orden es el de los botones − / +. */
export const UI_SCALE_OPTIONS: readonly UiScaleOption[] = [
  { level: 'small', label: 'Más pequeño', factor: 0.75 },
  { level: 'compact', label: 'Compacto', factor: 0.8 },
  { level: 'medium', label: 'Mediano', factor: 0.9 },
  { level: 'normal', label: 'Normal', factor: 1 },
  { level: 'large', label: 'Grande', factor: 1.1 },
];

export const DEFAULT_UI_SCALE: UiScaleLevel = 'compact';

/** Niveles retirados: «Muy grande» pasa al mayor que queda, «Grande». */
const LEGACY_UI_SCALE: Readonly<Record<string, UiScaleLevel>> = {
  xlarge: 'large',
};

const ROOT_ATTRIBUTE = 'data-ui-scale';

export function normalizeUiScale(value: unknown): UiScaleLevel {
  return (
    UI_SCALE_OPTIONS.find((option) => option.level === value)?.level ??
    (typeof value === 'string' ? LEGACY_UI_SCALE[value] : undefined) ??
    DEFAULT_UI_SCALE
  );
}

/** Opción del nivel. */
export function uiScaleOption(level: UiScaleLevel): UiScaleOption {
  return UI_SCALE_OPTIONS.find((option) => option.level === level)!;
}

/** Nivel vecino (−1 más pequeño, +1 más grande) o `null` en el límite. */
export function stepUiScale(
  level: UiScaleLevel,
  direction: -1 | 1,
): UiScaleLevel | null {
  const index = UI_SCALE_OPTIONS.findIndex((option) => option.level === level);
  return UI_SCALE_OPTIONS[index + direction]?.level ?? null;
}

/**
 * Tamaño de la interfaz del usuario. Solo se pinta mientras vive un layout
 * interno (`applyWhile`): la tienda en línea, las páginas públicas y la
 * impresión conservan siempre su tamaño original.
 */
@Injectable({ providedIn: 'root' })
export class UiScaleService {
  private readonly root = inject(DOCUMENT).documentElement;

  private readonly saved = signal<UiScaleLevel>(this.readPersisted());
  private readonly preview = signal<UiScaleLevel | null>(null);
  private readonly activeLayouts = signal(0);

  /** Nivel elegido (o en vista previa). */
  readonly level = computed(() => this.preview() ?? this.saved());

  /** Factor aplicado en pantalla: 1 fuera de los paneles internos. */
  readonly factor = computed(() =>
    this.activeLayouts() > 0
      ? uiScaleOption(this.level()).factor
      : 1,
  );

  /**
   * Activa la escala mientras viva el layout que llama. Va en su constructor:
   * así queda puesta antes del primer pintado del panel, sin parpadeo.
   */
  applyWhile(layout: DestroyRef): void {
    this.activeLayouts.update((count) => count + 1);
    this.paint();
    layout.onDestroy(() => {
      this.activeLayouts.update((count) => count - 1);
      this.paint();
    });
  }

  /**
   * Nivel elegido que aún no está confirmado en la cuenta (atajo − / + del
   * menú). Mientras exista, una confirmación de otro nivel (un guardado
   * anterior que llega tarde) no borra la vista previa.
   */
  private pending: UiScaleLevel | null = null;

  /** Preferencia que llega de la cuenta (inicio de sesión, guardado). */
  setSaved(value: unknown): void {
    const saved = normalizeUiScale(value);
    this.saved.set(saved);
    if (this.pending === saved) this.pending = null;
    if (this.pending === null) this.preview.set(null);
    this.paint();
  }

  /** Muestra un nivel que se va a guardar y lo mantiene hasta que se confirme. */
  setPending(level: UiScaleLevel): void {
    this.pending = level;
    this.setPreview(level);
  }

  /** Muestra un nivel sin guardarlo. */
  setPreview(level: UiScaleLevel): void {
    this.preview.set(level);
    this.paint();
  }

  /** Vuelve al nivel guardado si había una vista previa. */
  cancelPreview(): void {
    this.pending = null;
    if (this.preview() === null) return;
    this.preview.set(null);
    this.paint();
  }

  private paint(): void {
    if (this.activeLayouts() > 0) {
      this.root.setAttribute(ROOT_ATTRIBUTE, this.level());
    } else {
      this.root.removeAttribute(ROOT_ATTRIBUTE);
    }
  }

  /** Al recargar, la sesión se hidrata sin pasar por el effect de auth. */
  private readPersisted(): UiScaleLevel {
    try {
      const raw = localStorage.getItem('vendix_auth_state');
      const state = raw ? JSON.parse(raw) : null;
      return normalizeUiScale(state?.user_settings?.config?.preferences?.ui_scale);
    } catch {
      // Sin almacenamiento (SSR) o estado ilegible: nivel por defecto.
      return DEFAULT_UI_SCALE;
    }
  }
}
