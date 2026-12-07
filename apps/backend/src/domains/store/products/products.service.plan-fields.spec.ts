import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { ProductsService } from './products.service';
import { CreateProductDto, UpdateProductDto } from './dto';

/**
 * QUI-1060 modo Plan: coherencia de la ficha del plan al crear/editar el servicio.
 * Se prueba la regla sobre el valor efectivo (lo enviado o, al editar, lo guardado).
 */
describe('ProductsService.assertPlanFields (QUI-1060)', () => {
  const service = Object.create(ProductsService.prototype) as any;
  const check = (dto: Record<string, unknown>, existing?: Record<string, unknown>) => () =>
    service.assertPlanFields(dto, existing);

  it('acepta un plan coherente y un servicio sin datos de plan', () => {
    expect(check({ plan_duration_days: 3, plan_duration_nights: 2, plan_min_pax: 2, plan_max_pax: 8 })).not.toThrow();
    expect(check({})).not.toThrow();
  });

  it('rechaza más noches que días', () => {
    expect(check({ plan_duration_days: 2, plan_duration_nights: 3 })).toThrow(
      expect.objectContaining({ errorCode: 'SERVICE_PLAN_017' }),
    );
  });

  it('rechaza mínimo de personas mayor que el máximo', () => {
    expect(check({ plan_min_pax: 9, plan_max_pax: 4 })).toThrow(expect.objectContaining({ errorCode: 'SERVICE_PLAN_003' }));
  });

  it('al editar combina lo enviado con lo guardado', () => {
    expect(check({ plan_min_pax: 6 }, { plan_min_pax: 1, plan_max_pax: 4 })).toThrow(
      expect.objectContaining({ errorCode: 'SERVICE_PLAN_003' }),
    );
    expect(check({ plan_max_pax: null }, { plan_min_pax: 6, plan_max_pax: 4 })).not.toThrow();
  });
});

/** QUI-1060 F2: acortar el plan no deja actividades del itinerario fuera de rango. */
describe('ProductsService.assertPlanDurationChange (QUI-1060 F2)', () => {
  const build = (outside: number) => {
    const service = Object.create(ProductsService.prototype) as any;
    const count = jest.fn(async () => outside);
    service.prisma = { service_plan_activities: { count } };
    return { service, count };
  };

  it('rechaza bajar la duración con actividades en días que desaparecen', async () => {
    const { service, count } = build(2);
    await expect(service.assertPlanDurationChange(10, { plan_duration_days: 2 }, { plan_duration_days: 4 })).rejects.toMatchObject({
      errorCode: 'SERVICE_PLAN_023',
    });
    expect(count).toHaveBeenCalledWith({ where: { product_id: 10, day_number: { gt: 2 } } });
  });

  it('permite bajarla si no quedan actividades fuera', async () => {
    const { service } = build(0);
    await expect(service.assertPlanDurationChange(10, { plan_duration_days: 2 }, { plan_duration_days: 4 })).resolves.toBeUndefined();
  });

  it('no consulta si la duración no baja o no se envía (servicios por horas intactos)', async () => {
    const { service, count } = build(5);
    await service.assertPlanDurationChange(10, { plan_duration_days: 5 }, { plan_duration_days: 4 });
    await service.assertPlanDurationChange(10, { name: 'Corte' }, { plan_duration_days: null });
    await service.assertPlanDurationChange(10, { plan_duration_days: null }, { plan_duration_days: 4 });
    expect(count).not.toHaveBeenCalled();
  });
});

/**
 * QUI-1090 (B2): los días del paquete salen de la duración del servicio
 * (`ceil(minutos / 1440)`); sin duración se conserva lo enviado o guardado.
 */
