import { HttpErrorResponse } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { EMPTY, Observable, Subscription, catchError, exhaustMap, finalize, takeUntil, timer } from 'rxjs';

import { parseApiError } from '../../../../core/utils/parse-api-error';
import { ButtonComponent } from '../../../../shared/components/button/button.component';
import { CardComponent } from '../../../../shared/components/card/card.component';
import { DialogService } from '../../../../shared/components/dialog/dialog.service';
import { InputComponent } from '../../../../shared/components/input/input.component';
import { ToastService } from '../../../../shared/components/toast/toast.service';
import { ToggleComponent } from '../../../../shared/components/toggle/toggle.component';
import { MyWhatsappNotice, MyWhatsappView, VendixWhatsappService, WhatsappLinkCode } from './vendix-whatsapp.service';

/** How often it asks whether the code already arrived. */
export const LINK_POLL_MS = 3_000;
/** What the code lasts; counted here so a wrong clock on the device does not matter. */
export const LINK_CODE_MS = 10 * 60_000;

/**
 * QUI-1380 · «Mi WhatsApp»: connect my phone and choose what arrives there.
 * Nothing shows until the store turns the channel on, unless the person already
 * has a phone connected: disconnecting must always be possible.
 */
@Component({
  selector: 'app-my-whatsapp',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  imports: [FormsModule, ButtonComponent, CardComponent, InputComponent, ToggleComponent],
  templateUrl: './my-whatsapp.component.html',
})
export class MyWhatsappComponent {
  private readonly api = inject(VendixWhatsappService);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly view = signal<MyWhatsappView | null>(null);
  readonly loadError = signal('');
  readonly busy = signal(false);
  /** The person asked to connect a phone and is accepting. */
  readonly asking = signal(false);
  readonly password = signal('');
  readonly accepted = signal(false);
  readonly formError = signal('');
  readonly code = signal<WhatsappLinkCode | null>(null);
  readonly qr = signal<string | null>(null);
  /** Hours typed and not saved yet. */
  private readonly hours = signal<{ start: string; end: string } | null>(null);

  protected readonly storeOn = computed(() => {
    const store = this.view()?.store;
    return !!store && store.available && store.enabled;
  });
  readonly visible = computed(() => this.storeOn() || !!this.view()?.link || !!this.view()?.pending);
  /** Nothing started: the card of «Notificaciones» offers to connect. */
  readonly unconnected = computed(() => {
    const view = this.view();
    return !!view && !view.link && !view.pending && !this.code() && !this.asking();
  });
  protected readonly quiet = computed(() => this.view()?.link?.quiet_hours ?? null);
  protected readonly shownHours = computed(
    () => this.hours() ?? { start: this.quiet()?.start ?? '', end: this.quiet()?.end ?? '' },
  );
  protected readonly hoursChanged = computed(() => {
    const typed = this.hours();
    const saved = this.quiet();
    return !!typed && !!saved && (typed.start !== saved.start || typed.end !== saved.end);
  });

  private polling?: Subscription;

  hasUnsavedChanges(): boolean {
    return this.hoursChanged();
  }

  constructor() {
    this.load();
  }

