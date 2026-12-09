import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';
import { catchError, firstValueFrom, forkJoin, map, of } from 'rxjs';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { ModalComponent } from '../../../../../../shared/components/modal/modal.component';
import { SelectorComponent, type SelectorOption } from '../../../../../../shared/components/selector/selector.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { ToggleComponent } from '../../../../../../shared/components/toggle/toggle.component';
import {
  TemplateAssignmentService,
  type TemplateAssignment,
  type TemplateAssignmentScope,
  type TemplateChannel,
} from '../../../../../../shared/components/template-assignment/template-assignment.service';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { AUTOMATIC_EMAILS } from '../../general/components/automatic-email-templates-settings/automatic-email-templates-settings.component';
import { ORDER_EMAIL_EVENTS } from '../../general/components/order-email-templates-settings/order-email-templates-settings.component';

export interface TemplateDefaultTarget {
  id: number;
  name: string;
}

/** `<scope>:<scope_ref>` as the selector value. */
type UseValue = `${TemplateAssignmentScope}:${string}`;

/** What the chosen use has today (r7 H2): its template and whether it sends. */
interface CurrentUse {
  assignment: TemplateAssignment | null;
  /** Name of the template it uses today, when the channel lists it. */
  templateName: string | null;
}

/**
 * QUI-1199 (D6) · «Marcar como predeterminada» of email and WhatsApp: the
 * person picks the use (an automatic notification or a moment of the order)
 * and the template is assigned there with the same `PUT template-assignments`
 * that Configuración → Notificaciones and Ventas use. No second mechanism:
 * the uses come from those screens' own lists.
 *
 * r7 H2 · Choosing a use shows what it has today (its template and whether it
 * sends) and the send switch starts as it is: marking a template never turns
 * on a send the store had off unless the person turns it on here.
 */
