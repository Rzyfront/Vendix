import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { finalize } from 'rxjs';

import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../core/utils/parse-api-error';
import { ButtonComponent } from '../../../../shared/components/button/button.component';
import { DialogService } from '../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../shared/components/toast/toast.service';
import { ConnectedPerson, VendixWhatsappService } from './vendix-whatsapp.service';

/** QUI-1380 · Staff of the store with a phone connected. Only for whoever can edit users. */
@Component({
  selector: 'app-connected-phones',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block empty:hidden' },
  imports: [ButtonComponent],
  template: `
    @if (canSee()) {
      <div class="flex flex-col gap-2 px-4 py-3">
        <h3 class="text-sm font-semibold text-text-primary">Celulares conectados</h3>
        @if (error()) {
          <div class="flex flex-wrap items-center gap-3" role="alert">
            <p class="min-w-0 flex-1 text-sm text-text-primary">{{ error() }}</p>
            <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
          </div>
        } @else if (people(); as list) {
          <ul class="divide-y divide-border">
            @for (person of list; track person.user_id) {
              <li class="flex items-center gap-3 py-2" data-testid="whatsapp-person">
                <div class="min-w-0 flex-1">
                  <p class="truncate text-sm text-text-primary">{{ person.name }}</p>
                  <p class="text-xs text-text-secondary">
                    Terminado en {{ person.phone_ending }}{{ person.opted_out ? ' · No recibe avisos' : '' }}
                  </p>
                </div>
                <app-button
                  variant="ghost"
                  size="sm"
                  [disabled]="busy()"
                  [ariaLabel]="'Desconectar el celular de ' + person.name"
                  (clicked)="unlink(person)"
                >
                  Desconectar
                </app-button>
              </li>
            } @empty {
              <li class="text-sm text-text-secondary">{{ empty() }}</li>
            }
          </ul>
        } @else {
          <p class="text-sm text-text-secondary" role="status">Cargando…</p>
        }
      </div>
    }
  `,
})
export class ConnectedPhonesComponent {
  private readonly api = inject(VendixWhatsappService);
  private readonly auth = inject(AuthFacade);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly empty = input('Nadie todavía. Cada persona conecta el suyo en Mi perfil › Notificaciones.');
  /** Someone was disconnected from here. */
  readonly changed = output<void>();

  readonly people = signal<ConnectedPerson[] | null>(null);
  protected readonly error = signal('');
  protected readonly busy = signal(false);
  protected readonly canSee = computed(
    () => this.auth.isOwner() || this.auth.hasAnyPermission(['store:users:update']),
  );

  constructor() {
    effect(() => {
      if (this.canSee()) untracked(() => this.load());
    });
  }

  load(): void {
    if (!this.canSee()) return;
    this.error.set('');
    this.api
      .people()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (people) => this.people.set(people),
        error: (error: unknown) => this.error.set(parseApiError(error).userMessage),
      });
  }

  async unlink(person: ConnectedPerson): Promise<void> {
    const confirmed = await this.dialog.confirm({
      title: 'Desconectar celular',
      message: `${person.name} dejará de usar el WhatsApp de Vendix en todas sus tiendas. Le avisaremos por correo.`,
      confirmText: 'Desconectar',
      cancelText: 'Cancelar',
      confirmVariant: 'danger',
    });
    if (!confirmed || this.busy()) return;
    this.busy.set(true);
    this.api
      .unlinkPerson(person.user_id)
      .pipe(
        finalize(() => this.busy.set(false)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (people) => {
          this.people.set(people);
          this.changed.emit();
        },
        error: (error: unknown) => {
          this.toast.error(parseApiError(error).userMessage);
          this.load();
        },
      });
  }
}