  load(): void {
    this.loadError.set('');
    this.api
      .mine()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (view) => this.view.set(view),
        error: (error: unknown) => {
          // Not staff of this store: there is nothing here for this person.
          if (error instanceof HttpErrorResponse && [403, 404].includes(error.status)) return;
          this.loadError.set(parseApiError(error).userMessage);
        },
      });
  }

  // ── Connect ───────────────────────────────────────────────────────────────

  ask(): void {
    this.resetForm();
    this.asking.set(true);
  }

  cancelForm(): void {
    this.resetForm();
  }

  start(): void {
    const consent = this.view()?.consent;
    if (!consent || !this.accepted() || !this.password() || this.busy()) return;
    this.formError.set('');
    this.busy.set(true);
    this.api
      .start(this.password(), consent.version)
      .pipe(
        finalize(() => this.busy.set(false)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (code) => {
          this.resetForm();
          this.code.set(code);
          void this.drawQr(code.whatsapp_url);
          this.waitForPhone();
        },
        error: (error: unknown) => this.formError.set(parseApiError(error).userMessage),
      });
  }

  /** «Sí, es mío». */
  confirm(id: number): void {
    this.run(
      this.api.confirm(id),
      (view) => {
        this.view.set(view);
        this.toast.success('Celular conectado');
      },
      // The code expired or was used: show what is there now.
      () => this.load(),
    );
  }

  /** Also «No es mío». */
  cancel(): void {
    this.resetForm();
    this.stopWaiting();
    this.run(this.api.cancel(), (view) => this.view.set(view));
  }

  async unlink(): Promise<void> {
    const confirmed = await this.dialog.confirm({
      title: 'Desconectar celular',
      message: 'Dejarás de recibir avisos de Vendix por WhatsApp en todas tus tiendas.',
      confirmText: 'Desconectar',
      cancelText: 'Cancelar',
      confirmVariant: 'danger',
    });
    if (!confirmed) return;
    this.run(this.api.unlink(), (view) => {
      this.hours.set(null);
      this.view.set(view);
    });
  }

  // ── What arrives and when ─────────────────────────────────────────────────

  setReceiving(enabled: boolean): void {
    this.optimistic(
      (view) => ({ ...view, link: view.link && { ...view.link, opted_out: !enabled } }),
      this.api.setReceiving(enabled),
      (view) => this.view.set(view),
    );
  }

  setNotice(notice: MyWhatsappNotice, change: { enabled?: boolean; always?: boolean }): void {
    this.optimistic(
      (view) => ({
        ...view,
        notices: view.notices.map((item) => (item.key === notice.key ? { ...item, ...change } : item)),
      }),
      this.api.setNotice(notice.key, change),
      (notices) => this.view.update((view) => view && { ...view, notices }),
    );
  }

  setQuiet(enabled: boolean): void {
    // The switch does not save hours still being typed.
    this.hours.set(null);
    this.saveQuiet(enabled);
  }

  setHour(edge: 'start' | 'end', value: string): void {
    this.hours.set({ ...this.shownHours(), [edge]: value });
  }

  saveHours(): void {
    this.saveQuiet(true);
  }

  private saveQuiet(enabled: boolean): void {
    const quiet = { enabled, ...this.shownHours() };
    this.optimistic(
      (view) => ({ ...view, link: view.link && { ...view.link, quiet_hours: { ...view.link.quiet_hours, enabled } } }),
      this.api.setQuietHours(quiet),
      (view) => {
        this.hours.set(null);
        this.view.set(view);
      },
    );
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  private waitForPhone(): void {
    this.polling?.unsubscribe();
    const over = timer(LINK_CODE_MS);
    this.polling = timer(LINK_POLL_MS, LINK_POLL_MS)
      .pipe(
        // One failed question is not the end: the next one may answer.
        exhaustMap(() => this.api.mine().pipe(catchError(() => EMPTY))),
        takeUntil(over),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (view) => {
          if (!view.pending) return;
          this.stopWaiting();
          this.view.set(view);
        },
        complete: () => {
          if (!this.code()) return;
          this.stopWaiting();
          this.toast.warning('El código venció. Genera uno nuevo.');
        },
      });
  }

  private stopWaiting(): void {
    this.code.set(null);
    this.qr.set(null);
    this.polling?.unsubscribe();
  }

  private resetForm(): void {
    this.asking.set(false);
    this.password.set('');
    this.accepted.set(false);
    this.formError.set('');
  }

  private async drawQr(url: string): Promise<void> {
    this.qr.set(null);
    try {
      // `qrcode` is CommonJS: the browser bundle exposes it only as `default`.
      const mod: typeof import('qrcode') & { default?: typeof import('qrcode') } = await import('qrcode');
      const image = await (mod.default ?? mod).toDataURL(url, { width: 240, margin: 2 });
      if (this.code()?.whatsapp_url === url) this.qr.set(image);
    } catch {
      // The button and the written code are enough to continue.
    }
  }

  /** Paints the change at once and undoes it if it was not saved. */
  private optimistic<T>(
    change: (view: MyWhatsappView) => MyWhatsappView,
    request: Observable<T>,
    done: (value: T) => void,
  ): void {
    const before = this.view();
    if (!before || this.busy()) return;
    this.view.set(change(before));
    this.run(request, done, () => this.view.set(before));
  }

  private run<T>(request: Observable<T>, done: (value: T) => void, failed?: () => void): void {
    if (this.busy()) return;
    this.busy.set(true);
    request
      .pipe(
        finalize(() => this.busy.set(false)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: done,
        error: (error: unknown) => {
          failed?.();
          this.toast.error(parseApiError(error).userMessage);
        },
      });
  }
}
