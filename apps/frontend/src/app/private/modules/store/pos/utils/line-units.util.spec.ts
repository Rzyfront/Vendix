import {
  countSaleUnitsToStock,
  countSummaryQuantity,
  formatSaleAmount,
  formatSaleQuantity,
  isCountSaleUnitLine,
  isWholeSaleUnitCount,
  isPresentationLine,
  isMeasurableDimension,
  isMeasurableLine,
  isSaleUnitLine,
  resolveCountSaleUnitFactor,
  resolveLinePackSize,
  resolveLineUnits,
  resolvePriceUnitQuantity,
  resolveSaleQuantity,
  resolveSaleUnitDimension,
  resolveSaleUnitSnapshot,
  resolveStockUnitsConsumed,
  resolvePromotionTierQuantity,
  scannedBarcodeOf,
} from './line-units.util';

/**
 * Estos casos existen por un defecto de producción — QUI-648.
 *
 * `price_tiers` cumple DOS papeles y el carrito los confundía preguntando por
 * `applied_price_tier_id`:
 *
 *  - una PRESENTACIÓN ("Rollo 20 m") cambia la MAGNITUD de `quantity` —cuenta
 *    paquetes— y su precio ya es el del paquete entero: la escala del producto
 *    no aplica;
 *  - una TARIFA DE CLIENTE ("Mayorista") cambia solo el NÚMERO del precio, que
 *    sigue publicado por unidad de precio: la escala aplica igual que sin
 *    tarifa.
 *
 * Excluir las dos hacía que un cable de 1 mm de unidad mínima, escala 1000 y
 * tarifa Mayorista a $4.500 el metro cobrara 2 m como **$9.000.000**, y el
 * backend rechazaba la venta con "El producto no permite editar el precio en
 * POS". O sea: ningún producto con escala se podía vender con tarifa de cliente.
 *
 * Lo que se fija acá es la frontera: la exclusión es el EMPAQUE (`packSize > 1`),
 * no la existencia de una tarifa.
 */
