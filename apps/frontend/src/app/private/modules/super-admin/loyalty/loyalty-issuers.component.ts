import { ChangeDetectionStrategy, Component, DestroyRef, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Observable } from 'rxjs';

import { parseApiError } from '../../../../core/utils/parse-api-error';
import {
  BadgeComponent,
  ButtonComponent,
  DialogService,
  ToastService,
  type BadgeVariant,
} from '../../../../shared/components';
import { LoyaltyAdminService, type LoyaltyIssuer } from './loyalty-admin.service';
import { loyaltyIssuerError } from './loyalty-issuer-error';
import { LoyaltyIssuerFormComponent } from './loyalty-issuer-form.component';

const STATUS: Record<LoyaltyIssuer['status'], { label: string; badge: BadgeVariant }> = {
  draft: { label: 'Sin probar', badge: 'neutral' },
  testing: { label: 'Probado', badge: 'info' },
  active: { label: 'Activo', badge: 'success' },
  disabled: { label: 'Desactivado', badge: 'neutral' },
  revoked: { label: 'Clave rechazada', badge: 'error' },
};

/** QUI-1492 · Google accounts that keep the loyalty cards, and until when they work. */
@Component({
  selector: 'app-loyalty-issuers',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  imports: [BadgeComponent, ButtonComponent, LoyaltyIssuerFormComponent],
  template: `
    <section class="rounded-2xl border border-border bg-surface" aria-labelledby="loyalty-issuers">
      <div class="flex flex-wrap items-center gap-3 border-b border-border p-4">
        <div class="min-w-0 flex-1">
          <h2 id="loyalty-issuers" class="text-sm font-bold text-text-primary">Emisores de Google Wallet</h2>
          <p class="text-xs text-text-secondary">Sin uno activo, la tarjeta se abre con su enlace.</p>
        </div>
        <app-button variant="outline" size="sm" (clicked)="edit(null)">Agregar emisor</app-button>
      </div>
      @if (error()) {
        <div class="flex flex-wrap items-center gap-3 p-4" role="alert">
          <p class="min-w-0 flex-1 text-sm text-text-primary">{{ error() }}</p>
          <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
        </div>
      } @else if (issuers(); as list) {
        <ul class="divide-y divide-border">
          @for (issuer of list; track issuer.id) {
            <li class="flex flex-col gap-3 p-4 md:flex-row md:items-center" data-testid="loyalty-issuer">
              <div class="min-w-0 flex-1">
                <div class="flex flex-wrap items-center gap-2">
                  <p class="truncate text-sm font-semibold text-text-primary">{{ issuer.label }}</p>
                  <app-badge [variant]="status[issuer.status].badge">{{ status[issuer.status].label }}</app-badge>
                </div>
                <p class="break-words text-xs text-text-secondary">
                  {{ issuer.organization?.name ?? 'Vendix' }} · {{ issuer.issuer_id }}
                </p>
                <p class="break-all text-xs text-text-secondary">{{ issuer.service_account_email }}</p>
                @if (expiry(issuer); as text) {
                  <p class="text-xs" [class]="urgent(issuer) ? 'text-error' : 'text-text-secondary'">{{ text }}</p>
                }
                @if (issuer.last_error) {
                  <p class="break-words text-xs text-error">{{ issuer.last_error }}</p>
                }
              </div>
              <div class="flex flex-wrap gap-2">
                <app-button variant="outline" size="sm" [disabled]="busy()" (clicked)="edit(issuer)">Editar</app-button>
                @if (issuer.status !== 'revoked') {
                  <app-button variant="outline" size="sm" [disabled]="busy()" (clicked)="test(issuer)">Probar</app-button>
                  <app-button
                    [variant]="issuer.status === 'active' ? 'outline' : 'primary'"
                    size="sm"
                    [disabled]="busy()"
                    (clicked)="turn(issuer)"
                  >{{ issuer.status === 'active' ? 'Desactivar' : 'Activar' }}</app-button>
                }
              </div>
            </li>
          } @empty {
            <li class="p-4 text-sm text-text-secondary">Todavía no hay emisores.</li>
          }
        </ul>
      } @else {
        <p class="p-4 text-sm text-text-secondary" role="status">Cargando…</p>
      }
    </section>
    @if (editing(); as open) {
      <app-loyalty-issuer-form [issuer]="open.issuer" (closed)="editing.set(null)" (saved)="onSaved()" />
    }
  `,
})
export class LoyaltyIssuersComponent {
  private readonly api = inject(LoyaltyAdminService);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly status = STATUS;
  /** `null`: not known yet. */
  readonly issuers = signal<LoyaltyIssuer[] | null>(null);
  readonly editing = signal<{ issuer: LoyaltyIssuer | null } | null>(null);
  protected readonly error = signal('');
  protected readonly busy = signal(false);

  constructor() {
    this.load();
  }

  load(): void {
    this.error.set('');
    this.api
      .issuers()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (issuers) => this.issuers.set(issuers),
        error: (error: unknown) => this.error.set(parseApiError(error).userMessage),
      });
  }

  edit(issuer: LoyaltyIssuer | null): void {
    this.editing.set({ issuer });
  }

  onSaved(): void {
    this.editing.set(null);
    this.toast.success('Emisor guardado');
    this.load();
  }

  test(issuer: LoyaltyIssuer): void {
    this.run(this.api.testIssuer(issuer.id), (scope) =>
      scope === 'connection'
        ? 'La clave sirve y Google respondió.'
        : 'La clave firma bien. La conexión con Google todavía no se puede probar.',
    );
  }

  async turn(issuer: LoyaltyIssuer): Promise<void> {
    const on = issuer.status !== 'active';
    const accepted = await this.dialog.confirm({
      title: on ? 'Activar emisor' : 'Desactivar emisor',
      message: on
        ? `Las tarjetas nuevas de ${issuer.organization?.name ?? 'las organizaciones sin emisor propio'} se guardarán con «${issuer.label}».`
        : `Las tarjetas guardadas con «${issuer.label}» dejarán de actualizarse en Google Wallet. Por enlace siguen igual.`,
      confirmText: on ? 'Activar' : 'Desactivar',
      cancelText: 'Cancelar',
      confirmVariant: on ? 'primary' : 'danger',
    });
    if (!accepted) return;
    this.run(this.api.turnIssuer(issuer.id, on), () => (on ? 'Emisor activado' : 'Emisor desactivado'));
  }

  protected expiry({ expires_on, days_left }: LoyaltyIssuer): string {
    if (!expires_on || days_left === null) return '';
    const day = expires_on.split('-').reverse().join('/');
    if (days_left < 0) return `La clave venció el ${day}`;
    if (days_left === 0) return 'La clave vence hoy';
    return `La clave vence el ${day} (${days_left} ${days_left === 1 ? 'día' : 'días'})`;
  }

  protected urgent({ days_left }: LoyaltyIssuer): boolean {
    return days_left !== null && days_left <= 30;
  }

  /** A failed test also changes what the list says, so it is read again. */
  private run<T>(request: Observable<T>, done: (result: T) => string): void {
    this.busy.set(true);
    request.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (result) => {
        this.busy.set(false);
        this.toast.success(done(result));
        this.load();
      },
      error: (error: unknown) => {
        this.busy.set(false);
        this.toast.error(loyaltyIssuerError(error));
        this.load();
      },
    });
  }
}
