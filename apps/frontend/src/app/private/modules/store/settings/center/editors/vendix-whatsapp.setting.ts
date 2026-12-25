import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Observable, finalize } from 'rxjs';

import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { ToggleComponent } from '../../../../../../shared/components/toggle/toggle.component';
import {
  ConnectedPerson,
  StoreWhatsappView,
  VendixWhatsappService,
} from '../../../my-notifications/vendix-whatsapp.service';
import { SettingRowComponent } from '../components/setting-row.component';
import { SettingsGroupComponent } from '../components/settings-group.component';

/**
 * QUI-1380 · «Avisos por WhatsApp»: the store turns on the number of Vendix for
 * its staff, sees what it used of its monthly limit and who is connected.
 * Nothing shows while Vendix does not offer the channel to the store.
 */
@Component({
  selector: 'app-vendix-whatsapp-setting',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  imports: [ButtonComponent, SettingRowComponent, SettingsGroupComponent, ToggleComponent],
  template: `
    @if (view(); as v) {
      @if (v.available || v.enabled) {
        <app-settings-group class="mt-4" label="Avisos por WhatsApp" [titled]="false">
          <app-setting-row
            settingId="avisos-whatsapp"
            name="Avisos por WhatsApp"
            hint="Al celular de tu equipo, desde el número de Vendix"
            [warning]="v.available ? '' : 'Vendix lo tiene en pausa. Siguen el correo y la campana.'"
          >
            <app-toggle
              ariaLabel="Avisos por WhatsApp"
              [checked]="v.enabled"
              [disabled]="busy() || !canEdit()"
              (changed)="toggle($event)"
            />
          </app-setting-row>
          @if (v.enabled) {
            <div class="flex flex-col gap-2 px-4 py-3" data-testid="whatsapp-usage">
              <p class="text-sm text-text-primary">
                {{ count(v.usage.messages) }} de {{ count(v.usage.monthly_limit) }} mensajes este mes
              </p>
              <div class="h-2 overflow-hidden rounded-full bg-border" aria-hidden="true">
                <div
                  class="h-full rounded-full"
                  [class]="v.usage.limit_reached ? 'bg-warning' : 'bg-primary'"
                  [style.width.%]="used()"
                ></div>
              </div>
              @if (v.usage.limit_reached) {
                <p class="text-xs font-medium text-warning" role="status">
                  Llegaste al tope del mes. Siguen el correo y la campana.
                </p>
              }
            </div>
            @if (v.assistant_available || v.assistant_enabled) {
              <app-setting-row
                settingId="preguntar-whatsapp"
                entry="avisos-whatsapp"
                name="Preguntar por el chat"
                hint="Dueños y administradores consultan ventas, inventario y pedidos"
                [warning]="v.assistant_available ? '' : 'Vendix lo tiene en pausa.'"
              >
                <app-toggle
                  ariaLabel="Preguntar por el chat"
                  [checked]="v.assistant_enabled"
                  [disabled]="busy() || !canEdit()"
                  (changed)="toggleChat('assistant', $event)"
                />
              </app-setting-row>
            }
            @if (v.assistant_enabled && (v.approvals_available || v.approvals_enabled)) {
              <app-setting-row
                settingId="aprobar-whatsapp"
                entry="avisos-whatsapp"
                name="Aprobar cambios por el chat"
                hint="Cada quien, solo lo que ya puede hacer en Vendix. El dinero pide escribir el valor"
                [warning]="v.approvals_available ? '' : 'Vendix lo tiene en pausa.'"
              >
                <app-toggle
                  ariaLabel="Aprobar cambios por el chat"
                  [checked]="v.approvals_enabled"
                  [disabled]="busy() || !canEdit()"
                  (changed)="toggleChat('approvals', $event)"
                />
              </app-setting-row>
            }
            @if (canSeePeople()) {
              <div class="flex flex-col gap-2 px-4 py-3">
                <h3 class="text-sm font-semibold text-text-primary">Celulares conectados</h3>
                @if (peopleError()) {
                  <div class="flex flex-wrap items-center gap-3" role="alert">
                    <p class="min-w-0 flex-1 text-sm text-text-primary">{{ peopleError() }}</p>
                    <app-button variant="outline" size="sm" (clicked)="loadPeople()">Reintentar</app-button>
                  </div>
                } @else if (people(); as list) {
                  <ul class="divide-y divide-border">
                    @for (person of list; track person.user_id) {
                      <li class="flex items-center gap-3 py-2" data-testid="whatsapp-person">
                        <div class="min-w-0 flex-1">
                          <p class="truncate text-sm text-text-primary">{{ person.name }}</p>
                          <p class="text-xs text-text-secondary">
                            Terminado en {{ person.phone_ending }}{{ person.opted_out ? ' · No recibe mensajes' : '' }}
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
                      <li class="text-sm text-text-secondary">
                        Nadie todavía. Cada persona conecta el suyo en Mi perfil › Notificaciones.
                      </li>
                    }
                  </ul>
                } @else {
                  <p class="text-sm text-text-secondary" role="status">Cargando…</p>
                }
              </div>
            }
          }
        </app-settings-group>
      }
    }
  `,
})
export class VendixWhatsappSetting {
  private readonly api = inject(VendixWhatsappService);
  private readonly auth = inject(AuthFacade);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  /** `null` until it is read; if it fails nothing shows, as when it is not offered. */
  readonly view = signal<StoreWhatsappView | null>(null);
  readonly people = signal<ConnectedPerson[] | null>(null);
  protected readonly peopleError = signal('');
  protected readonly busy = signal(false);

