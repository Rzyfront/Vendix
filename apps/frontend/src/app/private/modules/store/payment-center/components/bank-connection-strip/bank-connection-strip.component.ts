import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { BadgeComponent, IconComponent } from '../../../../../../shared/components';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import {
  BANK_GUIDE_ROUTE,
  BANK_GUIDE_STEP_PARAM,
  BankGuideProgress,
  connectionOverview,
  currentProblem,
  readyRequestedBanks,
} from '../../interfaces/bank-guide.interface';
import { AssistantSettings, AssistantTestResult } from '../../interfaces/payment-assistant.interface';
import { PAYMENTS_VALIDATE_PERMISSION } from '../../interfaces/payment-center.interface';
import { PaymentAssistantService } from '../../services/payment-assistant.service';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * QUI-1447 · Una línea con el estado de la conexión con el banco y el botón
 * que lleva al paso que falta. Si no se puede consultar, no muestra nada: la
 * pantalla de Pagos sigue igual.
 */
@Component({
  selector: 'app-bank-connection-strip',
  standalone: true,
  imports: [BadgeComponent, IconComponent, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (overview(); as o) {
      <div class="flex min-h-[44px] items-center gap-2 rounded-xl border border-border bg-surface px-3 py-1 text-sm">
        <app-icon name="landmark" [size]="16" class="hidden shrink-0 text-text-secondary sm:block" />
        <span class="hidden shrink-0 font-medium text-text-primary sm:inline">Avisos del banco</span>
        <app-badge [variant]="several()?.variant ?? o.variant" size="sm">{{ several()?.label ?? o.label }}</app-badge>
        <span class="min-w-0 flex-1 truncate text-xs text-text-secondary">{{ detail() }}</span>
        @if (canEdit()) {
          <a
            [routerLink]="several() ? assistantRoute : route"
            [queryParams]="several() ? null : params()"
            data-testid="bank-connect-link"
            class="inline-flex min-h-[44px] shrink-0 items-center gap-1 font-semibold text-primary hover:underline"
          >
            {{ several() ? 'Ver correos' : problem() ? 'Ver cómo arreglarlo' : o.action }}
            <app-icon name="chevron-right" [size]="14" />
          </a>
        }
      </div>
    }
  `,
})
export class BankConnectionStripComponent {
  private readonly api = inject(PaymentAssistantService);
  private readonly auth = inject(AuthFacade);

  /** A new value reads the state again (the assistant page passes its settings). */
  readonly reloadKey = input<unknown>(null);

  readonly route = BANK_GUIDE_ROUTE;
  readonly assistantRoute = '/admin/payments/assistant';
  private readonly settings = signal<AssistantSettings | null>(null);
  private readonly guide = signal<BankGuideProgress | null>(null);
  private readonly latest = signal<AssistantTestResult | null>(null);
  private loads = 0;

  readonly canEdit = computed(() => this.auth.hasPermission(PAYMENTS_VALIDATE_PERMISSION));
  readonly overview = computed(() => {
    const s = this.settings();
    return s ? connectionOverview(s, this.guide(), this.latest()) : null;
  });
  /** With several mails, how many work: each one is explained in its own list (QUI-1467). */
  readonly several = computed(() => {
    const mails = this.settings()?.sources;
    const state = this.overview()?.state;
    if (!mails || mails.total < 2 || state === 'not_started' || state === 'unavailable') return null;
    return {
      label: `${mails.connected} de ${mails.total} correos conectados`,
      variant: mails.connected === mails.total ? ('success' as const) : ('warning' as const),
    };
  });
  /** Stray mails do not worry a store that is already receiving its notices, nor old ones a store that turned them off. */
  readonly problem = computed(() => {
    const latest = this.latest();
    const state = this.overview()?.state;
    if (state === 'not_started' || state === 'unavailable' || this.several()) return null;
    if (state === 'connected' && latest?.state === 'discarded') return null;
    return currentProblem(this.guide(), latest);
  });
  readonly params = computed(() => ({
    [BANK_GUIDE_STEP_PARAM]: this.problem()?.step ?? this.overview()?.step ?? 1,
  }));
  readonly detail = computed(() => {
    const s = this.settings();
    const problem = this.problem();
    if (problem) return problem.title;
    const ready = s ? readyRequestedBanks(s, this.guide()) : [];
    if (ready.length) return `Ya puedes conectar ${ready.join(' y ')}.`;
    return this.overview()?.state === 'not_started' ? 'Compara cada transferencia con el aviso de tu banco.' : '';
  });

  constructor() {
    effect(() => {
      this.reloadKey();
      untracked(() => void this.load());
    });
  }

  private async load(): Promise<void> {
    const load = ++this.loads;
    try {
      const [settings, guide] = await Promise.all([
        firstValueFrom(this.api.settings()),
        firstValueFrom(this.api.bankGuide()).catch(() => null),
      ]);
      const listening = settings.enabled && settings.notices_email_enabled && this.canEdit();
      const latest = listening
        ? await firstValueFrom(this.api.testResult(new Date(Date.now() - DAY_MS).toISOString())).catch(() => null)
        : null;
      if (load !== this.loads) return;
      this.settings.set(settings);
      this.guide.set(guide);
      this.latest.set(latest);
    } catch {
      if (load === this.loads) this.settings.set(null);
    }
  }
}
