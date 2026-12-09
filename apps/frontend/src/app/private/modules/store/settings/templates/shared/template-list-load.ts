import type { WritableSignal } from '@angular/core';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import type { ToastService } from '../../../../../../shared/components/toast/toast.service';

export interface TemplateListLoadOptions<R> {
  /** Silent refreshes (after a change, or the WhatsApp review poll) show no spinner. */
  silent: boolean;
  loading: WritableSignal<boolean>;
  error: WritableSignal<string | null>;
  toast: ToastService;
  /** Whether the list already has loaded data on screen. */
  hasData: () => boolean;
  /** Requests the list. */
  request: () => Promise<R>;
  /** Stores the response in the page's signals. */
  apply: (response: R) => void;
}

/**
 * Shared `load(silent)` of the three template lists (QUI-1199 r9 H16). A
 * silent refresh that fails keeps the list on screen and warns with a toast;
 * the error state only replaces the list when there is nothing loaded.
 */
export async function loadTemplateList<R>(options: TemplateListLoadOptions<R>): Promise<void> {
  const { silent, loading, error, toast, hasData, request, apply } = options;
  if (!silent) {
    loading.set(true);
    error.set(null);
  }
  try {
    apply(await request());
    error.set(null);
  } catch (failure) {
    const message = parseApiError(failure).userMessage;
    if (silent && hasData()) {
      toast.error(`No pudimos actualizar la lista. Se muestran los datos anteriores. ${message}`.trim());
    } else {
      error.set(message);
    }
  } finally {
    loading.set(false);
  }
}