  protected readonly canEdit = computed(
    () => this.auth.isOwner() || this.auth.hasAnyPermission(['store:settings:update']),
  );
  protected readonly canSeePeople = computed(
    () => this.auth.isOwner() || this.auth.hasAnyPermission(['store:users:update']),
  );
  protected readonly used = computed(() => {
    const usage = this.view()?.usage;
    if (!usage) return 0;
    return usage.limit_reached ? 100 : Math.min(100, (usage.messages / usage.monthly_limit) * 100);
  });

  constructor() {
    this.api
      .store()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (view) => this.show(view),
        error: () => this.view.set(null),
      });
  }

  protected count(value: number): string {
    return value.toLocaleString('es-CO');
  }

  toggle(enabled: boolean): void {
    this.save({ enabled }, this.api.setStore(enabled));
  }

  toggleChat(option: 'assistant' | 'approvals', on: boolean): void {
    this.save(
      option === 'assistant' ? { assistant_enabled: on } : { approvals_enabled: on },
      this.api.setChat(option, on),
    );
  }

  private save(change: Partial<StoreWhatsappView>, request: Observable<StoreWhatsappView>): void {
    const before = this.view();
    if (!before || this.busy()) return;
    this.view.set({ ...before, ...change });
    this.busy.set(true);
    request
      .pipe(
        finalize(() => this.busy.set(false)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (view) => this.show(view),
        error: (error: unknown) => {
          this.view.set(before);
          this.toast.error(parseApiError(error).userMessage);
        },
      });
  }

  loadPeople(): void {
    this.peopleError.set('');
    this.api
      .people()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (people) => this.people.set(people),
        error: (error: unknown) => this.peopleError.set(parseApiError(error).userMessage),
      });
  }

  async unlink(person: ConnectedPerson): Promise<void> {
    const confirmed = await this.dialog.confirm({
      title: 'Desconectar celular',
      message: `${person.name} dejará de recibir avisos de Vendix por WhatsApp en todas sus tiendas. Le avisaremos por correo.`,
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
        next: (people) => this.people.set(people),
        error: (error: unknown) => {
          this.toast.error(parseApiError(error).userMessage);
          this.loadPeople();
        },
      });
  }

  private show(view: StoreWhatsappView): void {
    this.view.set(view);
    if (view.enabled && this.canSeePeople() && !this.people()) this.loadPeople();
  }
}