describe('line-units.util', () => {
  /** El cable del defecto: se guarda en milímetros y se publica por metro. */
  const CABLE_SCALE = 1000;

  describe('resolveLineUnits', () => {
    it('divide por la escala con TARIFA DE CLIENTE aplicada: "Mayorista" cambia el precio, no la unidad en que está expresado', () => {
      // 2 m de cable = 2.000 mm. La tarifa Mayorista no vuelve el precio
      // "por milímetro": sigue siendo por metro, así que la línea cobra 2
      // unidades de precio.
      const units = resolveLineUnits({
        quantity: 2000,
        applied_price_tier_id: 7,
        is_package_unit: false,
        units_per_package: null,
        price_unit_quantity: CABLE_SCALE,
      });

      expect(units).toBe(2);
    });

    it('cobra $9.000 y no $9.000.000 por 2 m a $4.500 el metro con tarifa Mayorista', () => {
      // El número exacto del defecto reportado: el POS mandaba el total inflado
      // y el guard de `allow_pos_price_override` rechazaba la venta entera.
      const units = resolveLineUnits({
        quantity: 2000,
        applied_price_tier_id: 7,
        is_package_unit: false,
        units_per_package: null,
        price_unit_quantity: CABLE_SCALE,
      });

      expect(4500 * units).toBe(9000);
    });

    it('NO divide con PRESENTACIÓN aplicada: "Rollo 20 m" ya publica el precio del paquete y `quantity` cuenta rollos', () => {
      // Volver a dividir acá cobraría de menos: 3 rollos se convertirían en
      // 0,003 unidades de precio.
      const units = resolveLineUnits({
        quantity: 3,
        applied_price_tier_id: 9,
        is_package_unit: true,
        units_per_package: 20,
        price_unit_quantity: CABLE_SCALE,
      });

      expect(units).toBe(3);
    });

    it('sigue usando el peso capturado en la línea de PESO legado, aunque el producto declare escala', () => {
      // Ahí `quantity` vale 1 y el multiplicador real es el peso. Dividir el 1
      // por la escala colapsaría el total: 1,35 kg de queso a $22.000 el kilo
      // se cobrarían como $22.
      const units = resolveLineUnits({
        quantity: 1,
        weight: 1.35,
        weight_unit: 'kg',
        is_weight_product: true,
        price_unit_quantity: CABLE_SCALE,
      });

      expect(units).toBe(1.35);
      expect(22000 * units).toBeCloseTo(29700, 2);
    });

    it('con escala 1 devuelve la cantidad tal cual: la aritmética histórica de todo el catálogo por pieza', () => {
      // Ninguna línea existente puede cambiar de total por esta feature.
      expect(resolveLineUnits({ quantity: 4, price_unit_quantity: 1 })).toBe(4);
      expect(resolveLineUnits({ quantity: 4, price_unit_quantity: null })).toBe(4);
      expect(resolveLineUnits({ quantity: 4 })).toBe(4);
    });

    it('no toma por presentación una bandera `is_package_unit` sin empaque real: sin paquete que contar, manda la escala', () => {
      // La bandera y el número los escribe el mismo resolver, pero el número es
      // la autoridad: `units_per_package` 1 o nulo significa "una unidad por
      // paquete", que no es una presentación.
      expect(
        resolveLineUnits({
          quantity: 2000,
          applied_price_tier_id: 7,
          is_package_unit: true,
          units_per_package: 1,
          price_unit_quantity: CABLE_SCALE,
        }),
      ).toBe(2);

      expect(
        resolveLineUnits({
          quantity: 2000,
          applied_price_tier_id: 7,
          is_package_unit: true,
          units_per_package: null,
          price_unit_quantity: CABLE_SCALE,
        }),
      ).toBe(2);
    });

    it('divide igual sin tarifa: la escala es del PRODUCTO, la tarifa solo elige el número', () => {
      expect(
        resolveLineUnits({ quantity: 2000, price_unit_quantity: CABLE_SCALE }),
      ).toBe(2);
    });
  });

  describe('isPresentationLine', () => {
    it('reconoce la presentación por el empaque, que es el criterio del backend (`isPresentationAtIndex`)', () => {
      expect(isPresentationLine({ quantity: 3, units_per_package: 20 })).toBe(true);
    });

    it('no reconoce una tarifa de cliente como presentación aunque traiga id de tarifa', () => {
      expect(
        isPresentationLine({
          quantity: 2000,
          applied_price_tier_id: 7,
          is_package_unit: false,
          units_per_package: null,
        }),
      ).toBe(false);
    });
  });

  describe('resolveLinePackSize', () => {
    it('sanea el empaque a entero > 1, o 1 cuando no hay paquete', () => {
      expect(resolveLinePackSize({ quantity: 1, units_per_package: 20 })).toBe(20);
      expect(resolveLinePackSize({ quantity: 1, units_per_package: 1 })).toBe(1);
      expect(resolveLinePackSize({ quantity: 1, units_per_package: 0 })).toBe(1);
      expect(resolveLinePackSize({ quantity: 1, units_per_package: null })).toBe(1);
      expect(resolveLinePackSize({ quantity: 1 })).toBe(1);
    });
  });

  describe('resolvePriceUnitQuantity', () => {
    it('sanea la escala a entero > 1, o 1: nunca divide por cero ni por un negativo', () => {
      expect(resolvePriceUnitQuantity(1000)).toBe(1000);
      expect(resolvePriceUnitQuantity('1000.7')).toBe(1000);
      expect(resolvePriceUnitQuantity(1)).toBe(1);
      expect(resolvePriceUnitQuantity(0)).toBe(1);
      expect(resolvePriceUnitQuantity(-5)).toBe(1);
      expect(resolvePriceUnitQuantity(null)).toBe(1);
      expect(resolvePriceUnitQuantity('no es un número')).toBe(1);
    });
  });

  describe('unidad que ve el cajero', () => {
    it('mantiene "3 m" con tarifa de cliente aplicada: el cajero nunca lee milímetros', () => {
      // Tercer síntoma del mismo defecto: al aplicar Mayorista la línea perdía
      // `sale_unit_code` y `stock_units_per_sale_unit`, y el carrito pasaba a
      // mostrar 3.000 en vez de "3 m".
      const linea = {
        quantity: 3000,
        applied_price_tier_id: 7,
        is_package_unit: false,
        units_per_package: null,
        price_unit_quantity: CABLE_SCALE,
        sale_unit_code: 'm',
        stock_units_per_sale_unit: CABLE_SCALE,
      };

      expect(resolveSaleQuantity(linea)).toBe(3);
      expect(isSaleUnitLine(linea)).toBe(true);
      expect(formatSaleQuantity(linea)).toBe('3 m');
    });

    it('QUI-1080: pesado en g con stock en g (factor 1) se muestra «300 g», no «300»', () => {
      // Principal kg ($25.000/kg), g como adicional y stock en g: la unidad
      // elegida coincide con la de stock y el factor es 1, pero el cajero
      // capturó gramos y el precio va por kilo.
      const linea = {
        quantity: 300,
        sale_unit_code: 'g',
        stock_units_per_sale_unit: 1,
        price_unit_code: 'kg',
        price_unit_quantity: 1000,
      };

      expect(isSaleUnitLine(linea)).toBe(true);
      expect(formatSaleQuantity(linea)).toBe('300 g');
    });

    it('QUI-1080 r2 (P2): producto no pesado con unidad adicional reeditado a «und» conserva los +/-', () => {
      // Principal "caja", stock "und" (dimensión count): reeditar la cantidad
      // anota la unidad elegida aunque sea la de stock (factor 1). El texto
      // sigue diciendo "5 und", pero la línea NO es medible: el carrito
      // muestra el stepper +/- y no el botón que abre el modal.
      const linea = {
        quantity: 5,
        sale_unit_code: 'und',
        stock_units_per_sale_unit: 1,
        sale_unit_dimension: 'count',
      };

      expect(isSaleUnitLine(linea)).toBe(true);
      expect(isMeasurableLine(linea)).toBe(false);
      expect(formatSaleQuantity(linea)).toBe('5 und');
      // El cobro no cambia: 5 unidades.
      expect(resolveLineUnits(linea)).toBe(5);
    });

    it('QUI-1080: una línea por unidad (sin unidad de venta) no cambia', () => {
      const linea = { quantity: 2 };

      expect(isSaleUnitLine(linea)).toBe(false);
      expect(formatSaleQuantity(linea)).toBe('2');
    });

    it('muestra el peso con su unidad en la línea de peso, no la cantidad', () => {
      // El separador decimal lo pone el locale del navegador que corre la
      // suite, así que se afirma la forma y no el carácter.
      expect(
        formatSaleQuantity({
          quantity: 1,
          weight: 2.35,
          weight_unit: 'kg',
          is_weight_product: true,
        }),
      ).toMatch(/^2[.,]35 kg$/);
    });
  });
});

