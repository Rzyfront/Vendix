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
import { CommonModule } from '@angular/common';
import { IconComponent } from '../icon/icon.component';
import { IconName } from '../icon/icons.registry';
import {
  OrderProgress,
  OrderProgressStage,
  orderProgressFromState,
  orderStageRank,
} from '../../utils/order-progress.util';

type TrackingStepStatus = 'done' | 'current' | 'todo';

interface TrackingStep {
  label: string;
  icon: IconName;
  status: TrackingStepStatus;
}

/**
 * Barra de seguimiento del pedido, estilo Rappi.
 *
 * QUI-1486: el paso actual sale del avance que calcula el servidor
 * (`progress`), y los pasos dependen de lo que se vendió: la cocina solo se
 * nombra en un restaurante con algo que cocinar. Sin `progress` (respuesta
 * antigua) se usa el estado de la orden.
 *
 * Entre un paso real y el siguiente hay un micro-avance simulado que jamás
 * cruza al siguiente y se reabsorbe cuando llega una señal real.
 * `baseMinutes` fija su ritmo; con `null` (tienda sin fuente de ETA) la barra
 * NO simula avance.
 *
 * - `cancelled`/`refunded` congelan la barra en gris, sin deriva ni sheen.
 * - `animateFromZero` (`?success=true`) crece 0→% en ~1s vía transición CSS.
 * - `reducedMotion` salta al % real: sin entrada, sin sheen, sin intervalo.
 * - Todo el estado es signals; el intervalo se limpia en `DestroyRef`.
 */
const FROZEN_STATES: ReadonlySet<string> = new Set(['cancelled', 'refunded']);

/** % del primer paso; el último es 100 y los demás se reparten en medio. */
const FIRST_PERCENT = 15;
/** Parte del tramo hasta el siguiente paso que puede recorrer la simulación. */
const DRIFT_RATIO = 0.6;

interface StepDef {
  stage: OrderProgressStage;
  label: string;
  icon: IconName;
}

function stepsFor({ kitchen, fulfillment }: OrderProgress): StepDef[] {
  const delivery = fulfillment === 'delivery';
  const steps: StepDef[] = [
    { stage: 'confirmed', label: 'Confirmado', icon: 'shopping-bag' },
    kitchen
      ? { stage: 'preparing', label: 'En preparación', icon: 'flame' }
      : { stage: 'preparing', label: 'Preparando tu pedido', icon: 'package' },
  ];
  if (!delivery) {
    steps.push({ stage: 'ready', label: 'Listo para recoger', icon: 'store' });
  } else {
    if (kitchen) {
      steps.push({ stage: 'ready', label: 'Listo', icon: 'concierge-bell' });
    }
    steps.push({ stage: 'on_the_way', label: 'En camino', icon: 'truck' });
  }
  steps.push({
    stage: 'completed',
    label: delivery ? 'Entregado' : 'Recogido',
    icon: 'package-check',
  });
  return steps;
}

const TICK_MS = 10_000;
const ENTER_DELAY_MS = 60;

