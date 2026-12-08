import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { ModalComponent } from '../../../../../../shared/components/modal/modal.component';
import { SelectorComponent, type SelectorOption } from '../../../../../../shared/components/selector/selector.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import {
  TemplateAssignmentService,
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

/**
 * QUI-1199 (D6) · «Marcar como predeterminada» of email and WhatsApp: the
 * person picks the use (an automatic notification or a moment of the order)
 * and the template is assigned there with the same `PUT template-assignments`
 * that Configuración → Notificaciones and Ventas use. No second mechanism:
 * the uses come from those screens' own lists.
 */
@Component({
  selector: 'app-template-default-dialog',
  standalone: true,
  imports: [ButtonComponent, ModalComponent, SelectorComponent],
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
        <p class="text-xs text-text-secondary">
          Desde ahora ese envío usará esta plantilla. Si ya tenía otra, se reemplaza; puedes
          cambiarlo cuando quieras desde aquí o desde Configuración → Notificaciones y Ventas.
        </p>
      </div>
      <div slot="footer" class="flex justify-end gap-2">
        <app-button variant="outline" (clicked)="open.set(false)">Cancelar</app-button>
        <app-button [disabled]="!selected()" [loading]="saving()" (clicked)="save()">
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
    this.open.set(true);
  }

  protected onSelect(value: string | number | null): void {
    const match = this.options().find((option) => option.value === value);
    this.selected.set(match ? (match.value as UseValue) : null);
  }

  protected async save(): Promise<void> {
    const target = this.target();
    const selected = this.selected();
    if (!target || !selected || this.saving()) return;
    const [scope, scopeRef] = splitUse(selected);
    this.saving.set(true);
    try {
      await firstValueFrom(
        this.assignments.upsert(scope, scopeRef, {
          channel: this.channel(),
          template_id: target.id,
          enabled: true,
        }),
      );
      this.toast.success('Listo: ese envío usará esta plantilla.');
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