describe('ProductsService.normalizePlanDurationDays (QUI-1090 B2)', () => {
  const service = Object.create(ProductsService.prototype) as any;
  const normalize = (dto: Record<string, unknown>, existing?: Record<string, unknown>) => {
    service.normalizePlanDurationDays(dto, existing);
    return dto;
  };

  it('un servicio normal que manda plan_price_mode null no lo envía a la base (columna NOT NULL)', () => {
    const dto = normalize({ service_pricing_type: 'per_session', plan_price_mode: null, name: 'Corte' });
    expect('plan_price_mode' in dto).toBe(false);
    expect(dto.name).toBe('Corte');
  });

  it('un plan conserva plan_price_mode = per_person', () => {
    expect(normalize({ service_pricing_type: 'package', plan_price_mode: 'per_person' }).plan_price_mode).toBe('per_person');
  });

  it('paquete de 2 días guarda plan_duration_days = 2 aunque el cliente mande 1', () => {
    expect(
      normalize({ service_pricing_type: 'package', service_duration_minutes: 2880, plan_duration_days: 1 }),
    ).toMatchObject({ plan_duration_days: 2 });
  });

  it('redondea hacia arriba los días parciales', () => {
    expect(normalize({ service_pricing_type: 'package', service_duration_minutes: 1500 })).toMatchObject({
      plan_duration_days: 2,
    });
  });

  it('sin duración conserva el plan_duration_days enviado', () => {
    expect(normalize({ service_pricing_type: 'package', service_duration_minutes: 0, plan_duration_days: 3 })).toMatchObject({
      plan_duration_days: 3,
    });
    expect(normalize({ service_pricing_type: 'package', plan_duration_days: 3 })).toMatchObject({ plan_duration_days: 3 });
  });

  it('un servicio que no es paquete no toca plan_duration_days', () => {
    const dto = normalize({ service_pricing_type: 'per_hour', service_duration_minutes: 2880 });
    expect(dto).not.toHaveProperty('plan_duration_days');
  });

  it('al editar usa el tipo guardado cuando solo cambia la duración', () => {
    expect(
      normalize({ service_duration_minutes: 4320 }, { service_pricing_type: 'package', service_duration_minutes: 60 }),
    ).toMatchObject({ plan_duration_days: 3 });
  });

  it('S3: un paquete de 60 min (por horas) no guarda días ni noches aunque el cliente los mande', () => {
    const existing = { service_pricing_type: 'package', service_duration_minutes: 60, service_duration_unit: 'minute' };
    expect(normalize({ name: 'Tour', plan_duration_days: 3, plan_duration_nights: 2 }, existing)).toMatchObject({
      plan_duration_days: null,
      plan_duration_nights: null,
    });
    // Renombrar sin enviar días no escribe nada.
    expect(normalize({ name: 'Tour' }, existing)).not.toHaveProperty('plan_duration_days');
  });

  it('S3: al pasar de 2 días a 3 horas los días y noches quedan en null', () => {
    const existing = { service_pricing_type: 'package', service_duration_minutes: 2880, service_duration_unit: 'day' };
    expect(normalize({ service_duration_minutes: 180, service_duration_unit: 'hour' }, existing)).toMatchObject({
      plan_duration_days: null,
      plan_duration_nights: null,
    });
  });

  it('P1-3: editar el nombre de un plan de 2880 min con 3 días/2 noches conserva los 3 días', () => {
    const existing = { service_pricing_type: 'package', service_duration_minutes: 2880, service_duration_unit: 'day' };
    // El panel reenvía la duración guardada sin cambios: no cuenta como cambio.
    expect(
      normalize(
        { name: 'Tour', service_pricing_type: 'package', service_duration_minutes: 2880, service_duration_unit: 'day', plan_duration_days: 3, plan_duration_nights: 2 },
        existing,
      ),
    ).toMatchObject({ plan_duration_days: 3, plan_duration_nights: 2 });
    expect(normalize({ name: 'Tour' }, existing)).not.toHaveProperty('plan_duration_days');
  });

  it('r2-P2-1: un plan con unidad NULL guardada (2880 min, 3 días) conserva 3 si el panel manda «minute»', () => {
    const existing = { service_pricing_type: 'package', service_duration_minutes: 2880, service_duration_unit: null };
    expect(
      normalize(
        { name: 'Tour', service_pricing_type: 'package', service_duration_minutes: 2880, service_duration_unit: 'minute', plan_duration_days: 3 },
        existing,
      ),
    ).toMatchObject({ plan_duration_days: 3 });
  });

  it('P1-3: cambiar la duración a 2 días deriva 2', () => {
    const existing = { service_pricing_type: 'package', service_duration_minutes: 4320, service_duration_unit: 'day' };
    expect(
      normalize({ service_duration_minutes: 2880, service_duration_unit: 'day', plan_duration_days: 3 }, existing),
    ).toMatchObject({ plan_duration_days: 2 });
  });

  it('S3: un paquete de 90 minutos no tiene días', () => {
    const dto = normalize({ service_pricing_type: 'package', service_duration_minutes: 90, service_duration_unit: 'minute' });
    expect(dto).toMatchObject({ plan_duration_days: null, plan_duration_nights: null });
    expect(
      normalize({ name: 'Masaje' }, { service_pricing_type: 'package', service_duration_minutes: 90, plan_duration_days: null }),
    ).not.toHaveProperty('plan_duration_days');
  });

  it('S8: un paquete de 2 días (unidad día) deriva 2', () => {
    expect(
      normalize({ service_pricing_type: 'package', service_duration_minutes: 2880, service_duration_unit: 'day' }),
    ).toMatchObject({ plan_duration_days: 2 });
  });

  it('QUI-1122: un paquete creado con 24 h se guarda en horas y toma 1 día', () => {
    const dto = normalize({ service_pricing_type: 'package', service_duration_minutes: 1440, service_duration_unit: 'hour' });
    expect(dto).toMatchObject({ service_duration_unit: 'hour', service_duration_minutes: 1440, plan_duration_days: 1 });
  });

  it('QUI-1122: un paquete creado con 48 h se guarda en horas y toma 2 días', () => {
    expect(
      normalize({ service_pricing_type: 'package', service_duration_minutes: 2880, service_duration_unit: 'hour' }),
    ).toMatchObject({ service_duration_unit: 'hour', service_duration_minutes: 2880, plan_duration_days: 2 });
  });

  it('QUI-1122: un paquete de 2880 min en minutos se guarda en minutos y toma 2 días', () => {
    expect(
      normalize({ service_pricing_type: 'package', service_duration_minutes: 2880, service_duration_unit: 'minute' }),
    ).toMatchObject({ service_duration_unit: 'minute', plan_duration_days: 2 });
  });

  it('QUI-1122: un paquete de 36 h no cambia de unidad', () => {
    const dto = normalize({ service_pricing_type: 'package', service_duration_minutes: 2160, service_duration_unit: 'hour' });
    expect(dto.service_duration_unit).toBe('hour');
  });

  it('QUI-1122: renombrar un paquete viejo de 2880 min (unidad NULL) no le cambia la unidad ni los días', () => {
    const existing = { service_pricing_type: 'package', service_duration_minutes: 2880, service_duration_unit: null, plan_duration_days: null };
    const dto = normalize({ name: 'Tour' }, existing);
    expect(dto).not.toHaveProperty('service_duration_unit');
    expect(dto).not.toHaveProperty('plan_duration_days');
  });

  it('QUI-1122: renombrar un paquete de 2880 min en minutos con 3 días guardados conserva unidad y días', () => {
    const existing = { service_pricing_type: 'package', service_duration_minutes: 2880, service_duration_unit: 'minute', plan_duration_days: 3 };
    const dto = normalize({ name: 'Tour' }, existing);
    expect(dto).not.toHaveProperty('service_duration_unit');
    expect(dto).not.toHaveProperty('plan_duration_days');
  });

  it('un servicio por sesión de 1440 min conserva minutos', () => {
    const dto = normalize({ service_pricing_type: 'per_session', service_duration_minutes: 1440, service_duration_unit: 'minute' });
    expect(dto.service_duration_unit).toBe('minute');
  });

  it('la regla de noches ≤ días se valida sobre el valor derivado', () => {
    const dto = normalize({ service_pricing_type: 'package', service_duration_minutes: 1440, plan_duration_days: 5, plan_duration_nights: 3 });
    expect(() => service.assertPlanFields(dto)).toThrow(expect.objectContaining({ errorCode: 'SERVICE_PLAN_017' }));
  });
});

