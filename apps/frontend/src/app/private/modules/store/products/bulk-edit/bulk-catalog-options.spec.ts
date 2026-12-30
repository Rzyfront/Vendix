import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { BulkCatalogFiltersComponent } from './bulk-catalog-filters.component';
import {
  BULK_FILTER_DEFS,
  EMPTY_BULK_FILTER_CATALOGS,
  EMPTY_BULK_SELECTION_FILTERS,
  activeBulkFilters,
  filterOptions,
  hasActiveBulkFilters,
  kdsStationFilterOption,
  visibleFilterDefs,
  withFilterValues,
  type BulkSelectionFilters,
} from './bulk-catalog-filters.util';
import { BulkChangesPanelComponent } from './bulk-changes-panel.component';
import { BulkConfirmModalComponent } from './bulk-confirm-modal.component';
import type { BulkEditFieldContext } from './bulk-edit.interface';
import {
  BULK_EDITABLE_FIELDS,
  findBulkEditableField,
  getBulkEditCatalogGroups,
  isOwnedBySaleUnits,
} from './bulk-editable-fields.constant';
import {
  buildChangesForm,
  coerceBulkEditValue,
  countChangedConfigurations,
  describeBulkCostUnit,
  describeOutOfRange,
  extractSaleUnits,
} from './products-bulk-edit-page.component';
import { SaleUnitSectionComponent } from '../components/sale-unit-section/sale-unit-section.component';
import { emptySaleUnitState, PIECE } from '../utils/sale-unit-form.util';
import {
  ProductsBulkEditService,
  buildBulkSelectionQuery,
} from './products-bulk-edit.service';

/**
 * QUI-1410 — Como encargado del catálogo en Productos → Edición masiva, quiero
 * encontrar cualquier grupo de productos y cambiarle de una vez todo lo que se
 * puede cambiar en uno solo.
 */
