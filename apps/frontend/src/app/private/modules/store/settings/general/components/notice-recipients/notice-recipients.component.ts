import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { Observable, finalize } from 'rxjs';

import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../../../../core/utils/parse-api-error';
import {
  BadgeComponent,
  ButtonComponent,
  IconComponent,
  InputComponent,
  MultiSelectorComponent,
  SelectorComponent,
} from '../../../../../../../shared/components/index';
import { DialogService } from '../../../../../../../shared/components/dialog/dialog.service';
import { StoreUserSelectComponent } from '../../../../../../../shared/components/store-user-select/store-user-select.component';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import {
  NOTICE_DELIVERY_LABEL,
  NewNoticeRecipient,
  NoticeFilters,
  NoticeRecipient,
  NoticeRecipientsService,
  NoticeRecipientsView,
} from '../../services/notice-recipients.service';

type NewKind = 'person' | 'email' | 'whatsapp';
type PersonChannel = 'email' | 'whatsapp';

const KINDS: { value: NewKind; label: string }[] = [
  { value: 'person', label: 'Persona de la tienda' },
  { value: 'email', label: 'Correo' },
  { value: 'whatsapp', label: 'WhatsApp' },
];

/**
 * QUI-1379 · Who receives a notice: people of the store, emails and WhatsApp
 * numbers, each with what it receives and whether the last one arrived. Works
 * for any flow with `external_recipients`. Every change is saved on its own.
 */
