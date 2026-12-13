import {
  OrderDetailsPageComponent,
  isOrderItemCancellationPaid,
  isOrderSplitLocked,
} from './order-details-page.component';
import { OrderItemMenuAction, OrderItemMenuCode } from './order-item-menu.util';
import { signal } from '@angular/core';
import { Observable, Subject } from 'rxjs';

/**
 * Puente componente → menú «…» (PR #1539). Corre los predicados REALES del
 * componente (`canDeliver`, `canResend`, `canCancelItem`, `itemRefundHint`,
 * `canFireItem`, `managedByKitchen`, `kitchenStateFor`, `lineHasRefundableBalance`…)
 * desde el prototipo; solo se sustituyen las señales de estado de la página
 * (orden, permisos, cocina física, selección). Así se fija qué entradas ve
 * cada ítem y que cada entrada llame al MISMO handler que el botón de develop.
 */
describe('OrderDetailsPageComponent — menú «…» por ítem (itemMenu / runItemMenuAction)', () => {
  const proto = OrderDetailsPageComponent.prototype as any;

  const enabled = (...codes: string[]) => codes.map((code) => ({ code, enabled: true }));

  interface PageOptions {
    items: any[];
    paid?: boolean;
    split?: boolean;
    restaurant?: boolean;
    physicalKitchen?: boolean;
    canResend?: boolean;
    canReverse?: boolean;
    production?: boolean;
    refundedQty?: Record<number, number>;
    selected?: number[];
    state?: string;
    bookings?: any[];
    orderActions?: any[];
  }

  function page(o: PageOptions): any {
    const order = {
      id: 900,
      state: o.state ?? 'processing',
      order_items: o.items,
      payments: o.paid ? [{ state: 'succeeded' }] : [],
      active_financial_split_id: o.split ? 7 : null,
      bookings: o.bookings ?? [],
      available_actions: o.orderActions ?? [],
    };
    const self = Object.create(proto);
    const pending = () =>
      o.items.filter(
        (it) =>
          it.product_id != null &&
          it.skip_kds !== true &&
          it.inventory_consumed_at_fire !== true &&
          it.cancelled_at == null &&
          (it.kitchen_ticket_items?.length ?? 0) === 0 &&
          it.products?.product_type === 'prepared',
      );
    Object.assign(self, {
      order: () => order,
      splitLocked: () => isOrderSplitLocked(order),
      cancellationPaid: () => isOrderItemCancellationPaid(order as any),
      canUseKitchenResend: () => o.canResend ?? true,
      canUseReverseDelivered: () => o.canReverse ?? true,
      // Mismos textos que el componente (campos de instancia, no del prototipo).
      resendDisabledReason: 'Solo un encargado puede reenviar platos a cocina',
      reverseDisabledReason: 'Solo un encargado puede reversar entregas',
      splitLockedReason:
        'Cuenta dividida: los productos y montos están fijados. Para cambiarlos, quita la división.',
      deliveringItemId: () => null,
      cancellingItemId: () => null,
      reversingItemId: () => null,
      isFiringKitchen: () => false,
      selectedKitchenItemIds: () => new Set<number>(o.selected ?? []),
      pendingKitchenItems: pending,
      canShowKitchenDispatch: () => (o.restaurant ?? false) && pending().length > 0,
      productionDetailTarget: () => (o.production ? 'modal' : null),
      kitchenTicketPrint: { isPhysicalKitchen: () => o.physicalKitchen ?? false },
      coverageByLine: () => new Map(),
      refundedQtyByLine: () => new Map(Object.entries(o.refundedQty ?? {}).map(([k, v]) => [Number(k), v])),
      orderTicketService: { hasPackageStockConsumption: () => false, packageMultiplier: () => null },
    });
    return self;
  }

  const menuOf = (self: any, item: any): OrderItemMenuAction[] => self.itemMenu(item);
  const codes = (self: any, item: any) => menuOf(self, item).map((a) => a.code);
  const entry = (self: any, item: any, code: OrderItemMenuCode) =>
    menuOf(self, item).find((a) => a.code === code);

  const directItem = (over: any = {}) => ({
    id: 1,
    product_id: 10,
    product_name: 'Coca-Cola 400ml',
    quantity: 1,
    products: { product_type: 'physical' },
    fulfillment_destination: 'stock',
    available_actions: enabled('deliver', 'cancel'),
    ...over,
  });
  const dish = (over: any = {}) => ({
    id: 2,
    product_id: 20,
    product_name: 'Pollo Árabe',
    quantity: 1,
    products: { product_type: 'prepared' },
    fulfillment_destination: 'kds',
    available_actions: enabled('cancel'),
    ...over,
  });

  describe('itemMenu — entradas por estado del ítem', () => {
    it('pendiente (directo, sin entregar): Entregar, nota y Cancelar habilitados', () => {
      const item = directItem();
      const self = page({ items: [item] });
      expect(codes(self, item)).toEqual(['deliver', 'note', 'cancel']);
      expect(menuOf(self, item).every((a) => !a.disabled)).toBeTrue();
    });

    it('plato sin enviar (restaurante): Enviar a cocina por plato y la selección del lote', () => {
      const item = dish();
      const self = page({ items: [item], restaurant: true });
      expect(codes(self, item)).toEqual(['fire', 'toggle_fire_selection', 'note', 'cancel']);
      expect(entry(self, item, 'toggle_fire_selection')!.label).toBe('Seleccionar para enviar');
      const selected = page({ items: [item], restaurant: true, selected: [2] });
      expect(entry(selected, item, 'toggle_fire_selection')!.label).toBe('Quitar de la selección');
    });

    it('fuera de restaurante el plato no ofrece cocina (igual que la casilla de develop)', () => {
      const item = dish();
      const self = page({ items: [item], restaurant: false });
      expect(codes(self, item)).toEqual(['note', 'cancel']);
    });

    it('en cocina (KDS) con ticket: reenviar y ver en el KDS habilitados', () => {
      const item = dish({
        kitchen_ticket_items: [{ status: 'in_preparation', kitchen_ticket_id: 55 }],
        available_actions: enabled('resend'),
      });
      const self = page({ items: [item], restaurant: true });
      expect(codes(self, item)).toEqual(['resend', 'note', 'view_kds']);
      expect(entry(self, item, 'view_kds')!.disabled).toBeFalse();
    });

    it('en cocina sin ticket aún: «Ver en el KDS» deshabilitado (como el chip de develop)', () => {
      const item = dish({ kitchen_ticket_items: [{ status: 'pending' }], available_actions: enabled('cancel') });
      const self = page({ items: [item], restaurant: true });
      expect(entry(self, item, 'view_kds')!.disabled).toBeTrue();
      expect(codes(self, item)).toContain('cancel');
    });

    it('cocina física: sin enlace al KDS', () => {
      const item = dish({ kitchen_ticket_items: [{ status: 'pending', kitchen_ticket_id: 9 }] });
      const self = page({ items: [item], restaurant: true, physicalKitchen: true });
      expect(codes(self, item)).not.toContain('view_kds');
    });

    it('sin permiso de reenvío: visible pero deshabilitado con el motivo', () => {
      const item = dish({
        kitchen_ticket_items: [{ status: 'pending', kitchen_ticket_id: 9 }],
        available_actions: enabled('resend'),
      });
      const resend = entry(page({ items: [item], canResend: false }), item, 'resend')!;
      expect(resend.disabled).toBeTrue();
      expect(resend.reason).toBe('Solo un encargado puede reenviar platos a cocina');
    });

    it('listo en cocina: Entregar habilitado', () => {
      const item = dish({
        kitchen_ticket_items: [{ status: 'ready', kitchen_ticket_id: 9 }],
        available_actions: enabled('deliver'),
      });
      const self = page({ items: [item], restaurant: true });
      expect(entry(self, item, 'deliver')!.disabled).toBeFalse();
    });

    it('entregado: sin Entregar; Reversar entrega; sin permiso queda deshabilitado con motivo', () => {
      const item = directItem({
        delivered_at: '2026-12-01T10:00:00Z',
        available_actions: enabled('deliver', 'reverse_delivered'),
      });
      expect(codes(page({ items: [item] }), item)).toEqual(['note', 'reverse_delivered']);
      const rev = entry(page({ items: [item], canReverse: false }), item, 'reverse_delivered')!;
      expect(rev.disabled).toBeTrue();
      expect(rev.reason).toBe('Solo un encargado puede reversar entregas');
    });

    it('QUI-1210: orden en curso con abono que cabe (Cancelar habilitado): solo Cancelar, sin Reembolso', () => {
      const item = directItem();
      const self = page({ items: [item], paid: true });
      expect(codes(self, item)).toEqual(['deliver', 'note', 'cancel']);
      expect(entry(self, item, 'cancel')!.disabled).toBeFalse();
      expect(self.itemRefundHint(item)).toBeFalse();
    });

    it('QUI-1210: orden pagada por completo y no entregada: Reembolso (el servidor habilita refund)', () => {
      const item = directItem({ available_actions: enabled('deliver') });
      const self = page({
        items: [item],
        paid: true,
        orderActions: [{ code: 'refund', label_key: 'ORD_ACTION_REFUND', enabled: true }],
      });
      expect(codes(self, item)).toEqual(['deliver', 'note', 'refund']);
    });

    it('QUI-1210: nunca sin salida: cobrada sin Cancelar ni refund habilitado sigue ofreciendo Reembolso (explica cómo seguir)', () => {
      const item = directItem({ available_actions: enabled('deliver') });
      const self = page({ items: [item], paid: true });
      expect(codes(self, item)).toContain('refund');
    });

    it('orden finalizada y cobrada: Reembolso como hoy', () => {
      const item = directItem({ delivered_at: '2026-12-01T10:00:00Z', available_actions: [] });
      const self = page({ items: [item], paid: true, state: 'finished' });
      expect(codes(self, item)).toContain('refund');
    });

    it('cobrada y entregada sin canCancel: Reembolso sí, Cancelar no (develop no lo mostraba)', () => {
      const item = directItem({
        delivered_at: '2026-12-01T10:00:00Z',
        available_actions: enabled('reverse_delivered'),
      });
      const self = page({ items: [item], paid: true });
      expect(codes(self, item)).toEqual(['note', 'refund', 'reverse_delivered']);
    });

    it('reembolsada por completo: ya no ofrece Reembolso', () => {
      const item = directItem({ delivered_at: '2026-12-01T10:00:00Z', available_actions: [] });
      const self = page({ items: [item], paid: true, refundedQty: { 1: 1 } });
      expect(self.itemRefundHint(item)).toBeFalse();
      expect(codes(self, item)).not.toContain('refund');
    });

    it('anulada (cancelada): sin acciones (ni nota, ni cancelar, ni reembolso)', () => {
      // El backend no habilita acciones en una línea cancelada.
      const item = directItem({
        cancelled_at: '2026-12-01T10:00:00Z',
        cancellation_reason: 'Cliente se fue',
        available_actions: [],
      });
      const self = page({ items: [item], paid: true });
      expect(codes(self, item)).toEqual([]);
    });

    it('cuenta dividida: Cancelar y Reversar deshabilitados con el motivo; sin Reembolso por línea', () => {
      const delivered = directItem({
        delivered_at: '2026-12-01T10:00:00Z',
        available_actions: enabled('reverse_delivered', 'cancel'),
      });
      const self = page({ items: [delivered], split: true, paid: true });
      const menu = menuOf(self, delivered);
      expect(menu.map((a) => a.code)).toEqual(['note', 'reverse_delivered', 'cancel']);
      for (const code of ['reverse_delivered', 'cancel'] as const) {
        const action = menu.find((a) => a.code === code)!;
        expect(action.disabled).toBeTrue();
        expect(action.reason).toBe(self.splitLockedReason);
      }
    });

    it('producción con orden: «Ver orden de producción» solo si la industria lo permite', () => {
      const item = directItem({
        fulfillment_destination: 'production',
        production_order: { id: 3, order_number: 'OP-3', status: 'in_progress' },
        production_recipe_state: 'ok',
        available_actions: [],
      });
      expect(codes(page({ items: [item], production: true }), item)).toEqual(['note', 'view_production']);
      expect(codes(page({ items: [item], production: false }), item)).toEqual(['note']);
    });

    it('producción sin receta: «Crear receta» (requiere producto)', () => {
      const item = directItem({
        fulfillment_destination: 'production',
        production_recipe_state: 'missing',
        available_actions: [],
      });
      expect(codes(page({ items: [item] }), item)).toEqual(['note', 'create_recipe']);
      const orphan = { ...item, product_id: null };
      expect(codes(page({ items: [orphan] }), orphan)).toEqual(['note']);
    });

    it('cita (servicio): sus acciones y el chip con la cita de ESA línea', () => {
      const corte = directItem({ id: 5, product_id: 70, product_name: 'Corte', available_actions: enabled('cancel') });
      const booking = {
        id: 1,
        product_id: 70,
        date: '2026-12-05',
        start_time: '10:00',
        end_time: '11:00',
        status: 'confirmed',
      };
      const self = page({ items: [corte], bookings: [booking] });
      self.formatBookingDate = (d: string) => d;
      expect(codes(self, corte)).toEqual(['note', 'cancel']);
      expect(self.itemFallbackChip(corte).label).toBe('Cita · 2026-12-05 10:00');
    });

    it('cita: dos líneas del mismo servicio con variantes distintas, cada una con SU cita', () => {
      const a = directItem({ id: 5, product_id: 70, product_variant_id: 1, available_actions: [] });
      const b = directItem({ id: 6, product_id: 70, product_variant_id: 2, available_actions: [] });
      const bookings = [
        { id: 1, product_id: 70, product_variant_id: 1, date: '2026-12-05', start_time: '10:00', end_time: '11:00', status: 'confirmed' },
        { id: 2, product_id: 70, product_variant_id: 2, date: '2026-12-05', start_time: '15:00', end_time: '16:00', status: 'confirmed' },
      ];
      const self = page({ items: [a, b], bookings });
      self.formatBookingDate = (d: string) => d;
      expect(self.itemFallbackChip(a).label).toBe('Cita · 2026-12-05 10:00');
      expect(self.itemFallbackChip(b).label).toBe('Cita · 2026-12-05 15:00');
    });

    it('cita: sin forma de saber cuál es de cada línea, no atribuye la de otra (lista las citas)', () => {
      const a = directItem({ id: 5, product_id: 70, available_actions: [] });
      const b = directItem({ id: 6, product_id: 70, available_actions: [] });
      const bookings = [
        { id: 1, product_id: 70, date: '2026-12-05', start_time: '10:00', end_time: '11:00', status: 'confirmed' },
        { id: 2, product_id: 70, date: '2026-12-05', start_time: '15:00', end_time: '16:00', status: 'confirmed' },
      ];
      const self = page({ items: [a, b], bookings });
      self.formatBookingDate = (d: string) => d;
      for (const line of [a, b]) {
        const chip = self.itemFallbackChip(line);
        expect(chip.label).toBe('2 citas del servicio');
        expect(chip.hint).toContain('10:00');
        expect(chip.hint).toContain('15:00');
      }
    });

    it('orden cancelada o reembolsada: sin nota', () => {
      const item = directItem({ available_actions: [] });
      expect(codes(page({ items: [item], state: 'cancelled' }), item)).toEqual([]);
      expect(codes(page({ items: [item], state: 'refunded' }), item)).toEqual([]);
    });
  });

  describe('vista de la fila (itemRows / buildItemRow) — lo que develop mostraba, a la vez', () => {
    const rowOf = (self: any, item: any) => self.buildItemRow(item);

    it('P1-2: entregado y reembolsado parcial se ven juntos, sin cadena de prioridad', () => {
      const item = directItem({
        id: 7,
        quantity: 2,
        delivered_at: '2026-12-01T15:00:00Z',
        available_actions: [],
      });
      const row = rowOf(page({ items: [item], refundedQty: { 7: 1 } }), item);
      expect(row.chips.map((c: any) => c.label)).toEqual([
        'Directo · Stock',
        'Entregado',
        'Reembolsado parcial 1/2',
      ]);
    });

    it('P1-2: cancelado y reembolsado: el reembolso no queda escondido tras «Cancelado»', () => {
      const item = directItem({
        id: 8,
        quantity: 1,
        cancelled_at: '2026-12-01T16:00:00Z',
        cancellation_reason: 'Cliente se arrepintió',
        available_actions: [],
      });
      const row = rowOf(page({ items: [item], refundedQty: { 8: 1 } }), item);
      expect(row.chips.map((c: any) => c.kind)).toEqual(['destination', 'refunded', 'cancelled']);
      expect(row.hasNotices).toBeTrue();
    });

    it('P1-3: desglose completo con los rótulos de develop y el total de la línea', () => {
      const item = directItem({
        id: 9,
        line_breakdown: {
          base: 148148,
          discount: 20000,
          taxes: [{ name: 'IVA 19%', rate: 19, tax_type: 'IVA', amount: 24349 }],
          tax_total: 24349,
          total: 152497,
          total_before_discount: 176297,
        },
      });
      const row = rowOf(page({ items: [item] }), item);
      expect(row.total).toBe(152497);
      expect(row.price.before).toBe(176297);
      expect(row.price.rows.map((r: any) => r.label)).toEqual([
        'Sin impuesto',
        'Descuento',
        'IVA 19%',
        'Con impuesto',
      ]);
    });

    it('P1-1: variantes y nota cuentan como detalle visible de la fila', () => {
      const item = directItem({ id: 10, notes: 'Sin cebolla, bien cocido', variant_attributes: '{"Talla":"M"}' });
      const row = rowOf(page({ items: [item] }), item);
      expect(row.hasDetails).toBeTrue();
      expect(row.attributes.length).toBeGreaterThan(0);
      expect(rowOf(page({ items: [directItem()] }), directItem()).hasDetails).toBeFalse();
    });

    describe('QUI-1152 — reserva del ítem en píldoras, nunca JSON', () => {
      // Lo que el POS guarda en `order_items.notes` (pos-payment.service).
      const booking = {
        booking_id: null,
        product_id: 77,
        provider_id: 5,
        provider_name: 'Ana Gómez',
        date: '2026-12-12',
        start_time: '09:00',
        end_time: '17:00',
        service_location_type: 'shop',
        notes: '',
        pax_adults: 3,
        pax_children: 1,
      };
      const marker = `[BOOKING:${JSON.stringify(booking)}]`;
      const tour = (notes: string) =>
        directItem({ id: 40, product_name: 'Tour Cabo de la Vela', products: { product_type: 'service' }, notes });

      it('la nota muestra solo el texto de la persona y la reserva sale como fecha, hora, profesional y personas', () => {
        const item = tour(`Llevar bloqueador ${marker}`);
        const row = rowOf(page({ items: [item] }), item);
        expect(row.note).toBe('Llevar bloqueador');
        expect(row.bookingPills.map((p: any) => p.key)).toEqual(['date', 'time', 'provider', 'people']);
        expect(row.bookingPills[0].label).toContain('2026');
        expect(row.bookingPills.slice(1).map((p: any) => p.label)).toEqual(['09:00 – 17:00', 'Ana Gómez', '4 personas']);
        expect(row.bookingPills[3].hint).toBe('Personas: 3 adultos y 1 niño');
        expect(row.hasDetails).toBeTrue();
        const visible = [row.note, ...row.bookingPills.flatMap((p: any) => [p.label, p.hint])].join(' ');
        expect(visible).not.toContain('{');
        expect(visible).not.toContain('BOOKING');
      });

      it('solo con la reserva en la nota: sin nota visible, con píldoras, y el atajo ofrece «Nota»', () => {
        const item = tour(marker);
        const row = rowOf(page({ items: [item] }), item);
        expect(row.note).toBeNull();
        expect(row.bookingPills.length).toBe(4);
        expect(row.hasDetails).toBeTrue();
      });

      it('el editor de la nota abre con el texto de la persona, sin el JSON', () => {
        const item = tour(`Llevar bloqueador ${marker}`);
        const self = page({ items: [item] });
        Object.assign(self, {
          noteEditorItem: signal<any>(null),
          noteEditorText: signal(''),
          noteEditorOpen: signal(false),
        });
        self.openItemNoteEditor(item);
        expect(self.noteEditorText()).toBe('Llevar bloqueador');
        expect(self.noteEditorOpen()).toBeTrue();
      });

      describe('P2: la reserva vigente manda; la nota es solo el respaldo', () => {
        // Cita real de la orden después de reprogramar y cambiar de guía.
        const live = (over: any = {}) => ({
          id: 501,
          product_id: 10,
          date: '2026-12-19',
          end_date: null,
          start_time: '08:00',
          end_time: '16:00',
          status: 'confirmed',
          pax_adults: 3,
          pax_children: 1,
          provider: { id: 6, display_name: 'Luis Pérez' },
          ...over,
        });
        const labels = (row: any) => row.bookingPills.map((p: any) => p.label);
        // Un servicio no va a stock ni a cocina: sin otro estado, la fila muestra el chip «Cita».
        const svc = (notes: string) => ({ ...tour(notes), fulfillment_destination: null });

        it('tras reprogramar: fecha, hora y guía vigentes, no los de la venta', () => {
          const item: any = svc(`Llevar bloqueador ${marker}`);
          // Con otro estado en la fila (entregado) no aparece el chip «Cita».
          item.delivered_at = '2026-12-01T10:00:00Z';
          const self = page({ items: [item], bookings: [live()] });
          const row = rowOf(self, item);
          expect(row.bookingPills.map((p: any) => p.key)).toEqual(['date', 'time', 'provider', 'people']);
          expect(labels(row)).toEqual([
            self.formatBookingDate('2026-12-19'),
            '08:00 – 16:00',
            'Luis Pérez',
            '4 personas',
          ]);
          expect(row.bookingPills[0].hint).toContain('Estado: Confirmada');
          const visible = labels(row).join(' ');
          expect(visible).not.toContain('Ana Gómez');
          expect(visible).not.toContain('09:00');
          expect(visible).not.toContain(self.formatBookingDate('2026-12-12'));
          expect(row.note).toBe('Llevar bloqueador');
        });

        it('con el chip «Cita» en la fila no repite fecha ni hora: quedan guía y personas', () => {
          const item: any = svc(marker);
          const self = page({ items: [item], bookings: [live()] });
          const row = rowOf(self, item);
          expect(row.chips.map((c: any) => c.kind)).toEqual(['fallback']);
          expect(row.chips[0].label).toContain('08:00');
          expect(row.bookingPills.map((p: any) => p.key)).toEqual(['provider', 'people']);
          expect(labels(row)).toEqual(['Luis Pérez', '4 personas']);
        });

        it('tour de varios días: el rango de fechas queda aunque el chip nombre el inicio', () => {
          const item: any = svc(marker);
          const self = page({ items: [item], bookings: [live({ end_date: '2026-12-21' })] });
          const row = rowOf(self, item);
          expect(row.bookingPills.map((p: any) => p.key)).toEqual(['date', 'provider', 'people']);
          expect(row.bookingPills[0].label).toBe(
            `${self.formatBookingDate('2026-12-19')} – ${self.formatBookingDate('2026-12-21')}`,
          );
        });

        it('cita sin guía asignado: no se muestra el guía viejo de la nota', () => {
          const item: any = svc(marker);
          item.delivered_at = '2026-12-01T10:00:00Z';
          const row = rowOf(page({ items: [item], bookings: [live({ provider: null })] }), item);
          expect(row.bookingPills.map((p: any) => p.key)).toEqual(['date', 'time', 'people']);
          expect(labels(row).join(' ')).not.toContain('Ana Gómez');
        });

        it('cita ambigua (dos citas del mismo servicio): respaldo en la nota de la línea', () => {
          const item: any = svc(marker);
          item.delivered_at = '2026-12-01T10:00:00Z';
          const self = page({ items: [item], bookings: [live(), live({ id: 502, date: '2026-12-26' })] });
          const row = rowOf(self, item);
          expect(labels(row)).toEqual([
            self.formatBookingDate('2026-12-12'),
            '09:00 – 17:00',
            'Ana Gómez',
            '4 personas',
          ]);
        });
      });

      it('un ítem sin reserva queda igual: su nota completa y sin píldoras', () => {
        const item = directItem({ id: 41, notes: 'Sin cebolla' });
        const row = rowOf(page({ items: [item] }), item);
        expect(row.note).toBe('Sin cebolla');
        expect(row.bookingPills).toEqual([]);
      });
    });

    it('P2-2: plato que aún puede enviarse dice «Pendiente de cocina», no «Sin estado»', () => {
      const pendingDish = dish({ id: 11, fulfillment_destination: null });
      const self = page({ items: [pendingDish], restaurant: true });
      expect(self.canFireItem(pendingDish)).toBeTrue();
      const [chip] = rowOf(self, pendingDish).chips;
      expect(chip.label).toBe('Pendiente de cocina');
      expect(chip.hint).not.toContain('no pasa por cocina');

      const plain = directItem({ id: 12, fulfillment_destination: null });
      expect(rowOf(page({ items: [plain] }), plain).chips[0].label).toBe('Sin estado');
    });
  });

  describe('runItemMenuAction — cada entrada llama al handler de develop', () => {
    const handlers = [
      'deliverItem',
      'fireItemToKitchen',
      'toggleKitchenItem',
      'openResendModal',
      'openItemNoteEditor',
      'openKdsTicket',
      'openProductionDetail',
      'openCreateRecipeForItem',
      'openRefundModal',
      'reverseDeliveredItem',
      'cancelItem',
    ];

    function spied(item: any) {
      const self = page({ items: [item] });
      for (const h of handlers) self[h] = jasmine.createSpy(h);
      self.closeItemMenu = jasmine.createSpy('closeItemMenu');
      return self;
    }

    const action = (code: OrderItemMenuCode, disabled = false): OrderItemMenuAction => ({
      code,
      label: code,
      icon: 'check',
      tone: 'default',
      destructive: false,
      disabled,
    });

    const po = { id: 3, order_number: 'OP-3', status: 'in_progress' };
    const item = dish({
      production_order: po,
      kitchen_ticket_items: [{ status: 'ready', kitchen_ticket_id: 77 }],
    });

    const cases: Array<[OrderItemMenuCode, string, (self: any) => unknown[]]> = [
      ['deliver', 'deliverItem', () => [item]],
      ['fire', 'fireItemToKitchen', () => [item]],
      ['toggle_fire_selection', 'toggleKitchenItem', () => [item.id]],
      ['resend', 'openResendModal', () => [item]],
      ['note', 'openItemNoteEditor', () => [item]],
      ['view_kds', 'openKdsTicket', () => [{ status: 'ready', kitchen_ticket_id: 77 }]],
      ['view_production', 'openProductionDetail', () => [po]],
      ['create_recipe', 'openCreateRecipeForItem', () => [item]],
      ['refund', 'openRefundModal', () => []],
      ['reverse_delivered', 'reverseDeliveredItem', () => [item]],
      ['cancel', 'cancelItem', () => [item]],
    ];

    for (const [code, handler, args] of cases) {
      it(`«${code}» cierra el menú y llama ${handler} y ningún otro`, () => {
        const self = spied(item);
        self.runItemMenuAction(action(code), item);
        expect(self.closeItemMenu).toHaveBeenCalledTimes(1);
        expect(self[handler]).toHaveBeenCalledOnceWith(...args(self));
        for (const other of handlers.filter((h) => h !== handler)) {
          expect(self[other]).not.toHaveBeenCalled();
        }
      });
    }

    it('una entrada deshabilitada no hace nada (ni cierra el menú)', () => {
      const self = spied(item);
      self.runItemMenuAction(action('cancel', true), item);
      expect(self.closeItemMenu).not.toHaveBeenCalled();
      for (const h of handlers) expect(self[h]).not.toHaveBeenCalled();
    });
  });

  describe('entrega: control compacto por ítem, «Entregar todo» y «Entregar» del encabezado', () => {
    const rowOf = (self: any, item: any) => self.buildItemRow(item);

    it('pendiente entregable: botón de icono con tooltip corto «Marcar entregado»', () => {
      const item = directItem({ available_actions: enabled('deliver') });
      const row = rowOf(page({ items: [item] }), item);
      expect(row.delivery).toBe('deliverable');
      expect(row.deliveryHint).toBe('Marcar entregado');
    });

    it('entregado: caja con check y tooltip «Entregado» con la fecha de entrega', () => {
      const item = directItem({ delivered_at: '2026-12-01T15:00:00Z', available_actions: [] });
      const row = rowOf(page({ items: [item] }), item);
      expect(row.delivery).toBe('delivered');
      expect(row.deliveryHint).toMatch(/^Entregado · \S/);
    });

    it('cancelado: sin control y el motivo pasa a la píldora (tooltip), no a un párrafo', () => {
      const item = directItem({
        cancelled_at: '2026-12-01T16:00:00Z',
        cancellation_reason: 'Cliente se arrepintió',
        available_actions: [],
      });
      const row = rowOf(page({ items: [item] }), item);
      expect(row.delivery).toBe('none');
      expect(row.cancelReason).toBe('Cliente se arrepintió');
      expect(row.hasNotices).toBeTrue();
    });

    function delivering(fail?: number) {
      const a = directItem({ id: 1 });
      const b = directItem({ id: 2 });
      const self = page({ items: [a, b] });
      let busy = false;
      const calls: number[] = [];
      Object.assign(self, {
        deliveringAll: Object.assign(() => busy, { set: (v: boolean) => (busy = v) }),
        ordersFlowService: {
          deliverOrderItem: (_o: number, id: number) => {
            calls.push(id);
            return new Observable((sub) => {
              if (id === fail) sub.error(new Error('boom'));
              else {
                sub.next({});
                sub.complete();
              }
            });
          },
        },
        toastService: jasmine.createSpyObj('ToastService', ['success', 'error']),
        showDeliveryStockError: jasmine.createSpy('showDeliveryStockError'),
        refreshOrder: jasmine.createSpy('refreshOrder'),
      });
      return { self, a, b, calls, busy: () => busy };
    }

    it('«Entregar todo»: entrega cada línea en orden, un solo toast y un solo refresco', async () => {
      const t = delivering();
      await t.self.deliverItems([t.a, t.b]);
      expect(t.calls).toEqual([1, 2]);
      expect(t.self.toastService.success).toHaveBeenCalledOnceWith('2 ítems entregados');
      expect(t.self.refreshOrder).toHaveBeenCalledTimes(1);
      expect(t.busy()).toBeFalse();
    });

    it('«Entregar todo»: para en el primer error y refresca lo que sí se entregó', async () => {
      const t = delivering(2);
      spyOn(console, 'error');
      await t.self.deliverItems([t.a, t.b]);
      expect(t.calls).toEqual([1, 2]);
      expect(t.self.toastService.success).not.toHaveBeenCalled();
      expect(t.self.showDeliveryStockError).toHaveBeenCalledTimes(1);
      expect(t.self.refreshOrder).toHaveBeenCalledTimes(1);
    });

    it('«Entregar» del encabezado entrega solo lo listo en cocina o producción', () => {
      const ready = [directItem({ id: 5 })];
      const self = page({ items: ready });
      self.readyToDeliverItems = () => ready;
      self.deliverItems = jasmine.createSpy('deliverItems').and.resolveTo();
      self.onHeaderAction('deliver-ready');
      expect(self.deliverItems).toHaveBeenCalledOnceWith(ready);
    });
  });

  describe('envío a cocina — lote igual que develop, por plato solo ese plato', () => {
    function firing(selected: number[]) {
      const a = dish({ id: 2 });
      const b = dish({ id: 3, product_name: 'Shawarma' });
      const self = page({ items: [a, b], restaurant: true, selected });
      let sel = new Set<number>(selected);
      const fired$ = new Subject<{ kitchen_ticket_ids: number[] }>();
      Object.assign(self, {
        selectedKitchenItemIds: Object.assign(() => sel, {
          set: (v: Set<number>) => (sel = v),
          update: (fn: (s: Set<number>) => Set<number>) => (sel = fn(sel)),
        }),
        isFiringKitchen: Object.assign(() => false, { set: () => undefined }),
        kitchenTicketsService: {
          fireOrderItems: jasmine.createSpy('fireOrderItems').and.returnValue(fired$),
        },
        destroyRef: { destroyed: false, onDestroy: () => () => undefined },
        toastService: jasmine.createSpyObj('ToastService', ['success', 'warning', 'error']),
        kitchenTicketPrint: { isPhysicalKitchen: () => true, printAfterFire: jasmine.createSpy('printAfterFire') },
        refreshOrder: jasmine.createSpy('refreshOrder'),
      });
      return { self, a, b, sel: () => sel, respond: () => fired$.next({ kitchen_ticket_ids: [41] }) };
    }

    it('lote con selección: envía solo lo seleccionado y luego limpia TODA la selección', () => {
      const t = firing([2]);
      t.self.fireSelectedToKitchen();
      expect(t.self.kitchenTicketsService.fireOrderItems).toHaveBeenCalledOnceWith({
        order_id: 900,
        order_item_ids: [2],
      });
      t.respond();
      expect(t.sel().size).toBe(0);
      expect(t.self.kitchenTicketPrint.printAfterFire).toHaveBeenCalledOnceWith([41]);
    });

    it('lote sin selección: envía todos los pendientes', () => {
      const t = firing([]);
      t.self.fireSelectedToKitchen();
      expect(t.self.kitchenTicketsService.fireOrderItems).toHaveBeenCalledOnceWith({
        order_id: 900,
        order_item_ids: [2, 3],
      });
    });

    it('por plato (acción nueva): envía ese plato, imprime su comanda y conserva el resto de la selección', () => {
      const t = firing([2, 3]);
      t.self.fireItemToKitchen(t.a);
      expect(t.self.kitchenTicketsService.fireOrderItems).toHaveBeenCalledOnceWith({
        order_id: 900,
        order_item_ids: [2],
      });
      t.respond();
      expect([...t.sel()]).toEqual([3]);
      expect(t.self.kitchenTicketPrint.printAfterFire).toHaveBeenCalledOnceWith([41]);
    });
  });
});