describe('resolveSaleUnitSnapshot · peso legado (PR #1062 ronda 4, punto 2)', () => {
  it('pesar 300 g con principal kg anota la unidad elegida para el tiquete', () => {
    // El cobro va en la principal (weight 0,3 kg); el tiquete dice "300 g".
    expect(
      resolveSaleUnitSnapshot({
        quantity: 1,
        weight: 0.3,
        weight_unit: 'kg',
        is_weight_product: true,
        weighed_as: { code: 'g', amount: 300 },
      }),
    ).toEqual({ sale_unit_code: 'g', sale_quantity: 300, price_unit_code: 'kg' });
  });

  it('sin unidad elegida la línea de peso solo anota la unidad del precio (QUI-1096)', () => {
    expect(
      resolveSaleUnitSnapshot({
        quantity: 1,
        weight: 0.3,
        weight_unit: 'kg',
        is_weight_product: true,
      }),
    ).toEqual({ price_unit_code: 'kg' });
  });

  it('la unidad elegida no cambia el multiplicador del cobro', () => {
    expect(
      resolveLineUnits({
        quantity: 1,
        weight: 0.3,
        weight_unit: 'kg',
        is_weight_product: true,
        weighed_as: { code: 'g', amount: 300 },
      }),
    ).toBe(0.3);
  });
});

