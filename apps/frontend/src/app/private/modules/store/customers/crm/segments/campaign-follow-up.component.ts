import { Component, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import {
  ButtonComponent,
  IconComponent,
  InputComponent,
  StoreUserSelectComponent,
  ToastService,
} from '../../../../../../shared/components';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { CrmSegmentsService } from '../shared/crm-segments.service';
import { CampaignFollowUpGroup, CrmCampaignDetail } from '../shared/crm-segments.interface';
import { fromLocalInput } from '../shared/crm.utils';
import { CAMPAIGN_CHANNEL_COPY } from './segments.utils';

/** Tasks and opportunities are created one by one (`FOLLOW_UP_MAX_EACH` in the API). */
const MAX_EACH = 100;

type Choice = 'campaign' | 'segment' | 'task' | 'opportunity';

/**
 * What to do next with the customers of a send (QUI-1482), by how they
 * reacted: another campaign, a segment, tasks or opportunities. Only offers
 * what the person may create; another campaign still confirms recipients and
 * cost in its own step.
 */
@Component({
  selector: 'app-crm-campaign-follow-up',
  standalone: true,
  imports: [FormsModule, ButtonComponent, IconComponent, InputComponent, StoreUserSelectComponent],
  template: `
    <div class="flex flex-col gap-4" data-testid="campaign-follow-up">
      <fieldset class="flex flex-col gap-2">
        <legend class="mb-1 text-sm font-medium text-[var(--color-text-primary)]">¿A quiénes?</legend>
        <div class="grid grid-cols-1 gap-2 sm:grid-cols-3">
          @for (option of groups(); track option.id) {
            <label [class]="optionClass(group() === option.id, !option.count)">
              <input
                type="radio"
                class="sr-only"
                name="follow-up-group"
                [disabled]="!option.count"
                [checked]="group() === option.id"
                (change)="pickGroup(option.id)"
              />
              <span class="text-lg font-semibold">{{ option.count }}</span>
              <span class="text-sm">{{ option.label }}</span>
            </label>
          }
        </div>
        @if (campaign().metrics.opted_out) {
          <p class="text-xs text-[var(--color-text-secondary)]">Quienes se dieron de baja no se incluyen.</p>
        }
      </fieldset>

      @if (group()) {
        <fieldset class="flex flex-col gap-2">
          <legend class="mb-1 text-sm font-medium text-[var(--color-text-primary)]">¿Qué quieres hacer?</legend>
          <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
            @for (option of choices(); track option.id) {
              <label [class]="optionClass(choice() === option.id, false)">
                <input
                  type="radio"
                  class="sr-only"
                  name="follow-up-choice"
                  [checked]="choice() === option.id"
                  (change)="pickChoice(option.id)"
                />
                <app-icon [name]="option.icon" [size]="16" class="shrink-0"></app-icon>
                <span class="text-sm font-medium">{{ option.label }}</span>
              </label>
            }
          </div>
        </fieldset>
      }

      @if (choice(); as c) {
        <app-input
          [label]="nameLabel()"
          [maxlength]="120"
          [ngModel]="name()"
          (ngModelChange)="name.set($event ?? '')"
        ></app-input>
        @if (c === 'task' || c === 'opportunity') {
          <div class="flex flex-col gap-1">
            <span class="text-sm font-medium text-[var(--color-text-primary)]">Responsable (si no eliges, quedas tú)</span>
            <app-store-user-select
              placeholder="Buscar persona del equipo..."
              lookupMode="staff"
              [value]="assignee()"
              (valueChange)="assignee.set($event)"
            ></app-store-user-select>
          </div>
        }
        @if (c === 'task') {
          <app-input
            label="Para cuándo (opcional)"
            type="datetime-local"
            [ngModel]="due()"
            (ngModelChange)="due.set($event ?? '')"
          ></app-input>
        }
        <p class="rounded-xl bg-[var(--color-surface-muted)] p-3 text-sm text-[var(--color-text-secondary)]" aria-live="polite">
          {{ summary() }}
        </p>
      }
      @if (error()) {
        <p class="rounded-xl bg-[var(--color-error)]/10 p-3 text-sm text-[var(--color-error)]" role="alert">{{ error() }}</p>
      }

      <div class="flex flex-wrap justify-end gap-2">
        <app-button variant="outline" size="md" [disabled]="busy()" (clicked)="closed.emit()">Volver</app-button>
        <app-button variant="primary" size="md" [disabled]="!ready()" [loading]="busy()" (clicked)="confirm()">
          {{ confirmLabel() }}
        </app-button>
      </div>
    </div>
  `,
})
export class CampaignFollowUpComponent {
  private readonly api = inject(CrmSegmentsService);
  private readonly auth = inject(AuthFacade);
  private readonly toast = inject(ToastService);

  readonly campaign = input.required<CrmCampaignDetail>();
  /** Segment ready to receive another campaign. */
  readonly sendTo = output<{ id: number; name: string }>();
  /** A segment was created: the page lists it. */
  readonly segmentCreated = output<void>();
  /** The group changed meanwhile: the figures are read again. */
  readonly outdated = output<void>();
  readonly closed = output<void>();

  protected readonly group = signal<CampaignFollowUpGroup | null>(null);
  protected readonly choice = signal<Choice | null>(null);
  protected readonly name = signal('');
  protected readonly assignee = signal<number | null>(null);
  protected readonly due = signal('');
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  /** Real customers of the group, when the API says they are not the figure. */
  private readonly counted = signal<{ group: CampaignFollowUpGroup; customers: number } | null>(null);

  protected readonly groups = computed(() => {
    const { channel, metrics } = this.campaign();
    const copy = CAMPAIGN_CHANNEL_COPY[channel];
    const replied = metrics.replied ?? 0;
    const follow = metrics.follow_up;
    const rows: Array<{ id: CampaignFollowUpGroup; label: string; count: number }> =
      // An SMS tells neither who read it nor who answered; the card, who has not come back.
      !copy.reads
        ? [{ id: 'no_reply', label: copy.replies ? copy.follow.unread : 'Todos los que la recibieron', count: follow?.no_reply ?? Math.max(0, metrics.sent - replied) }]
        : [
            { id: 'unread', label: copy.follow.unread, count: follow?.unread ?? metrics.unread ?? 0 },
            {
              id: 'read_no_reply',
              label: copy.follow.readNoReply,
              count: follow?.read_no_reply ?? metrics.read_no_reply ?? 0,
            },
          ];
    if (copy.replies) rows.push({ id: 'replied', label: copy.reply.figure, count: follow?.replied ?? replied });
    const counted = this.counted();
    return rows.map((row) => (counted?.group === row.id ? { ...row, count: counted.customers } : row));
  });
  protected readonly selected = computed(() => this.groups().find((row) => row.id === this.group()) ?? null);

  private readonly can = (permission: string) => this.auth.isOwner() || this.auth.hasPermission(permission);
  protected readonly choices = computed(() => {
    const segments = this.can('store:crm_segments:manage');
    return [
      { id: 'campaign' as const, label: 'Enviarles otra campaña', icon: 'send', show: segments },
      { id: 'segment' as const, label: 'Guardarlos en un segmento', icon: 'users', show: segments },
      { id: 'task' as const, label: 'Crear una tarea por cliente', icon: 'list-checks', show: this.can('store:crm_tasks:manage') },
      {
        id: 'opportunity' as const,
        label: 'Crear una oportunidad por cliente',
        icon: 'target',
        show: this.can('store:crm_pipeline:manage'),
      },
    ].filter((option) => option.show);
  });

  protected readonly nameLabel = computed(() => {
    const choice = this.choice();
    if (choice === 'task') return 'Título de cada tarea';
    return choice === 'opportunity' ? 'Título de cada oportunidad' : 'Nombre del segmento';
  });
  private readonly tooMany = computed(
    () =>
      (this.choice() === 'task' || this.choice() === 'opportunity') &&
      (this.selected()?.count ?? 0) > MAX_EACH,
  );
  protected readonly summary = computed(() => {
    const count = this.selected()?.count ?? 0;
    const customers = `${count} ${count === 1 ? 'cliente' : 'clientes'}`;
    if (this.tooMany()) {
      return `Son ${customers} y se pueden crear hasta ${MAX_EACH} a la vez. Guárdalos en un segmento para trabajarlos por partes.`;
    }
    switch (this.choice()) {
      case 'campaign':
        return `Se guarda un segmento con ${customers} y eliges la campaña. Antes de enviar confirmas destinatarios y costo.`;
      case 'segment':
        return `Se guarda un segmento con ${customers}. No se envía nada.`;
      case 'task':
        return `Se ${count === 1 ? 'crea 1 tarea' : `crean ${count} tareas`}, una por cliente. No se envía nada a los clientes.`;
      case 'opportunity':
        return `Se ${count === 1 ? 'crea 1 oportunidad' : `crean ${count} oportunidades`}, una por cliente. No se envía nada a los clientes.`;
      default:
        return '';
    }
  });
  protected readonly confirmLabel = computed(() => {
    switch (this.choice()) {
      case 'campaign':
        return 'Guardar y elegir campaña';
      case 'segment':
        return 'Crear segmento';
      case 'task':
        return 'Crear tareas';
      case 'opportunity':
        return 'Crear oportunidades';
      default:
        return 'Continuar';
    }
  });
  protected readonly ready = computed(
    () => !!this.selected()?.count && !!this.choice() && !!this.name().trim() && !this.tooMany(),
  );

  constructor() {
    const id = computed(() => this.campaign().id);
    effect(() => {
      id();
      untracked(() => {
        this.group.set(null);
        this.choice.set(null);
        this.counted.set(null);
        this.error.set(null);
      });
    });
  }

  protected optionClass(active: boolean, disabled: boolean): string {
    const base =
      'flex min-h-11 items-center gap-2 rounded-xl border px-3 py-2 focus-within:ring-2 focus-within:ring-[var(--color-ring)]';
    if (disabled) return `${base} cursor-not-allowed border-[var(--color-border)] opacity-50`;
    return active
      ? `${base} cursor-pointer border-primary bg-primary/10 text-primary`
      : `${base} cursor-pointer border-[var(--color-border)] bg-surface text-[var(--color-text-primary)]`;
  }

  protected pickGroup(group: CampaignFollowUpGroup): void {
    this.group.set(group);
    this.error.set(null);
    this.suggestName();
  }

  protected pickChoice(choice: Choice): void {
    this.choice.set(choice);
    this.error.set(null);
    this.suggestName();
  }

  private suggestName(): void {
    const choice = this.choice();
    const group = this.selected();
    if (!choice || !group) return;
    const campaign = this.campaign().name;
    const name =
      choice === 'task' || choice === 'opportunity'
        ? `Seguimiento: ${campaign}`
        : `${campaign}: ${group.label.toLowerCase()}`;
    this.name.set(name.slice(0, 120));
  }

  async confirm(): Promise<void> {
    const choice = this.choice();
    const group = this.selected();
    if (!choice || !group || !this.ready() || this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    const each = choice === 'task' || choice === 'opportunity';
    const due = choice === 'task' ? fromLocalInput(this.due()) : null;
    try {
      const result = await firstValueFrom(
        this.api.followUpCampaign(this.campaign().id, {
          group: group.id,
          action: choice === 'campaign' ? 'segment' : choice,
          name: this.name().trim(),
          confirm_customers: group.count,
          ...(each && this.assignee() ? { assigned_user_id: this.assignee()! } : {}),
          ...(due ? { due_at: due } : {}),
        }),
      );
      if (result.segment) this.segmentCreated.emit();
      if (choice === 'campaign' && result.segment) {
        this.sendTo.emit(result.segment);
        return;
      }
      const noun = choice === 'segment' ? 'clientes en el segmento' : choice === 'task' ? 'tareas creadas' : 'oportunidades creadas';
      if (result.failed) this.toast.error(`${result.created} ${noun}. ${result.failed} no se pudieron crear.`);
      else this.toast.success(`${result.created} ${noun}`);
      this.closed.emit();
    } catch (error) {
      const parsed = parseApiError(error);
      const customers = Number((parsed.details as { customers?: unknown } | null)?.customers);
      if (parsed.errorCode === 'CRM_CAMPAIGN_012' && Number.isInteger(customers)) {
        this.counted.set({ group: group.id, customers });
        this.outdated.emit();
      }
      this.error.set(parsed.userMessage);
    } finally {
      this.busy.set(false);
    }
  }
}
