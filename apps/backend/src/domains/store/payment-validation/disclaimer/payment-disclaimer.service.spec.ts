import 'reflect-metadata';
import { RequestContextService } from '@common/context/request-context.service';
import { PERMISSIONS_KEY } from '../../../auth/decorators/permissions.decorator';
import { PAYMENT_DISCLAIMER, PAYMENT_DISCLAIMER_TEXT } from './payment-disclaimer';
import { PaymentDisclaimerController } from './payment-disclaimer.controller';
import { PaymentDisclaimerService } from './payment-disclaimer.service';

const STORE = 7;
const { version } = PAYMENT_DISCLAIMER;

/**
 * QUI-1464 — como dueño, quiero saber hasta dónde responde Vendix y que quede
 * guardado que lo acepté, para usar la validación automática sin sorpresas.
 */
describe('PaymentDisclaimerService (QUI-1464)', () => {
  let settings: { enabled: boolean; mode: string } | null;
  let acceptance: { accepted_at: Date; accepted_by_user_id: number } | null;
  let db: any;
  let audit: { log: jest.Mock };
  let notifications: { createAndBroadcast: jest.Mock };
  let service: PaymentDisclaimerService;

  const run = <T>(fn: () => Promise<T>) =>
    RequestContextService.run({ store_id: STORE, organization_id: 1, user_id: 9, is_super_admin: false, is_owner: true }, fn);

  beforeEach(() => {
    settings = { enabled: true, mode: 'auto' };
    acceptance = null;
    db = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      $transaction: jest.fn((fn: any) => fn(db)),
      payment_disclaimer_acceptances: {
        findFirst: jest.fn(async () => acceptance),
        createMany: jest.fn(async () => {
          acceptance = { accepted_at: new Date('2027-06-20T15:00:00Z'), accepted_by_user_id: 9 };
          return { count: 1 };
        }),
      },
      payment_assistant_settings: {
        findFirst: jest.fn(async () => settings),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      users: { findMany: jest.fn().mockResolvedValue([{ first_name: 'Ana', last_name: 'Prueba' }]) },
      notifications: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    audit = { log: jest.fn().mockResolvedValue(undefined) };
    notifications = { createAndBroadcast: jest.fn().mockResolvedValue(null) };
    service = new PaymentDisclaimerService(db, audit as any, notifications as any);
  });

  it('el texto es el que aprobó Rafael; si cambia hay que subir la versión', () => {
    expect(version).toBe(1);
    expect(PAYMENT_DISCLAIMER_TEXT).toBe(
      'El asistente te ayuda a decidir. Usa inteligencia artificial y compara los datos de tu banco con los de la venta. ' +
        'La decisión final es tuya: Vendix no se hace responsable por pagos validados de forma incorrecta.',
    );
  });

  it.each([
    ['automática activa sin aceptar', { enabled: true, mode: 'auto' }, true],
    ['solo sugiere', { enabled: true, mode: 'indicator' }, false],
    ['asistente apagado', { enabled: false, mode: 'auto' }, false],
    ['tienda nueva', null, false],
  ])('solo pide aceptar a quien tiene la automática: %s', async (_name, current, pending) => {
    settings = current;
    expect(await run(() => service.get())).toMatchObject({ version, terms_path: '/legal/terminos', acceptance: null, pending });
  });

  it('aceptar guarda quién, qué versión y el texto, y la automática cuenta desde ahora', async () => {
    const out = await run(() => service.accept(version));
    expect(db.payment_disclaimer_acceptances.createMany).toHaveBeenCalledWith({
      data: [{ store_id: STORE, version, text: PAYMENT_DISCLAIMER_TEXT, accepted_by_user_id: 9 }],
      skipDuplicates: true,
    });
    expect(db.payment_assistant_settings.updateMany).toHaveBeenCalledWith({
      where: { store_id: STORE, mode: 'auto' },
      data: { auto_enabled_at: expect.any(Date), auto_enabled_by_user_id: 9 },
    });
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'payment_assistant.disclaimer_accepted', newValues: { version } }));
    expect(out).toMatchObject({ pending: false, acceptance: { accepted_at: '2027-06-20T15:00:00.000Z', accepted_by: 'Ana Prueba' } });

    // Aceptarlo otra vez no mueve la fecha ni deja otro registro.
    await run(() => service.accept(version));
    expect(db.payment_assistant_settings.updateMany).toHaveBeenCalledTimes(1);
    expect(audit.log).toHaveBeenCalledTimes(1);
  });

  it('aceptar una versión que ya no es la vigente no guarda nada', async () => {
    await expect(run(() => service.accept(version - 1))).rejects.toMatchObject({ errorCode: 'PAYVAL_DISCLAIMER_REQUIRED' });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('avisa una sola vez que quedó en pausa; un fallo del aviso no frena el barrido y se reintenta', async () => {
    notifications.createAndBroadcast.mockRejectedValueOnce(new Error('x'));
    await run(() => service.notifyPaused());
    await run(() => service.notifyPaused());
    await run(() => service.notifyPaused());
    expect(notifications.createAndBroadcast).toHaveBeenCalledTimes(2);
    // Sin `rethrow`, el fallo volvería como `null` y el aviso no se reintentaría.
    expect(notifications.createAndBroadcast.mock.calls[0][5]).toMatchObject({ rethrow: true });
    expect(notifications.createAndBroadcast.mock.calls[0][4]).toEqual({ route: '/admin/payments/assistant', disclaimer_version: version });

    // Otro servidor ya lo había avisado.
    db.notifications.findFirst.mockResolvedValue({ id: 1 });
    notifications.createAndBroadcast.mockClear();
    await run(() => new PaymentDisclaimerService(db, audit as any, notifications as any).notifyPaused());
    expect(notifications.createAndBroadcast).not.toHaveBeenCalled();
  });

  it('verlo pide ver pagos; aceptarlo pide validarlos', () => {
    const { prototype } = PaymentDisclaimerController;
    expect(Reflect.getMetadata(PERMISSIONS_KEY, prototype.get)).toEqual(['store:payments:view']);
    expect(Reflect.getMetadata(PERMISSIONS_KEY, prototype.accept)).toEqual(['store:payments:validate']);
  });
});