/**
 * QUI-1090 (S4): la ficha y el POS publican `final_price` con el mismo cálculo
 * que el cobro: precio × horas para servicios por hora, impuestos encima.
 */
describe('ProductsService.calculateFinalPrice (QUI-1090 S4)', () => {
  const service = Object.create(ProductsService.prototype) as ProductsService;
  const iva19 = {
    is_inclusive: false,
    tax_categories: { is_inclusive: false, tax_rates: [{ rate: 0.19, is_inclusive: false }] },
  };
  const hourly = {
    base_price: '50000.00',
    is_on_sale: false,
    sale_price: null,
    product_type: 'service',
    service_pricing_type: 'per_hour',
    service_duration_minutes: 180,
    product_tax_assignments: [iva19],
  };

  it('servicio por hora de 3 h con base 50.000 → final 178.500 (150.000 + IVA)', () => {
    expect(service.calculateFinalPrice(hourly)).toBe(178500);
    expect(service.getEffectiveTaxRate(hourly)).toBeCloseTo(0.19, 10);
  });

  it('un producto normal no cambia', () => {
    expect(service.calculateFinalPrice({ ...hourly, product_type: 'physical' })).toBe(59500);
  });
});

/**
 * QUI-1090 (T4): la edición masiva (`ProductsBulkEditService.apply`) y la
 * importación (`ProductsBulkService`) escriben con `ProductsService.update/create`,
 * así que derivan los días con la misma regla (B2/S8). Se prueba el cableado de
 * `update()` con el payload que manda la edición masiva: solo la duración.
 */