describe('QUI-1210 S3.3 — cancelar con abono no desvía a Reembolso', () => {
  const proto = OrderDetailsPageComponent.prototype as any;
  const build = (canCancel: boolean) => ({
    order: () => ({ id: 1, payments: [{ state: 'succeeded' }] }),
    canCancelItem: () => canCancel,
    closeItemCancellationModal: jasmine.createSpy('closeItemCancellationModal'),
    toastService: jasmine.createSpyObj('ToastService', ['warning']),
    openRefundModal: jasmine.createSpy('openRefundModal'),
  });
  const item = { id: 5 };

  it('con Cancelar habilitado por el servidor, cancela (no abre el reembolso)', () => {
    const self = build(true);
    expect(proto.cancellationBlockedByPayment.call(self, { item, mode: 'cancel' })).toBeFalse();
    expect(self.openRefundModal).not.toHaveBeenCalled();
  });

  it('sin Cancelar habilitado, desvía a Reembolso como antes', () => {
    const self = build(false);
    expect(proto.cancellationBlockedByPayment.call(self, { item, mode: 'cancel' })).toBeTrue();
    expect(self.openRefundModal).toHaveBeenCalled();
  });

  it('la reversa de una entrega con pago sigue desviando a Reembolso', () => {
    const self = build(true);
    expect(proto.cancellationBlockedByPayment.call(self, { item, mode: 'reverse' })).toBeTrue();
  });
});
