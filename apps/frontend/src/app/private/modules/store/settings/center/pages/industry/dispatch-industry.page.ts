import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  linkedSignal,
  signal,
} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { catchError, of } from 'rxjs';

import type { CarrierTariffMode } from '../../../../../../../core/models/store-settings.interface';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { InputComponent } from '../../../../../../../shared/components/input/input.component';
import { ToggleComponent } from '../../../../../../../shared/components/toggle/toggle.component';
import {
  DISPATCH_TICKET_PRINT_OPTIONS,
  type DispatchTicketPrintChoice,
  dispatchTicketSettings,
  effectiveTicketPrint,
} from '../../../../../../../shared/services/print/dispatch-ticket-autoprint';
import { isPaperAutoPrintOn } from '../../../../../../../shared/services/print/pos-auto-print-policy';
import { PrintGatewayClientService } from '../../../../../../../shared/services/print/print-gateway-client.service';
import { DispatchCouriersModalComponent } from '../../../../dispatch-notes/components/dispatch-couriers-modal/dispatch-couriers-modal.component';
import { DispatchCouriersService } from '../../../../dispatch-notes/services/dispatch-couriers.service';
import type { DispatchMethod } from '../../../../orders/components/dispatch-method-selector-modal/dispatch-method-selector-modal.component';
import { deliversDishesOnDispatch } from '../../../../orders/utils/dispatch-dishes.util';
import { enabledDispatchMethods } from '../../../../orders/utils/order-dispatch.util';
import { DispatchSettingsForm, type DispatchSettings } from '../../../general/components/dispatch-settings-form/dispatch-settings-form.component';
import { SettingChoiceComponent, type SettingChoiceOption } from '../../components/setting-choice.component';
import { SettingRowComponent } from '../../components/setting-row.component';
import { SettingsGroupComponent } from '../../components/settings-group.component';
import { SettingsPageStateComponent } from '../../components/settings-page-state.component';
import { openGroupIds } from '../../settings-open-groups';
import { StoreSettingsDraft } from '../../store-settings-draft';

/** The server takes up to 10 digits. */
const MAX_AMOUNT = 9_999_999_999;

const METHOD_LABELS: Record<DispatchMethod, string> = {
  direct: 'Entrega completa',
  'with-note': 'Remisión con ruta',
  'to-dispatch': 'Enviar a despacho',
};