describe('resolveStockUnitsConsumed — unidades de stock que viajan al cobro', () => {
  it('peso legado 0,180 kg con stock en g (factor 1000) descuenta 180, no 1', () => {
    expect(
      resolveStockUnitsConsumed({
        quantity: 1,
        weight: 0.18,
        weight_unit: 'kg',
        is_weight_product: true,
        stock_units_per_weight_unit: 1000,
      }),
    ).toBe(180);
  });

  it('respeta el factor de la unidad de stock: 2,5 kg con stock en kg ⇒ 3 (redondeo a Int)', () => {
    expect(
      resolveStockUnitsConsumed({
        quantity: 1,
        weight: 2.5,
        weight_unit: 'kg',
        is_weight_product: true,
        stock_units_per_weight_unit: 1,
      }),
    ).toBe(3);
  });

  it('pesado en g con stock en g (factor 1) descuenta los gramos', () => {
    expect(
      resolveStockUnitsConsumed({
        quantity: 1,
        weight: 180,
        weight_unit: 'g',
        is_weight_product: true,
        stock_units_per_weight_unit: 1,
      }),
    ).toBe(180);
  });

  it('peso legado SIN unidad de stock declarada queda null (histórico, decisión pendiente)', () => {
    expect(
      resolveStockUnitsConsumed({
        quantity: 1,
        weight: 0.18,
        weight_unit: 'kg',
        is_weight_product: true,
      }),
    ).toBeNull();
  });

  it('unidad de venta: 180 g ya están en unidad mínima — no infla a 180 000', () => {
    expect(
      resolveStockUnitsConsumed({
        quantity: 180,
        sale_unit_code: 'kg',
        stock_units_per_sale_unit: 1000,
      }),
    ).toBeNull();
  });

  it('presentación real: 2 rollos de 20 000 mm ⇒ 40 000', () => {
    expect(
      resolveStockUnitsConsumed({
        quantity: 2,
        units_per_package: 20000,
        is_package_unit: true,
      }),
    ).toBe(40000);
  });

  it('línea por pieza ⇒ null (el backend usa quantity)', () => {
    expect(resolveStockUnitsConsumed({ quantity: 4 })).toBeNull();
  });
});

describe('resolveStockUnitsConsumed — ronda 2: nunca 0 y mismos números que el servidor', () => {
  const weighed = (weight: number, factor: number) =>
    resolveStockUnitsConsumed({
      quantity: 1,
      weight,
      weight_unit: 'kg',
      is_weight_product: true,
      stock_units_per_weight_unit: factor,
    });

  it('stock en kg: 0,180 / 0,4 / 0,5 kg ⇒ 1, nunca 0', () => {
    expect(weighed(0.18, 1)).toBe(1);
    expect(weighed(0.4, 1)).toBe(1);
    expect(weighed(0.5, 1)).toBe(1);
  });

  it('0,9995 kg con stock en g ⇒ 1000 (sin error de coma flotante)', () => {
    expect(weighed(0.9995, 1000)).toBe(1000);
  });

  it('peso máximo 999 kg con stock en g ⇒ 999 000', () => {
    expect(weighed(999, 1000)).toBe(999000);
  });

  it('0 g no es pesada: null', () => {
    expect(weighed(0, 1000)).toBeNull();
  });
});

