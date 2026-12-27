import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Observable, finalize } from 'rxjs';

import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../core/utils/parse-api-error';
import { ToastService } from '../../../../shared/components/toast/toast.service';
import { StoreWhatsappView, VendixWhatsappService } from './vendix-whatsapp.service';

/**
 * QUI-1380 · Switches of the store on the WhatsApp of Vendix. Each screen
 * provides its own: «Avisos por WhatsApp» and «Vex por WhatsApp».
 */
@Injectable()
export class StoreWhatsappState {
  private readonly api = inject(VendixWhatsappService);
  private readonly auth = inject(AuthFacade);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  /** What the server last answered; `null` until then, or if it fails. */
  readonly saved = signal<StoreWhatsappView | null>(null);
  /** Change on its way to the server: painted at once, dropped if it fails. */
  private readonly change = signal<Partial<StoreWhatsappView>>({});
  readonly view = computed(() => {
    const saved = this.saved();
    return saved && { ...saved, ...this.change() };
  });
  readonly busy = signal(false);
  readonly canEdit = computed(
    () => this.auth.isOwner() || this.auth.hasAnyPermission(['store:settings:update']),
  );

  constructor() {
    this.api
      .store()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({ next: (view) => this.saved.set(view), error: () => this.saved.set(null) });
  }

  setNotices(on: boolean): void {
    this.save({ enabled: on }, this.api.setStore(on));
  }

  setChat(option: 'assistant' | 'approvals', on: boolean): void {
    this.save(
      option === 'assistant' ? { assistant_enabled: on } : { approvals_enabled: on },
      this.api.setChat(option, on),
    );
  }

  private save(change: Partial<StoreWhatsappView>, request: Observable<StoreWhatsappView>): void {
    if (!this.saved() || this.busy()) return;
    this.change.set(change);
    this.busy.set(true);
    request
      .pipe(
        finalize(() => {
          this.change.set({});
          this.busy.set(false);
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (view) => this.saved.set(view),
        error: (error: unknown) => this.toast.error(parseApiError(error).userMessage),
      });
  }
}