describe('ProductsService.update — derivación de días desde edición masiva (QUI-1090 T4)', () => {
  const sentinel = new Error('stop-after-normalize');
  const run = async (changes: Record<string, unknown>, existing: Record<string, unknown>) => {
    const service = Object.create(ProductsService.prototype) as any;
    service.prisma = { products: { findFirst: jest.fn(async () => ({ id: 7, product_type: 'service', requires_station: false, ...existing })) } };
    service.logger = { error: jest.fn(), warn: jest.fn(), log: jest.fn() };
    let seen: Record<string, unknown> | undefined;
    service.assertPlanFields = (dto: Record<string, unknown>) => {
      seen = { ...dto };
      throw sentinel;
    };
    await expect(service.update(7, changes, { lean: true })).rejects.toBeDefined();
    return seen;
  };

  it('un paquete editado en lote a 2 días (2880 min) deriva plan_duration_days = 2', async () => {
    const dto = await run(
      { service_duration_minutes: 2880 },
      { service_pricing_type: 'package', service_duration_minutes: 60, service_duration_unit: null, plan_duration_days: null },
    );
    expect(dto).toMatchObject({ service_duration_minutes: 2880, plan_duration_days: 2 });
  });

  it('un paquete editado en lote a 90 min queda sin días (plan_duration_days = null)', async () => {
    const dto = await run(
      { service_duration_minutes: 90 },
      { service_pricing_type: 'package', service_duration_minutes: 60, service_duration_unit: 'minute', plan_duration_days: null },
    );
    expect(dto).toMatchObject({ plan_duration_days: null, plan_duration_nights: null });
  });
});

describe('plan_price_mode en el DTO de producto (S2)', () => {
  const errorsFor = async (cls: any, value: unknown) => {
    const dto = plainToInstance(cls, { name: 'Plan', base_price: 10, plan_price_mode: value });
    const errors = await validate(dto as object, { skipMissingProperties: true });
    return errors.filter((e) => e.property === 'plan_price_mode');
  };

  it.each([CreateProductDto, UpdateProductDto])('%p acepta per_group y per_person y rechaza otro valor', async (cls) => {
    expect(await errorsFor(cls, 'per_group')).toHaveLength(0);
    expect(await errorsFor(cls, 'per_person')).toHaveLength(0);
    expect(await errorsFor(cls, undefined)).toHaveLength(0);
    expect(await errorsFor(cls, 'tiers')).toHaveLength(1);
  });
});