describe('resolvePromotionTierQuantity — tramos del carrito alineados con el backend', () => {
  it('unidad de venta: 180 g cuentan 180, no 180 000', () => {
    expect(
      resolvePromotionTierQuantity({ quantity: 180, sale_unit_code: 'kg', stock_units_per_sale_unit: 1000 }),
    ).toBe(180);
  });

  it('QUI-1435: un cable por metro cuenta metros enteros, con lista de cliente o sin ella', () => {
    for (const list of [{}, { applied_price_tier_id: 6, units_per_package: null }]) {
      const meters = (quantity: number) => resolvePromotionTierQuantity({ quantity, price_unit_quantity: 1000, ...list });
      expect(meters(3000)).toBe(3);
      expect(meters(2500)).toBe(2);
      expect(meters(500)).toBe(0.5);
    }
  });

  it('presentación: 3 cajas de 12 cuentan 36', () => {
    expect(resolvePromotionTierQuantity({ quantity: 3, units_per_package: 12, is_package_unit: true })).toBe(36);
  });

  it('pesada: cuenta 1 (el cotizador no recibe sus gramos)', () => {
    expect(
      resolvePromotionTierQuantity({
        quantity: 1,
        weight: 0.18,
        is_weight_product: true,
        stock_units_per_weight_unit: 1000,
      }),
    ).toBe(1);
  });
  describe('countSummaryQuantity (QUI-1080, fila «Cantidad» del resumen de cobro)', () => {
    const carne = {
      quantity: 300,
      sale_unit_code: 'g',
      stock_units_per_sale_unit: 1,
      price_unit_code: 'kg',
      sale_unit_dimension: 'mass',
    };
    const gaseosas = { quantity: 2 };
    // Huevos: stock en "und", vendidos por docena (dimensión count, factor 12).
    const dosDocenas = {
      quantity: 24,
      sale_unit_code: 'docena',
      stock_units_per_sale_unit: 12,
      sale_unit_dimension: 'count',
    };

    it('16A: un producto medible (300 g) cuenta 1', () => {
      expect(countSummaryQuantity([carne])).toBe(1);
    });

    it('15A/16A: 2 docenas suman sus unidades reales = 24', () => {
      expect(countSummaryQuantity([dosDocenas])).toBe(24);
    });

    it('15A/16A: 2 docenas como presentación (empaque 12) también = 24', () => {
      expect(
        countSummaryQuantity([
          { quantity: 2, is_package_unit: true, units_per_package: 12 },
        ]),
      ).toBe(24);
    });

    it('16A: 300 g + 2 gaseosas + 2 docenas = 27', () => {
      expect(countSummaryQuantity([carne, gaseosas, dosDocenas])).toBe(27);
    });

    it('la unidad «und» reeditada (count, factor 1) suma su cantidad', () => {
      expect(
        countSummaryQuantity([
          {
            quantity: 5,
            sale_unit_code: 'und',
            stock_units_per_sale_unit: 1,
            sale_unit_dimension: 'count',
          },
        ]),
      ).toBe(5);
    });

    it('300 g de carne + 2 gaseosas = 3, no 302', () => {
      expect(countSummaryQuantity([carne, gaseosas])).toBe(3);
    });

    it('solo productos por unidad: la suma de cantidades de siempre', () => {
      expect(countSummaryQuantity([gaseosas, { quantity: 3 }])).toBe(5);
    });

    it('la balanza antigua cuenta 1 por línea, como hoy (quantity 1)', () => {
      expect(
        countSummaryQuantity([
          { quantity: 1, is_weight_product: true, weight: 0.3, weight_unit: 'kg' },
          gaseosas,
        ]),
      ).toBe(3);
    });

    it('carrito vacío o nulo = 0', () => {
      expect(countSummaryQuantity([])).toBe(0);
      expect(countSummaryQuantity(null)).toBe(0);
    });
  });

  describe('isMeasurableLine (QUI-1080 r2, decisión 15A)', () => {
    it('peso, longitud y volumen son medibles; count no', () => {
      expect(isMeasurableDimension('mass')).toBe(true);
      expect(isMeasurableDimension('length')).toBe(true);
      expect(isMeasurableDimension('volume')).toBe(true);
      expect(isMeasurableDimension('count')).toBe(false);
      expect(isMeasurableDimension(null)).toBe(false);
    });

    it('300 g (mass) es medible: el carrito muestra el botón con la unidad', () => {
      expect(
        isMeasurableLine({
          quantity: 300,
          sale_unit_code: 'g',
          stock_units_per_sale_unit: 1,
          sale_unit_dimension: 'mass',
        }),
      ).toBe(true);
    });

    it('3 m (length) y 2 l (volume) son medibles', () => {
      expect(
        isMeasurableLine({
          quantity: 3000,
          sale_unit_code: 'm',
          stock_units_per_sale_unit: 1000,
          sale_unit_dimension: 'length',
        }),
      ).toBe(true);
      expect(
        isMeasurableLine({
          quantity: 2000,
          sale_unit_code: 'l',
          stock_units_per_sale_unit: 1000,
          sale_unit_dimension: 'volume',
        }),
      ).toBe(true);
    });

    it('una docena (count) no es medible: vuelve a los botones +/-', () => {
      expect(
        isMeasurableLine({
          quantity: 24,
          sale_unit_code: 'docena',
          stock_units_per_sale_unit: 12,
          sale_unit_dimension: 'count',
        }),
      ).toBe(false);
    });

    it('decide por la dimensión, no por el código: «kg» anotado como count no es medible', () => {
      expect(
        isMeasurableLine({
          quantity: 300,
          sale_unit_code: 'kg',
          stock_units_per_sale_unit: 1,
          sale_unit_dimension: 'count',
        }),
      ).toBe(false);
    });

    it('la balanza antigua siempre es medible; una pieza sin unidad no', () => {
      expect(
        isMeasurableLine({ quantity: 1, is_weight_product: true, weight: 0.3 }),
      ).toBe(true);
      expect(isMeasurableLine({ quantity: 2 })).toBe(false);
    });
  });

  describe('formatSaleAmount (QUI-1080)', () => {
    it('separadores es-CO y hasta 3 decimales', () => {
      expect(formatSaleAmount(300)).toBe('300');
      expect(formatSaleAmount(1250)).toMatch(/^1\D?250$/);
      expect(formatSaleAmount(null)).toBe('0');
    });
  });

  describe('caja/docena en su unidad de venta (QUI-1080 r3, decisión 28A)', () => {
    // Huevos: stock en "und", vendidos por docena (dimensión count, factor 12).
    const dosDocenas = {
      quantity: 24,
      sale_unit_code: 'docena',
      stock_units_per_sale_unit: 12,
      sale_unit_dimension: 'count',
    };
    const carne = {
      quantity: 300,
      sale_unit_code: 'g',
      stock_units_per_sale_unit: 1,
      price_unit_code: 'kg',
      sale_unit_dimension: 'mass',
    };
    const tresMetros = {
      quantity: 3000,
      sale_unit_code: 'm',
      stock_units_per_sale_unit: 1000,
      sale_unit_dimension: 'length',
    };

    it('una docena se edita en docenas: factor 12', () => {
      expect(resolveCountSaleUnitFactor(dosDocenas)).toBe(12);
      expect(isCountSaleUnitLine(dosDocenas)).toBe(true);
    });

    it('2 docenas con +1 = 3 docenas (36 piezas), y se ve «3 docena»', () => {
      const stock = countSaleUnitsToStock(
        dosDocenas,
        resolveSaleQuantity(dosDocenas) + 1,
      );
      expect(stock).toBe(36);
      expect(formatSaleQuantity({ ...dosDocenas, quantity: stock })).toBe(
        '3 docena',
      );
    });

    it('2 docenas con −1 = 1 docena (12 piezas), nunca 23', () => {
      expect(
        countSaleUnitsToStock(dosDocenas, resolveSaleQuantity(dosDocenas) - 1),
      ).toBe(12);
    });

    it('el carrito, el cobro y el tiquete dicen «2 docena»; «Cantidad» suma 24', () => {
      expect(resolveSaleQuantity(dosDocenas)).toBe(2);
      expect(formatSaleQuantity(dosDocenas)).toBe('2 docena');
      expect(countSummaryQuantity([dosDocenas])).toBe(24);
    });

    it('300 g + 2 docenas + 2 gaseosas: «Cantidad» = 1 + 24 + 2', () => {
      expect(
        countSummaryQuantity([carne, dosDocenas, { quantity: 2 }]),
      ).toBe(27);
    });

    it('los medibles (300 g, 3 m) quedan como en la ronda 2: no entran al stepper por unidad', () => {
      expect(isCountSaleUnitLine(carne)).toBe(false);
      expect(isCountSaleUnitLine(tresMetros)).toBe(false);
      expect(resolveCountSaleUnitFactor(tresMetros)).toBe(1);
    });

    it('la unidad simple y la «und» reeditada (factor 1) siguen sumando de a 1', () => {
      const gaseosa = { quantity: 2 };
      const und = {
        quantity: 5,
        sale_unit_code: 'und',
        stock_units_per_sale_unit: 1,
        sale_unit_dimension: 'count',
      };
      expect(isCountSaleUnitLine(gaseosa)).toBe(false);
      expect(isCountSaleUnitLine(und)).toBe(false);
      expect(countSaleUnitsToStock(gaseosa, 3)).toBe(3);
      expect(countSaleUnitsToStock(und, 6)).toBe(6);
    });

    it('una presentación (paquete) no cambia: su stepper ya cuenta paquetes', () => {
      const presentacion = { quantity: 2, is_package_unit: true, units_per_package: 12 };
      expect(isCountSaleUnitLine(presentacion)).toBe(false);
      expect(countSaleUnitsToStock(presentacion, 3)).toBe(3);
    });
  });

  describe('docena que no es múltiplo de 12 (QUI-1080 r4, P2.1)', () => {
    const docena = {
      sale_unit_code: 'docena',
      stock_units_per_sale_unit: 12,
      sale_unit_dimension: 'count',
    };

    it('24 piezas son docenas enteras: el stepper cuenta docenas', () => {
      expect(isWholeSaleUnitCount({ ...docena, quantity: 24 })).toBe(true);
    });

    it('30 piezas (recorte al stock) no lo son: el stepper va en piezas y no se pierde ninguna', () => {
      const linea = { ...docena, quantity: 30 };
      expect(isWholeSaleUnitCount(linea)).toBe(false);
      // Sigue siendo caja/docena para el texto y «Cantidad»: 30 piezas.
      expect(isCountSaleUnitLine(linea)).toBe(true);
      expect(formatSaleQuantity(linea)).toBe('2,5 docena');
      expect(countSummaryQuantity([linea])).toBe(30);
    });

    it('una unidad simple o un medible nunca entran a la regla', () => {
      expect(isWholeSaleUnitCount({ quantity: 24 })).toBe(false);
      expect(
        isWholeSaleUnitCount({
          quantity: 3000,
          sale_unit_code: 'm',
          stock_units_per_sale_unit: 1000,
          sale_unit_dimension: 'length',
        }),
      ).toBe(false);
    });
  });

  describe('carrito guardado antes del despliegue, sin sale_unit_dimension (QUI-1080 r4, P3.1)', () => {
    // Tal como sale de localStorage: JSON sin la llave de la dimensión.
    const restaurar = <T>(line: T): T => JSON.parse(JSON.stringify(line));
    const tresMetros = restaurar({
      quantity: 3000,
      sale_unit_code: 'm',
      stock_units_per_sale_unit: 1000,
    });
    const carne = restaurar({
      quantity: 300,
      sale_unit_code: 'g',
      stock_units_per_sale_unit: 1,
      price_unit_code: 'kg',
    });
    const dosDocenas = restaurar({
      quantity: 24,
      sale_unit_code: 'doc',
      stock_units_per_sale_unit: 12,
    });

    it('«3 m» se infiere longitud: botón de unidad, no la rama de docena', () => {
      expect(resolveSaleUnitDimension(tresMetros)).toBe('length');
      expect(isMeasurableLine(tresMetros)).toBe(true);
      expect(isCountSaleUnitLine(tresMetros)).toBe(false);
    });

    it('«300 g» con factor 1 se infiere masa: botón «300 g», no un stepper de 300', () => {
      expect(isMeasurableLine(carne)).toBe(true);
      expect(countSummaryQuantity([carne])).toBe(1);
    });

    it('la docena se infiere conteo: stepper en docenas y «Cantidad» = 24', () => {
      expect(isMeasurableLine(dosDocenas)).toBe(false);
      expect(resolveCountSaleUnitFactor(dosDocenas)).toBe(12);
      expect(countSummaryQuantity([dosDocenas])).toBe(24);
    });

    it('un código que el catálogo no conoce usa la regla de develop (factor > 1 → botón)', () => {
      const rollo = restaurar({ quantity: 50, sale_unit_code: 'rollo', stock_units_per_sale_unit: 25 });
      expect(resolveSaleUnitDimension(rollo)).toBeNull();
      expect(isMeasurableLine(rollo)).toBe(true);
      const suelto = restaurar({ quantity: 4, sale_unit_code: 'rollo', stock_units_per_sale_unit: 1 });
      expect(isMeasurableLine(suelto)).toBe(false);
    });

    it('la dimensión anotada siempre manda sobre el código', () => {
      expect(
        resolveSaleUnitDimension({ quantity: 1, sale_unit_code: 'm', sale_unit_dimension: 'count' }),
      ).toBe('count');
    });
  });
});

