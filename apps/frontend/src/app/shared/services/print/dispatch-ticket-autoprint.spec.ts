import {
  dispatchTicketSettings,
  effectiveTicketPrint,
  isShippingOrder,
  printsTicketOnDispatch,
  printsTicketOnSale,
  shouldAutoPrintDispatchTicket,
  type ShouldAutoPrintDispatchTicketContext,
} from './dispatch-ticket-autoprint';
import type { PrintTrigger } from './document-print.service';

/**
 * `shouldAutoPrintDispatchTicket` — predicado del tiquete de despacho.
 *
 * Contrato vigente (decisión del usuario, 2026-08-31):
 *
 *   - `counterEnabled === false` (camino por defecto, ADR-6): imprime
 *     solo para ventas con envío (`home_delivery` o `isShippingSale`).
 *     `direct_delivery`, `pickup`, `dine_in`, `other` → `false`.
 *
 *   - `counterEnabled === true` (enmienda): imprime además para
 *     `direct_delivery` (mostrador, incluido Para llevar) y `pickup`
 *     (recogida diferida); el cliente reclama con el tiquete.
 *     `dine_in` y `other` SIGUEN en `false` aunque el interruptor
 *     esté prendido — ese es el borde que se rompe si la condición
 *     queda al revés.
 *
 *   - Guard 1 (`print_dispatch_ticket_enabled`) y guard 2
 *     (`printDispatchTicketAuto` con `trigger === 'automatic'`) son
 *     ortogonales al contador y se prueban aparte.
 *
 * Matriz de 5 tipos de entrega × 2 estados del contador × 2 triggers
 * (donde aplica) = 22 casos canónicos.
 */

type DeliveryType =
  | 'direct_delivery'
  | 'pickup'
  | 'home_delivery'
  | 'dine_in'
  | 'other'
  | null
  | undefined;

function ctx(
  partial: Partial<ShouldAutoPrintDispatchTicketContext> & {
    deliveryType: DeliveryType;
    isShippingSale?: boolean;
    counterEnabled?: boolean;
  },
): ShouldAutoPrintDispatchTicketContext {
  return {
    printDispatchTicketEnabled: true,
    printDispatchTicketAuto: true,
    deliveryType: partial.deliveryType,
    isShippingSale: partial.isShippingSale,
    counterEnabled: partial.counterEnabled,
  };
}

