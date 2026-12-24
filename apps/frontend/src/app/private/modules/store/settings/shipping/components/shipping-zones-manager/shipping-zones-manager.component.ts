import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  OnInit,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Observable } from 'rxjs';

import {
  BadgeComponent,
  ButtonComponent,
  DialogService,
  EmptyStateComponent,
  IconComponent,
  InputsearchComponent,
  ToastService,
} from '../../../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { StoreShippingMethod } from '../../interfaces/shipping-methods.interface';
import {
  ShippingRate,
  ShippingZoneWithRates,
} from '../../interfaces/shipping-zones.interface';
import { ShippingMethodsService } from '../../services/shipping-methods.service';
import {
  ZoneIssue,
  coverageLabel,
  rateConditionLabel,
  zoneIssue,
  zoneMethodNames,
} from '../../utils/shipping-zones.util';
import { AddRateWizardModalComponent } from '../add-rate-wizard-modal/add-rate-wizard-modal.component';
import { ZoneModalComponent } from '../zone-modal/zone-modal.component';

/** «Bogotá» se encuentra escribiendo «bogota». */
const plain = (text: string): string =>
  text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/** Una zona con lo que la lista pinta de ella. */
interface ZoneRow {
  zone: ShippingZoneWithRates;
  rates: ShippingRate[];
  coverage: string;
  methods: string;
  issue: ZoneIssue | null;
}

/**
 * QUI-1373 — zonas y tarifas de envío de punta a punta. Con `method_id` muestra
 * las tarifas de ese método (y todas las zonas, tengan tarifa o no); sin él,
 * las de todos los métodos («Gestionar zonas»).
 */