/** Industria › Despachos: cómo se entrega un pedido y la tarifa del repartidor. */
@Component({
  selector: 'app-dispatch-industry-page',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    FormsModule,
    ButtonComponent,
    DispatchCouriersModalComponent,
    DispatchSettingsForm,
    InputComponent,
    SettingChoiceComponent,
    SettingRowComponent,
    SettingsGroupComponent,
    SettingsPageStateComponent,
    ToggleComponent,
  ],
  providers: [StoreSettingsDraft],
  host: { class: 'flex flex-col gap-4' },
  template: `
    @if (draft.loading() || draft.error()) {
      <app-settings-page-state [error]="draft.error()" (retry)="draft.load()" />
    } @else {
      @for (revision of [draft.revision()]; track revision) {
        @if (open().has('despachos')) {
          <app-settings-group label="Entrega de pedidos">
            <app-dispatch-settings-form
              [settings]="draft.dispatch()"
              (settingsChange)="setMethods($event)"
            />
            <app-setting-row
              settingId="metodo-despacho"
              name="Método predeterminado"
              hint="Se salta la pregunta de cómo despachar"
              layout="stacked"
            >
              <app-setting-choice
                ariaLabel="Método predeterminado"
                testId="metodo-despacho"
                [options]="methodOptions()"
                [value]="defaultMethod()"
                (changed)="draft.update('dispatch', { default_method: $event })"
              />
            </app-setting-row>
            @if (open().has('despacho-platos')) {
              <app-setting-row
                settingId="entregar-platos"
                name="Entregar los platos al despachar"
                hint="Con pantalla: solo los listos. Cocina física: todos"
              >
                <app-toggle
                  [checked]="deliversDishes()"
                  ariaLabel="Entregar los platos al despachar"
                  (changed)="setDeliversDishes($event)"
                />
              </app-setting-row>
            }
            <app-setting-row
              settingId="tiquete-despacho"
              name="Imprimir tiquete de despacho"
              hint="Solo en órdenes con envío. Al vender, sale después de la factura"
              [warning]="ticketWarning()"
              layout="stacked"
            >
              <app-setting-choice
                ariaLabel="Imprimir tiquete de despacho"
                testId="tiquete-despacho"
                [options]="ticketOptions"
                [value]="ticketPrint()"
                (changed)="setTicketPrint($event)"
              />
            </app-setting-row>
            <app-setting-row
              settingId="domiciliarios-rapidos"
              name="Domiciliarios rápidos"
              [hint]="couriersHint()"
            >
              <app-button variant="outline" size="sm" (clicked)="managingCouriers.set(true)">
                Gestionar
              </app-button>
            </app-setting-row>
          </app-settings-group>
        }
        @if (open().has('reparto')) {
          <app-settings-group label="Reparto">
            <app-setting-row
              settingId="tarifa-repartidor"
              name="Tarifa del repartidor"
              hint="Para quien no tiene una propia"
              layout="field"
            >
              <app-setting-choice
                ariaLabel="Tarifa del repartidor"
                [options]="modes"
                [value]="tariff().mode"
                (changed)="setMode($event)"
              />
            </app-setting-row>
            <app-setting-row
              settingId="tarifa-repartidor-monto"
              entry="tarifa-repartidor"
              name="Monto"
              [hint]="tariff().mode === 'per_route' ? 'Por ruta cerrada' : 'Por parada entregada'"
              [warning]="amountError()"
            >
              <div class="w-32" role="group" aria-labelledby="tarifa-repartidor-monto-nombre">
                <app-input [currency]="true" [ngModel]="typed()" (ngModelChange)="setAmount($event)" />
              </div>
            </app-setting-row>
          </app-settings-group>
        }
      }
      <app-dispatch-couriers-modal [isOpen]="managingCouriers()" (closed)="closeCouriers()" />
    }
  `,
})
export class DispatchIndustryPage {
  protected readonly draft = inject(StoreSettingsDraft);
  protected readonly open = openGroupIds();
  private readonly couriers = inject(DispatchCouriersService);
  private readonly destroyRef = inject(DestroyRef);

  /** Solo entre los métodos activos; el guardado que se apagó vuelve a preguntar. */
  protected readonly methodOptions = computed<SettingChoiceOption<DispatchMethod | 'ask'>[]>(() => {
    const enabled = enabledDispatchMethods(this.draft.dispatch());
    return [
      { value: 'ask', label: 'Preguntar siempre' },
      ...(['direct', 'with-note', 'to-dispatch'] as const)
        .filter((method) => enabled.includes(method))
        .map((method) => ({ value: method, label: METHOD_LABELS[method] })),
    ];
  });
  /** Apagar el método predeterminado también lo olvida: encenderlo después no lo revive. */
  protected setMethods(dispatch: DispatchSettings): void {
    const chosen = this.draft.dispatch().default_method ?? 'ask';
    const forgotten = chosen !== 'ask' && !enabledDispatchMethods(dispatch).includes(chosen);
    this.draft.update('dispatch', { ...dispatch, ...(forgotten && { default_method: 'ask' as const }) });
  }
  protected readonly defaultMethod = computed(() => {
    const chosen = this.draft.dispatch().default_method ?? 'ask';
    return this.methodOptions().some(({ value }) => value === chosen) ? chosen : 'ask';
  });