@Component({
  selector: 'app-notice-recipients',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    FormsModule,
    RouterLink,
    BadgeComponent,
    ButtonComponent,
    IconComponent,
    InputComponent,
    MultiSelectorComponent,
    SelectorComponent,
    StoreUserSelectComponent,
  ],
  template: `
    <div class="flex flex-col gap-4" [attr.aria-busy]="busy()">
      <h4 class="text-sm font-semibold text-text-primary">Quién lo recibe</h4>
      @if (view(); as v) {
        @if (v.recipients.length) {
          <ul class="flex flex-col divide-y divide-border">
            @for (recipient of v.recipients; track recipient.id) {
              <li class="flex flex-col gap-3 py-3" data-testid="notice-recipient">
                <div class="flex flex-wrap items-center gap-2">
                  <app-icon
                    [name]="recipient.channel === 'whatsapp' ? 'message-circle' : 'mail'"
                    [size]="16"
                    class="shrink-0 text-text-secondary"
                  />
                  <div class="min-w-0 flex-1">
                    <p class="truncate text-sm font-medium text-text-primary">
                      {{ recipient.name || recipient.address }}
                    </p>
                    @if (recipient.name) {
                      <p class="truncate text-xs text-text-secondary">{{ destination(recipient) }}</p>
                    }
                  </div>
                  @if (status(recipient); as badge) {
                    <app-badge [variant]="badge.variant" size="xs">{{ badge.label }}</app-badge>
                  }
                </div>
                @if (problem(recipient); as text) {
                  <p class="text-xs text-warning" role="status">{{ text }}</p>
                }
                @if (registerOptions().length && recipient.status !== 'opted_out') {
                  <div class="grid grid-cols-1 gap-2 md:grid-cols-2">
                    <app-multi-selector
                      label="Cajas"
                      size="sm"
                      placeholder="Todas las cajas"
                      [options]="registerOptions()"
                      [ngModel]="filters(recipient).cash_register_ids"
                      [disabled]="blocked()"
                      (valueChange)="setRegisters(recipient, $event)"
                    />
                    <app-selector
                      label="Cierres"
                      size="sm"
                      [options]="closeOptions"
                      [value]="filters(recipient).only_difference ? 'difference' : 'all'"
                      [disabled]="blocked()"
                      (valueChange)="setOnlyDifference(recipient, $event === 'difference')"
                    />
                  </div>
                }
                @if (!readOnly()) {
                  <div class="flex flex-wrap gap-2">
                    @if (dirty(recipient)) {
                      <app-button size="sm" [disabled]="blocked()" (clicked)="saveFilters(recipient)">Guardar</app-button>
                    }
                    @if (recipient.status === 'active') {
                      <app-button
                        variant="outline"
                        size="sm"
                        [disabled]="blocked()"
                        [ariaLabel]="'Enviar prueba a ' + recipient.address"
                        (clicked)="test(recipient)"
                      >
                        Enviar prueba
                      </app-button>
                    }
                    @if (recipient.status === 'pending') {
                      <app-button
                        variant="outline"
                        size="sm"
                        [disabled]="blocked()"
                        (clicked)="resendConfirmation(recipient)"
                      >
                        Pedir confirmación otra vez
                      </app-button>
                    }
                    <app-button
                      variant="ghost"
                      size="sm"
                      [disabled]="blocked()"
                      [ariaLabel]="'Quitar a ' + recipient.address"
                      (clicked)="remove(recipient)"
                    >
                      Quitar
                    </app-button>
                  </div>
                }
              </li>
            }
          </ul>
        } @else {
          <p class="text-sm text-text-secondary">Aún no hay destinatarios.</p>
        }

        @if (!readOnly() && v.recipients.length < v.max_recipients) {
          <div class="flex flex-col gap-3 rounded-xl bg-surface-secondary p-3">
            <div class="flex flex-wrap gap-2" role="group" aria-label="Agregar">
              @for (kind of kinds; track kind.value) {
                <app-button
                  size="sm"
                  [variant]="newKind() === kind.value ? 'primary' : 'outline'"
                  [ariaPressed]="newKind() === kind.value"
                  (clicked)="pick(kind.value)"
                >
                  {{ kind.label }}
                </app-button>
              }
            </div>
            @if (newKind() === 'whatsapp' && v.whatsapp.state !== 'ready') {
              <p class="text-sm text-text-primary" role="status">{{ whatsappText() }}</p>
              <div class="flex flex-wrap items-center gap-3">
                @if (v.whatsapp.state === 'not_connected') {
                  <a class="text-sm font-medium text-primary hover:underline" routerLink="/admin/integrations/connectors">
                    Conectar WhatsApp
                  </a>
                } @else if (v.whatsapp.state !== 'in_review' && canPrepare()) {
                  <app-button size="sm" [disabled]="blocked()" (clicked)="prepareWhatsapp()">
                    Mandar a aprobación
                  </app-button>
                }
                <app-button variant="outline" size="sm" (clicked)="pick('email')">Usar un correo</app-button>
              </div>
            } @else {
              <div class="flex flex-col gap-2 md:flex-row md:items-end">
                <div class="min-w-0 flex-1">
                  @if (newKind() === 'person') {
                    <app-store-user-select
                      lookupMode="staff"
                      [ngModel]="newUser()"
                      [disabled]="blocked()"
                      (ngModelChange)="newUser.set($event)"
                    />
                    @if (v.vendix_whatsapp?.available) {
                      <app-selector
                        class="mt-2 block"
                        label="Le llega por"
                        size="sm"
                        [options]="personChannels"
                        [value]="personChannel()"
                        [disabled]="blocked()"
                        (valueChange)="personChannel.set($event === 'whatsapp' ? 'whatsapp' : 'email')"
                      />
                    }
                  } @else {
                    <app-input
                      size="sm"
                      [type]="newKind() === 'email' ? 'email' : 'tel'"
                      [ariaLabel]="newKind() === 'email' ? 'Correo' : 'Número de WhatsApp'"
                      [placeholder]="newKind() === 'email' ? 'contador@correo.com' : '300 123 4567'"
                      [ngModel]="newAddress()"
                      [disabled]="blocked()"
                      (ngModelChange)="newAddress.set($event)"
                    />
                  }
                </div>
                <app-button size="sm" [disabled]="blocked() || !ready()" (clicked)="add()">Agregar</app-button>
              </div>
              @if (newKind() !== 'person') {
                <p class="text-xs text-text-secondary">Le pediremos que confirme antes del primer envío.</p>
              }
            }
          </div>
        }
      } @else if (error()) {
        <div class="flex flex-wrap items-center gap-3" role="alert">
          <p class="min-w-0 flex-1 text-sm text-text-primary">{{ error() }}</p>
          <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
        </div>
      } @else {
        <p class="text-sm text-text-secondary" role="status">Cargando…</p>
      }
    </div>
  `,
})
export class NoticeRecipientsComponent {
  private readonly api = inject(NoticeRecipientsService);
  private readonly auth = inject(AuthFacade);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly flowKey = input.required<string>();
  readonly readOnly = input(false);