@Component({
  selector: 'app-shipping-zones-manager',
  standalone: true,
  imports: [
    AddRateWizardModalComponent,
    BadgeComponent,
    ButtonComponent,
    EmptyStateComponent,
    IconComponent,
    InputsearchComponent,
    ZoneModalComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './shipping-zones-manager.component.html',
  styles: `
    :host {
      display: block;
    }
  `,
})
export class ShippingZonesManagerComponent implements OnInit {
  private readonly destroyRef = inject(DestroyRef);
  private readonly shipping = inject(ShippingMethodsService);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);
  private readonly money = inject(CurrencyFormatService);

  readonly method_id = input<number | null>(null);
  readonly methods = input<StoreShippingMethod[]>([]);

  /** Cada vez que se leen las zonas (al entrar y después de cada cambio). */
  readonly loaded = output<ShippingZoneWithRates[]>();

  readonly zones = signal<ShippingZoneWithRates[]>([]);
  readonly loading = signal(true);
  readonly load_failed = signal(false);
  readonly busy = signal(false);
  readonly search = signal('');

  readonly zone_modal = signal<{ zone: ShippingZoneWithRates | null } | null>(null);
  readonly rate_modal = signal<{ rate: ShippingRate | null; zone_id: number | null } | null>(null);

  readonly rows = computed<ZoneRow[]>(() => {
    const method_id = this.method_id();
    const rows = this.zones().map((zone) => {
      const rates =
        method_id === null
          ? zone.shipping_rates
          : zone.shipping_rates.filter((r) => r.shipping_method_id === method_id);
      return {
        zone,
        rates,
        coverage: coverageLabel(zone),
        methods: zoneMethodNames(zone).join(', '),
        issue: zoneIssue(zone, rates),
      };
    });
    // En la vista de un método, primero las zonas donde sí tiene tarifa.
    return method_id === null
      ? rows
      : [...rows.filter((r) => r.rates.length > 0), ...rows.filter((r) => r.rates.length === 0)];
  });

  readonly visible_rows = computed<ZoneRow[]>(() => {
    const term = plain(this.search().trim());
    if (!term) return this.rows();
    return this.rows().filter(({ zone, coverage, methods, rates }) =>
      [
        zone.name,
        zone.display_name,
        coverage,
        methods,
        ...(zone.regions ?? []),
        ...(zone.cities ?? []),
        ...rates.map((r) => r.name),
      ].some((text) => !!text && plain(text).includes(term)),
    );
  });

  ngOnInit(): void {
    this.load();
  }

  load(): void {
    this.shipping
      .getStoreZonesWithRates()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (zones) => {
          this.zones.set(zones);
          this.load_failed.set(false);
          this.loading.set(false);
          this.loaded.emit(zones);
        },
        error: () => {
          this.load_failed.set(true);
          this.loading.set(false);
        },
      });
  }

  // ─── Textos ───

  issueLabel(issue: ZoneIssue): string {
    const own = this.method_id() !== null;
    switch (issue) {
      case 'no_rates':
        return own
          ? 'Sin tarifa de este método: no se ofrece al cliente'
          : 'Zona sin tarifa: no se ofrece al cliente';
      case 'zone_off':
        return 'Zona apagada: no se ofrece al cliente';
      case 'rates_off':
        return 'Tarifas apagadas: no se ofrece al cliente';
      case 'method_off':
        return 'Método apagado: no se ofrece al cliente';
    }
  }

  rateTitle(rate: ShippingRate): string {
    const method = rate.shipping_method?.name?.trim() || `Método #${rate.shipping_method_id}`;
    const name = rate.name?.trim();
    if (this.method_id() !== null) return name || method;
    return name && name.toLowerCase() !== method.toLowerCase() ? `${method} · ${name}` : method;
  }

  /** Costo, condición, envío gratis, impuesto y escala, en una línea. */
  rateDetail(rate: ShippingRate): string {
    const money = (value: number) => this.money.format(value);
    const free_from = rate.free_shipping_threshold != null ? Number(rate.free_shipping_threshold) : null;
    const tax = this.shipping.getRateTaxLabel(rate.tax_category);
    const extra = Number(rate.per_unit_cost ?? 0);
    const cost =
      rate.type === 'free'
        ? 'Gratis'
        : extra > 0 && rate.type === 'weight_based'
          ? `${money(Number(rate.base_cost))} + ${money(extra)} por kg`
          : extra > 0 && rate.type === 'price_based'
            ? `${money(Number(rate.base_cost))} + ${money(extra)} variable`
            : money(Number(rate.base_cost));
    return [
      cost,
      rateConditionLabel(rate, money),
      rate.distance_tiers?.length ? 'Escala por km' : null,
      rate.type !== 'free' && free_from !== null && free_from >= 0
        ? free_from === 0
          ? 'Envío gratis'
          : `Gratis desde ${money(free_from)}`
        : null,
      rate.type !== 'free' && tax
        ? `${tax} ${rate.tax_is_inclusive === false ? 'agregado' : 'incluido'}`
        : null,
    ]
      .filter(Boolean)
      .join(' · ');
  }

  /** Métodos que se deben nombrar antes de tocar la zona. */
  affectedMethods(zone: ShippingZoneWithRates): string[] {
    const names = zoneMethodNames(zone);
    const own = this.method_id();
    const has_others = zone.shipping_rates.some((r) => r.shipping_method_id !== own);
    return own === null ? (names.length > 1 ? names : []) : has_others ? names : [];
  }

  private affectedText(zone: ShippingZoneWithRates): string {
    const names = this.affectedMethods(zone);
    return names.length > 0 ? ` Afecta a: ${names.join(', ')}.` : '';
  }

  // ─── Zonas ───

  openZone(zone: ShippingZoneWithRates | null): void {
    this.zone_modal.set({ zone });
  }

  onZoneSaved(): void {
    this.zone_modal.set(null);
    this.load();
  }

  duplicateZone(zone: ShippingZoneWithRates): void {
    this.run(
      this.shipping.duplicateZone(zone.id),
      'Copia creada, apagada. Ajústala y actívala',
      'No se pudo duplicar la zona',
    );
  }

  async toggleZone(zone: ShippingZoneWithRates): Promise<void> {
    const activate = !zone.is_active;
    if (this.affectedMethods(zone).length > 0) {
      const confirmed = await this.dialog.confirm({
        title: `${activate ? 'Activar' : 'Desactivar'} zona`,
        message: `¿${activate ? 'Activar' : 'Desactivar'} «${zone.name}»?${this.affectedText(zone)}`,
        confirmText: activate ? 'Activar' : 'Desactivar',
        confirmVariant: activate ? 'primary' : 'danger',
      });
      if (!confirmed) return;
    }
    this.run(
      this.shipping.updateZone(zone.id, { is_active: activate }),
      activate ? 'Zona activada' : 'Zona desactivada',
      'No se pudo cambiar la zona',
    );
  }

  async deleteZone(zone: ShippingZoneWithRates): Promise<void> {
    const count = zone.shipping_rates.length;
    const rates = count > 0 ? ` También se elimina${count === 1 ? ' su tarifa' : `n sus ${count} tarifas`}.` : '';
    const confirmed = await this.dialog.confirm({
      title: 'Eliminar zona',
      message: `¿Eliminar «${zone.name}»?${rates}${this.affectedText(zone)} Las órdenes ya creadas conservan su envío.`,
      confirmText: 'Eliminar',
      confirmVariant: 'danger',
    });
    if (!confirmed) return;
    this.run(this.shipping.deleteZone(zone.id), 'Zona eliminada', 'No se pudo eliminar la zona');
  }

  // ─── Tarifas ───

  openRate(rate: ShippingRate | null, zone_id: number | null = null): void {
    this.rate_modal.set({ rate, zone_id });
  }

  onRateSaved(): void {
    this.rate_modal.set(null);
    this.load();
  }

  activateRate(rate: ShippingRate): void {
    this.run(
      this.shipping.updateRate(rate.id, { is_active: true }),
      'Tarifa activada',
      'No se pudo activar la tarifa',
    );
  }

  async deleteRate(rate: ShippingRate): Promise<void> {
    const confirmed = await this.dialog.confirm({
      title: 'Eliminar tarifa',
      message: `¿Eliminar «${this.rateTitle(rate)}»? Las órdenes ya creadas conservan su envío.`,
      confirmText: 'Eliminar',
      confirmVariant: 'danger',
    });
    if (!confirmed) return;
    this.run(this.shipping.deleteRate(rate.id), 'Tarifa eliminada', 'No se pudo eliminar la tarifa');
  }

  private run(request: Observable<unknown>, done: string, failed: string): void {
    if (this.busy()) return;
    this.busy.set(true);
    request.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: () => {
        this.busy.set(false);
        this.toast.show({ variant: 'success', description: done });
        this.load();
      },
      error: (err: unknown) => {
        this.busy.set(false);
        const reason = err instanceof Error && err.message ? `: ${err.message}` : '';
        this.toast.show({ variant: 'error', description: `${failed}${reason}` });
      },
    });
  }
}
