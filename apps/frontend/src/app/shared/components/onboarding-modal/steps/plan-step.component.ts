import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  output,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { CurrencyPipe } from '@angular/common';
import { ButtonComponent } from '../../button/button.component';
import { IconComponent } from '../../icon/icon.component';
import { PublicPlansService, PublicPlan } from '../../../../public/pricing/services/public-plans.service';
import { PlanIntentService } from '../../../../core/services/plan-intent.service';
import { PlanIntentRedirectService } from '../../../../core/services/plan-intent-redirect.service';
import {
  PlanIntentCycle,
  isApiPlan,
  isSellablePlan,
  normalizeIntentCycle,
  resolveIntendedPlan,
} from '../../../../core/services/plan-intent.util';

const CYCLE_ORDER: PlanIntentCycle[] = ['annual', 'semiannual', 'quarterly', 'monthly', 'lifetime'];

const CYCLE_LABEL: Record<PlanIntentCycle, string> = {
  monthly: 'Mensual',
  quarterly: 'Trimestral',
  semiannual: 'Semestral',
  annual: 'Anual',
  lifetime: 'Pago único',
};

const TRIAL_FEATURE_LIMIT = 6;

/**
 * Onboarding step «Elige tu plan» (S2/S3/S4/S9/S10). Frontend only: it never
 * creates a subscription. The 14-day trial is the default plan already created
 * at setup-store; paying only records the intent and the purchase opens after
 * the wizard completes (PlanIntentRedirectService).
 */
