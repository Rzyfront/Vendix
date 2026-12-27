import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { finalize } from 'rxjs';

import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../../../../core/utils/parse-api-error';
import {
  ButtonComponent,
  InputComponent,
  SelectorComponent,
  ToastService,
} from '../../../../../../../shared/components/index';
import { formatDateOnlyUTC } from '../../../../../../../shared/utils/date.util';
import type { PurchaseOrder } from '../../../../inventory/interfaces';
import {
  DEFAULT_DUE_DAYS,
  DUE_DAYS_PROBLEM,
  PURCHASE_DUE_OPTIONS,
  PurchaseDueRuleService,
  type PurchaseDueRule,
  parseDueDays,
  purchaseDueRuleLabel,
} from '../../../../inventory/services/purchase-due-rule.service';

type Choice = PurchaseDueRule | 'store';

/** QUI-1453 · Cuándo vence esta compra a cuotas, y cambiarlo solo para ella. */
@Component({
  selector: 'app-purchase-order-due-rule',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  imports: [FormsModule, ButtonComponent, InputComponent, SelectorComponent],
  template: `
    <div class="mt-3 border-t border-border pt-3" data-testid="po-due-rule">
      <div class="flex items-center justify-between gap-3">
        <div class="min-w-0">
          <p class="text-xs text-text-secondary">Vencimiento de la compra</p>
          <p class="text-sm font-medium text-text-primary">{{ label() }}</p>
          <p class="text-xs text-text-secondary">{{ origin() }}</p>
        </div>
        @if (canChange() && !editing()) {
          <app-button variant="outline" size="sm" (clicked)="edit()">Cambiar</app-button>
        }
      </div>
      @if (editing()) {
        <div class="mt-3 space-y-3">
          <app-selector
            label="Esta compra vence"
            [options]="options"
            [disabled]="saving()"
            [ngModel]="choice()"
            (ngModelChange)="choice.set($event)"
          />
          @if (choice() === 'days') {
            <app-input
              label="Días para pagar"
              inputMode="numeric"
              [disabled]="saving()"
              [error]="days() === null ? daysProblem : undefined"
              [ngModel]="daysText()"
              (ngModelChange)="daysText.set($event)"
            />
          }
          <div class="flex flex-wrap justify-end gap-2">
            <app-button variant="outline" size="sm" [disabled]="saving()" (clicked)="editing.set(false)">
              Cancelar
            </app-button>
            <app-button size="sm" [loading]="saving()" [disabled]="saving() || !valid()" (clicked)="save()">
              Guardar
            </app-button>
          </div>
        </div>
      }
    </div>
  `,
})
export class PurchaseOrderDueRuleComponent {
  private readonly api = inject(PurchaseDueRuleService);
  private readonly auth = inject(AuthFacade);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly purchaseOrder = input.required<PurchaseOrder>();
  /** La regla cambió: hay que releer la compra. */
  readonly changed = output<void>();

  protected readonly options = [
    ...PURCHASE_DUE_OPTIONS,
    { value: 'store', label: 'Como dice la configuración' },
  ];
  protected readonly daysProblem = DUE_DAYS_PROBLEM;

  protected readonly editing = signal(false);
  protected readonly saving = signal(false);
  readonly choice = signal<Choice>('days');
  readonly daysText = signal('');
  protected readonly days = computed(() => parseDueDays(this.daysText()));
  protected readonly valid = computed(() => this.choice() !== 'days' || this.days() !== null);

  protected readonly label = computed(() => {
    const { payment_due_date, payment_due_rule, payment_due_days } = this.purchaseOrder();
    return payment_due_date
      ? `El ${formatDateOnlyUTC(payment_due_date)}`
      : purchaseDueRuleLabel(payment_due_rule, payment_due_days);
  });
  protected readonly origin = computed(() => {
    const { payment_due_date, payment_due_rule, payment_due_rule_custom } = this.purchaseOrder();
    if (payment_due_date) return 'Fecha escogida a mano';
    if (payment_due_rule_custom) return 'Solo para esta compra';
    return payment_due_rule ? 'Tomada de la configuración de la tienda' : 'El plazo de siempre';
  });
  protected readonly canChange = computed(() => {
    const { payment_due_date, payment_status, status } = this.purchaseOrder();
    return (
      !payment_due_date &&
      payment_status !== 'paid' &&
      status !== 'cancelled' &&
      (this.auth.isOwner() || this.auth.hasAnyPermission(['store:orders:purchase_orders:update']))
    );
  });

  protected edit(): void {
    const { payment_due_rule, payment_due_days } = this.purchaseOrder();
    this.choice.set(payment_due_rule ?? 'days');
    this.daysText.set(String(payment_due_days ?? DEFAULT_DUE_DAYS));
    this.editing.set(true);
  }

  save(): void {
    const rule = this.choice();
    const days = this.days();
    if (this.saving() || !this.valid()) return;
    this.saving.set(true);
    this.api
      .setPurchaseRule(this.purchaseOrder().id, {
        rule,
        ...(rule === 'days' && days !== null ? { days } : {}),
      })
      .pipe(
        finalize(() => this.saving.set(false)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: () => {
          this.editing.set(false);
          this.toast.success('Vencimiento de la compra actualizado');
          this.changed.emit();
        },
        error: (error: unknown) => this.toast.error(parseApiError(error).userMessage),
      });
  }
}