describe('shouldAutoPrintDispatchTicket (predicado del tiquete de despacho)', () => {
  // ─── counterEnabled = false (camino por defecto, ADR-6) ──────────────
  // Comportamiento EXACTO de hoy (2026-08-31, pre-enmienda). Estos casos
  // son byte por byte lo que el código devolvía antes de la enmienda; si
  // alguno cambia, el commit es una regresión.
  describe('counterEnabled = false (camino por defecto)', () => {
    const OFF = false;

    const cases: ReadonlyArray<{
      name: string;
      deliveryType: DeliveryType;
      isShippingSale?: boolean;
      trigger: PrintTrigger;
      expected: boolean;
    }> = [
      { name: 'direct_delivery (mostrador) → false', deliveryType: 'direct_delivery', trigger: 'automatic', expected: false },
      { name: 'direct_delivery + isShippingSale → false', deliveryType: 'direct_delivery', isShippingSale: true, trigger: 'automatic', expected: false },
      { name: 'pickup (recogida diferida) → false', deliveryType: 'pickup', trigger: 'automatic', expected: false },
      { name: 'home_delivery → true', deliveryType: 'home_delivery', trigger: 'automatic', expected: true },
      { name: 'null + isShippingSale → true', deliveryType: null, isShippingSale: true, trigger: 'automatic', expected: true },
      { name: 'null sin shipping → false', deliveryType: null, trigger: 'automatic', expected: false },
      { name: 'dine_in → false', deliveryType: 'dine_in', trigger: 'automatic', expected: false },
      { name: 'other → false', deliveryType: 'other', trigger: 'automatic', expected: false },
    ];

    for (const c of cases) {
      it(c.name, () => {
        const context = ctx({
          deliveryType: c.deliveryType,
          isShippingSale: c.isShippingSale,
          counterEnabled: OFF,
        });
        expect(shouldAutoPrintDispatchTicket(c.trigger, context)).toBe(c.expected);
      });
    }
  });

  // ─── counterEnabled = true (enmienda 2026-08-31) ─────────────────────
  // Comportamiento NUEVO. El borde a defender: `dine_in` y `other` siguen
  // en false aunque el interruptor esté prendido.
  describe('counterEnabled = true (mostrador y recogida diferida)', () => {
    const ON = true;

    const cases: ReadonlyArray<{
      name: string;
      deliveryType: DeliveryType;
      isShippingSale?: boolean;
      trigger: PrintTrigger;
      expected: boolean;
    }> = [
      // ── mostrador/Para llevar y recogida diferida imprimen ──────────
      { name: 'direct_delivery (Para llevar inmediato) → true', deliveryType: 'direct_delivery', trigger: 'automatic', expected: true },
      { name: 'direct_delivery explicit → true', deliveryType: 'direct_delivery', trigger: 'explicit', expected: true },
      { name: 'pickup (recogida diferida) → true', deliveryType: 'pickup', trigger: 'automatic', expected: true },
      { name: 'pickup explicit → true', deliveryType: 'pickup', trigger: 'explicit', expected: true },
      { name: 'direct_delivery + isShippingSale → true', deliveryType: 'direct_delivery', isShippingSale: true, trigger: 'automatic', expected: true },

      // ── sin cambio: home_delivery e isShippingSale siguen pasando ─────
      { name: 'home_delivery → true', deliveryType: 'home_delivery', trigger: 'automatic', expected: true },
      { name: 'null + isShippingSale → true', deliveryType: null, isShippingSale: true, trigger: 'automatic', expected: true },

      // ── BORDE: dine_in y other siguen en false ──────────────────────
      { name: 'dine_in → false (BORDE)', deliveryType: 'dine_in', trigger: 'automatic', expected: false },
      { name: 'dine_in explicit → false (BORDE)', deliveryType: 'dine_in', trigger: 'explicit', expected: false },
      { name: 'other → false (BORDE)', deliveryType: 'other', trigger: 'automatic', expected: false },
      { name: 'other explicit → false (BORDE)', deliveryType: 'other', trigger: 'explicit', expected: false },
    ];

    for (const c of cases) {
      it(c.name, () => {
        const context = ctx({
          deliveryType: c.deliveryType,
          isShippingSale: c.isShippingSale,
          counterEnabled: ON,
        });
        expect(shouldAutoPrintDispatchTicket(c.trigger, context)).toBe(c.expected);
      });
    }
  });

  // ─── Guard 1: print_dispatch_ticket_enabled ─────────────────────────
  describe('guard 1: printDispatchTicketEnabled', () => {
    it('false mata todo (incluso con counterEnabled true)', () => {
      const context: ShouldAutoPrintDispatchTicketContext = {
        printDispatchTicketEnabled: false,
        deliveryType: 'home_delivery',
        counterEnabled: true,
      };
      expect(shouldAutoPrintDispatchTicket('automatic', context)).toBe(false);
      expect(shouldAutoPrintDispatchTicket('explicit', context)).toBe(false);
    });

    it('undefined cae al default true (compatibilidad con llamadas existentes)', () => {
      const context: ShouldAutoPrintDispatchTicketContext = {
        printDispatchTicketEnabled: undefined as unknown as boolean,
        printDispatchTicketAuto: true,
        deliveryType: 'home_delivery',
      };
      expect(shouldAutoPrintDispatchTicket('automatic', context)).toBe(true);
    });
  });

  // ─── Guard 2: printDispatchTicketAuto (solo con trigger automatic) ────
  describe('guard 2: printDispatchTicketAuto', () => {
    it('automatic sin auto → false', () => {
      const context: ShouldAutoPrintDispatchTicketContext = {
        printDispatchTicketEnabled: true,
        printDispatchTicketAuto: false,
        deliveryType: 'home_delivery',
      };
      expect(shouldAutoPrintDispatchTicket('automatic', context)).toBe(false);
    });

    it('automatic con auto + counterEnabled → true', () => {
      const context: ShouldAutoPrintDispatchTicketContext = {
        printDispatchTicketEnabled: true,
        printDispatchTicketAuto: true,
        deliveryType: 'direct_delivery',
        counterEnabled: true,
      };
      expect(shouldAutoPrintDispatchTicket('automatic', context)).toBe(true);
    });

    it('explicit sin auto → true (guard 2 no aplica)', () => {
      const context: ShouldAutoPrintDispatchTicketContext = {
        printDispatchTicketEnabled: true,
        printDispatchTicketAuto: false,
        deliveryType: 'home_delivery',
      };
      expect(shouldAutoPrintDispatchTicket('explicit', context)).toBe(true);
    });
  });

  // ─── Asimetría explícita: counterEnabled true + dine_in ─────────────
  // Caso trampa: si alguien refactoriza la condición a `deliveryType !==
  // 'home_delivery' && !isShippingSale` sin la rama del contador, este
  // test falla y la regresión aparece. Está duplicado bajo "BORDE" arriba;
  // se mantiene acá también como canario separado.
  it('CANARIO: counterEnabled true + dine_in → false', () => {
    const context: ShouldAutoPrintDispatchTicketContext = {
      printDispatchTicketEnabled: true,
      printDispatchTicketAuto: true,
      deliveryType: 'dine_in',
      counterEnabled: true,
    };
    expect(shouldAutoPrintDispatchTicket('automatic', context)).toBe(false);
    expect(shouldAutoPrintDispatchTicket('explicit', context)).toBe(false);
  });
});

