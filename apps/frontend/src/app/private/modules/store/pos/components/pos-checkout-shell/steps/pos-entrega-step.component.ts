import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  Injector,
  input,
  model,
  output,
  signal,
} from '@angular/core';

import { IconComponent } from '../../../../../../../shared/components';
import type { IconName } from '../../../../../../../shared/components/icon/icons.registry';
import { PosOpenTableModalComponent } from '../../pos-open-table-modal.component';
import { tableLabelOf } from '../../pos-table-picker.util';
import { PosRestaurantIntegrationService } from '../../../services/pos-restaurant-integration.service';
import { CartState } from '../../../models/cart.model';
import type { PosShippingMethod } from '../../../models/shipping.model';
import type { Table } from '../../../../restaurant-ops/tables/interfaces';

export type EntregaChoice = 'mesa' | 'llevar' | 'enviar';

/**
 * pos-envio-flujo — una opción del paso «Pedido». En el flujo unificado cada
 * método de envío activo es una opción propia («Recoger en tienda», «Domicilio
 * propio»…); por dentro sigue siendo `choice='enviar'` + `methodId`, así que el
 * tipo de pedido y el método se persisten por separado como siempre.
 */
export interface PedidoOption {
  /** 'mesa' | 'llevar' | 'enviar' (legado) | `m:<id>` (método de envío). */
  key: string;
  choice: EntregaChoice;
  methodId: number | null;
  title: string;
  desc: string;
  icon: IconName;
}

const PICKUP_TYPE = 'pickup';

/**
 * Paso · Entrega — `app-pos-entrega-step`.
 *
 * Primer paso del checkout POS unificado (Consumir / Para llevar / Enviar).
 * Absorbe el paso Consumo (`pos-consumo-step`) y consolida la decisión de fulfillment
 * adentro del modal.
 *
 * - 'mesa' (Consumo en mesa): visible solo si el tenant es restaurante (`isRestaurantMode`).
 *   Integra el picker de mesa en modo selección pura (QUI-535).
 * - 'llevar' (Para llevar): entrega directa en mostrador (default).
 * - 'enviar' (Enviar a domicilio): inserta dinámicamente el paso Envío en el shell.
 */
/** Carga de los métodos de envío de la lista de «Pedido». */
export type PedidoMethodsStatus = 'loading' | 'ready' | 'error';

@Component({
  selector: 'app-pos-entrega-step',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent, PosOpenTableModalComponent],
  templateUrl: './pos-entrega-step.component.html',
  styleUrl: './pos-entrega-step.component.scss',
})
export class PosEntregaStepComponent {
  private readonly integration = inject(PosRestaurantIntegrationService);
  private readonly injector = inject(Injector);

  // ── Inputs ───────────────────────────────────────────────────────────────
  readonly cartState = input<CartState | null>(null);
  readonly tableId = input<number | null>(null);
  readonly initialChoice = input<EntregaChoice>('llevar');
  /** R1 — a scheduled order is picked up or delivered later: no table option. */
  readonly allowTable = input<boolean>(true);
  /**
   * Orden ya guardada en edición: ni «Actualizar» ni su cobro envían la mesa,
   * así que aquí se ve pero no se elige, no se cambia ni se reemplaza.
   */
  readonly tableLocked = input<boolean>(false);
  /**
   * pos-envio-flujo — paso único: tipo de pedido + método de envío en la misma
   * lista. Sin él (edición de orden, pedido programado) se ven las 3 opciones
   * de siempre y el método se elige en el paso Envío.
   */
  readonly unified = input<boolean>(false);
  /** Métodos de envío de la tienda (el shell los carga una vez al abrir). */
  readonly shippingMethods = input<readonly PosShippingMethod[]>([]);
  /** Método elegido (solo cuando `choice === 'enviar'` en el flujo unificado). */
  readonly shippingMethodId = input<number | null>(null);
  /**
   * P1-4 — estado de la carga de métodos: mientras carga o si falló, la lista
   * no se confunde con «la tienda no tiene métodos» («Configurar envíos»).
   */
  readonly methodsStatus = input<PedidoMethodsStatus>('ready');

  // ── State ────────────────────────────────────────────────────────────────
  readonly isRestaurantMode = computed<boolean>(() =>
    this.integration.isRestaurantMode(),
  );

