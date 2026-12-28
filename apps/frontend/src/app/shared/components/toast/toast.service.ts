import { Injectable, signal } from '@angular/core';

import { withApiErrorReference } from '../../../core/utils/parse-api-error';

export type ToastVariant = 'default' | 'success' | 'warning' | 'error' | 'info';

export interface ToastAction {
  /** Texto del botón de acción (ej. "Deshacer", "Reintentar"). */
  label: string;
  /** Handler al hacer click. El toast NO se descarta automáticamente —
   * la acción decide si llama a `toast.dismiss(toast.id)` o no. */
  onClick: () => void;
}

/**
 * FQ2 (RQ2.6) · Opciones de los toasts de error y advertencia. Se pasan en el
 * lugar del título (`toast.error(msg, { action })`); la forma antigua
 * `toast.error(msg, 'Título', 3000)` sigue funcionando.
 */
export interface ToastOptions {
  title?: string;
  /** Botón de acción. Con acción, el toast no se cierra solo. */
  action?: ToastAction;
  /** Número de soporte (`request_id`). Con número, el toast no se cierra solo. */
  requestId?: string;
  /** Duración en ms; 0 = sin cierre automático. */
  duration?: number;
}

/** Error: tiempo suficiente para leer, y nunca menos que esto. */
export const TOAST_ERROR_DURATION_MS = 6000;
export const TOAST_WARNING_DURATION_MS = 4500;

export interface Toast {
  id: string;
  title?: string;
  description?: string;
  variant: ToastVariant;
  duration: number; // ms
  leaving: boolean; // UI state for exit animation
  /**
   * Botón de acción opcional. `undefined` ⇒ el toast se ve igual que antes
   * (sólo título + descripción + botón Cerrar). Cuando está presente, se
   * renderiza un botón al lado del Cerrar que ejecuta `onClick`.
   */
  action?: ToastAction;
}

@Injectable({ providedIn: 'root' })
export class ToastService {
  private toastsSig = signal<Toast[]>([]);
  readonly toasts = this.toastsSig.asReadonly();
  /** Last approval-gate warning, so the screen's own red toast is not repeated. */
  private lastGateWarning: { message: string; at: number } | null = null;

  show(
    input: Partial<Toast> & {
      description?: string;
      title?: string;
      variant?: ToastVariant;
      duration?: number;
    },
  ): string {
    const toast: Toast = {
      id: Math.random().toString(36).slice(2),
      title: input.title,
      description: input.description,
      variant: input.variant ?? 'default',
      duration: input.duration ?? 1750,
      leaving: false,
      action: input.action,
    };
    this.toastsSig.update((arr) => [toast, ...arr]);
    if (toast.duration > 0) {
      setTimeout(() => this.dismiss(toast.id), toast.duration);
    }
    return toast.id;
  }

  dismiss(id: string) {
    // mark leaving for exit animation, then remove after 200ms
    let shouldScheduleRemoval = false;
    this.toastsSig.update((arr) =>
      arr.map((t) => {
        if (t.id === id && !t.leaving) {
          shouldScheduleRemoval = true;
          return { ...t, leaving: true };
        }
        return t;
      }),
    );
    if (shouldScheduleRemoval) {
      setTimeout(() => {
        this.toastsSig.update((arr) => arr.filter((t) => t.id !== id));
      }, 200);
    } else {
      // If it was already leaving or not found, ensure it's removed
      this.toastsSig.update((arr) => arr.filter((t) => t.id !== id));
    }
  }

  clear() {
    this.toastsSig.set([]);
  }

  // helpers (durations reduced 50% for snappier UX)
  success(msg: string, title?: string, duration = 1500) {
    this.show({ title, description: msg, variant: 'success', duration });
  }
  error(msg: string, titleOrOptions?: string | ToastOptions, duration?: number) {
    // The approval gate interceptor already warned with this same message.
    if (
      this.lastGateWarning &&
      Date.now() - this.lastGateWarning.at < 3000 &&
      msg.startsWith(this.lastGateWarning.message)
    ) {
      return;
    }
    this.showWithOptions(
      msg,
      'error',
      titleOrOptions,
      duration,
      TOAST_ERROR_DURATION_MS,
      true,
    );
  }
  warning(msg: string, titleOrOptions?: string | ToastOptions, duration?: number) {
    this.showWithOptions(
      msg,
      'warning',
      titleOrOptions,
      duration,
      TOAST_WARNING_DURATION_MS,
      false,
    );
  }
  /** Warning of the approval gate (P1.3): the same error toast right after is dropped. */
  approvalWarning(msg: string, title?: string, duration = 4000) {
    this.lastGateWarning = { message: msg, at: Date.now() };
    this.warning(msg, title, duration);
  }

  /**
   * F2-R15 · aviso guiado de un bloqueo por datos (lo pinta el interceptor).
   * Igual que `approvalWarning`, el toast de error de la pantalla con el mismo
   * mensaje, justo después, se descarta para no decir lo mismo dos veces.
   * `suffix` se agrega al texto visible sin cambiar la clave de descarte.
   */
  guidedWarning(msg: string, options: ToastOptions & { suffix?: string } = {}) {
    const { suffix, ...rest } = options;
    this.lastGateWarning = { message: msg, at: Date.now() };
    this.warning(suffix ? `${msg} ${suffix}` : msg, rest);
  }

  /**
   * Resuelve título, duración, acción y número de soporte de un toast de
   * error o advertencia. Con acción o número de soporte no hay cierre
   * automático: quien debe pulsar o copiar necesita tiempo ilimitado.
   */
  private showWithOptions(
    msg: string,
    variant: 'error' | 'warning',
    titleOrOptions: string | ToastOptions | undefined,
    legacyDuration: number | undefined,
    defaultDuration: number,
    enforceMinimum: boolean,
  ) {
    const options: ToastOptions =
      typeof titleOrOptions === 'object' && titleOrOptions !== null
        ? titleOrOptions
        : { title: titleOrOptions };
    const sticky = !!options.action || !!options.requestId?.trim();
    let duration = options.duration ?? legacyDuration ?? defaultDuration;
    if (sticky && options.duration === undefined && legacyDuration === undefined) {
      duration = 0;
    } else if (enforceMinimum && duration > 0) {
      duration = Math.max(duration, defaultDuration);
    }
    this.show({
      title: options.title,
      description: withApiErrorReference(msg, options.requestId),
      variant,
      duration,
      action: options.action,
    });
  }
  info(msg: string, title?: string, duration = 1500) {
    this.show({ title, description: msg, variant: 'info', duration });
  }
}