  protected readonly kinds = KINDS;
  protected readonly closeOptions = [
    { value: 'all', label: 'Todos' },
    { value: 'difference', label: 'Solo con diferencia' },
  ];

  protected readonly personChannels = [
    { value: 'email', label: 'Correo' },
    { value: 'whatsapp', label: 'WhatsApp de Vendix' },
  ];

  readonly view = signal<NoticeRecipientsView | null>(null);
  readonly error = signal('');
  readonly busy = signal(false);
  readonly newKind = signal<NewKind>('person');
  readonly newUser = signal<number | null>(null);
  readonly personChannel = signal<PersonChannel>('email');
  readonly newAddress = signal('');
  /** Filters changed on screen and not saved yet, by recipient. */
  private readonly drafts = signal<Record<number, Required<NoticeFilters>>>({});

  /** One list per recipient until it changes: a new one on every pass repaints forever. */
  private readonly shownFilters = computed(
    () =>
      new Map((this.view()?.recipients ?? []).map((row) => [row.id, this.drafts()[row.id] ?? savedFilters(row)])),
  );

  protected readonly blocked = computed(() => this.busy() || this.readOnly());
  protected readonly ready = computed(() =>
    this.newKind() === 'person' ? this.newUser() !== null : this.newAddress().trim() !== '',
  );
  /** Approving templates needs the permission of WhatsApp templates, as in its own screen. */
  protected readonly canPrepare = computed(
    () =>
      this.auth.isOwner() || this.auth.hasAnyPermission(['store:social_sales:manage', 'store:templates:manage']),
  );
  protected readonly registerOptions = computed(() => {
    const view = this.view();
    const used = new Set(view?.recipients.flatMap((r) => r.filters.cash_register_ids ?? []));
    return (view?.filter_options.cash_registers ?? [])
      .filter((register) => register.is_active || used.has(register.id))
      .map((register) => ({ value: register.id, label: register.name }));
  });
  protected readonly whatsappText = computed(() => {
    const whatsapp = this.view()?.whatsapp;
    switch (whatsapp?.state) {
      case 'not_connected':
        return 'La tienda no tiene WhatsApp conectado.';
      case 'in_review':
        return 'WhatsApp está revisando los mensajes de este aviso.';
      case 'rejected': {
        const reason = whatsapp.templates.find((template) => template.status === 'REJECTED')?.rejection_reason;
        return `WhatsApp rechazó los mensajes de este aviso${reason ? `: ${reason}` : ''}.`;
      }
      default:
        return 'WhatsApp debe aprobar los mensajes de este aviso antes de usarlos.';
    }
  });

  private loadRun = 0;

  constructor() {
    effect(() => {
      this.flowKey();
      untracked(() => this.load());
    });
  }