@Component({
  selector: 'app-template-default-dialog',
  standalone: true,
  imports: [ButtonComponent, ModalComponent, SelectorComponent, ToggleComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal
      [isOpen]="open()"
      (isOpenChange)="open.set($event)"
      title="Marcar como predeterminada"
      [subtitle]="target()?.name ?? ''"
      size="sm"
    >
      <div class="space-y-3">
        <app-selector
          label="¿Dónde se usa?"
          placeholder="Elige el envío"
          [options]="options()"
          [value]="selected()"
          [searchable]="true"
          (valueChange)="onSelect($event)"
        />
        @if (selected()) {
          @if (loadingCurrent()) {
            <div class="h-16 animate-pulse rounded-xl bg-surface-secondary" role="status" aria-label="Revisando el envío"></div>
          } @else if (currentError()) {
            <p class="rounded-xl bg-error/5 px-3 py-2 text-xs text-error" role="alert" data-testid="template-default-error">
              {{ currentError() }}
            </p>
          } @else {
            <div class="space-y-2 rounded-xl border border-border px-3 py-2" data-testid="template-default-current">
              <p class="text-xs text-text-secondary">{{ currentSummary() }}</p>
              <app-toggle
                [label]="sendLabel()"
                [checked]="send()"
                (changed)="send.set($event)"
                data-testid="template-default-send"
              />
              @if (turnsOn()) {
                <p class="text-xs text-warning" data-testid="template-default-turns-on">
                  Este envío está apagado: al guardar se empezará a enviar a tus clientes.
                </p>
              }
            </div>
          }
        }
        <p class="text-xs text-text-secondary">
          Desde ahora ese envío usará esta plantilla. Si ya tenía otra, se reemplaza; puedes
          cambiarlo cuando quieras desde aquí o desde Configuración → Notificaciones y Ventas.
        </p>
      </div>
      <div slot="footer" class="flex justify-end gap-2">
        <app-button variant="outline" (clicked)="open.set(false)">Cancelar</app-button>
        <app-button [disabled]="!canSave()" [loading]="saving()" (clicked)="save()">
          Usar esta plantilla
        </app-button>
      </div>
    </app-modal>
  `,
})
export class TemplateDefaultDialogComponent {
  private readonly assignments = inject(TemplateAssignmentService);
  private readonly toast = inject(ToastService);

  readonly channel = input.required<TemplateChannel>();
  readonly assigned = output<void>();

  protected readonly open = signal(false);
  protected readonly target = signal<TemplateDefaultTarget | null>(null);
  protected readonly selected = signal<UseValue | null>(null);
  protected readonly saving = signal(false);
  protected readonly loadingCurrent = signal(false);
  protected readonly currentError = signal('');
  protected readonly current = signal<CurrentUse | null>(null);
  /** The send switch: starts as the use has it today (off when it has nothing). */
  protected readonly send = signal(false);
  /** Latest use asked for: an older answer that arrives late is ignored. */
  private request = 0;

  protected readonly canSave = computed(
    () => !!this.selected() && !!this.current() && !this.loadingCurrent() && !this.currentError(),
  );

  protected readonly sendLabel = computed(
    () => this.assignments.source(this.channel())?.toggleLabel ?? (this.channel() === 'email' ? 'Enviar este correo' : 'Enviar este WhatsApp'),
  );

  protected readonly turnsOn = computed(() => this.send() && !this.current()?.assignment?.enabled);

  protected readonly currentSummary = computed(() => {
    const current = this.current();
    if (!current?.assignment) return 'Hoy este envío no tiene plantilla y está apagado.';
    const { assignment, templateName } = current;
    const uses =
      assignment.template_id === this.target()?.id
        ? 'ya usa esta plantilla'
        : templateName
          ? `usa «${templateName}»`
          : 'usa otra plantilla';
    return `Hoy este envío ${uses} y está ${assignment.enabled ? 'activo' : 'apagado'}.`;
  });

  /** Automatic notifications only send email; the moments of the order send both. */
  protected readonly options = computed<SelectorOption[]>(() => [
    ...(this.channel() === 'email'
      ? AUTOMATIC_EMAILS.map((use) => ({
          value: `automatic_email:${use.key}`,
          label: `Notificación: ${use.label}`,
          description: use.description,
        }))
      : []),
    ...ORDER_EMAIL_EVENTS.map((use) => ({
      value: `order_event:${use.event}`,
      label: `Orden: ${use.label}`,
      description: use.description,
    })),
  ]);

  start(target: TemplateDefaultTarget): void {
    this.target.set(target);
    this.selected.set(null);
    this.current.set(null);
    this.currentError.set('');
    this.open.set(true);
  }

  protected onSelect(value: string | number | null): void {
    const match = this.options().find((option) => option.value === value);
    const selected = match ? (match.value as UseValue) : null;
    this.selected.set(selected);
    this.current.set(null);
    this.currentError.set('');
    if (selected) void this.loadCurrent(selected);
  }

  private async loadCurrent(use: UseValue): Promise<void> {
    const request = ++this.request;
    const [scope, scopeRef] = splitUse(use);
    const channel = this.channel();
    const names = this.assignments.source(channel)?.list(scope);
    this.loadingCurrent.set(true);
    try {
      const current = await firstValueFrom(
        forkJoin({
          assignment: this.assignments
            .list(scope, scopeRef)
            .pipe(map((rows) => rows.find((row) => row.channel === channel && row.scope_ref === scopeRef) ?? null)),
          templates: names ? names.pipe(catchError(() => of([]))) : of([]),
        }),
      );
      if (request !== this.request) return;
      const templateName = current.templates.find((option) => option.id === current.assignment?.template_id)?.name ?? null;
      this.current.set({ assignment: current.assignment, templateName });
      this.send.set(current.assignment?.enabled ?? false);
    } catch (error) {
      if (request === this.request) this.currentError.set(parseApiError(error).userMessage);
    } finally {
      if (request === this.request) this.loadingCurrent.set(false);
    }
  }

  protected async save(): Promise<void> {
    const target = this.target();
    const selected = this.selected();
    if (!target || !selected || !this.canSave() || this.saving()) return;
    const [scope, scopeRef] = splitUse(selected);
    this.saving.set(true);
    try {
      await firstValueFrom(
        this.assignments.upsert(scope, scopeRef, {
          channel: this.channel(),
          template_id: target.id,
          enabled: this.send(),
        }),
      );
      this.toast.success(
        this.send() ? 'Listo: ese envío usará esta plantilla.' : 'Listo: ese envío usará esta plantilla cuando lo actives.',
      );
      this.open.set(false);
      this.assigned.emit();
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.saving.set(false);
    }
  }
}

function splitUse(value: UseValue): [TemplateAssignmentScope, string] {
  const index = value.indexOf(':');
  return [value.slice(0, index) as TemplateAssignmentScope, value.slice(index + 1)];
}
