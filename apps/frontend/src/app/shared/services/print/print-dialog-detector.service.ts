import { Injectable, computed, signal } from '@angular/core';

/**
 * How this device printed the last time Vendix could tell (QUI-951).
 *
 * - `dialog`: the browser showed its print dialog, so the cashier can change
 *   margins, scale or printer and cut the ticket again.
 * - `direct`: the job went straight to the printer (Chrome/Edge started with
 *   `--kiosk-printing`).
 * - `unknown`: no clear reading yet on this device.
 */
export type PrintDialogMode = 'unknown' | 'dialog' | 'direct';

/** Device-level memory: the reading belongs to this browser, not to the store. */
export const PRINT_DIALOG_MODE_KEY = 'vendix_print_dialog_mode';
export const PRINT_DIALOG_HINT_DISMISSED_KEY = 'vendix_print_dialog_hint_dismissed';

/**
 * `window.print()` blocks until the user accepts or cancels the dialog (HTML
 * spec, printing steps). With kiosk printing there is no dialog, so it returns
 * as soon as the job is handed off. Below this, nobody had time to read and
 * click a dialog: it printed directly.
 */
export const DIRECT_PRINT_MAX_MS = 2_000;

/**
 * At or above this, the call waited for a person. The gap between both
 * thresholds is ambiguous (a fast cashier, or a slow machine generating the
 * job) and never changes the stored reading.
 */
export const DIALOG_PRINT_MIN_MS = 3_000;

/** Pure classification of how long `print()` blocked. `null` = ambiguous. */
export function classifyPrintDuration(elapsedMs: number): Exclude<PrintDialogMode, 'unknown'> | null {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return null;
  if (elapsedMs < DIRECT_PRINT_MAX_MS) return 'direct';
  if (elapsedMs >= DIALOG_PRINT_MIN_MS) return 'dialog';
  return null;
}

/**
 * Remembers, per device, whether printing shows the browser dialog, so the POS
 * can point the cashier to the direct-printing guide. A browser cannot be asked
 * whether it runs in kiosk printing mode; timing the blocking `print()` call is
 * the only signal, hence the conservative thresholds above.
 */
@Injectable({ providedIn: 'root' })
export class PrintDialogDetectorService {
  private readonly modeState = signal<PrintDialogMode>(this.readMode());
  private readonly dismissedState = signal<boolean>(this.readDismissed());

  readonly mode = this.modeState.asReadonly();

  /** The POS shows the warning only after it saw the dialog and nobody hid it. */
  readonly showDialogWarning = computed(
    () => this.modeState() === 'dialog' && !this.dismissedState(),
  );

  recordPrintDuration(elapsedMs: number): void {
    const next = classifyPrintDuration(elapsedMs);
    if (!next) return;

    if (next === 'direct' && this.dismissedState()) {
      // Configured once: if it ever goes back to the dialog, warn again.
      this.dismissedState.set(false);
      this.remove(PRINT_DIALOG_HINT_DISMISSED_KEY);
    }

    if (next === this.modeState()) return;
    this.modeState.set(next);
    this.write(PRINT_DIALOG_MODE_KEY, next);
  }

  dismissDialogWarning(): void {
    this.dismissedState.set(true);
    this.write(PRINT_DIALOG_HINT_DISMISSED_KEY, '1');
  }

  private readMode(): PrintDialogMode {
    const stored = this.read(PRINT_DIALOG_MODE_KEY);
    return stored === 'dialog' || stored === 'direct' ? stored : 'unknown';
  }

  private readDismissed(): boolean {
    return this.read(PRINT_DIALOG_HINT_DISMISSED_KEY) === '1';
  }

  // Storage can be unavailable (private mode, quota): the reading then lives
  // only for this session, it never breaks printing.
  private read(key: string): string | null {
    try {
      return globalThis.localStorage?.getItem(key) ?? null;
    } catch {
      return null;
    }
  }

  private write(key: string, value: string): void {
    try {
      globalThis.localStorage?.setItem(key, value);
    } catch {
      /* session-only reading */
    }
  }

  private remove(key: string): void {
    try {
      globalThis.localStorage?.removeItem(key);
    } catch {
      /* session-only reading */
    }
  }
}