  /** «Para consumir en mesa» is offered (restaurant, not while scheduling). */
  readonly showTable = computed<boolean>(() => this.isRestaurantMode() && this.allowTable());

  readonly availableChoices = computed<EntregaChoice[]>(() =>
    this.showTable() ? ['mesa', 'llevar', 'enviar'] : ['llevar', 'enviar'],
  );

  /** Métodos activos: recogida primero, luego domicilio (orden de la tienda). */
  private readonly activeMethods = computed<PosShippingMethod[]>(() => {
    const active = this.shippingMethods().filter((m) => m.is_active !== false);
    return [
      ...active.filter((m) => m.type === PICKUP_TYPE),
      ...active.filter((m) => m.type !== PICKUP_TYPE),
    ];
  });

  /** Lista que pinta el paso (una fila por opción, en orden). */
  readonly options = computed<PedidoOption[]>(() => {
    const out: PedidoOption[] = [];
    if (this.showTable()) {
      out.push({ key: 'mesa', choice: 'mesa', methodId: null, title: 'Para consumir en mesa',
        desc: this.tableLocked() ? 'Esta orden no tiene mesa asignada' : 'Requiere abrir o asignar una mesa', icon: 'utensils' });
    }
    out.push({ key: 'llevar', choice: 'llevar', methodId: null, title: 'Para llevar',
      desc: 'Entrega directa en mostrador', icon: 'shopping-bag' });
    if (!this.unified()) {
      out.push({ key: 'enviar', choice: 'enviar', methodId: null, title: 'Domicilio',
        desc: 'Requiere dirección y flete', icon: 'truck' });
      return out;
    }
    for (const m of this.activeMethods()) {
      const pickup = m.type === PICKUP_TYPE;
      out.push({
        key: `m:${m.id}`,
        choice: 'enviar',
        methodId: m.id,
        title: m.name,
        desc: pickup ? 'El cliente recoge en la tienda' : 'Envío a la dirección del cliente',
        icon: pickup ? 'store' : 'truck',
      });
    }
    return out;
  });

  /** Sin métodos de envío activos el flujo unificado ofrece configurarlos. */
  readonly showConfigureShipping = computed<boolean>(
    () => this.unified() && this.methodsStatus() === 'ready' && this.activeMethods().length === 0,
  );

  /** Los métodos van en camino (primera apertura del cobro). */
  readonly methodsLoading = computed<boolean>(
    () => this.unified() && this.methodsStatus() === 'loading',
  );

  /** La carga de métodos falló: se ofrece reintentar, no configurarlos. */
  readonly methodsFailed = computed<boolean>(
    () => this.unified() && this.methodsStatus() === 'error',
  );

  readonly choice = model<EntregaChoice>('llevar');
  /**
   * El cajero ya eligió el tipo de pedido. Mientras sea `false` ninguna fila
   * sale marcada (al abrir el cobro nada viene elegido): `choice` conserva el
   * carril sembrado solo como dato interno del shell.
   */
  readonly picked = model<boolean>(true);

  /** Opción marcada: en envío unificado, la del método elegido. */
  readonly selectedKey = computed<string>(() => {
    if (!this.picked()) return '';
    const choice = this.choice();
    if (choice !== 'enviar' || !this.unified()) return choice;
    const id = this.shippingMethodId();
    return id != null ? `m:${id}` : '';
  });

  /** Mesa elegida por el operador en el picker (modo selección pura). */
  readonly pickedTable = signal<Table | null>(null);
  readonly openTablePicker = signal(false);
  /**
   * La cuenta que el POS recordaba en la mesa elegida, si al elegirla ya no era
   * la que está abierta allí (otra persona la cerró o la reemplazó).
   */
  readonly staleSessionId = signal<number | null>(null);

  // ── Precedencia: operador siempre gana ────────────────────────────────────
  readonly effectiveTableId = computed<number | null>(
    () => this.pickedTable()?.id ?? this.tableId(),
  );

  readonly checkoutTableId = computed<number | null>(() =>
    this.choice() === 'mesa' ? this.effectiveTableId() : null,
  );

