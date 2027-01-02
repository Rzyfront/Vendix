import { Component, DestroyRef, OnInit, computed, inject, input, output, signal } from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { FormControl, ReactiveFormsModule } from '@angular/forms';
import { Subject, catchError, debounceTime, of, switchMap } from 'rxjs';

import {
  AlertBannerComponent,
  ButtonComponent,
  ModalComponent,
  SelectorComponent,
  SelectorOption,
  TextareaComponent,
  ToastService,
} from '../../../../../../shared/components';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { randomUuid } from '../../../../../../shared/utils/random-uuid.util';
import {
  GrantReward,
  Reward,
  RewardKind,
  RewardOptions,
  RewardsAdminService,
} from '../../services/rewards-admin.service';

const REASON_MAX = 300;

/**
 * QUI-1531 — gives a reward to a store with an active subscription. Render it
 * only while open: each opening is one reward, however many clicks it gets.
 */
@Component({
  selector: 'app-give-reward-modal',
  standalone: true,
  imports: [
    AlertBannerComponent,
    ButtonComponent,
    ModalComponent,
    ReactiveFormsModule,
    SelectorComponent,
    TextareaComponent,
  ],
  template: `
    <app-modal
      [isOpen]="true"
      title="Dar recompensa"
      [subtitle]="store()?.name ?? 'Sin cobro ni factura para la tienda'"
      [canClose]="canClose"
      (cancel)="closed.emit()"
    >
      <div class="space-y-4">
        @if (!store()) {
          <app-selector
            label="Tienda"
            placeholder="Elige una tienda"
            searchPlaceholder="Buscar por tienda u organización"
            helpText="Solo aparecen tiendas con suscripción activa."
            [required]="true"
            [searchable]="true"
            [remoteSearch]="true"
            [options]="storeOptions()"
            [value]="storeId()"
            (searchChange)="search$.next($event)"
            (valueChange)="chooseStore($event)"
          />
        }

        @if (loading()) {
          <p class="text-sm text-text-secondary" role="status">Cargando opciones…</p>
        }
        @if (loadError(); as message) {
          <app-alert-banner variant="danger" icon="alert-triangle">{{ message }}</app-alert-banner>
        }

        @if (options(); as opts) {
          <app-selector
            label="Recompensa"
            placeholder="Elige qué le vas a dar"
            [required]="true"
            [options]="kindOptions()"
            [value]="kind()"
            [helpText]="planText()"
            (valueChange)="chooseKind($event)"
          />

          @if (kind() === 'ai_topup') {
            <app-selector
              label="Paquete de IA"
              placeholder="Elige el paquete"
              [required]="true"
              [options]="topupOptions()"
              [value]="offerCode()"
              (valueChange)="offerCode.set($event === null ? null : '' + $event)"
            />
          }
          @if (kind() === 'plan_upgrade') {
            <app-selector
              label="Plan superior"
              placeholder="Elige el plan"
              helpText="La tienda lo usa desde hoy. Sus propios días esperan y siguen después: su próximo cobro se corre esos mismos días y el valor no cambia."
              [required]="true"
              [options]="planOptions()"
              [value]="planId()"
              (valueChange)="planId.set($event === null ? null : +$event)"
            />
            @if (replacedPlan(); as message) {
              <app-alert-banner variant="warning" icon="alert-triangle">{{ message }}</app-alert-banner>
            }
          }
          @if (kind() === 'plan_days' || kind() === 'plan_upgrade') {
            <app-selector
              label="Duración"
              placeholder="Elige los días"
              [required]="true"
              [options]="dayOptions()"
              [value]="days()"
              (valueChange)="days.set($event === null ? null : +$event)"
            />
          }
          @if (opts.days_blocked_reason; as why) {
            <p class="text-xs text-text-secondary">
              {{ opts.plans_blocked_reason ? 'Días de plan' : 'Días de su mismo plan' }}: {{ why }}
            </p>
          }
          @if (!opts.plans.length) {
            <p class="text-xs text-text-secondary">No hay un plan superior al que ya tiene.</p>
          }

          <app-textarea
            label="Motivo"
            placeholder="Ej.: recomendó Vendix a otro comercio"
            helperText="La tienda lo verá al entrar a su panel, en el correo y en el WhatsApp."
            [required]="true"
            [rows]="3"
            [formControl]="reason"
          />
          @if (reasonTooLong()) {
            <p class="text-xs text-[var(--color-error)]">Máximo ${REASON_MAX} caracteres.</p>
          }
        }

        @if (submitError(); as message) {
          <app-alert-banner variant="danger" icon="alert-triangle">{{ message }}</app-alert-banner>
        }
      </div>
      <div slot="footer" class="flex w-full justify-end gap-3">
        <app-button variant="outline" [disabled]="submitting()" (clicked)="closed.emit()">
          Cancelar
        </app-button>
        <app-button
          variant="primary"
          [disabled]="!reward()"
          [loading]="submitting()"
          (clicked)="submit()"
        >
          Dar recompensa
        </app-button>
      </div>
    </app-modal>
  `,
})
export class GiveRewardModalComponent implements OnInit {
  private readonly api = inject(RewardsAdminService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly idempotencyKey = randomUuid();

  /** Store already chosen (its file); without it, it is searched here. */
  readonly store = input<{ id: number; name: string } | null>(null);
  readonly closed = output<void>();
  readonly granted = output<Reward>();

  protected readonly search$ = new Subject<string>();
  protected readonly storeOptions = signal<SelectorOption[]>([]);
  protected readonly storeId = signal<number | null>(null);
  protected readonly options = signal<RewardOptions | null>(null);
  protected readonly loading = signal(false);
  protected readonly loadError = signal<string | null>(null);

  protected readonly kind = signal<RewardKind | null>(null);
  protected readonly offerCode = signal<string | null>(null);
  protected readonly planId = signal<number | null>(null);
  protected readonly days = signal<number | null>(null);
  protected readonly reason = new FormControl('', { nonNullable: true });
  private readonly reasonText = toSignal(this.reason.valueChanges, { initialValue: '' });

  protected readonly submitting = signal(false);
  protected readonly submitError = signal<string | null>(null);
  protected readonly canClose = () => !this.submitting();

  protected readonly kindOptions = computed<SelectorOption[]>(() => {
    const opts = this.options();
    if (!opts) return [];
    return [
      { value: 'ai_topup', label: 'Paquete de IA', disabled: !opts.ai_topups.length },
      {
        value: 'plan_days',
        label: `Más días de su plan (${opts.plan_name})`,
        disabled: opts.days_blocked_reason !== null,
      },
      {
        value: 'plan_upgrade',
        label: 'Días de un plan superior',
        disabled: !opts.plans.length || opts.plans_blocked_reason !== null,
      },
    ];
  });
  protected readonly topupOptions = computed<SelectorOption[]>(() =>
    (this.options()?.ai_topups ?? []).map((topup) => ({
      value: topup.code,
      label: `${topup.name} · ${topup.validity_days} días`,
    })),
  );
  protected readonly planOptions = computed<SelectorOption[]>(() =>
    (this.options()?.plans ?? []).map(({ id, name }) => ({ value: id, label: name })),
  );
  protected readonly dayOptions = computed<SelectorOption[]>(() =>
    (this.options()?.days ?? []).map((days) => ({ value: days, label: `${days} días` })),
  );
  protected readonly planText = computed(() => {
    const opts = this.options();
    if (!opts) return '';
    return opts.reward_plan
      ? `Hoy paga el plan ${opts.plan_name} y usa ${opts.reward_plan.name} como recompensa.`
      : `Hoy tiene el plan ${opts.plan_name}.`;
  });
  /** The better plan it uses today ends at once if another one is given. */
  protected readonly replacedPlan = computed(() => {
    const current = this.options()?.reward_plan;
    const planId = this.planId();
    if (!current || !planId || planId === current.id) return null;
    const until = new Date(current.until).toLocaleDateString('es-CO', {
      dateStyle: 'long',
      timeZone: 'America/Bogota',
    });
    return `Reemplaza hoy mismo al plan de regalo ${current.name}, que iba hasta el ${until}. Los días que le quedaban se pierden.`;
  });
  protected readonly reasonTooLong = computed(
    () => this.reasonText().trim().length > REASON_MAX,
  );

  /** What will be given; `null` while something is missing. */
  protected readonly reward = computed<GrantReward | null>(() => {
    const store_id = this.storeId();
    const kind = this.kind();
    const reason = this.reasonText().trim();
    if (!store_id || !this.options() || !kind || !reason || this.reasonTooLong()) return null;
    const base = { store_id, kind, reason, idempotency_key: this.idempotencyKey };
    if (kind === 'ai_topup') {
      const offer_code = this.offerCode();
      return offer_code ? { ...base, offer_code } : null;
    }
    const days = this.days();
    if (!days) return null;
    if (kind === 'plan_days') return { ...base, days };
    const plan_id = this.planId();
    return plan_id ? { ...base, days, plan_id } : null;
  });

  constructor() {
    this.search$
      .pipe(
        debounceTime(300),
        switchMap((text) =>
          this.api.stores(text.trim()).pipe(
            catchError((error) => {
              this.toast.error(extractApiErrorMessage(error));
              return of([]);
            }),
          ),
        ),
        takeUntilDestroyed(),
      )
      .subscribe((stores) =>
        this.storeOptions.set(
          stores.map((store) => ({
            value: store.id,
            label: store.name,
            detail: [store.organization_name, store.plan_name].filter(Boolean).join(' · '),
          })),
        ),
      );
  }

  ngOnInit(): void {
    const store = this.store();
    if (store) this.chooseStore(store.id);
  }

  protected chooseStore(value: string | number | null): void {
    const id = value === null ? null : Number(value);
    this.storeId.set(id);
    this.options.set(null);
    this.loadError.set(null);
    this.chooseKind(null);
    if (!id) return;
    this.loading.set(true);
    this.api
      .options(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (options) => {
          // Another store was chosen meanwhile.
          if (this.storeId() !== id) return;
          this.loading.set(false);
          this.options.set(options);
        },
        error: (error) => {
          if (this.storeId() !== id) return;
          this.loading.set(false);
          this.loadError.set(extractApiErrorMessage(error));
        },
      });
  }

  protected chooseKind(value: string | number | null): void {
    this.kind.set(value as RewardKind | null);
    this.offerCode.set(null);
    this.planId.set(null);
    this.days.set(null);
    this.submitError.set(null);
  }

  protected submit(): void {
    const reward = this.reward();
    if (!reward || this.submitting()) return;
    this.submitting.set(true);
    this.submitError.set(null);
    this.api
      .grant(reward)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (granted) => {
          this.submitting.set(false);
          this.toast.success(`${granted.store.name}: ${granted.summary}`, 'Recompensa entregada');
          this.granted.emit(granted);
        },
        error: (error) => {
          this.submitting.set(false);
          this.submitError.set(extractApiErrorMessage(error));
        },
      });
  }
}