describe('despacho rápido — cuándo sale el tiquete de un envío', () => {
  const policy = (ticket_print?: 'never' | 'on_sale' | 'on_dispatch' | 'both' | null, kitchen_mode?: string) =>
    dispatchTicketSettings({ dispatch: { ticket_print }, restaurant: { kitchen_mode } });

  it('la elección de la tienda manda en los dos momentos', () => {
    const table = [
      ['never', false, false],
      ['on_sale', true, false],
      ['on_dispatch', false, true],
      ['both', true, true],
    ] as const;
    for (const [choice, sale, dispatch] of table) {
      for (const kitchen of ['physical', 'virtual']) {
        expect(printsTicketOnSale(policy(choice, kitchen))).withContext(choice).toBe(sale);
        expect(printsTicketOnDispatch(policy(choice, kitchen))).withContext(choice).toBe(dispatch);
        expect(effectiveTicketPrint(policy(choice, kitchen), !sale)).toBe(choice);
      }
    }
  });

  it('sin elección: al vender sigue el formato y al despachar solo la cocina física', () => {
    expect(printsTicketOnSale(policy(null, 'physical'))).toBeNull();
    expect(effectiveTicketPrint(policy(null, 'physical'), true)).toBe('both');
    expect(effectiveTicketPrint(policy(null, 'physical'), false)).toBe('on_dispatch');
    expect(effectiveTicketPrint(policy(undefined, 'virtual'), true)).toBe('on_sale');
    expect(effectiveTicketPrint(dispatchTicketSettings(null), false)).toBe('never');
  });

  it('solo un domicilio cuenta como envío; el tipo de entrega manda sobre la marca del POS', () => {
    expect(isShippingOrder({ delivery_type: 'home_delivery' })).toBeTrue();
    expect(isShippingOrder({ isShippingSale: true })).toBeTrue();
    expect(isShippingOrder({ delivery_type: 'pickup', isShippingSale: true })).toBeFalse();
    expect(isShippingOrder({ delivery_type: 'direct_delivery' })).toBeFalse();
    expect(isShippingOrder(null)).toBeFalse();
  });
});