describe('Edición masiva completa (QUI-1410)', () => {
  const catalogs = {
    ...EMPTY_BULK_FILTER_CATALOGS,
    categories: [{ value: 3, label: 'Cervezas' }],
    brands: [{ value: 8, label: 'Águila' }],
    hasKitchen: true,
  };

  describe('encontrar', () => {
    it('cada filtro, con cualquiera de sus valores, se ve activo y llega a la consulta', () => {
      for (const def of BULK_FILTER_DEFS) {
        for (const option of filterOptions(def, catalogs)) {
          const filters = withFilterValues(EMPTY_BULK_SELECTION_FILTERS, def, [
            option.value,
          ]);
          const active = activeBulkFilters(filters, catalogs);
          expect(active.length).withContext(def.key).toBe(1);
          expect(active[0].label).toContain(option.label);
          expect(hasActiveBulkFilters(filters)).toBeTrue();
          expect(Object.keys(buildBulkSelectionQuery(filters)).length)
            .withContext(`${def.key} ${option.value}`)
            .toBe(1);
        }
      }
    });

    it('la estación inactiva también se puede filtrar, y se distingue', () => {
      const station = { id: 4, name: 'Barra', is_active: true, is_default: false };
      expect(kdsStationFilterOption(station)).toEqual({ value: 4, label: 'Barra' });
      expect(kdsStationFilterOption({ ...station, is_default: true }).label).toBe(
        'Barra (por defecto)',
      );
      expect(kdsStationFilterOption({ ...station, is_active: false })).toEqual({
        value: 4,
        label: 'Barra (inactiva)',
      });
    });

    it('se combinan, y «No» también filtra', () => {
      expect(
        buildBulkSelectionQuery({
          ...EMPTY_BULK_SELECTION_FILTERS,
          category_ids: [3],
          brand_ids: [8],
          without_brand: true,
          channels: ['pos'],
          has_stock: false,
          has_image: true,
        }),
      ).toEqual({
        category_ids: [3],
        brand_ids: [8],
        without_brand: true,
        channels: ['pos'],
        has_stock: false,
        has_image: true,
      });
    });

    it('sin cocina no se ofrecen estación ni entrega por KDS', () => {
      const keys = visibleFilterDefs(EMPTY_BULK_FILTER_CATALOGS).map((d) => d.key);
      expect(keys).not.toContain('kds_ids');
      expect(keys).not.toContain('kds_delivery_modes');
    });

    it('QUI-1518: en cocina física no se ofrece «Entrega por KDS»; la estación sí', () => {
      const offered = (kitchenMode: 'physical' | 'virtual' | 'hybrid') =>
        visibleFilterDefs({ ...catalogs, kitchenMode })
          .map((d) => d.key)
          .filter((key) => key === 'kds_ids' || key === 'kds_delivery_modes');
      expect(offered('physical')).toEqual(['kds_ids']);
      expect(offered('hybrid')).toEqual(['kds_ids', 'kds_delivery_modes']);
      expect(offered('virtual')).toEqual(['kds_ids', 'kds_delivery_modes']);
    });

    it('un toque en la etiqueta quita solo ese filtro', async () => {
      await TestBed.configureTestingModule({
        imports: [BulkCatalogFiltersComponent],
      }).compileComponents();
      const fixture = TestBed.createComponent(BulkCatalogFiltersComponent);
      fixture.componentRef.setInput('catalogs', catalogs);
      fixture.componentRef.setInput('filters', {
        ...EMPTY_BULK_SELECTION_FILTERS,
        category_ids: [3],
        is_on_sale: false,
      });
      let next: BulkSelectionFilters | undefined;
      fixture.componentInstance.filtersChange.subscribe((f) => (next = f));
      fixture.detectChanges();
      await fixture.whenStable();
      const chips = Array.from(
        (fixture.nativeElement as HTMLElement).querySelectorAll<HTMLButtonElement>(
          '[data-testid="bulk-active-filter"]',
        ),
      );
      expect(chips.map((chip) => chip.textContent!.trim())).toEqual([
        'Categorías: Cervezas',
        'Sin oferta',
      ]);
      chips[0].click();
      expect(next).toEqual({ ...EMPTY_BULK_SELECTION_FILTERS, is_on_sale: false });
    });
  });

  describe('cambiar', () => {
    const contexts: BulkEditFieldContext[] = [
      { targetType: 'physical', industries: ['retail'], kitchenMode: 'hybrid' },
      { targetType: 'service', industries: ['service'], kitchenMode: 'hybrid' },
      { targetType: 'prepared', industries: ['restaurant', 'manufacturing'], kitchenMode: 'hybrid' },
    ];

    it('todas las opciones se ven siempre: las que no aplican, con motivo', () => {
      for (const ctx of contexts) {
        const fields = getBulkEditCatalogGroups(ctx).flatMap((g) => g.fields);
        expect(fields.length).toBe(BULK_EDITABLE_FIELDS.length);
      }
      const retail = getBulkEditCatalogGroups(contexts[0]).flatMap((g) => g.fields);
      const reason = (key: string) =>
        retail.find((field) => field.key === key)!.lockedReason;
      expect(reason('base_price')).toBeUndefined();
      expect(reason('kds_delivery')).toContain('Restaurante');
      expect(reason('kds_delivery')).toContain('Configuración › General');
      expect(reason('requires_booking')).toContain('Servicios');
      const mixed = getBulkEditCatalogGroups({
        targetType: 'physical',
        industries: ['service'],
        kitchenMode: 'hybrid',
      }).flatMap((g) => g.fields);
      expect(
        mixed.find((field) => field.key === 'requires_booking')!.lockedReason,
      ).toContain('elige «Servicio» arriba');
    });

    describe('buscador de opciones', () => {
      let fixture: ComponentFixture<BulkChangesPanelComponent>;
      const search = (term: string) => {
        fixture.componentInstance.queryControl.setValue(term);
        return fixture.componentInstance
          .filteredGroups()
          .flatMap((group) => group.fields.map((field) => field.key as string));
      };

      beforeEach(() => {
        TestBed.configureTestingModule({ imports: [BulkChangesPanelComponent] });
        TestBed.overrideComponent(BulkChangesPanelComponent, {
          set: { template: '', imports: [] },
        });
        fixture = TestBed.createComponent(BulkChangesPanelComponent);
        fixture.componentRef.setInput('form', buildChangesForm());
        fixture.componentRef.setInput(
          'groups',
          getBulkEditCatalogGroups({
            targetType: 'physical',
            industries: ['restaurant'],
            kitchenMode: 'hybrid',
          }),
        );
        fixture.detectChanges();
      });

      it('«cocina», «KDS» y «entrega» llevan a las opciones de cocina', () => {
        for (const term of ['cocina', 'KDS', 'entrega', 'entrega kds']) {
          const keys = search(term);
          expect(keys).withContext(term).toContain('kds_delivery');
          expect(keys).withContext(term).toContain('kds_id');
        }
      });

      it('una opción deshabilitada no cuenta como activada', () => {
        fixture.componentRef.setInput(
          'activeFields',
          new Set(['kds_delivery', 'requires_booking']),
        );
        fixture.detectChanges();
        expect(fixture.componentInstance.activeCount()).toBe(1);
      });
    });

    it('vacío y «ninguno» viajan como null donde el producto lo admite', () => {
      const coerce = (key: Parameters<typeof findBulkEditableField>[0], raw: unknown) =>
        coerceBulkEditValue(findBulkEditableField(key)!, raw);
      expect(coerce('fiscal_category_code', 'none')).toBeNull();
      expect(coerce('fiscal_category_code', null)).toBeUndefined();
      expect(coerce('rental_pricing_mode', 'none')).toBeNull();
      expect(coerce('production_plant_id', 0)).toBeNull();
      expect(coerce('production_plant_id', 4)).toBe(4);
      expect(coerce('booking_slot_capacity', '')).toBeNull();
      expect(coerce('plan_includes', ' ')).toBeNull();
      expect(coerce('service_arrival_time', '15:00')).toBe('15:00');
      expect(coerce('service_arrival_time', '')).toBeNull();
    });

    it('un número fuera de rango se avisa antes de enviar', () => {
      const keys = new Set(['recurrence_interval_days']);
      expect(
        describeOutOfRange(keys, keys, { recurrence_interval_days: 400 }),
      ).toContain('entre 1 y 365');
      expect(
        describeOutOfRange(keys, keys, { recurrence_interval_days: 30 }),
      ).toBe('');
    });

    it('«Unidad de venta» viaja con todo lo que define y cuenta como una', () => {
      const units = {
        pricing_type: 'weight',
        stock_uom_id: 1,
        purchase_uom_id: 2,
        price_unit_quantity: 1000,
        sale_uoms: [{ uom_id: 2, is_principal: true }],
      };
      const payload: Record<string, unknown> = { sale_uoms: units };
      extractSaleUnits(payload, true);
      expect(payload).toEqual({ ...units, stock_uom_conversion: 'convert' });
      expect(countChangedConfigurations(payload)).toBe(1);

      // Sin tocar «Compra»: cada producto conserva la suya.
      const untouched: Record<string, unknown> = {
        sale_uoms: { ...units, purchase_uom_id: null },
      };
      extractSaleUnits(untouched, false);
      expect('purchase_uom_id' in untouched).toBeFalse();

      const price: Record<string, unknown> = { base_price: 5 };
      extractSaleUnits(price, true);
      expect(price).toEqual({ base_price: 5 });

      const active = new Set(['sale_uoms', 'stock_uom_id'] as const);
      expect(isOwnedBySaleUnits('stock_uom_id', active, active)).toBeTrue();
      expect(isOwnedBySaleUnits('base_price', active, active)).toBeFalse();
    });

    it('activar «Unidad de venta» sin elegir no manda nada: «Pieza» también se elige', () => {
      const control = buildChangesForm().get('sale_uoms')!;
      const field = findBulkEditableField('sale_uoms')!;
      expect(control.value).toBeNull();
      expect(coerceBulkEditValue(field, control.value)).toBeUndefined();

      TestBed.configureTestingModule({
        providers: [
          { provide: CurrencyFormatService, useValue: { format: String } },
        ],
      });
      TestBed.overrideComponent(SaleUnitSectionComponent, {
        set: { template: '', imports: [] },
      });
      const fixture = TestBed.createComponent(SaleUnitSectionComponent);
      fixture.componentRef.setInput('state', emptySaleUnitState());
      fixture.componentRef.setInput('catalog', []);
      fixture.componentRef.setInput('unset', true);
      const section = fixture.componentInstance;
      const committed: unknown[] = [];
      section.committed.subscribe((payload) => committed.push(payload));
      expect(section.selectorValue()).toBe('');
      void section.onPrincipalChange(PIECE);
      expect(committed).toEqual([
        jasmine.objectContaining({ sale_uoms: [], stock_uom_id: null }),
      ]);
    });

    it('la vista previa muestra nombres, no códigos', () => {
      TestBed.configureTestingModule({
        providers: [
          {
            provide: ProductsBulkEditService,
            useValue: { progress: signal(null), resetProgress: () => undefined },
          },
          {
            provide: CurrencyFormatService,
            useValue: { format: String, currentCurrency: () => null },
          },
        ],
      });
      TestBed.overrideComponent(BulkConfirmModalComponent, {
        set: { template: '', imports: [] },
      });
      const fixture = TestBed.createComponent(BulkConfirmModalComponent);
      fixture.componentRef.setInput('valueLabels', {
        stock_uom_id: [{ value: 1, label: 'Gramo (g)' }],
      });
      const show = fixture.componentInstance.formatValue();
      expect(show('stock_uom_id', 1)).toBe('Gramo (g)');
      expect(show('usage_nature', 'internal_use')).toBe('Uso interno');
      expect(show('booking_slot_capacity', null)).toBe('Sin límite');
      expect(show('sale_uoms', [])).toBe('Pieza / unidad');
      expect(
        show('sale_uoms', [
          { id: 2, name: 'Kilogramo', is_principal: true },
          { id: 1, name: 'Gramo', is_principal: false },
        ]),
      ).toBe('Kilogramo (principal), Gramo');
      const cost = {
        field: 'cost_price', current: 8, next: 9,
        per_unit: {
          current: { amount: 8000, unit: 'Kilogramo' },
          next: { amount: 9000, unit: 'Kilogramo' },
        },
      };
      const side = fixture.componentInstance.formatDiff();
      expect(side(cost, 'current')).toBe('8000 por Kilogramo');
      expect(side(cost, 'next')).toBe('9000 por Kilogramo');
      expect(side({ field: 'stock_uom_id', current: 1, next: 1 }, 'next')).toBe('Gramo (g)');
    });

    it('el costo dice por qué unidad se escribe, con lo que queda tras el cambio', () => {
      const unit = (id: number, code: string, name: string, dimension: string, factor_to_base: number) =>
        ({ id, code, name, dimension, factor_to_base, is_active: true, is_stock_eligible: true }) as never;
      const catalog = [
        unit(1, 'g', 'Gramo', 'mass', 1),
        unit(2, 'kg', 'Kilogramo', 'mass', 1000),
        unit(3, 'unit', 'Unidad', 'count', 1),
      ];
      const piece = { pricing_type: 'unit', stock_uom_id: null, price_unit_quantity: 1 };
      const kilo = {
        pricing_type: 'weight', stock_uom_id: 1, price_unit_quantity: 1000,
        sale_uoms: [{ uom_id: 2, is_principal: true }],
      };
      const oldKilo = { pricing_type: 'weight', stock_uom_id: 1, price_unit_quantity: 1 };
      const kiloStock = { pricing_type: 'unit', stock_uom_id: 2, price_unit_quantity: 1 };
      const perKilo = 'Escríbelo por Kilogramo, la unidad en que se vende.';
      const mixed = 'Escríbelo por la unidad en que vendes cada producto.';

      expect(describeBulkCostUnit([kilo, oldKilo], {}, catalog)).toBe(perKilo);
      expect(describeBulkCostUnit([piece], {}, catalog)).toContain('por Pieza');
      expect(describeBulkCostUnit([piece, kilo], {}, catalog)).toBe(mixed);
      expect(describeBulkCostUnit([kilo, undefined], {}, catalog)).toBe(mixed);
      expect(describeBulkCostUnit([], {}, catalog)).toBe(mixed);
      expect(describeBulkCostUnit([kiloStock], { stock_uom_id: 1 }, catalog)).toBe(perKilo);
      // Un insumo en gramos que pasa a Venta queda por pieza, como en su ficha.
      const supply = { usage_nature: 'supply', pricing_type: 'unit', stock_uom_id: 1, price_unit_quantity: 1 };
      const toSale = { usage_nature: 'sale' } as never;
      expect(describeBulkCostUnit([supply], toSale, catalog)).toContain('por Pieza');
      expect(describeBulkCostUnit([kilo], toSale, catalog)).toBe(perKilo);
      expect(describeBulkCostUnit([piece], { stock_uom_id: 2 }, catalog)).toBe(perKilo);
      expect(
        describeBulkCostUnit(
          [piece, kilo],
          { stock_uom_id: 1, price_unit_quantity: 1000, pricing_type: 'weight', sale_uoms: kilo.sale_uoms } as never,
          catalog,
        ),
      ).toBe(perKilo);
    });

    it('los productos que ya tenían el valor se cuentan aparte de los que cambian', () => {
      TestBed.configureTestingModule({
        providers: [
          { provide: ProductsBulkEditService, useValue: { progress: signal({}), resetProgress: () => undefined } },
          { provide: CurrencyFormatService, useValue: { currentCurrency: signal(null) } },
        ],
      });
      TestBed.overrideComponent(BulkConfirmModalComponent, {
        set: { template: '', imports: [] },
      });
      const modal = TestBed.createComponent(BulkConfirmModalComponent).componentInstance;
      const row = { name: 'Cerveza', sku: null };
      const kds = { field: 'kds_delivery', current: null, next: true };
      const [changes, same, notice] = [
        { ...row, id: 1, status: 'ok' as const, changes: [kds] },
        { ...row, id: 2, status: 'ok' as const, changes: [] },
        { ...row, id: 3, status: 'warning' as const, changes: [], message: 'Aviso' },
      ];
      modal.previewResult.set({
        total: 3, ok: 2, warnings: 1, errors: 0, items: [changes, same, notice],
      });
      expect(modal.unchangedCount()).toBe(1);
      expect(modal.statusLabel(changes)).toBe('Se aplicará');
      expect(modal.statusLabel(same)).toBe('Ya estaba así');
      expect(modal.statusLabel(notice)).toBe('Se aplicará con ajustes');
    });
  });
});
