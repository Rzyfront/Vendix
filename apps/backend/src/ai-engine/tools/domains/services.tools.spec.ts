import { ConflictException } from '@nestjs/common';
import { createServiceTools, ServiceToolDeps } from './services.tools';
import { RegisteredTool } from '../interfaces/tool.interface';

/**
 * Contrato de `manage_service`: validación legible sin tocar servicios en los
 * rechazos, camino feliz con servicios mockeados, permisos y confirmación.
 */
describe('services.tools · manage_service', () => {
  const STORE_ID = 7;
  const CONTEXT = { store_id: STORE_ID, user_id: 9 };

  function baseDeps() {
    return {
      productsService: {
        findOne: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      } as any,
      providersService: {
        findOne: jest.fn(),
        assignService: jest.fn(),
        getProvidersForService: jest.fn().mockResolvedValue([]),
      } as any,
      servicePlansService: {
        replacePaxPrices: jest.fn(),
        getPlan: jest.fn(),
      } as any,
    } satisfies ServiceToolDeps;
  }

  function build(deps = baseDeps()) {
    const tools = createServiceTools(deps);
    const tool = tools.find((t) => t.name === 'manage_service') as RegisteredTool;
    return {
      deps,
      tools,
      tool,
      preview: (args: Record<string, any>) => tool.preview!(args, CONTEXT as any),
      run: async (args: Record<string, any>) =>
        JSON.parse(await tool.handler!(args, CONTEXT as any)),
    };
  }

  const SERVICE_ROW = {
    id: 21,
    name: 'Masaje relajante',
    product_type: 'service',
    requires_booking: true,
    booking_mode: 'provider_required',
    service_duration_minutes: 60,
    service_pricing_type: 'per_session',
  };

  describe('registro', () => {
    it('expone manage_service, manage_service_plan y get_service_plan', () => {
      const { tools } = build();
      expect(tools.map((t) => t.name)).toEqual([
        'manage_service',
        'manage_service_plan',
        'get_service_plan',
      ]);
    });

    it('manage_service es escritura con confirmación y permisos AND fail-closed', () => {
      const { tool } = build();
      expect(tool.requiresConfirmation).toBe(true);
      expect(tool.readOnly).toBeFalsy();
      expect(typeof tool.preview).toBe('function');
      expect(tool.domain).toBe('reservations');
      expect(tool.requiredPermissions).toEqual([
        'store:products:create',
        'store:products:update',
        'store:reservations:update',
      ]);
      expect(tool.parameters.required).toEqual(['action']);
    });
  });

  describe('validación', () => {
    it('rechaza una acción inexistente con los valores válidos', async () => {
      const { deps, preview } = build();
      const result = await preview({ action: 'delete' });
      expect(result.status).toBe('error');
      expect(result.message).toContain('create, update');
      expect(deps.productsService.create).not.toHaveBeenCalled();
    });

    it('rechaza booking_mode inválido explicando las opciones reales', async () => {
      const { deps, run } = build();
      const answer = await run({
        action: 'create',
        name: 'Tour',
        base_price: 100,
        booking_mode: 'any',
      });
      expect(answer.error).toContain('booking_mode "any" no existe');
      expect(answer.error).toContain('provider_required, free_booking');
      expect(deps.productsService.create).not.toHaveBeenCalled();
    });

    it('rechaza duración <= 0', async () => {
      const { deps, run } = build();
      const answer = await run({
        action: 'create',
        name: 'Tour',
        base_price: 100,
        duration_minutes: 0,
      });
      expect(answer.error).toContain('mayor que 0');
      expect(deps.productsService.create).not.toHaveBeenCalled();
    });

    it('rechaza create sin precio', async () => {
      const { run } = build();
      const answer = await run({ action: 'create', name: 'Tour' });
      expect(answer.error).toContain('base_price');
    });

    it('rechaza editar un producto que no es servicio', async () => {
      const { deps, preview } = build();
      deps.productsService.findOne.mockResolvedValue({
        id: 5,
        name: 'Coca Cola',
        product_type: 'physical',
      });
      const result = await preview({ action: 'update', product_id: 5, duration_minutes: 30 });
      expect(result.status).toBe('error');
      expect(result.message).toContain('no es un servicio');
      expect(result.message).toContain('update_product');
    });

    it('rechaza plan combinado con otro tipo de cobro', async () => {
      const { run } = build();
      const answer = await run({
        action: 'create',
        name: 'Tour',
        base_price: 0,
        service_pricing_type: 'per_hour',
        plan: { duration_days: 3 },
      });
      expect(answer.error).toContain('package');
    });

    it('rechaza un prestador inexistente sin escribir', async () => {
      const { deps, run } = build();
      deps.providersService.findOne.mockRejectedValue(new Error('no existe'));
      const answer = await run({
        action: 'create',
        name: 'Tour',
        base_price: 10,
        provider_ids: [99],
      });
      expect(answer.error).toContain('prestador 99');
      expect(deps.productsService.create).not.toHaveBeenCalled();
    });
  });

  describe('camino feliz', () => {
    it('create: servicio de 3 días en modo Plan por persona con prestador', async () => {
      const { deps, preview, run } = build();
      deps.providersService.findOne.mockResolvedValue({ id: 4, display_name: 'Guía Ana' });
      deps.productsService.create.mockResolvedValue({ id: 77, name: 'Tour Eje Cafetero' });
      const args = {
        action: 'create',
        name: 'Tour Eje Cafetero',
        base_price: 900000,
        duration: 3,
        duration_unit: 'day',
        provider_ids: [4],
        plan: {
          duration_days: 3,
          duration_nights: 2,
          departure_mode: 'fixed',
          price_mode: 'per_person',
        },
      };

      const result = await preview(args);
      expect(result.status).toBe('ok');
      const fields = result.changes.map((c: any) => c.field);
      expect(fields).toEqual(
        expect.arrayContaining([
          'name',
          'service_duration_minutes',
          'service_pricing_type',
          'plan_duration_days',
          'plan_departure_mode',
          'plan_price_mode',
          'provider_ids',
        ]),
      );

      const answer = await run(args);
      expect(deps.productsService.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Tour Eje Cafetero',
          product_type: 'service',
          requires_booking: true,
          service_duration_minutes: 4320,
          service_duration_unit: 'day',
          service_pricing_type: 'package',
          plan_duration_days: 3,
          plan_duration_nights: 2,
          plan_departure_mode: 'fixed',
          plan_price_mode: 'per_person',
        }),
      );
      expect(deps.servicePlansService.replacePaxPrices).not.toHaveBeenCalled();
      expect(deps.providersService.assignService).toHaveBeenCalledWith(4, 77);
      expect(answer.data.product_id).toBe(77);
      expect(answer.next_step).toContain('manage_service_plan');
    });

    it('create con provider_required sin prestadores: avisa en vez de callar', async () => {
      const { preview } = build();
      const result = await preview({
        action: 'create',
        name: 'Corte',
        base_price: 30000,
        duration_minutes: 45,
      });
      expect(result.status).toBe('warning');
      expect(result.message).toContain('provider_ids');
    });

    it('update PATCH: solo cambia lo enviado y asigna idempotente', async () => {
      const { deps, preview, run } = build();
      deps.productsService.findOne.mockResolvedValue(SERVICE_ROW);
      deps.providersService.findOne.mockResolvedValue({ id: 3, display_name: 'Andrés' });
      deps.providersService.assignService.mockRejectedValue(
        new ConflictException('El proveedor ya tiene asignado este servicio'),
      );
      const args = {
        action: 'update',
        product_id: 21,
        duration_minutes: 90,
        booking_mode: 'free_booking',
        provider_ids: [3],
      };

      const result = await preview(args);
      expect(result.status).toBe('ok');
      expect(result.changes).toEqual(
        expect.arrayContaining([
          { field: 'service_duration_minutes', label: 'Duración (minutos)', from: 60, to: 90 },
          { field: 'booking_mode', label: 'Modo de reserva', from: 'provider_required', to: 'free_booking' },
        ]),
      );

      const answer = await run(args);
      expect(deps.productsService.update).toHaveBeenCalledWith(
        21,
        expect.objectContaining({ service_duration_minutes: 90, booking_mode: 'free_booking' }),
        { lean: true },
      );
      const dto = deps.productsService.update.mock.calls[0][1];
      expect(dto.name).toBeUndefined();
      expect(answer.data.prestadores).toEqual({ asignados: [], ya_asignados: [3], fallidos: [] });
    });

    it('update con un prestador ya asignado y nada más → nada que cambiar', async () => {
      const { deps, run } = build();
      deps.productsService.findOne.mockResolvedValue(SERVICE_ROW);
      deps.providersService.findOne.mockResolvedValue({ id: 3, display_name: 'Andrés' });
      deps.providersService.getProvidersForService.mockResolvedValue([{ id: 3 }]);
      const answer = await run({ action: 'update', product_id: 21, provider_ids: [3] });
      expect(answer.error).toContain('No hay nada que cambiar');
      expect(deps.productsService.update).not.toHaveBeenCalled();
    });

    it('update solo de prestadores no reescribe el producto', async () => {
      const { deps, run } = build();
      deps.productsService.findOne.mockResolvedValue(SERVICE_ROW);
      deps.providersService.findOne.mockResolvedValue({ id: 8, display_name: 'Luz' });
      deps.providersService.assignService.mockResolvedValue({});
      const answer = await run({ action: 'update', product_id: 21, provider_ids: [8] });
      expect(deps.productsService.update).not.toHaveBeenCalled();
      expect(deps.providersService.assignService).toHaveBeenCalledWith(8, 21);
      expect(answer.data.campos).toEqual(['provider_ids']);
    });

    it('duration_minutes guarda la unidad en minutos', async () => {
      const { deps, run } = build();
      deps.productsService.findOne.mockResolvedValue({ ...SERVICE_ROW, service_duration_unit: 'day' });
      await run({ action: 'update', product_id: 21, duration_minutes: 90 });
      expect(deps.productsService.update.mock.calls[0][1]).toEqual(
        expect.objectContaining({ service_duration_minutes: 90, service_duration_unit: 'minute' }),
      );
    });

    describe('QUI-1122 · duración = número entero ≥ 1 + unidad, sin conversiones', () => {
      it('2 + hour guarda 120 minutos con la unidad hour', async () => {
        const { deps, run } = build();
        deps.productsService.findOne.mockResolvedValue({ ...SERVICE_ROW });
        await run({ action: 'update', product_id: 21, duration: 2, duration_unit: 'hour' });
        expect(deps.productsService.update.mock.calls[0][1]).toEqual(
          expect.objectContaining({ service_duration_minutes: 120, service_duration_unit: 'hour' }),
        );
      });

      it.each([1.5, '1,5', '1.5', 0])('rechaza duration %p con el mensaje en español y no escribe', async (duration) => {
        const { deps, run } = build();
        deps.productsService.findOne.mockResolvedValue({ ...SERVICE_ROW });
        const answer = await run({ action: 'update', product_id: 21, duration, duration_unit: 'hour' });
        expect(answer.error).toContain('La duración debe ser un número entero mayor que 0');
        expect(deps.productsService.update).not.toHaveBeenCalled();
      });

      it('rechaza duration_minutes con decimales en vez de redondearlo', async () => {
        const { deps, run } = build();
        const answer = await run({ action: 'create', name: 'Masaje', base_price: 100, duration_minutes: 90.5 });
        expect(answer.error).toContain('La duración debe ser un número entero mayor que 0');
        expect(deps.productsService.create).not.toHaveBeenCalled();
      });
    });

    it('estación con tarifa por tiempo sin booking_mode no avisa falta de prestador', async () => {
      const { preview } = build();
      const result = await preview({
        action: 'create',
        name: 'Cancha sintética',
        base_price: 0,
        duration_minutes: 60,
        requires_station: true,
        rental_pricing_mode: 'station_rate',
      });
      expect(result.status).toBe('ok');
    });

    it('S16: pax_prices ya no existe: mensaje claro y no escribe nada', async () => {
      const { deps, preview, run } = build();
      const args = {
        action: 'create',
        name: 'Tour',
        base_price: 10,
        booking_mode: 'free_booking',
        plan: { price_mode: 'per_group', pax_prices: [{ min_pax: 1, max_pax: 4, price: 10 }] },
      };
      const result = await preview(args);
      expect(result.status).toBe('error');
      expect(result.message).toContain('plan.pax_prices ya no existe');
      expect(result.message).toContain('plan.price_mode');
      const answer = await run(args);
      expect(answer.error).toContain('pax_prices ya no existe');
      expect(deps.productsService.create).not.toHaveBeenCalled();
    });

    it('S16: plan.price_mode inválido se rechaza con los valores válidos', async () => {
      const { run } = build();
      const answer = await run({ action: 'create', name: 'Tour', base_price: 10, plan: { price_mode: 'tiers' } });
      expect(answer.error).toContain('per_group, per_person');
    });

    it('S16: paquete por horas (3 h) es válido sin días ni noches y guarda price_mode', async () => {
      const { deps, preview, run } = build();
      deps.productsService.create.mockResolvedValue({ id: 91 });
      const args = {
        action: 'create',
        name: 'Pasa Día',
        base_price: 100000,
        booking_mode: 'free_booking',
        duration: 3,
        duration_unit: 'hour',
        plan: { price_mode: 'per_person', min_pax: 2, max_pax: 10 },
      };
      const result = await preview(args);
      expect(result.status).toBe('ok');
      expect(result.changes.map((c: any) => c.field)).not.toContain('plan_duration_days');
      await run(args);
      expect(deps.productsService.create).toHaveBeenCalledWith(
        expect.objectContaining({ service_duration_minutes: 180, service_pricing_type: 'package', plan_price_mode: 'per_person' }),
      );
    });

    it('QUI-1122: paquete de 48 h se guarda en horas (2 días); uno de 36 h sigue en horas', async () => {
      const { deps, run } = build();
      deps.productsService.create.mockResolvedValue({ id: 92 });
      const base = {
        action: 'create',
        name: 'Tour',
        base_price: 100000,
        booking_mode: 'free_booking',
        duration_unit: 'hour',
        plan: { price_mode: 'per_person' },
      };
      await run({ ...base, duration: 48 });
      expect(deps.productsService.create).toHaveBeenLastCalledWith(
        expect.objectContaining({ service_duration_minutes: 2880, service_duration_unit: 'hour', plan_duration_days: 2 }),
      );
      await run({ ...base, duration: 36 });
      expect(deps.productsService.create).toHaveBeenLastCalledWith(
        expect.objectContaining({ service_duration_minutes: 2160, service_duration_unit: 'hour' }),
      );
    });

    it('S16: un paquete por horas rechaza plan.duration_days y duration_nights explícitos', async () => {
      const { run } = build();
      const answer = await run({
        action: 'create',
        name: 'Pasa Día',
        base_price: 100000,
        booking_mode: 'free_booking',
        duration: 3,
        duration_unit: 'hour',
        plan: { duration_days: 2, duration_nights: 1 },
      });
      expect(answer.error).toContain('dura menos de un día');
    });

    it('update sin cambios reales → error legible, sin escribir', async () => {
      const { deps, run } = build();
      deps.productsService.findOne.mockResolvedValue(SERVICE_ROW);
      const answer = await run({ action: 'update', product_id: 21, duration_minutes: 60 });
      expect(answer.error).toContain('No hay nada que cambiar');
      expect(deps.productsService.update).not.toHaveBeenCalled();
    });

    it('el error del servicio vuelve como {error, next_step}', async () => {
      const { deps, run } = build();
      deps.productsService.create.mockRejectedValue(new Error('Las consultas requieren reserva previa'));
      const answer = await run({
        action: 'create',
        name: 'Consulta',
        base_price: 10,
        booking_mode: 'free_booking',
      });
      expect(answer.error).toContain('Las consultas requieren reserva previa');
      expect(answer.next_step).toBeTruthy();
    });
  });

  describe('QUI-1090 · rediseño de servicios', () => {
    const PACKAGE_ROW = {
      id: 77,
      name: 'Tour Eje Cafetero',
      product_type: 'service',
      requires_booking: true,
      booking_mode: 'free_booking',
      service_pricing_type: 'package',
      service_duration_minutes: 4320,
      service_duration_unit: 'day',
      plan_duration_days: 3,
      plan_duration_nights: 2,
    };

    it('por hora: la vista previa y la respuesta traen base × horas', async () => {
      const { deps, preview, run } = build();
      deps.productsService.create.mockResolvedValue({ id: 30 });
      const args = {
        action: 'create',
        name: 'Alquiler de cancha',
        base_price: 50000,
        service_pricing_type: 'per_hour',
        duration: 3,
        duration_unit: 'hour',
        booking_mode: 'free_booking',
      };

      const result = await preview(args);
      expect(result.status).toBe('ok');
      expect(result.message).toContain('50000 × 3 h = 150000');

      const answer = await run(args);
      expect(answer.data.precio).toEqual(
        expect.objectContaining({
          tipo_de_cobro: 'per_hour',
          precio_base_sin_impuestos: 50000,
          horas_cobradas: 3,
          precio_total_sin_impuestos: 150000,
        }),
      );
    });

    it('por sesión: cobra el base sin importar la duración', async () => {
      const { deps, run } = build();
      deps.productsService.findOne.mockResolvedValue({ ...SERVICE_ROW, base_price: 50000, service_duration_minutes: 180 });
      const answer = await run({ action: 'update', product_id: 21, base_price: 60000 });
      expect(answer.data.precio.precio_total_sin_impuestos).toBe(60000);
      expect(answer.data.precio.regla).toContain('Por sesión');
    });

    it('hora de llegada: guarda HH:mm, null la quita y rechaza formatos inválidos', async () => {
      const { deps, run } = build();
      deps.productsService.findOne.mockResolvedValue(PACKAGE_ROW);

      await run({ action: 'update', product_id: 77, service_arrival_time: '08:00' });
      expect(deps.productsService.update).toHaveBeenLastCalledWith(
        77,
        expect.objectContaining({ service_arrival_time: '08:00' }),
        { lean: true },
      );

      deps.productsService.findOne.mockResolvedValue({ ...PACKAGE_ROW, service_arrival_time: '08:00' });
      await run({ action: 'update', product_id: 77, service_arrival_time: null });
      expect(deps.productsService.update).toHaveBeenLastCalledWith(
        77,
        expect.objectContaining({ service_arrival_time: null }),
        { lean: true },
      );

      const bad = await run({ action: 'update', product_id: 77, service_arrival_time: '8am' });
      expect(bad.error).toContain('HH:mm');
      expect(deps.productsService.update).toHaveBeenCalledTimes(2);
    });

    it('cambia booking_mode a reserva libre sin pedir prestadores', async () => {
      const { deps, preview, run } = build();
      deps.productsService.findOne.mockResolvedValue(SERVICE_ROW);
      const args = { action: 'update', product_id: 21, booking_mode: 'free_booking' };

      const result = await preview(args);
      expect(result.status).toBe('ok');
      expect(result.message).toContain('Reserva libre');

      await run(args);
      expect(deps.productsService.update).toHaveBeenCalledWith(
        21,
        expect.objectContaining({ booking_mode: 'free_booking' }),
        { lean: true },
      );
    });

    it('días del paquete: salen de la duración y rechaza días que no cuadran', async () => {
      const { deps, preview, run } = build();
      deps.productsService.findOne.mockResolvedValue(PACKAGE_ROW);

      const derived = await preview({ action: 'update', product_id: 77, duration: 2, duration_unit: 'day' });
      expect(derived.changes).toContainEqual(
        expect.objectContaining({ field: 'plan_duration_days', from: 3, to: 2 }),
      );

      const mismatch = await run({
        action: 'update',
        product_id: 77,
        duration: 2,
        duration_unit: 'day',
        plan: { duration_days: 3, duration_nights: 1 },
      });
      expect(mismatch.error).toContain('salen de la duración del servicio');
      expect(deps.productsService.update).not.toHaveBeenCalled();
    });

    it('r2-P1-A: renombrar un plan de 2880 min con 3 días no toca los días', async () => {
      const { deps, preview, run } = build();
      deps.productsService.findOne.mockResolvedValue({ ...PACKAGE_ROW, service_duration_minutes: 2880 });
      const args = { action: 'update', product_id: 77, name: 'Tour Cocora' };

      const result = await preview(args);
      expect(result.status).toBe('ok');
      expect(result.changes.map((c: any) => c.field)).toEqual(['name']);

      await run(args);
      const dto = deps.productsService.update.mock.calls[0][1];
      expect(dto).toMatchObject({ name: 'Tour Cocora' });
      expect(dto).not.toHaveProperty('plan_duration_days');
    });

    it('r2-P1-A: cambiar la duración a 2 días deriva 2', async () => {
      const { deps, run } = build();
      deps.productsService.findOne.mockResolvedValue({ ...PACKAGE_ROW, service_duration_unit: null });
      await run({ action: 'update', product_id: 77, duration: 2, duration_unit: 'day' });
      expect(deps.productsService.update).toHaveBeenCalledWith(
        77,
        expect.objectContaining({ service_duration_minutes: 2880, plan_duration_days: 2 }),
        { lean: true },
      );
    });

    it('rechaza noches > días antes de aprobar', async () => {
      const { deps, preview } = build();
      deps.productsService.findOne.mockResolvedValue(PACKAGE_ROW);
      const result = await preview({ action: 'update', product_id: 77, plan: { duration_nights: 4 } });
      expect(result.status).toBe('error');
      expect(result.message).toContain('no pueden superar sus días');
    });
  });
});