  /** La mesa de esta venta: se ve en su tarjeta y sale marcada en el selector. */
  readonly currentTableId = computed<number | null>(() =>
    this.picked() ? this.checkoutTableId() : null,
  );

  readonly selectedTableLabel = computed<string>(() => {
    const picked = this.pickedTable();
    if (picked?.name) return tableLabelOf(picked);
    const externalId = this.tableId();
    if (externalId == null) return '';
    const table = this.integration.currentTableSession()?.table;
    if (table?.name && table.id === externalId) return tableLabelOf(table);
    return '';
  });

  readonly needsTable = computed<boolean>(
    () => !this.tableLocked() && this.choice() === 'mesa' && this.effectiveTableId() == null,
  );

  // ── Outputs ──────────────────────────────────────────────────────────────
  readonly advanceRequested = output<void>();
  /** Flujo unificado: el cajero eligió un método de envío (id). */
  readonly methodPicked = output<number>();
  /** «Configurar envíos» cuando la tienda no tiene métodos activos. */
  readonly configureShipping = output<void>();
  /** P1-4 — «Reintentar» tras fallar la carga de métodos de envío. */
  readonly retryMethods = output<void>();

  // ── Handlers ─────────────────────────────────────────────────────────────
  /**
   * R2 — one tap decides: every option is chosen and moves on with that same
   * tap. «Para consumir en mesa» without a table opens the picker right away
   * and is only chosen once a table is picked (cancelling leaves it unchosen).
   */
  onOptionClick(next: EntregaChoice): void {
    if (next === 'mesa' && !this.tableLocked() && this.effectiveTableId() == null) {
      this.openTablePicker.set(true);
      return;
    }
    if (next !== this.choice()) this.onOptionChange(next);
    this.picked.set(true);
    this.advanceRequested.emit();
  }

  /**
   * Clic en una fila. Las de método de envío fijan `choice='enviar'` y el
   * método; el shell decide si el paso ya quedó completo (cliente y dirección)
   * y avanza, o muestra el buscador de cliente debajo.
   */
  onPedidoOptionClick(option: PedidoOption): void {
    if (option.methodId == null) {
      this.onOptionClick(option.choice);
      return;
    }
    this.selectMethodOption(option);
    this.advanceRequested.emit();
  }

  private selectMethodOption(option: PedidoOption): void {
    if (option.methodId == null) return;
    if (this.choice() !== 'enviar') this.onOptionChange('enviar');
    if (this.shippingMethodId() !== option.methodId) this.methodPicked.emit(option.methodId);
    this.picked.set(true);
  }

  onOptionChange(next: EntregaChoice): void {
    this.choice.set(next);
    if (next !== 'mesa') {
      this.pickedTable.set(null);
    }
  }

  onTableSelected(table: Table): void {
    this.openTablePicker.set(false);
    if (!table || this.tableLocked()) return;
    const known = this.integration.currentTableSession();
    this.staleSessionId.set(
      known?.table_id === table.id && known.id !== table.active_session?.id ? known.id : null,
    );
    if (this.choice() !== 'mesa') this.onOptionChange('mesa');
    this.pickedTable.set(table);
    this.picked.set(true);
    this.advanceRequested.emit();
  }

  onKeyDown(event: KeyboardEvent): void {
    const options = this.options();
    if (options.length <= 1) return;

    let step = 0;
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') step = 1;
    else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') step = -1;
    if (!step) return;
    event.preventDefault();
    event.stopPropagation();
    // En «Cambiar mesa» las flechas no hacen nada: cambiar la forma de entrega
    // desde ahí soltaría la mesa sin querer.
    if ((event.target as HTMLElement | null)?.closest?.('.change-table')) return;
    const curIdx = options.findIndex((o) => o.key === this.selectedKey());
    const next = options[(curIdx + step + options.length) % options.length];
    if (next.methodId != null) this.selectMethodOption(next);
    else {
      this.onOptionChange(next.choice);
      this.picked.set(true);
    }
    // Roving focus: the checked radio takes the focus, so the next Enter
    // (native click on the focused button) confirms the option just chosen.
    const group = event.currentTarget as HTMLElement | null;
    afterNextRender(
      () => group?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')?.focus(),
      { injector: this.injector },
    );
  }
}
