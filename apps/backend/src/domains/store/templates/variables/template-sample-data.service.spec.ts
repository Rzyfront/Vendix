import { RequestContextService } from '@common/context/request-context.service';
import { TemplateSampleDataService } from './template-sample-data.service';
import { buildEmailVariableCatalog, buildWhatsappVariableCatalog, catalogKeys } from './message-variables.catalog';
import { TemplateVariablesController } from './template-variables.controller';

/**
 * QUI-1199 (D93) · Datos de ejemplo elegibles.
 *
 * Como dueño que edita una plantilla de WhatsApp o de correo en Configuración →
 * Plantillas, quiero elegir una orden o un cliente reales de mi tienda y ver la
 * vista previa con sus datos (y los productos de la orden), o dejar los
 * ejemplos de demostración, para comprobar cómo le llegará el mensaje.
 *
 * Pasos en pantalla: abrir una plantilla → «Datos de ejemplo» → «Datos reales»
 * → elegir la orden: el mensaje muestra el número, el total y los productos.
 */
describe('TemplateSampleDataService (QUI-1199 D93)', () => {
  const build = (permissions: string[] = ['store:templates:read', 'store:customers:read', 'store:orders:read']) => {
    const tokens = {
      assertOrderOfStore: jest.fn().mockResolvedValue(undefined),
      resolve: jest.fn().mockResolvedValue({}),
    };
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 2, organization_id: 1, user_id: 5, permissions } as never);
    return { service: new TemplateSampleDataService(tokens as never), tokens };
  };
  afterEach(() => jest.restoreAllMocks());

  it('WhatsApp: without a customer or an order every value is the example of the catalog', async () => {
    const { service, tokens } = build();

    const { values } = await service.sample({ channel: 'whatsapp' });

    expect(tokens.resolve).not.toHaveBeenCalled();
    const catalog = buildWhatsappVariableCatalog();
    expect(new Set(Object.keys(values))).toEqual(catalogKeys(catalog));
    expect(values['customer.first_name']).toBe('María');
    expect(values['order.items_summary']).toBe('2 × Camiseta, 1 × Gorra');
  });

  it('WhatsApp: a real order fills order, items and customer; what has no value keeps the example', async () => {
    const { service, tokens } = build();
    tokens.resolve.mockResolvedValue({
      customer: { first_name: 'Laura', email: '' },
      order: { number: 'ORD-77', items_summary: '1 × Taza', payment_method: 'Efectivo' },
      store: { name: 'Mi tienda' },
    });

    const { values } = await service.sample({ channel: 'whatsapp', order_id: 77 });

    expect(tokens.assertOrderOfStore).toHaveBeenCalledWith(2, 77);
    expect(tokens.resolve).toHaveBeenCalledWith(2, { customer_id: undefined, order_id: 77 });
    expect(values).toMatchObject({
      'customer.first_name': 'Laura',
      'order.number': 'ORD-77',
      'order.items_summary': '1 × Taza',
      // r4 H13: listed under «Pago», still read from the order.
      'order.payment_method': 'Efectivo',
      'store.name': 'Mi tienda',
      // Empty real value: the example stays.
      'customer.email': 'maria@correo.com',
      // Not resolved at all: the example stays.
      'order.carrier': 'Servientrega',
    });
  });

  it('an explicit customer is passed together with the order (the resolver gives it priority)', async () => {
    const { service, tokens } = build();

    await service.sample({ channel: 'whatsapp', order_id: 77, customer_id: 31 });

    expect(tokens.resolve).toHaveBeenCalledWith(2, { customer_id: 31, order_id: 77 });
  });

  it('a customer alone does not need an order', async () => {
    const { service, tokens } = build();
    tokens.resolve.mockResolvedValue({ customer: { first_name: 'Ana' } });

    const { values } = await service.sample({ channel: 'email', customer_id: 31 });

    expect(tokens.assertOrderOfStore).not.toHaveBeenCalled();
    expect(values['customer.first_name']).toBe('Ana');
    expect(new Set(Object.keys(values))).toEqual(catalogKeys(buildEmailVariableCatalog()));
  });

  it('an order of another store is a 404 and resolves nothing', async () => {
    const { service, tokens } = build();
    tokens.assertOrderOfStore.mockRejectedValue(
      Object.assign(new Error('Order not found'), { errorCode: 'ORD_FIND_001' }),
    );

    await expect(service.sample({ channel: 'whatsapp', order_id: 999 })).rejects.toMatchObject({
      errorCode: 'ORD_FIND_001',
    });
    expect(tokens.resolve).not.toHaveBeenCalled();
  });

  describe('permissions per channel', () => {
    it('the module permission opens both channels', async () => {
      const { service } = build(['store:templates:read']);
      await expect(service.sample({ channel: 'whatsapp' })).resolves.toHaveProperty('values');
      await expect(service.sample({ channel: 'email' })).resolves.toHaveProperty('values');
    });

    it('an old permission opens only its own channel', async () => {
      const email = build(['store:email_templates:read']);
      await expect(email.service.sample({ channel: 'email' })).resolves.toHaveProperty('values');
      await expect(email.service.sample({ channel: 'whatsapp' })).rejects.toMatchObject({ errorCode: 'AUTH_PERM_001' });

      const whatsapp = build(['store:social_sales:read']);
      await expect(whatsapp.service.sample({ channel: 'whatsapp' })).resolves.toHaveProperty('values');
      await expect(whatsapp.service.sample({ channel: 'email' })).rejects.toMatchObject({ errorCode: 'AUTH_PERM_001' });
    });

    it('without any template permission it is denied', async () => {
      const { service, tokens } = build(['store:orders:read']);
      await expect(service.sample({ channel: 'email', order_id: 1 })).rejects.toMatchObject({ errorCode: 'AUTH_PERM_001' });
      expect(tokens.assertOrderOfStore).not.toHaveBeenCalled();
    });
  });

  it('is routed as POST store/templates/variables/sample with the read permissions of the module', () => {
    expect(Reflect.getMetadata('path', TemplateVariablesController)).toBe('store/templates/variables');
    const handler = TemplateVariablesController.prototype.sample;
    expect(Reflect.getMetadata('path', handler)).toBe('sample');
    expect(Reflect.getMetadata('method', handler)).toBe(1); // RequestMethod.POST
    expect(Reflect.getMetadata('permissions', handler)).toEqual(
      expect.arrayContaining(['store:templates:read', 'store:email_templates:read', 'store:social_sales:read']),
    );
  });

  describe('r4 H5 · datos reales solo con el permiso de esos datos', () => {
    it('un cliente real sin store:customers:read responde 403 y no lee nada', async () => {
      const { service, tokens } = build(['store:templates:read', 'store:orders:read']);

      const error: any = await service.sample({ channel: 'email', customer_id: 31 }).catch((e) => e);

      expect(error.errorCode).toBe('AUTH_PERM_001');
      expect(error.getStatus()).toBe(403);
      expect(tokens.resolve).not.toHaveBeenCalled();
    });

    it('una orden real sin store:orders:read responde 403 y no lee nada', async () => {
      const { service, tokens } = build(['store:templates:read', 'store:customers:read']);

      const error: any = await service.sample({ channel: 'whatsapp', order_id: 77 }).catch((e) => e);

      expect(error.errorCode).toBe('AUTH_PERM_001');
      expect(error.getStatus()).toBe(403);
      expect(tokens.assertOrderOfStore).not.toHaveBeenCalled();
      expect(tokens.resolve).not.toHaveBeenCalled();
    });

    it('sin cliente ni orden basta el permiso de plantillas: solo ejemplos del catálogo', async () => {
      const { service, tokens } = build(['store:templates:read']);

      await expect(service.sample({ channel: 'email' })).resolves.toEqual({ values: expect.any(Object) });
      expect(tokens.resolve).not.toHaveBeenCalled();
    });
  });
});
