import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';

import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { InputComponent } from '../../../../../../shared/components/input/input.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import {
  DEFAULT_DUE_DAYS,
  DUE_DAYS_PROBLEM,
  PURCHASE_DUE_OPTIONS,
  PurchaseDueRuleService,
  type PurchaseDueRule,
  type StorePurchaseDueRule,
  parseDueDays,
} from '../../../inventory/services/purchase-due-rule.service';
import { SettingChoiceComponent } from '../components/setting-choice.component';
import { SettingRowComponent } from '../components/setting-row.component';
import { SettingsGroupComponent } from '../components/settings-group.component';
import { SettingsPageStateComponent } from '../components/settings-page-state.component';
import { SettingsDraftService } from '../settings-draft.service';

const HINTS: Record<PurchaseDueRule, string> = {
  next_installment: 'Al pagar una cuota, pasa a la siguiente',
  last_installment: 'La compra vence cuando termina el plan',
  days: 'Cuentan desde que recibes la compra',
};

/** QUI-1453 · «¿Cuándo vence una compra a cuotas?» de la tienda. */
@Component({
  selector: 'app-purchases-editor',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  imports: [
    FormsModule,
    InputComponent,
    SettingChoiceComponent,
    SettingRowComponent,
    SettingsGroupComponent,
    SettingsPageStateComponent,
  ],
  template: `
    @if (saved()) {
      <app-settings-group label="Compras a cuotas">
        <app-setting-row
          settingId="vencimiento-compras"
          name="¿Cuándo vence una compra a cuotas?"
          [hint]="hint()"
          layout="stacked"
        >
          <app-setting-choice
            ariaLabel="¿Cuándo vence una compra a cuotas?"
            testId="due-rule"
            [options]="options"
            [value]="rule()"
            [disabled]="saving() || !canEdit()"
            (changed)="rule.set($event)"
          />
        </app-setting-row>
        @if (rule() === 'days') {
          <app-setting-row
            settingId="vencimiento-compras-dias"
            entry="vencimiento-compras"
            name="Días para pagar"
            [warning]="daysProblem()"
          >
            <app-input
              class="block w-24"
              ariaLabel="Días para pagar"
              inputMode="numeric"
              [disabled]="saving() || !canEdit()"
              [ngModel]="daysText()"
              (ngModelChange)="daysText.set($event)"
            />
          </app-setting-row>
        }
      </app-settings-group>
      <p class="mt-3 px-4 text-xs text-text-secondary">
        Si una compra tiene una fecha de pago escogida a mano, esa fecha manda.
      </p>
    } @else {
      <app-settings-page-state [error]="error()" (retry)="load()" />
    }
  `,
})
export class PurchasesEditor {
  private readonly api = inject(PurchaseDueRuleService);
  private readonly auth = inject(AuthFacade);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly options = PURCHASE_DUE_OPTIONS;
  protected readonly saved = signal<StorePurchaseDueRule | null>(null);
  protected readonly error = signal<string | null>(null);
  protected readonly saving = signal(false);
  protected readonly canEdit = computed(
    () => this.auth.isOwner() || this.auth.hasAnyPermission(['store:settings:update']),
  );

  readonly rule = signal<PurchaseDueRule>('days');
  readonly daysText = signal('');
  private readonly days = computed(() => parseDueDays(this.daysText()));

  protected readonly hint = computed(() => HINTS[this.rule()]);
  protected readonly daysProblem = computed(() => (this.days() === null ? DUE_DAYS_PROBLEM : ''));

  private readonly dirty = computed(() => {
    const saved = this.saved();
    if (!saved) return false;
    return this.rule() !== saved.rule || (this.rule() === 'days' && this.days() !== saved.days);
  });

  constructor() {
    inject(SettingsDraftService).register({
      dirty: this.dirty,
      saving: this.saving,
      valid: computed(() => this.rule() !== 'days' || this.days() !== null),
      save: () => this.save(),
      discard: () => this.reset(),
    });
    this.load();
  }

  protected load(): void {
    this.error.set(null);
    this.api
      .storeRule()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (view) => this.show(view),
        error: (error: unknown) => this.error.set(parseApiError(error).userMessage),
      });
  }

  private async save(): Promise<boolean> {
    if (this.saving()) return false;
    this.saving.set(true);
    try {
      const rule = this.rule();
      const days = this.days() ?? undefined;
      // Pudieron entrar compras desde que se abrió la página.
      const { open_purchases } = await firstValueFrom(this.api.storeRule());
      let apply_to_open = false;
      if (open_purchases > 0) {
        const answer = await this.dialog.confirmChoice({
          title: '¿A qué compras aplica?',
          message:
            (open_purchases === 1
              ? 'Tienes 1 compra a cuotas por pagar.'
              : `Tienes ${open_purchases} compras a cuotas por pagar.`) +
            ' Solo cambia la fecha de vencimiento, no el saldo. Las pagadas y las que tienen su propia regla no cambian.',
          confirmText: 'También las abiertas',
          cancelText: 'Solo compras nuevas',
        });
        // Cerrar sin elegir no guarda nada.
        if (answer === 'dismiss') return false;
        apply_to_open = answer === 'confirm';
      }
      await firstValueFrom(
        this.api.saveStoreRule({ rule, ...(rule === 'days' ? { days } : {}), apply_to_open }),
      );
      this.show({ rule, days: rule === 'days' && days ? days : DEFAULT_DUE_DAYS, open_purchases });
      this.toast.success(
        apply_to_open ? 'Guardado para compras nuevas y abiertas' : 'Guardado para compras nuevas',
      );
      return true;
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
      return false;
    } finally {
      this.saving.set(false);
    }
  }

  private show(view: StorePurchaseDueRule): void {
    this.saved.set(view);
    this.reset();
  }

  private reset(): void {
    const saved = this.saved();
    if (!saved) return;
    this.rule.set(saved.rule);
    this.daysText.set(String(saved.days));
  }
}