@Component({
  selector: 'app-order-tracking-progress',
  standalone: true,
  imports: [CommonModule, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section
      class="tracking"
      [class.has-five-steps]="steps().length > 4"
      [class.is-frozen]="isFrozen()"
      [class.is-reduced]="reducedMotion()"
      [class.is-complete]="isComplete()"
      aria-label="Seguimiento del pedido"
    >
      <p class="tracking-status">{{ statusText() }}</p>
      <div
        class="tracking-track"
        role="progressbar"
        aria-label="Progreso del pedido"
        aria-valuemin="0"
        aria-valuemax="100"
        [attr.aria-valuenow]="displayed()"
        [attr.aria-valuetext]="statusText() + ', ' + displayed() + '%'"
      >
        <div class="tracking-fill" [style.width.%]="displayed()">
          @if (showSheen()) {
            <span class="tracking-sheen" aria-hidden="true"></span>
          }
        </div>
      </div>
      <ol class="tracking-steps">
        @for (step of steps(); track step.label) {
          <li
            class="tracking-step"
            [class.is-done]="step.status === 'done'"
            [class.is-current]="step.status === 'current'"
          >
            <span class="tracking-dot" aria-hidden="true">
              <app-icon [name]="step.icon" [size]="12" />
            </span>
            <span class="tracking-label">{{ step.label }}</span>
          </li>
        }
      </ol>
    </section>
  `,
  styles: [
    `
      .tracking {
        display: flex;
        flex-direction: column;
        gap: 0.65rem;
        padding: 1rem 1.1rem;
        border-radius: var(--radius-md);
        background: var(--color-background);
      }

      .tracking-status {
        margin: 0;
        font-size: var(--fs-sm);
        font-weight: var(--fw-semibold);
        color: var(--color-text-primary);
      }

      .tracking-track {
        height: 10px;
        border-radius: 999px;
        background: var(--color-border);
        overflow: hidden;
      }

      .tracking-fill {
        position: relative;
        height: 100%;
        border-radius: 999px;
        background: var(--color-primary);
        transition: width 1s ease;
        overflow: hidden;
      }

      .is-complete .tracking-fill {
        background: var(--color-success);
      }

      .is-frozen .tracking-fill {
        background: var(--color-text-muted);
      }

      .is-frozen .tracking-status {
        color: var(--color-text-secondary);
      }

      .tracking-sheen {
        position: absolute;
        inset: 0;
        background: linear-gradient(
          90deg,
          transparent 0%,
          rgba(255, 255, 255, 0.45) 50%,
          transparent 100%
        );
        animation: tracking-sheen 2.2s ease-in-out infinite;
      }

      @keyframes tracking-sheen {
        0% {
          transform: translateX(-100%);
        }
        100% {
          transform: translateX(100%);
        }
      }

      .tracking-steps {
        list-style: none;
        margin: 0.15rem 0 0;
        padding: 0;
        display: flex;
        gap: 0.25rem;
      }

      .tracking-step {
        position: relative;
        flex: 1;
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 0.3rem;
        min-width: 0;
      }

      .tracking-step:not(:last-child)::after {
        content: '';
        position: absolute;
        top: 11px;
        left: calc(50% + 14px);
        right: calc(-50% + 14px);
        height: 2px;
        border-radius: 2px;
        background: var(--color-border);
      }

      .tracking-step.is-done:not(:last-child)::after {
        background: var(--color-success);
      }

      .tracking-dot {
        position: relative;
        z-index: 1;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 22px;
        height: 22px;
        border-radius: 50%;
        background: var(--color-surface);
        border: 2px solid var(--color-border);
        color: var(--color-text-muted);
      }

      .tracking-step.is-done .tracking-dot {
        background: var(--color-success);
        border-color: var(--color-success);
        color: var(--dark-on-fill, #fff);
      }

      .tracking-step.is-current .tracking-dot {
        border-color: var(--color-primary);
        color: var(--vx-primary-text, var(--color-primary));
        background: var(--color-surface);
      }

      .tracking-step.is-current .tracking-dot::after {
        content: '';
        position: absolute;
        inset: -6px;
        border-radius: 50%;
        border: 2px solid var(--color-primary);
        opacity: 0.35;
        animation: tracking-ping 1.8s ease-out infinite;
      }

      @keyframes tracking-ping {
        0% {
          transform: scale(0.7);
          opacity: 0.5;
        }
        100% {
          transform: scale(1.15);
          opacity: 0;
        }
      }

      .tracking-label {
        font-size: var(--fs-xs);
        color: var(--color-text-secondary);
        text-align: center;
        line-height: 1.25;
      }

      .tracking-step.is-current .tracking-label {
        color: var(--color-text-primary);
        font-weight: var(--fw-semibold);
      }

      .is-frozen .tracking-step.is-current .tracking-dot {
        border-color: var(--color-text-muted);
        color: var(--color-text-muted);
      }

      .is-frozen .tracking-step.is-current .tracking-dot::after {
        display: none;
      }

      .is-frozen .tracking-step.is-done .tracking-dot {
        background: var(--color-text-muted);
        border-color: var(--color-text-muted);
      }

      .is-frozen .tracking-step.is-done:not(:last-child)::after {
        background: var(--color-border);
      }

      .is-reduced .tracking-fill {
        transition: none;
      }

      .is-reduced .tracking-step.is-current .tracking-dot::after {
        display: none;
      }

      @media (prefers-reduced-motion: reduce) {
        .tracking-fill {
          transition: none;
        }
        .tracking-sheen {
          display: none;
        }
        .tracking-step.is-current .tracking-dot::after {
          display: none;
        }
      }

      @media (max-width: 480px) {
        .tracking {
          padding: 0.85rem 0.9rem;
        }
        .has-five-steps {
          padding-inline: 0.4rem;
        }
        .has-five-steps .tracking-steps {
          gap: 0.15rem;
        }
        .has-five-steps .tracking-label {
          font-size: 0.65rem;
        }
      }
    `,
  ],
})
export class OrderTrackingProgressComponent {
  /** Estado de la orden: solo decide cancelado/reembolsado y el respaldo. */
  readonly orderState = input.required<string>();
  /** Avance calculado por el servidor (QUI-1486). */
  readonly progress = input<OrderProgress | null>(null);
  /** Domicilio vs recoger, solo cuando no llega `progress`. */
  readonly hasShippingAddress = input(false);
  /** `?success=true`: la barra crece 0→% en ~1s al montar. */
  readonly animateFromZero = input(false);
  /**
   * Ritmo base en minutos (el guest pasa `prep_minutes_max`, sin default).
   * `null` cuando la tienda no configuró ninguna fuente de ETA: la deriva
   * simulada se desactiva por completo (ver el `effect` del constructor) y
   * la barra queda en el % real del hito, sin cuenta regresiva inventada.
   */
  readonly baseMinutes = input<number | null>(null);
  /** `prefers-reduced-motion`: salta al % real, sin sheen ni deriva. */
  readonly reducedMotion = input(false);

  private readonly destroyRef = inject(DestroyRef);

  readonly isFrozen = computed(() => FROZEN_STATES.has(this.orderState()));

  private readonly current = computed(
    () =>
      this.progress() ??
      orderProgressFromState(this.orderState(), this.hasShippingAddress()),
  );
  private readonly stepDefs = computed(() => stepsFor(this.current()));

  /** Último paso de este tipo de pedido que el avance ya alcanzó. */
  readonly milestoneIndex = computed(() => {
    if (this.isFrozen()) return 0;
    const { stage } = this.current();
    if (stage === 'cancelled') return 0;
    const rank = orderStageRank(stage);
    const reached = this.stepDefs().filter(
      (step) => orderStageRank(step.stage) <= rank,
    );
    return Math.max(reached.length - 1, 0);
  });

  readonly isComplete = computed(
    () => !this.isFrozen() && this.milestoneIndex() === this.stepDefs().length - 1,
  );

  private percentAt(index: number): number {
    const last = this.stepDefs().length - 1;
    return FIRST_PERCENT + ((100 - FIRST_PERCENT) * Math.min(index, last)) / last;
  }

  readonly realPercent = computed(() => this.percentAt(this.milestoneIndex()));

  /** Tope de la simulación: siempre por debajo del paso siguiente. */
  private readonly driftCap = computed(() => {
    const real = this.realPercent();
    return real + (this.percentAt(this.milestoneIndex() + 1) - real) * DRIFT_RATIO;
  });

  /** Offset simulado sobre el % real; se resetea con cada señal real. */
  private readonly simOffset = signal(0);
  /** Puerta de entrada: arranca en 0 y se abre justo tras montar. */
  private readonly entered = signal(false);

  private readonly liveTarget = computed(() => {
    const real = this.realPercent();
    if (this.isFrozen() || this.reducedMotion()) return real;
    if (this.isComplete()) return real;
    return Math.min(real + this.simOffset(), this.driftCap());
  });

  readonly displayed = computed(() => {
    if (
      !this.entered() &&
      this.animateFromZero() &&
      !this.reducedMotion() &&
      !this.isFrozen()
    ) {
      return 0;
    }
    return Math.round(this.liveTarget());
  });

  readonly statusText = computed(() => {
    const state = this.orderState();
    if (state === 'cancelled') return 'Pedido cancelado';
    if (state === 'refunded') return 'Pedido reembolsado';
    const { fulfillment } = this.current();
    const delivery = fulfillment === 'delivery';
    switch (this.stepDefs()[this.milestoneIndex()].stage) {
      case 'preparing':
        return 'Tu pedido se está preparando';
      case 'ready':
        return delivery
          ? 'Tu pedido está listo'
          : 'Tu pedido está listo para recoger';
      case 'on_the_way':
        return 'Tu pedido va en camino';
      case 'completed':
        return delivery ? '¡Pedido entregado!' : '¡Pedido recogido!';
      default:
        return 'Estamos siguiendo tu pedido';
    }
  });

  readonly steps = computed<TrackingStep[]>(() => {
    const current = this.milestoneIndex();
    return this.stepDefs().map((d, i) => ({
      label: d.label,
      icon: i < current ? 'check' : d.icon,
      status: i < current ? 'done' : i === current ? 'current' : 'todo',
    }));
  });

  readonly showSheen = computed(
    () =>
      !this.reducedMotion() &&
      !this.isFrozen() &&
      !this.isComplete(),
  );

  private activeIntervalId: ReturnType<typeof setInterval> | null = null;

  constructor() {
    const enterTimer = setTimeout(() => this.entered.set(true), ENTER_DELAY_MS);
    this.destroyRef.onDestroy(() => clearTimeout(enterTimer));

    // Deriva simulada: avanza del % real al tope del hito en `baseMinutes`.
    // El offset se resetea (untracked) ante cualquier señal real, y el tick
    // se clampéa al tope y se detiene ahí: jamás cruza hitos. Sin
    // `baseMinutes` (tienda sin fuente de ETA) NO se inventa un ritmo: el
    // intervalo ni se arranca y la barra queda fija en el % real del hito.
    effect((onCleanup) => {
      const frozen = this.isFrozen();
      const reduced = this.reducedMotion();
      const complete = this.isComplete();
      const real = this.realPercent();
      const cap = this.driftCap();
      const base = this.baseMinutes();
      untracked(() => this.simOffset.set(0));
      if (frozen || reduced || complete) return;
      if (base === null || !Number.isFinite(base) || base <= 0) return;
      const span = Math.max(cap - real, 0);
      if (span <= 0) return;
      const totalTicks = Math.max(
        1,
        Math.round((base * 60 * 1000) / TICK_MS),
      );
      const step = span / totalTicks;
      const id = setInterval(() => {
        const next = this.simOffset() + step;
        if (next >= span) {
          this.simOffset.set(span);
          clearInterval(id);
          if (this.activeIntervalId === id) this.activeIntervalId = null;
          return;
        }
        this.simOffset.set(next);
      }, TICK_MS);
      this.activeIntervalId = id;
      onCleanup(() => {
        clearInterval(id);
        if (this.activeIntervalId === id) this.activeIntervalId = null;
      });
    });

    this.destroyRef.onDestroy(() => {
      if (this.activeIntervalId !== null) {
        clearInterval(this.activeIntervalId);
        this.activeIntervalId = null;
      }
    });
  }
}