  /** Lo vigente, haya elegido la tienda o no. Se guarda solo lo que se toque. */
  private readonly effective = computed(() => ({
    dispatch: this.draft.dispatch(),
    restaurant: this.draft.restaurant(),
  }));
  protected readonly deliversDishes = computed(() => deliversDishesOnDispatch(this.effective()));
  /** Volver al valor de entrada sin elección previa no elige: sigue el modo de cocina. */
  protected setDeliversDishes(value: boolean): void {
    const byDefault = deliversDishesOnDispatch({ restaurant: this.draft.restaurant() });
    const chosen = typeof this.draft.openedValue('dispatch', 'deliver_dishes_on_dispatch') === 'boolean';
    // `null` = sin elegir: el servidor mezcla por clave y no sabe borrarla.
    this.draft.update('dispatch', {
      deliver_dishes_on_dispatch: !chosen && value === byDefault ? null : value,
    });
  }

  protected readonly ticketOptions = DISPATCH_TICKET_PRINT_OPTIONS;
  /** `undefined`: cargando. `null`: no se pudo consultar. */
  private readonly ticketFormat = toSignal(
    inject(PrintGatewayClientService)
      .getFormatDetail('dispatch_ticket')
      .pipe(catchError(() => of(null))),
  );
  /** Lo que rige sin elección. `null`: la venta sigue el formato y aún no se conoce. */
  private readonly ticketDefault = computed(() => {
    const format = this.ticketFormat();
    if (!format) return null;
    return effectiveTicketPrint(
      { ...dispatchTicketSettings(this.effective()), choice: null },
      isPaperAutoPrintOn('dispatch_ticket', format.definition?.paper?.auto_print),
    );
  });
  protected readonly ticketPrint = computed(
    () => dispatchTicketSettings(this.effective()).choice ?? this.ticketDefault(),
  );
  /** Como los platos: volver al valor de entrada sin elección previa no elige. */
  protected setTicketPrint(value: DispatchTicketPrintChoice): void {
    const chosen = this.draft.openedValue('dispatch', 'ticket_print') != null;
    this.draft.update('dispatch', {
      ticket_print: !chosen && value === this.ticketDefault() ? null : value,
    });
  }
  protected readonly ticketWarning = computed(() =>
    this.ticketFormat()?.is_active === false
      ? 'El formato del tiquete está apagado en Formatos de impresión: no se imprimirá'
      : '',
  );

  protected readonly managingCouriers = signal(false);
  private readonly courierCount = signal<number | null>(null);
  protected readonly couriersHint = computed(() => {
    const count = this.courierCount();
    if (count === null) return '';
    if (count === 0) return 'Aún no hay nombres guardados';
    return count === 1 ? '1 nombre guardado' : `${count} nombres guardados`;
  });

  protected readonly modes: readonly SettingChoiceOption<CarrierTariffMode>[] = [
    { value: 'per_stop', label: 'Por parada' },
    { value: 'per_route', label: 'Por ruta' },
  ];
  protected readonly tariff = computed(() => this.draft.carrier().default_tariff);
  /** What is on the field; the saved amount again after discarding. */
  protected readonly typed = linkedSignal<number, number>({
    source: () => this.draft.revision(),
    computation: () => Number(this.tariff().amount) || 0,
  });
  protected readonly amountError = computed(() =>
    this.typed() >= 0 && this.typed() <= MAX_AMOUNT ? '' : 'Escribe un monto válido',
  );

  constructor() {
    this.countCouriers();
  }

  protected closeCouriers(): void {
    if (!this.managingCouriers()) return;
    this.managingCouriers.set(false);
    this.countCouriers();
  }

  private countCouriers(): void {
    this.couriers
      .list()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (couriers) => this.courierCount.set(couriers.length),
        error: () => this.courierCount.set(null),
      });
  }

  protected setMode(mode: CarrierTariffMode): void {
    this.draft.update('carrier', { default_tariff: { ...this.tariff(), mode } });
  }

  /** Money travels as text with two decimals, never as a float. */
  protected setAmount(value: unknown): void {
    this.typed.set(Number(value) || 0);
    this.draft.setValid('tarifa-repartidor', !this.amountError());
    if (this.amountError()) return;
    this.draft.update('carrier', {
      default_tariff: { ...this.tariff(), amount: this.typed().toFixed(2) },
    });
  }
}