describe('resolveSaleUnitSnapshot · unidad del precio (QUI-1096)', () => {
  it('300 g a $25.000/kg anota "kg" como unidad del precio para la reimpresión', () => {
    expect(
      resolveSaleUnitSnapshot({
        quantity: 300,
        sale_unit_code: 'g',
        stock_units_per_sale_unit: 1,
        price_unit_code: 'kg',
      }),
    ).toEqual({ sale_unit_code: 'g', sale_quantity: 300, price_unit_code: 'kg' });
  });

  it('sin unidad de precio explícita no la inventa con la de venta (nunca "/g")', () => {
    expect(
      resolveSaleUnitSnapshot({
        quantity: 300,
        sale_unit_code: 'g',
        stock_units_per_sale_unit: 1,
      }),
    ).toEqual({ sale_unit_code: 'g', sale_quantity: 300 });
  });

  it('la línea por pieza sigue sin llaves', () => {
    expect(resolveSaleUnitSnapshot({ quantity: 2 })).toEqual({});
  });
});

describe('scannedBarcodeOf — código leído de la caja', () => {
  it('viaja solo mientras la línea siga siendo esa caja', () => {
    expect(scannedBarcodeOf({ applied_price_tier_id: 5, scanned_barcode: '770' })).toEqual({ scanned_barcode: '770' });
    expect(scannedBarcodeOf({ applied_price_tier_id: null, scanned_barcode: '770' })).toEqual({});
    expect(scannedBarcodeOf({ applied_price_tier_id: 5 })).toEqual({});
  });
});
