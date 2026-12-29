import { type DestroyRef, signal } from '@angular/core';
import type { Observable } from 'rxjs';
import type { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';

/** Lo que se espera a que el servidor entregue solo antes de volver a ofrecer «Entregar». */
export const AUTO_DELIVERY_WAIT_MS = 8_000;
/** Lo que dura el aviso con «Deshacer». El servidor da un margen mayor. */
export const UNDO_ADDED_TOAST_MS = 6_000;

/**
 * QUI-1458 — líneas recién agregadas que el servidor está entregando solo:
 * mientras tanto no muestran «Entregar». Si no se pudo, el botón vuelve.
 */
export class AutoDeliveryWait {
  private readonly ids = signal<ReadonlySet<number>>(new Set());
  readonly waiting = this.ids.asReadonly();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();

  constructor(destroyRef: DestroyRef) {
    destroyRef.onDestroy(() => this.timers.forEach((timer) => clearTimeout(timer)));
  }

  start(ids: readonly number[]): void {
    if (ids.length === 0) return;
    this.ids.update((prev) => new Set([...prev, ...ids]));
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      this.release(ids);
    }, AUTO_DELIVERY_WAIT_MS);
    this.timers.add(timer);
  }

  release(ids: readonly number[]): void {
    this.ids.update((prev) => new Set([...prev].filter((id) => !ids.includes(id))));
  }
}

/** El servidor dice en `failed` qué líneas siguen en la cuenta. */
function hasLinesLeft(response: unknown): boolean {
  const failed = (response as { data?: { failed?: unknown } } | null)?.data?.failed;
  return Array.isArray(failed) && failed.length > 0;
}

/**
 * Aviso de unos segundos con «Deshacer», para un producto agregado por error. El aviso
 * sigue a la vista al cambiar de pantalla: el pedido no depende de la pantalla y siempre
 * dice cómo quedó; `onDone` (recargar la cuenta) solo si la pantalla sigue abierta.
 */
export function offerUndoAdded(
  toast: ToastService,
  destroyRef: DestroyRef,
  message: string,
  undo: () => Observable<unknown>,
  onDone: () => void,
): void {
  let used = false;
  const refresh = () => {
    if (!destroyRef.destroyed) onDone();
  };
  const toastId = toast.show({
    description: message,
    variant: 'success',
    duration: UNDO_ADDED_TOAST_MS,
    action: {
      label: 'Deshacer',
      onClick: () => {
        if (used) return;
        used = true;
        toast.dismiss(toastId);
        undo().subscribe({
          next: (response) => {
            if (hasLinesLeft(response)) {
              toast.warning('No se pudo quitar todo lo que agregaste. Revisa la cuenta.');
            } else {
              toast.success('Se quitó lo que agregaste');
            }
            refresh();
          },
          error: (error: unknown) => {
            toast.error(
              typeof error === 'string' ? error : parseApiError(error).userMessage,
            );
            refresh();
          },
        });
      },
    },
  });
}
