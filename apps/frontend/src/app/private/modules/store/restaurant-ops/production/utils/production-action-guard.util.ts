import { HttpErrorResponse } from '@angular/common/http';
import { WritableSignal } from '@angular/core';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';

/**
 * Opens one dialog at a time. The lock is set synchronously before the dialog
 * opens, so a double click on an action never stacks a second dialog; it is
 * released when the dialog closes (confirmed or cancelled). A blocked call
 * resolves `null` without opening anything.
 */
export async function openDialogOnce<T>(
  lock: WritableSignal<boolean>,
  open: () => Promise<T>,
): Promise<T | null> {
  if (lock()) return null;
  lock.set(true);
  try {
    return await open();
  } finally {
    lock.set(false);
  }
}

/**
 * Readable message for a rejected production action. Services already map
 * most errors to a string; a raw HttpErrorResponse (e.g. a 409 from another
 * service) shows the backend message instead of only reaching the console.
 */
export function productionErrorMessage(err: unknown, fallback: string): string {
  if (typeof err === 'string' && err.trim()) return err;
  if (err instanceof HttpErrorResponse) {
    const message = extractApiErrorMessage(err);
    if (message) return message;
  }
  return fallback;
}
