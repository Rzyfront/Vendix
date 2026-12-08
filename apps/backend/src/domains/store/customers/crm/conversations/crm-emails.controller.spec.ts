import {
  HEADERS_METADATA,
  HTTP_CODE_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';
import { PERMISSIONS_KEY } from '../../../../auth/decorators/permissions.decorator';
import {
  CrmEmailsController,
  CustomerCrmEmailsController,
} from './crm-emails.controller';

// The shared node_modules lacks nodemailer (plan D31): only the token is needed.
jest.mock('../../../../../email/email.service', () => ({
  EmailService: class EmailService {},
}));

/** Plan D6: no new permissions; read = inbox read, resend = inbox manage. */
describe('CrmEmailsController · permisos y cabeceras', () => {
  const metadata = (key: string, handler: keyof CrmEmailsController) =>
    Reflect.getMetadata(key, CrmEmailsController.prototype[handler]);

  it.each([
    ['list', 'store:crm_inbox:read'],
    ['stats', 'store:crm_inbox:read'],
    ['export', 'store:crm_inbox:read'],
    ['findOne', 'store:crm_inbox:read'],
    ['preview', 'store:crm_inbox:read'],
    ['attachmentUrl', 'store:crm_inbox:read'],
    ['resend', 'store:crm_inbox:manage'],
  ] as const)('%s exige %s', (handler, permission) => {
    expect(metadata(PERMISSIONS_KEY, handler)).toEqual([permission]);
  });

  it('reenviar responde 200: el correo ya salió', () => {
    expect(metadata(HTTP_CODE_METADATA, 'resend')).toBe(200);
  });

  it('la vista previa sale con CSP sandbox, nosniff y sin caché', () => {
    const headers = metadata(HEADERS_METADATA, 'preview') as Array<{
      name: string;
      value: string;
    }>;
    expect(headers).toEqual(
      expect.arrayContaining([
        { name: 'Content-Security-Policy', value: "sandbox; default-src 'none'" },
        { name: 'X-Content-Type-Options', value: 'nosniff' },
        { name: 'Cache-Control', value: 'no-store' },
      ]),
    );
  });

  it('stats y export se declaran antes de :messageId (si no, Nest los toma como id)', () => {
    const order = Object.getOwnPropertyNames(CrmEmailsController.prototype);
    expect(order.indexOf('stats')).toBeLessThan(order.indexOf('findOne'));
    expect(order.indexOf('export')).toBeLessThan(order.indexOf('findOne'));
    expect(metadata(PATH_METADATA, 'stats')).toBe('stats');
    expect(metadata(PATH_METADATA, 'export')).toBe('export');
  });

  it('export escribe el XLSX del servicio en la respuesta', async () => {
    const buffer = Buffer.from('xlsx');
    const service = {
      exportReport: jest.fn(async () => ({ buffer, filename: 'correos-enviados_2026-12-08.xlsx' })),
    };
    const res = { set: jest.fn(), end: jest.fn() };
    const controller = new CrmEmailsController(service as never, {} as never);
    await controller.export({ origin: 'campaign' }, res as never);
    expect(service.exportReport).toHaveBeenCalledWith({ origin: 'campaign' });
    expect(res.set).toHaveBeenCalledWith(
      expect.objectContaining({
        'Content-Disposition': 'attachment; filename="correos-enviados_2026-12-08.xlsx"',
      }),
    );
    expect(res.end).toHaveBeenCalledWith(buffer);
  });
});

describe('CustomerCrmEmailsController · ficha del cliente', () => {
  it('vive bajo store/customers/:customerId/crm/emails y exige store:crm_inbox:read', () => {
    expect(Reflect.getMetadata(PATH_METADATA, CustomerCrmEmailsController)).toBe(
      'store/customers/:customerId/crm/emails',
    );
    expect(
      Reflect.getMetadata(PERMISSIONS_KEY, CustomerCrmEmailsController.prototype.list),
    ).toEqual(['store:crm_inbox:read']);
  });

  it('pasa el cliente de la ruta y responde paginado', async () => {
    const page = { data: [{ id: 1 }], total: 1, page: 1, limit: 25 };
    const service = { listForCustomer: jest.fn(async () => page) };
    const response = { paginated: jest.fn(() => 'ok') };
    const controller = new CustomerCrmEmailsController(service as never, response as never);
    await expect(controller.list(4, { limit: 25 })).resolves.toBe('ok');
    expect(service.listForCustomer).toHaveBeenCalledWith(4, { limit: 25 });
    expect(response.paginated).toHaveBeenCalledWith([{ id: 1 }], 1, 1, 25);
  });
});