  load(): void {
    const run = ++this.loadRun;
    this.error.set('');
    this.api
      .list(this.flowKey())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (view) => {
          if (run === this.loadRun) this.view.set(view);
        },
        error: (error: unknown) => {
          if (run === this.loadRun) this.error.set(parseApiError(error).userMessage);
        },
      });
  }

  pick(kind: NewKind): void {
    this.newKind.set(kind);
    this.newAddress.set('');
    this.newUser.set(null);
    this.personChannel.set('email');
  }

  add(): void {
    const kind = this.newKind();
    const user_id = this.newUser();
    const address = this.newAddress().trim();
    let recipient: NewNoticeRecipient;
    if (kind !== 'person') {
      recipient = { channel: kind, address };
    } else if (user_id !== null) {
      recipient = this.personChannel() === 'whatsapp' ? { user_id, channel: 'whatsapp' } : { user_id };
    } else {
      return;
    }
    this.run(this.api.create(this.flowKey(), recipient), (added) => {
      this.view.update(
        (view) =>
          view && { ...view, recipients: [...view.recipients.filter(({ id }) => id !== added.id), added] },
      );
      this.pick(kind);
    });
  }

  test(recipient: NoticeRecipient): void {
    this.run(this.api.test(recipient.id), ({ sent, error }) => {
      if (sent) this.toast.success(`Prueba enviada a ${recipient.address}`);
      else this.toast.error(error ?? 'No se pudo enviar la prueba');
    });
  }

  resendConfirmation(recipient: NoticeRecipient): void {
    this.run(this.api.resendConfirmation(recipient.id), (saved) => {
      this.replace(saved);
      if (!saved.confirmation_error) this.toast.success(`Confirmación enviada a ${saved.address}`);
    });
  }

  async remove(recipient: NoticeRecipient): Promise<void> {
    const confirmed = await this.dialog.confirm({
      title: 'Quitar destinatario',
      message: `${recipient.name || recipient.address} dejará de recibirlo.`,
      confirmText: 'Quitar',
      cancelText: 'Cancelar',
      confirmVariant: 'danger',
    });
    if (!confirmed) return;
    this.run(this.api.remove(recipient.id), () =>
      this.view.update(
        (view) => view && { ...view, recipients: view.recipients.filter(({ id }) => id !== recipient.id) },
      ),
    );
  }

  prepareWhatsapp(): void {
    this.run(this.api.prepareWhatsapp(this.flowKey()), (whatsapp) =>
      this.view.update((view) => view && { ...view, whatsapp }),
    );
  }

  protected filters(recipient: NoticeRecipient): Required<NoticeFilters> {
    return this.shownFilters().get(recipient.id) ?? savedFilters(recipient);
  }

  protected dirty(recipient: NoticeRecipient): boolean {
    const draft = this.drafts()[recipient.id];
    return !!draft && filtersKey(draft) !== filtersKey(savedFilters(recipient));
  }

  protected setRegisters(recipient: NoticeRecipient, ids: (string | number)[]): void {
    this.setDraft(recipient, { cash_register_ids: ids.map(Number) });
  }

  protected setOnlyDifference(recipient: NoticeRecipient, only_difference: boolean): void {
    this.setDraft(recipient, { only_difference });
  }

  saveFilters(recipient: NoticeRecipient): void {
    this.run(this.api.update(recipient.id, this.filters(recipient)), (saved) => {
      this.replace(saved);
      this.drafts.update(({ [saved.id]: _saved, ...rest }) => rest);
    });
  }

  /** A person of the store with WhatsApp receives it from the number of Vendix. */
  protected destination({ channel, user_id, address }: NoticeRecipient): string {
    if (channel !== 'whatsapp' || user_id === null) return address;
    return ['WhatsApp de Vendix', address].filter(Boolean).join(' · ');
  }

  protected status(recipient: NoticeRecipient) {
    if (recipient.status === 'pending') return { label: 'Por confirmar', variant: 'warning' as const };
    if (recipient.status === 'opted_out') return { label: 'Se dio de baja', variant: 'neutral' as const };
    if (recipient.blocked) return { label: 'No le llega', variant: 'warning' as const };
    return recipient.last_delivery ? NOTICE_DELIVERY_LABEL[recipient.last_delivery.state] : null;
  }

  protected problem(recipient: NoticeRecipient): string | null {
    if (recipient.status === 'pending') return recipient.confirmation_error;
    return recipient.status === 'active' ? (recipient.blocked ?? recipient.last_delivery?.error ?? null) : null;
  }

  private setDraft(recipient: NoticeRecipient, change: NoticeFilters): void {
    this.drafts.update((drafts) => ({
      ...drafts,
      [recipient.id]: { ...(drafts[recipient.id] ?? savedFilters(recipient)), ...change },
    }));
  }

  private replace(saved: NoticeRecipient): void {
    this.view.update(
      (view) =>
        view && { ...view, recipients: view.recipients.map((row) => (row.id === saved.id ? saved : row)) },
    );
  }

  private run<T>(request: Observable<T>, done: (value: T) => void): void {
    if (this.blocked()) return;
    this.busy.set(true);
    request
      .pipe(
        finalize(() => this.busy.set(false)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: done,
        error: (error: unknown) => this.toast.error(parseApiError(error).userMessage),
      });
  }
}

function savedFilters({ filters }: NoticeRecipient): Required<NoticeFilters> {
  return { cash_register_ids: filters.cash_register_ids ?? [], only_difference: filters.only_difference ?? false };
}

function filtersKey(filters: Required<NoticeFilters>): string {
  return `${[...filters.cash_register_ids].sort((a, b) => a - b).join(',')}|${filters.only_difference}`;
}