@Component({
  selector: 'app-plan-step',
  standalone: true,
  imports: [ButtonComponent, IconComponent, CurrencyPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex flex-col gap-4 pb-2" data-testid="plan-step">
      <header class="text-center space-y-1">
        @if (mode() === 'api') {
          <h3 class="text-lg font-bold text-text-primary">Tu plan</h3>
        } @else {
          <h3 class="text-lg font-bold text-text-primary">Elige tu plan</h3>
          <p class="text-xs text-text-secondary">
            Puedes empezar con la prueba gratuita o activar un plan ahora.
          </p>
        }
      </header>

      @if (loading()) {
        <div class="flex justify-center py-8">
          <app-icon name="loader-2" [size]="24" [spin]="true" class="text-primary" />
        </div>
      } @else {
        @if (mode() === 'trial-first') {
          <app-button
            variant="primary"
            size="lg"
            [fullWidth]="true"
            (clicked)="chooseTrial()"
          >
            Continuar con la prueba gratuita
            <app-icon name="arrow-right" [size]="16" slot="icon" />
          </app-button>
        }

        @if (mode() === 'api') {
          @if (apiPlan(); as plan) {
            <div
              class="rounded-2xl border border-primary/25 bg-primary/5 p-3"
              data-testid="api-plan-card"
              [attr.data-plan-id]="plan.id"
            >
              <span class="text-sm font-bold text-text-primary">{{ plan.name }}</span>
              <span class="mt-1 block text-sm text-text-primary">
                {{ asNumber(plan.base_price) | currency: plan.currency : 'symbol-narrow' : '1.0-0' : 'es-CO' }}
                <span class="text-xs text-text-secondary">/ {{ periodLabel(plan.billing_cycle) }}</span>
              </span>
              @if (plan.description) {
                <span class="mt-1 block text-xs text-text-secondary line-clamp-2">{{ plan.description }}</span>
              }
            </div>
          }
        } @else {
        @if (cycles().length > 1) {
          <div
            class="flex flex-wrap justify-center gap-1 rounded-full border border-border bg-surface p-1 self-center"
            role="group"
            aria-label="Ciclo de pago"
          >
            @for (c of cycles(); track c) {
              <button
                type="button"
                class="h-8 rounded-full px-3 text-xs font-semibold transition-colors"
                [class]="c === cycle() ? 'bg-primary text-white' : 'text-text-secondary'"
                [attr.aria-pressed]="c === cycle()"
                (click)="selectCycle(c)"
              >
                {{ cycleLabel(c) }}
              </button>
            }
          </div>
        }

        <ul class="grid grid-cols-1 sm:grid-cols-2 gap-2" data-testid="plan-list">
          @for (plan of visiblePlans(); track plan.id) {
            <li>
              <button
                type="button"
                class="w-full text-left rounded-2xl border p-3 transition-colors min-h-11 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
                [class]="isSelected(plan) ? 'border-primary/25 bg-primary/5' : 'border-border bg-surface'"
                [attr.data-plan-id]="plan.id"
                [attr.aria-pressed]="isSelected(plan)"
                (click)="select(plan)"
              >
                <span class="flex items-start justify-between gap-2">
                  <span class="text-sm font-bold text-text-primary">{{ plan.name }}</span>
                  @if (isSelected(plan)) {
                    <app-icon name="check-circle" [size]="16" class="text-primary" />
                  }
                </span>
                <span class="mt-1 block text-sm text-text-primary">
                  {{ asNumber(plan.base_price) | currency: plan.currency : 'symbol-narrow' : '1.0-0' : 'es-CO' }}
                  <span class="text-xs text-text-secondary">/ {{ periodLabel(plan.billing_cycle) }}</span>
                </span>
                @if (plan.description) {
                  <span class="mt-1 block text-xs text-text-secondary line-clamp-2">{{ plan.description }}</span>
                }
              </button>
            </li>
          }
        </ul>
        }

        @if (mode() === 'api') {
          <div
            class="rounded-2xl border border-primary/25 bg-primary/5 p-3 space-y-3"
            data-testid="api-plan-notice"
          >
            <p class="text-sm text-text-primary">
              Pagas cada comercio al agregarlo para empezar a emitir. No hay prueba gratis.
            </p>
            <app-button variant="primary" size="md" [fullWidth]="true" (clicked)="goToPartnerPanel()">
              Entrar al panel de aliado
              <app-icon name="arrow-right" [size]="16" slot="icon" />
            </app-button>
          </div>
        } @else {
          @if (selected(); as plan) {
            <app-button
              [variant]="mode() === 'trial-first' ? 'outline' : 'primary'"
              [size]="mode() === 'trial-first' ? 'md' : 'lg'"
              [fullWidth]="true"
              (clicked)="pay()"
            >
              Pagar {{ plan.name }}
              <app-icon name="credit-card" [size]="16" slot="icon" />
            </app-button>
          }

          @if (mode() === 'pay-first' || mode() === 'direct') {
            <div class="text-center">
              <button
                type="button"
                class="text-xs text-text-secondary underline underline-offset-2 hover:text-primary min-h-11 px-2"
                (click)="chooseTrial()"
              >
                Quiero la prueba gratis
              </button>
            </div>
          }
        }

        @if (trialFeatures().length) {
          <section
            class="rounded-2xl border border-border bg-surface p-3"
            data-testid="trial-includes"
          >
            <p class="text-xs font-semibold text-text-primary">
              La prueba gratuita incluye lo mismo que {{ trialPlanName() }}
            </p>
            <ul class="mt-2 space-y-1">
              @for (f of trialFeatures(); track f.key) {
                <li class="flex items-center gap-2 text-xs text-text-secondary">
                  <app-icon name="check" [size]="12" class="text-primary" />
                  {{ f.label }}
                </li>
              }
            </ul>
          </section>
        }
      }
    </div>
  `,
})
export class PlanStepComponent {
  private readonly destroyRef = inject(DestroyRef);
  private readonly plansService = inject(PublicPlansService);
  private readonly planIntent = inject(PlanIntentService);
  private readonly planIntentRedirect = inject(PlanIntentRedirectService);

  /** Emitted after the choice is recorded: the wizard moves to the next step. */
  readonly continued = output<void>();

  readonly loading = signal(true);
  private readonly allPlans = signal<PublicPlan[]>([]);
  readonly cycle = signal<PlanIntentCycle | null>(null);
  private readonly selectedId = signal<string | null>(null);
  private readonly source = signal<'pricing' | 'trial' | 'direct'>('direct');

  /**
   * Sellable plans only (same filter as the landing). The API plan is left out
   * (P15 = A): it is only taken from its own link and has its own onboarding.
   */
  private readonly sellable = computed(() =>
    this.allPlans().filter((p) => isSellablePlan(p) && !isApiPlan(p)),
  );

  readonly cycles = computed<PlanIntentCycle[]>(() => {
    const present = new Set(
      this.sellable().map((p) => normalizeIntentCycle(p.billing_cycle)),
    );
    return CYCLE_ORDER.filter((c) => present.has(c));
  });

  readonly visiblePlans = computed(() =>
    this.sellable().filter(
      (p) => normalizeIntentCycle(p.billing_cycle) === this.cycle(),
    ),
  );

  readonly selected = computed<PublicPlan | null>(
    () => this.visiblePlans().find((p) => String(p.id) === this.selectedId()) ?? null,
  );

  /** Plan recordado, cuando resuelve al plan de API (modo aliado, S3/K9). */
  private readonly intentRef = signal<ReturnType<PlanIntentService['read']>>(null);
  readonly apiPlan = computed<PublicPlan | null>(() => {
    const intent = this.intentRef();
    if (!intent?.plan) return null;
    const row = resolveIntendedPlan(this.allPlans(), intent);
    return row && isApiPlan(row) ? row : null;
  });

  /**
   * api: plan de API (aliado). pay-first (a): llegó con un plan. trial-first
   * (c): llegó de un botón de prueba. direct (b): registro directo, sin plan ni
   * `intent`: planes sin marcar y «Quiero la prueba gratis» en texto pequeño.
   */
  readonly mode = computed<'api' | 'pay-first' | 'trial-first' | 'direct'>(() => {
    if (this.apiPlan()) return 'api';
    const source = this.source();
    if (source === 'pricing') return 'pay-first';
    return source === 'trial' ? 'trial-first' : 'direct';
  });

  /** S10 — the trial has the same capabilities as «Vendix Impulsa». */
  private readonly trialPlan = computed<PublicPlan | null>(() => {
    const matches = this.allPlans().filter((p) => /impulsa/i.test(p.name ?? ''));
    return (
      matches.find((p) => normalizeIntentCycle(p.billing_cycle) === 'monthly') ??
      matches[0] ??
      null
    );
  });
  readonly trialPlanName = computed(() => this.trialPlan()?.name ?? 'Vendix Impulsa');
  readonly trialFeatures = computed(() =>
    (this.trialPlan()?.features ?? [])
      .filter((f) => f.enabled)
      .slice(0, TRIAL_FEATURE_LIMIT),
  );

  constructor() {
    let intent = this.planIntent.read();
    this.intentRef.set(intent);
    this.source.set(this.sourceOf(intent));

    // The plan may have been chosen on another device (registered there,
    // verified the e-mail here): read the server copy before preselecting.
    const hydrated = this.planIntent.hydrateFromServer().then((fresh) => {
      intent = fresh;
      this.intentRef.set(fresh);
      this.source.set(this.sourceOf(fresh));
    });

    this.plansService.list$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (res) => {
        this.allPlans.set(res?.success && Array.isArray(res.data) ? res.data : []);
        void hydrated.then(() => {
          this.preselect(intent);
          this.loading.set(false);
        });
      },
      error: () => this.loading.set(false),
    });
  }

  /** Variante del paso (S2): con plan → (a); `intent=trial` → (c); sin ninguno → (b). */
  private sourceOf(
    intent: ReturnType<PlanIntentService['read']>,
  ): 'pricing' | 'trial' | 'direct' {
    if (intent?.plan) return 'pricing';
    return intent?.source === 'trial' ? 'trial' : 'direct';
  }

  private preselect(intent: ReturnType<PlanIntentService['read']>): void {
    const sellable = this.sellable();
    const cycles = this.cycles();
    const row = intent?.plan ? resolveIntendedPlan(sellable, intent) : null;
    const rowCycle = row ? normalizeIntentCycle(row.billing_cycle) : null;
    const fallback = cycles.includes('annual') ? 'annual' : (cycles[0] ?? null);
    this.cycle.set(rowCycle ?? normalizeIntentCycle(intent?.cycle) ?? fallback);
    if (!cycles.includes(this.cycle() as PlanIntentCycle)) this.cycle.set(fallback);
    if (row) {
      this.selectedId.set(String(row.id));
    } else if (this.source() !== 'pricing') {
      // Trial-first and direct visitors see the plans but nothing is preselected.
      this.selectedId.set(null);
    } else {
      this.selectedId.set(this.visiblePlans()[0] ? String(this.visiblePlans()[0].id) : null);
    }
  }

  isSelected(plan: PublicPlan): boolean {
    return String(plan.id) === this.selectedId();
  }

  select(plan: PublicPlan): void {
    this.selectedId.set(String(plan.id));
  }

  selectCycle(next: PlanIntentCycle): void {
    const current = this.selected();
    this.cycle.set(next);
    if (!current) return;
    const sibling = this.sellable().find(
      (p) =>
        normalizeIntentCycle(p.billing_cycle) === next &&
        !!p.plan_group_code &&
        p.plan_group_code === current.plan_group_code,
    );
    this.selectedId.set(sibling ? String(sibling.id) : null);
  }

  /** Records the chosen plan; checkout opens after the wizard completes. */
  pay(): void {
    const plan = this.selected();
    if (!plan) return;
    this.planIntent.capture({
      plan: plan.code,
      cycle: normalizeIntentCycle(plan.billing_cycle),
      source: 'pricing',
      checkoutOnEnter: true,
    });
    this.planIntent.syncToServer().subscribe();
    this.continued.emit();
  }

  /**
   * S3 — skips payment; the default-plan trial already exists. A remembered plan
   * is kept (S1): the reminder e-mail invites to finish that purchase. Without a
   * plan there is nothing to remember, so the visit is forgotten.
   */
  chooseTrial(): void {
    if (!this.planIntent.read()?.plan) this.planIntent.clearEverywhere();
    this.continued.emit();
  }

  /**
   * P2.3 — never leaves the wizard half done: the step moves on, the wizard
   * completes (onboarding marked done) and only then the partner panel opens,
   * or the «disponible pronto» notice shows when there is no panel yet.
   */
  goToPartnerPanel(): void {
    this.planIntentRedirect.requestPartnerPanelAfterOnboarding();
    this.continued.emit();
  }

  cycleLabel(c: PlanIntentCycle): string {
    return CYCLE_LABEL[c];
  }

  periodLabel(cycle: string): string {
    switch (normalizeIntentCycle(cycle)) {
      case 'monthly': return 'mes';
      case 'quarterly': return 'trimestre';
      case 'semiannual': return 'semestre';
      case 'annual': return 'año';
      case 'lifetime': return 'pago único';
      default: return cycle;
    }
  }

  asNumber(value: number | string | null | undefined): number {
    const n = typeof value === 'string' ? parseFloat(value) : (value ?? 0);
    return Number.isNaN(n) ? 0 : n;
  }
}
