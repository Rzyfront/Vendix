import { RequestContextService } from '@common/context/request-context.service';
import { PaymentAssistantSettingsService } from './payment-assistant-settings.service';
import { PaymentDisclaimerService } from '../disclaimer/payment-disclaimer.service';
import { PAYMENT_DISCLAIMER, PAYMENT_DISCLAIMER_TEXT } from '../disclaimer/payment-disclaimer';
import { SUPPORTED_BANKS } from '../payment-validation.types';

const STORE_ID = 7;
const ORG_ID = 1;
const USER_ID = 9;
/** Lo que manda la pantalla cuando la persona acepta. */
const ACCEPTED = { acknowledge_auto_risk: true, disclaimer_version: PAYMENT_DISCLAIMER.version };
const DAY = 24 * 60 * 60 * 1000;

describe('PaymentAssistantSettingsService', () => {
  let service: PaymentAssistantSettingsService;
  let settingsDb: { findFirst: jest.Mock; update: jest.Mock; upsert: jest.Mock };
  let tx: any;
  let db: any;
  let encryption: { decrypt: jest.Mock };
  let audit: { log: jest.Mock };
  let config: Record<string, string>;
  let sources: any[];
  let plan: { isGranted: jest.Mock; assertGranted: jest.Mock; planNamesWith: jest.Mock };

  const run = <T>(fn: () => Promise<T>) =>
    RequestContextService.run({ store_id: STORE_ID, organization_id: ORG_ID, user_id: USER_ID, is_super_admin: false, is_owner: true }, fn);

  const row = (over: Record<string, unknown> = {}) => ({
    id: 3,
    store_id: STORE_ID,
    enabled: true,
    notices_email_enabled: true,
    ai_enabled: false,
    mode: 'indicator',
    window_before_minutes: 10,
    window_after_minutes: 4320,
    pos_window_minutes: 15,
    amount_tolerance_abs: '0',
    amount_tolerance_pct: '0',
    auto_threshold: 80,
    auto_max_amount: '2000000',
    mailbox_local_part: 'pagos-' + 'a'.repeat(32),
    mailbox_domain: 'recepcion-stg.vendix.online',
    mailbox_rotated_at: new Date('2027-03-01T00:00:00Z'),
    authorized_forwarder_email: null,
    last_notice_at: null,
    gmail_code_encrypted: null,
    gmail_code_expires_at: null,
    destination_accounts: [],
    ...over,
  });

  const mail = (id: number, over: Record<string, unknown> = {}) => ({
    id, organization_id: ORG_ID, scope: 'store', store_id: STORE_ID, name: `Correo ${id}`, email: `correo${id}@example.com`,
    status: 'active', is_primary: id === 1, mailbox_local_part: `pagos-${String(id).repeat(32)}`, mailbox_domain: 'recepcion-stg.vendix.online',
    mailbox_rotated_at: null, confirmed_at: null, last_notice_at: null, gmail_code_encrypted: null, gmail_code_received_at: null,
    gmail_code_expires_at: null, connection_guide: null, stores: [{ store_id: STORE_ID }], accounts: [], ...over,
  });

  beforeEach(() => {
    sources = [];
    const source_stores = {
      findMany: jest.fn(async () => sources.map((source) => ({ source }))),
      // La base busca en las tiendas pedidas, sin mirar mayúsculas ni los quitados.
      findFirst: jest.fn(async ({ where }: any) =>
        sources.find((s) => s.id !== where.source.id?.not && s.status !== 'removed' &&
          s.email.toLowerCase() === where.source.email.equals.toLowerCase()) ?? null),
    };
    settingsDb = {
      findFirst: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue({}),
      upsert: jest.fn().mockImplementation(async ({ create }: any) => ({ id: 3, ...create })),
    };
    tx = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      payment_assistant_settings: { findFirst: settingsDb.findFirst, upsert: settingsDb.upsert },
      payment_assistant_destination_accounts: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        createMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      payment_order_finishes: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      payment_disclaimer_acceptances: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
      payment_notice_source_stores: source_stores,
      payment_notice_sources: {
        create: jest.fn(async ({ data }: any) => ({ id: 1, ...data, stores: [], accounts: [] })),
        update: jest.fn().mockResolvedValue({}),
      },
      payment_notice_source_accounts: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        createMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };
    db = {
      payment_assistant_settings: settingsDb,
      payment_notice_source_stores: source_stores,
      bank_accounts: { findMany: jest.fn().mockResolvedValue([]) },
      bank_payment_notices: { findFirst: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn((fn: any) => fn(tx)),
      withoutScope: () => db,
    };
    encryption = { decrypt: jest.fn().mockReturnValue('123456') };
    audit = { log: jest.fn().mockResolvedValue(undefined) };
    config = {
      EMAIL_RECEPTION_ENVIRONMENT: 'staging',
      EMAIL_RECEPTION_SNS_TOPIC_ARN: 'arn:aws:sns:us-east-1:123456789012:email-reception',
      EMAIL_RECEPTION_RAW_BUCKET: 'vendix-email-raw',
      EMAIL_RECEPTION_SQS_QUEUE_URL: 'https://sqs.us-east-1.amazonaws.com/123456789012/email-reception',
    };
    plan = {
      isGranted: jest.fn().mockResolvedValue(true),
      assertGranted: jest.fn().mockResolvedValue(undefined),
      planNamesWith: jest.fn().mockResolvedValue(['Plan con IA']),
    };
    const configService = { get: jest.fn((key: string, def?: string) => config[key] ?? def) };
    service = new PaymentAssistantSettingsService(db as any, encryption as any, audit as any, configService as any,
      new PaymentDisclaimerService(db as any, audit as any, {} as any), plan as any);
  });

  it('QUI-1489: finalizar al validar nace apagada, se guarda sola y al apagarla suelta lo que esperaba', async () => {
    expect(await run(() => service.get())).toMatchObject({ auto_finish_orders: false });
    settingsDb.findFirst.mockResolvedValue(row({ enabled: false }));
    await run(() => service.update({ auto_finish_orders: true } as any));
    expect(settingsDb.upsert.mock.calls[0][0].update).toMatchObject({ auto_finish_orders: true });
    expect(tx.payment_order_finishes.updateMany).not.toHaveBeenCalled();
    settingsDb.findFirst.mockResolvedValue(row({ enabled: false, auto_finish_orders: true }));
    await run(() => service.update({ auto_finish_orders: false } as any));
    expect(tx.payment_order_finishes.updateMany).toHaveBeenCalledWith({
      where: { store_id: STORE_ID, status: 'waiting' }, data: { status: 'cancelled' },
    });
  });

  describe('get', () => {
    it('sin fila devuelve los defaults del ticket, todo apagado, IA y modo automático disponibles pero apagados', async () => {
      const out: any = await run(() => service.get());
      expect(out).toMatchObject({
        exists: false,
        enabled: false,
        notices_email_enabled: false,
        mode: 'indicator',
        window_before_minutes: 10,
        window_after_minutes: 4320,
        pos_window_minutes: 15,
        amount_tolerance_abs: 0,
        amount_tolerance_pct: 0,
        destination_accounts: [],
        mailbox: { address: null, rotated_at: null },
        ai: { available: true, enabled: false },
      });
      expect(out.mode_options).toEqual([
        { value: 'indicator', label: 'Solo indicador', available: true },
        { value: 'auto', label: 'Automático', available: true, testing: true },
      ]);
      expect(out.auto).toBeNull();
      expect(out.supported_banks).toEqual(expect.arrayContaining([{ key: 'bancolombia', name: 'Bancolombia', status: 'active' }]));
      expect(out.supported_banks).toContainEqual({
        key: 'nequi',
        name: 'Nequi',
        status: 'active',
        // Desaparece sola al confirmar el dominio que firma sus avisos (QUI-1450).
        ...(SUPPORTED_BANKS.find((b) => b.key === 'nequi')!.sender_domains.length ? {} : { review_only: true }),
      });
      expect(JSON.stringify(out.supported_banks)).not.toContain('sender_domains');
      expect(settingsDb.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { store_id: STORE_ID } }));
    });

    it('con fila expone buzón, cuentas (solo últimos 4) y nunca el código de Gmail', async () => {
      settingsDb.findFirst.mockResolvedValue(
        row({
          gmail_code_encrypted: 'cipher',
          destination_accounts: [{ bank_account_id: 2, bank_account: { id: 2, name: 'Ahorros', bank_name: 'Bancolombia', account_number: '12345678901234' } }],
        }),
      );
      const out: any = await run(() => service.get());
      expect(out.mailbox.address).toBe(`pagos-${'a'.repeat(32)}@recepcion-stg.vendix.online`);
      expect(out.destination_accounts).toEqual([
        { id: 2, name: 'Ahorros', bank_name: 'Bancolombia', bank_code: null, last4: '1234', available: false },
      ]);
      const json = JSON.stringify(out);
      expect(json).not.toContain('12345678901234');
      expect(json).not.toContain('cipher');
    });

    it('dice cuál de las cuentas elegidas sigue disponible y cuál se cerró (QUI-1447)', async () => {
      const chosen = (id: number) => ({
        bank_account_id: id,
        bank_account: { id, name: `Cuenta ${id}`, bank_name: 'Bancolombia', account_number: '1234' },
      });
      settingsDb.findFirst.mockResolvedValue(row({ destination_accounts: [chosen(2), chosen(5)] }));
      db.bank_accounts.findMany.mockResolvedValue([{ id: 5 }]);
      const out: any = await run(() => service.get());
      expect(db.bank_accounts.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ id: { in: [2, 5] }, status: 'active' }) }),
      );
      expect(out.destination_bank_account_ids).toEqual([2, 5]);
      expect(out.destination_accounts.map((a: any) => [a.id, a.available])).toEqual([[2, false], [5, true]]);
    });

    it('sin recepción en el entorno no entrega la dirección guardada', async () => {
      config.EMAIL_RECEPTION_SQS_QUEUE_URL = '';
      settingsDb.findFirst.mockResolvedValue(row());
      const out = await run(() => service.get());
      expect(out.mailbox.address).toBeNull();
      expect(out.notices_email_enabled).toBe(true);
    });
  });

  describe('update', () => {
    it.each([
      ['window_before_minutes', 24 * 60 + 1],
      ['window_after_minutes', 30 * 24 * 60 + 1],
      ['pos_window_minutes', -1],
      ['amount_tolerance_abs', 100.01],
      ['amount_tolerance_pct', 0.51],
      ['auto_threshold', 49],
      ['auto_threshold', 101],
      ['auto_max_amount', -5],
    ])('rechaza %s=%s fuera de rango con PAYVAL_SETTINGS_INVALID', async (field, value) => {
      await expect(run(() => service.update({ [field]: value } as any))).rejects.toMatchObject({ errorCode: 'PAYVAL_SETTINGS_INVALID' });
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    describe('validación automática (QUI-1449)', () => {
      const saved = () => settingsDb.upsert.mock.calls[0][0].update;

      it('sin aceptar el riesgo, o con el asistente apagado, no guarda nada', async () => {
        settingsDb.findFirst.mockResolvedValue(row());
        await expect(run(() => service.update({ mode: 'auto' }))).rejects.toMatchObject({ errorCode: 'PAYVAL_AUTO_ACK_REQUIRED' });
        settingsDb.findFirst.mockResolvedValue(row({ enabled: false }));
        await expect(run(() => service.update({ mode: 'auto', ...ACCEPTED }))).rejects.toMatchObject({
          errorCode: 'PAYVAL_AUTO_REQUIRES_ASSISTANT',
        });
        expect(settingsDb.upsert).not.toHaveBeenCalled();
        expect(audit.log).not.toHaveBeenCalled();
      });

      it('al activarla guarda quién y cuándo, y la pantalla los recibe', async () => {
        const at = new Date('2027-06-01T10:00:00Z');
        settingsDb.findFirst
          .mockResolvedValueOnce(row())
          .mockResolvedValue(row({ mode: 'auto', auto_enabled_at: at, auto_enabled_by_user_id: USER_ID }));
        db.users = { findMany: jest.fn().mockResolvedValue([{ first_name: 'Ana', last_name: 'Prueba' }]) };
        const out: any = await run(() => service.update({ mode: 'auto', ...ACCEPTED }));
        expect(saved()).toMatchObject({ mode: 'auto', ai_enabled: true, auto_enabled_at: expect.any(Date), auto_enabled_by_user_id: USER_ID });
        expect(saved()).not.toHaveProperty('acknowledge_auto_risk');
        expect(saved()).not.toHaveProperty('disclaimer_version');
        // QUI-1464: quién aceptó el aviso, qué versión y con qué texto, en la misma transacción.
        expect(tx.payment_disclaimer_acceptances.createMany).toHaveBeenCalledWith({
          data: [{ store_id: STORE_ID, version: PAYMENT_DISCLAIMER.version, text: PAYMENT_DISCLAIMER_TEXT, accepted_by_user_id: USER_ID }],
          skipDuplicates: true,
        });
        expect(out.auto).toEqual({ enabled_at: at.toISOString(), enabled_by: 'Ana Prueba' });
        expect(audit.log).toHaveBeenCalledWith(
          expect.objectContaining({ oldValues: expect.objectContaining({ mode: 'indicator' }), newValues: expect.objectContaining({ mode: 'auto' }) }),
        );
      });

      it.each([undefined, PAYMENT_DISCLAIMER.version - 1])('sin aceptar el aviso vigente (versión %s) no se activa', async (disclaimer_version) => {
        settingsDb.findFirst.mockResolvedValue(row());
        await expect(run(() => service.update({ mode: 'auto', acknowledge_auto_risk: true, disclaimer_version }))).rejects.toMatchObject({
          errorCode: 'PAYVAL_DISCLAIMER_REQUIRED',
        });
        expect(settingsDb.upsert).not.toHaveBeenCalled();
      });

      it('decide el modo con lo guardado al tomar el turno, no con lo que había antes', async () => {
        // Otra persona apagó el asistente mientras esta esperaba el bloqueo.
        settingsDb.findFirst.mockResolvedValue(row());
        tx.$executeRaw.mockImplementation(async () => {
          settingsDb.findFirst.mockResolvedValue(row({ enabled: false }));
          return 1;
        });
        await expect(run(() => service.update({ mode: 'auto', ...ACCEPTED }))).rejects.toMatchObject({
          errorCode: 'PAYVAL_AUTO_REQUIRES_ASSISTANT',
        });
        expect(settingsDb.upsert).not.toHaveBeenCalled();
      });

      it('guardar otros ajustes con ella activa no cambia la fecha de activación', async () => {
        settingsDb.findFirst.mockResolvedValue(row({ mode: 'auto', auto_enabled_at: new Date() }));
        await run(() => service.update({ mode: 'auto', auto_threshold: 90 }));
        expect(saved()).toMatchObject({ mode: 'auto', auto_threshold: 90 });
        expect(tx.payment_disclaimer_acceptances.createMany).not.toHaveBeenCalled();
        expect(saved()).not.toHaveProperty('auto_enabled_at');
      });

      describe('con ella activa, aceptar más pagos vuelve a pedir el riesgo', () => {
        const active = { mode: 'auto', auto_enabled_at: new Date(), auto_threshold: 80, auto_max_amount: 2_000_000, ai_enabled: true };
        const wider: Array<[string, Record<string, number | boolean>]> = [
          ['subir el tope', { auto_max_amount: 50_000_000 }],
          ['bajar el umbral', { auto_threshold: 60 }],
        ];

        it.each(wider)('%s: sin aceptarlo no guarda; al aceptarlo conserva la activación', async (_name, dto) => {
          settingsDb.findFirst.mockResolvedValue(row(active));
          await expect(run(() => service.update(dto))).rejects.toMatchObject({ errorCode: 'PAYVAL_AUTO_ACK_REQUIRED' });
          expect(settingsDb.upsert).not.toHaveBeenCalled();
          await run(() => service.update({ ...dto, acknowledge_auto_risk: true }));
          expect(saved()).toMatchObject(dto);
          expect(saved()).not.toHaveProperty('auto_enabled_at');
        });

        it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
          ['un límite más estricto', active, { auto_threshold: 90, auto_max_amount: 500_000 }],
          ['encender la IA de una activación anterior', { ...active, ai_enabled: false }, { ai_enabled: true }],
          ['los mismos valores', active, { auto_threshold: 80, auto_max_amount: 2_000_000 }],
          ['subir el tope al apagarla', active, { mode: 'indicator', auto_max_amount: 50_000_000 }],
          ['subir el tope con ella apagada', { ...active, mode: 'indicator' }, { auto_max_amount: 50_000_000 }],
        ])('no lo pide: %s', async (_name, current, dto) => {
          settingsDb.findFirst.mockResolvedValue(row(current));
          await run(() => service.update(dto));
          expect(saved()).toMatchObject(dto);
        });
      });

      describe('QUI-1522: siempre con IA y solo si el plan la incluye', () => {
        const active = { mode: 'auto', auto_enabled_at: new Date(), ai_enabled: true };

        it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
          ['con ella activa', active, { ai_enabled: false }],
          ['aunque se acepte el riesgo', active, { ai_enabled: false, acknowledge_auto_risk: true }],
          ['en el mismo cambio que la activa', {}, { mode: 'auto', ai_enabled: false, ...ACCEPTED }],
        ])('no se puede apagar la IA: %s', async (_name, current, dto) => {
          settingsDb.findFirst.mockResolvedValue(row(current));
          await expect(run(() => service.update(dto))).rejects.toMatchObject({ errorCode: 'PAYVAL_AUTO_REQUIRES_AI' });
          expect(settingsDb.upsert).not.toHaveBeenCalled();
        });

        it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
          ['volviendo a la vez a solo indicador', active, { mode: 'indicator', ai_enabled: false }],
          ['apagando a la vez el asistente', active, { enabled: false, ai_enabled: false }],
          ['en solo indicador', { ai_enabled: true }, { ai_enabled: false }],
        ])('la IA se apaga libremente: %s', async (_name, current, dto) => {
          settingsDb.findFirst.mockResolvedValue(row(current));
          await run(() => service.update(dto));
          expect(saved()).toMatchObject({ ai_enabled: false });
          expect(plan.assertGranted).not.toHaveBeenCalled();
        });

        it('sin la capacidad en el plan no se activa ni se guarda nada', async () => {
          settingsDb.findFirst.mockResolvedValue(row());
          plan.assertGranted.mockRejectedValue(Object.assign(new Error('x'), { errorCode: 'PLAN_MODULE_NOT_INCLUDED' }));
          await expect(run(() => service.update({ mode: 'auto', ...ACCEPTED }))).rejects.toMatchObject({
            errorCode: 'PLAN_MODULE_NOT_INCLUDED',
          });
          expect(plan.assertGranted).toHaveBeenCalledWith('auto_payment_validation', STORE_ID);
          expect(db.$transaction).not.toHaveBeenCalled();
        });

        it('si el plan deja de incluirla, la pantalla lo dice y los ajustes se conservan', async () => {
          settingsDb.findFirst.mockResolvedValue(row(active));
          const included: any = await run(() => service.get());
          expect(included.auto_plan).toEqual({ included: true, plans: [] });
          plan.isGranted.mockResolvedValue(false);
          const out: any = await run(() => service.get());
          expect(out).toMatchObject({ mode: 'auto', ai: { enabled: true }, auto_plan: { included: false, plans: ['Plan con IA'] } });
          expect(out.mode_options.map((option: any) => option.available)).toEqual([true, false]);
        });
      });

      it.each([
        ['elegir solo indicador', { mode: 'indicator' as const }],
        ['apagar el asistente', { enabled: false }],
      ])('se apaga sin confirmación: %s', async (_name, dto) => {
        settingsDb.findFirst.mockResolvedValue(row({ mode: 'auto', auto_enabled_at: new Date() }));
        await run(() => service.update(dto));
        expect(saved()).toMatchObject({ mode: 'indicator' });
      });
    });

    it('QUI-1197 F4: acepta ai_enabled true y lo guarda y audita; get() lo refleja', async () => {
      settingsDb.findFirst
        .mockResolvedValueOnce(row({ ai_enabled: false })) // antes de guardar
        .mockResolvedValue(row({ ai_enabled: true })); // get() tras guardar
      settingsDb.upsert.mockResolvedValue(row({ ai_enabled: true }));
      const out: any = await run(() => service.update({ ai_enabled: true }));
      expect(settingsDb.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ update: expect.objectContaining({ ai_enabled: true }) }),
      );
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'payment_assistant.settings_updated',
          oldValues: expect.objectContaining({ ai_enabled: false }),
          newValues: expect.objectContaining({ ai_enabled: true }),
        }),
      );
      expect(out.ai).toEqual({ available: true, enabled: true });
    });

    it('QUI-1197 F4: ai_enabled false se guarda y sin el campo no se toca', async () => {
      await run(() => service.update({ ai_enabled: false }));
      expect(settingsDb.upsert.mock.calls[0][0].update).toEqual(expect.objectContaining({ ai_enabled: false }));
      settingsDb.upsert.mockClear();
      await run(() => service.update({ enabled: true }));
      expect(settingsDb.upsert.mock.calls[0][0].update).not.toHaveProperty('ai_enabled');
    });

    it('rechaza cuentas inactivas o de otra tienda; la consulta pide propias, de la organización o asignadas', async () => {
      db.bank_accounts.findMany.mockResolvedValue([{ id: 2 }]);
      await expect(run(() => service.update({ destination_bank_account_ids: [2, 3] }))).rejects.toMatchObject({ errorCode: 'PAYVAL_BANK_ACCOUNT_INVALID' });
      expect(db.bank_accounts.findMany).toHaveBeenCalledWith({
        where: {
          id: { in: [2, 3] },
          status: 'active',
          OR: [
            { store_id: STORE_ID },
            { organization_id: ORG_ID, store_id: null, available_in_all_stores: true },
            { store_assignments: { some: { store_id: STORE_ID } } },
          ],
        },
        select: { id: true },
      });
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    it('crea la fila, reemplaza cuentas en una transacción y audita sin secretos', async () => {
      db.bank_accounts.findMany.mockResolvedValue([{ id: 2 }, { id: 3 }]);
      await run(() =>
        service.update({
          enabled: true,
          window_before_minutes: 5,
          amount_tolerance_abs: 50,
          authorized_forwarder_email: ' Contabilidad@Empresa.com ',
          destination_bank_account_ids: [2, 3, 2],
        }),
      );
      expect(db.$transaction).toHaveBeenCalledTimes(1);
      const upsert = settingsDb.upsert.mock.calls[0][0];
      expect(upsert.where).toEqual({ store_id: STORE_ID });
      expect(upsert.create).toMatchObject({
        store_id: STORE_ID,
        enabled: true,
        window_before_minutes: 5,
        amount_tolerance_abs: 50,
        authorized_forwarder_email: 'contabilidad@empresa.com',
        updated_by_user_id: USER_ID,
      });
      expect(upsert.create).not.toHaveProperty('mailbox_local_part');
      expect(tx.payment_assistant_destination_accounts.deleteMany).toHaveBeenCalledWith({ where: { store_id: STORE_ID, settings_id: 3 } });
      expect(tx.payment_assistant_destination_accounts.createMany).toHaveBeenCalledWith({
        data: [
          { store_id: STORE_ID, settings_id: 3, bank_account_id: 2 },
          { store_id: STORE_ID, settings_id: 3, bank_account_id: 3 },
        ],
      });
      expect(audit.log).toHaveBeenCalledTimes(1);
      const entry = audit.log.mock.calls[0][0];
      expect(entry).toMatchObject({
        userId: USER_ID,
        storeId: STORE_ID,
        organizationId: ORG_ID,
        action: 'payment_assistant.settings_updated',
        resource: 'payment_assistant_settings',
        resourceId: 3,
      });
      expect(entry.oldValues).toMatchObject({ enabled: false, window_before_minutes: 10, destination_bank_account_ids: [] });
      expect(entry.newValues).toMatchObject({ enabled: true, window_before_minutes: 5, destination_bank_account_ids: [2, 3] });
      expect(JSON.stringify(entry)).not.toMatch(/gmail|cipher/i);
    });

    it('al activar el correo sin buzón genera pagos-<hex32> con el dominio de recepción', async () => {
      await run(() => service.update({ notices_email_enabled: true }));
      const create = settingsDb.upsert.mock.calls[0][0].create;
      expect(create.mailbox_local_part).toMatch(/^pagos-[0-9a-f]{32}$/);
      expect(create.mailbox_domain).toBe('recepcion-stg.vendix.online');
      expect(create.mailbox_rotated_at).toBeInstanceOf(Date);
      expect(audit.log.mock.calls[0][0].metadata).toEqual({ mailbox_generated: true });
    });

    it('con buzón existente no lo regenera', async () => {
      settingsDb.findFirst.mockResolvedValue(row({ notices_email_enabled: false }));
      await run(() => service.update({ notices_email_enabled: true }));
      expect(settingsDb.upsert.mock.calls[0][0].update).not.toHaveProperty('mailbox_local_part');
    });

    it.each([
      ['sin buzón', null],
      ['con un buzón guardado', { notices_email_enabled: false }],
    ])('409 PAYVAL_MAILBOX_UNAVAILABLE al encender el correo sin recepción (%s)', async (_name, saved) => {
      config.EMAIL_RECEPTION_SQS_QUEUE_URL = '';
      settingsDb.findFirst.mockResolvedValue(saved ? row(saved) : null);
      await expect(run(() => service.update({ notices_email_enabled: true }))).rejects.toMatchObject({ errorCode: 'PAYVAL_MAILBOX_UNAVAILABLE' });
      expect(settingsDb.upsert).not.toHaveBeenCalled();
    });

    it('sin recepción se puede apagar el correo y la dirección guardada no se borra', async () => {
      config.EMAIL_RECEPTION_SQS_QUEUE_URL = '';
      settingsDb.findFirst.mockResolvedValue(row());
      await run(() => service.update({ notices_email_enabled: false }));
      const { update } = settingsDb.upsert.mock.calls[0][0];
      expect(update).toMatchObject({ notices_email_enabled: false });
      expect(update).not.toHaveProperty('mailbox_local_part');
    });

    it('al cambiar el correo autorizado vence el código de Gmail y pide confirmar el reenvío (QUI-1447)', async () => {
      const guide = { bank: 'bancolombia', forwarding_for: 'x|viejo@gmail.com' };
      settingsDb.findFirst.mockResolvedValue(row({ authorized_forwarder_email: 'viejo@gmail.com', connection_guide: guide }));
      await run(() => service.update({ authorized_forwarder_email: 'nuevo@gmail.com' }));
      expect(settingsDb.upsert.mock.calls[0][0].update).toMatchObject({
        gmail_code_encrypted: null,
        gmail_code_received_at: null,
        gmail_code_expires_at: null,
        connection_guide: { bank: 'bancolombia', forwarding_for: null, changed_at: expect.any(String) },
      });
    });

    it.each([
      ['el mismo correo', 'viejo@gmail.com', ' Viejo@Gmail.com '],
      ['el primer correo', null, 'nuevo@gmail.com'],
    ])('guardar %s no toca el código ni la guía', async (_caso, saved, sent) => {
      settingsDb.findFirst.mockResolvedValue(row({ authorized_forwarder_email: saved }));
      await run(() => service.update({ authorized_forwarder_email: sent }));
      const { update } = settingsDb.upsert.mock.calls[0][0];
      expect(update).not.toHaveProperty('gmail_code_encrypted');
      expect(update).not.toHaveProperty('connection_guide');
    });

    it('sin cuentas en el cuerpo no toca las cuentas de destino', async () => {
      settingsDb.findFirst.mockResolvedValue(row());
      await run(() => service.update({ enabled: false }));
      expect(tx.payment_assistant_destination_accounts.deleteMany).not.toHaveBeenCalled();
    });
  });

  describe('varios correos (QUI-1467)', () => {
    const account = (id: number) => ({
      bank_account_id: id,
      bank_account: { id, name: `Cuenta ${id}`, bank_name: 'Bancolombia', bank_code: null, account_number: `000${id}` },
    });
    const accountsOf = (...ids: number[]) => ids.map((bank_account_id) => ({ bank_account_id }));

    it('la primera dirección crea su correo; el resto de la configuración sigue siendo una sola', async () => {
      await run(() => service.update({ notices_email_enabled: true, authorized_forwarder_email: 'ana@example.com' }));
      expect(tx.payment_notice_sources.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            name: 'Correo principal', email: 'ana@example.com', store_id: STORE_ID, organization_id: ORG_ID,
            is_primary: true, status: 'pending', mailbox_local_part: expect.stringMatching(/^pagos-[0-9a-f]{32}$/),
          }),
        }),
      );
    });

    it('leer un correo trae su dirección, su remitente y solo sus cuentas; sin decir cuál, todas', async () => {
      sources = [mail(1, { accounts: accountsOf(2) }), mail(2, { accounts: accountsOf(3) })];
      settingsDb.findFirst.mockResolvedValue(row({ destination_accounts: [account(2), account(3)] }));
      const second: any = await run(() => service.get(2));
      expect(second).toMatchObject({
        authorized_forwarder_email: 'correo2@example.com', destination_bank_account_ids: [3],
        source: { id: 2, name: 'Correo 2' }, sources: { total: 2, connected: 2 },
      });
      expect(second.mailbox.address).toContain('2'.repeat(32));
      expect((await run(() => service.get())).destination_bank_account_ids).toEqual([2, 3]);
    });

    it('cambiar el segundo no toca la conexión guardada del primero ni sus cuentas', async () => {
      sources = [mail(1, { accounts: accountsOf(2) }), mail(2, { accounts: accountsOf(3) })];
      settingsDb.findFirst.mockResolvedValue(row({ destination_accounts: [account(2), account(3)] }));
      db.bank_accounts.findMany.mockResolvedValue([{ id: 4 }]);
      await run(() =>
        service.update({ authorized_forwarder_email: 'nuevo@example.com', destination_bank_account_ids: [4], source_name: ' Caja ' }, 2),
      );
      expect(settingsDb.upsert.mock.calls[0][0].update).not.toHaveProperty('authorized_forwarder_email');
      expect(tx.payment_notice_sources.update).toHaveBeenCalledWith({
        where: { id: 2 },
        // El correo nuevo se confirma otra vez con su primer aviso.
        data: expect.objectContaining({ email: 'nuevo@example.com', name: 'Caja', status: 'pending', confirmed_at: null }),
      });
      expect(tx.payment_assistant_destination_accounts.createMany).toHaveBeenCalledWith({
        data: [2, 4].map((bank_account_id) => ({ store_id: STORE_ID, settings_id: 3, bank_account_id })),
      });
    });

    it('un correo que ya está en la lista no se repite', async () => {
      sources = [mail(1), mail(2)];
      settingsDb.findFirst.mockResolvedValue(row());
      await expect(run(() => service.update({ authorized_forwarder_email: 'Correo1@example.com' }, 2))).rejects.toMatchObject({
        errorCode: 'PAYVAL_SOURCE_EMAIL_TAKEN',
      });
    });

    it('en un correo compartido, las cuentas y la dirección cambian para todas sus tiendas', async () => {
      const OTHER = 8;
      sources = [mail(2, {
        scope: 'organization', store_id: null, accounts: accountsOf(3),
        stores: [STORE_ID, OTHER].map((store_id) => ({ store_id, store: { is_active: true } })),
      })];
      db.stores = { findMany: jest.fn(async () => [{ id: STORE_ID, name: 'Centro' }, { id: OTHER, name: 'Norte' }]) };
      db.bank_accounts.findMany.mockResolvedValue([{ id: 4 }]);
      tx.bank_accounts = db.bank_accounts;
      settingsDb.findFirst.mockImplementation(async ({ where }: any) =>
        row({ id: where.store_id === OTHER ? 5 : 3, store_id: where.store_id, destination_accounts: [account(3)] }));
      await run(() => service.update({ authorized_forwarder_email: 'nuevo@example.com', destination_bank_account_ids: [4] }, 2));
      expect(tx.payment_assistant_destination_accounts.createMany).toHaveBeenCalledWith({
        data: [{ store_id: OTHER, settings_id: 5, bank_account_id: 4 }],
      });
      expect(tx.payment_notice_source_stores.findFirst.mock.calls[0][0].where.store_id).toEqual({ in: [STORE_ID, OTHER] });
    });

    it('un correo quitado o de otra tienda no se encuentra', async () => {
      sources = [mail(1), mail(2, { status: 'removed' })];
      for (const id of [2, 99]) {
        await expect(run(() => service.get(id))).rejects.toMatchObject({ errorCode: 'PAYVAL_SOURCE_NOT_FOUND' });
        await expect(run(() => service.gmailCode(id))).rejects.toMatchObject({ errorCode: 'PAYVAL_SOURCE_NOT_FOUND' });
      }
    });

    it('cambiar la dirección del segundo no cambia la del primero', async () => {
      sources = [mail(1), mail(2)];
      settingsDb.findFirst.mockResolvedValue(row());
      const out = await run(() => service.rotateMailbox(2));
      expect(tx.payment_notice_sources.update.mock.calls[0][0]).toMatchObject({
        where: { id: 2 }, data: { mailbox_local_part: out.address.split('@')[0] },
      });
      expect(settingsDb.update).not.toHaveBeenCalled();
    });
  });

  describe('rotateMailbox', () => {
    it('409 si todavía no hay buzón', async () => {
      settingsDb.findFirst.mockResolvedValue(row({ mailbox_local_part: null }));
      await expect(run(() => service.rotateMailbox())).rejects.toMatchObject({ errorCode: 'PAYVAL_MAILBOX_UNAVAILABLE' });
      expect(settingsDb.update).not.toHaveBeenCalled();
    });

    it('409 sin recepción en el entorno', async () => {
      config.EMAIL_RECEPTION_SQS_QUEUE_URL = '';
      settingsDb.findFirst.mockResolvedValue(row());
      await expect(run(() => service.rotateMailbox())).rejects.toMatchObject({ errorCode: 'PAYVAL_MAILBOX_UNAVAILABLE' });
      expect(settingsDb.update).not.toHaveBeenCalled();
    });

    it('genera otra dirección, limpia el código de Gmail y audita', async () => {
      const old = row({ connection_guide: { bank: 'bancolombia', forwarding_for: 'x|a@gmail.com' } });
      settingsDb.findFirst.mockResolvedValue(old);
      const out = await run(() => service.rotateMailbox());
      expect(out.address).toMatch(/^pagos-[0-9a-f]{32}@recepcion-stg\.vendix\.online$/);
      expect(out.address).not.toContain(old.mailbox_local_part);
      const update = settingsDb.update.mock.calls[0][0];
      expect(update.where).toEqual({ store_id: STORE_ID });
      expect(update.data).toMatchObject({
        gmail_code_encrypted: null,
        gmail_code_received_at: null,
        gmail_code_expires_at: null,
        // Un rechazo anterior ya no dice cómo está la conexión (QUI-1447).
        connection_guide: { bank: 'bancolombia', forwarding_for: null, changed_at: out.rotated_at },
        updated_by_user_id: USER_ID,
      });
      expect(update.data.mailbox_local_part).toMatch(/^pagos-[0-9a-f]{32}$/);
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'payment_assistant.mailbox_rotated', storeId: STORE_ID, resourceId: 3 }),
      );
    });
  });

  describe('gmailCode', () => {
    it('devuelve el código descifrado mientras no venza', async () => {
      const expires = new Date(Date.now() + 60_000);
      settingsDb.findFirst.mockResolvedValue({ gmail_code_encrypted: 'cipher', gmail_code_expires_at: expires });
      const out = await run(() => service.gmailCode());
      expect(out).toEqual({ available: true, code: '123456', link: null, expires_at: expires.toISOString() });
      expect(encryption.decrypt).toHaveBeenCalledWith('cipher');
      expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'payment_assistant.gmail_code_revealed' }));
      expect(JSON.stringify(audit.log.mock.calls)).not.toContain('123456');
    });

    it('sin código devuelve el enlace de Google y audita sin escribirlo', async () => {
      const expires = new Date(Date.now() + 60_000);
      const link = 'https://mail-settings.google.com/mail/vf-token';
      settingsDb.findFirst.mockResolvedValue({ gmail_code_encrypted: 'cipher', gmail_code_expires_at: expires });
      encryption.decrypt.mockReturnValue(link);
      expect(await run(() => service.gmailCode())).toEqual({ available: true, code: null, link, expires_at: expires.toISOString() });
      expect(JSON.stringify(audit.log.mock.calls)).not.toContain('vf-token');
    });

    it('un enlace guardado que no es de Google no se entrega', async () => {
      settingsDb.findFirst.mockResolvedValue({ gmail_code_encrypted: 'cipher', gmail_code_expires_at: new Date(Date.now() + 60_000) });
      encryption.decrypt.mockReturnValue('https://evil.example/mail/vf-token');
      expect(await run(() => service.gmailCode())).toEqual({ available: false, code: null, link: null, expires_at: null });
      expect(audit.log).not.toHaveBeenCalled();
    });

    it('vencido o ausente: no disponible y sin descifrar', async () => {
      settingsDb.findFirst.mockResolvedValue({ gmail_code_encrypted: 'cipher', gmail_code_expires_at: new Date(Date.now() - 1000) });
      expect(await run(() => service.gmailCode())).toEqual({ available: false, code: null, link: null, expires_at: null });
      settingsDb.findFirst.mockResolvedValue(null);
      expect(await run(() => service.gmailCode())).toEqual({ available: false, code: null, link: null, expires_at: null });
      expect(encryption.decrypt).not.toHaveBeenCalled();
      expect(audit.log).not.toHaveBeenCalled();
    });
  });

  describe('status', () => {
    it('disabled cuando el asistente o el correo están apagados (o no hay fila)', async () => {
      expect(await run(() => service.status())).toEqual({ state: 'disabled' });
      settingsDb.findFirst.mockResolvedValue({ enabled: true, notices_email_enabled: false, last_notice_at: null });
      expect(await run(() => service.status())).toEqual({ state: 'disabled' });
      settingsDb.findFirst.mockResolvedValue({ enabled: false, notices_email_enabled: true, last_notice_at: null });
      expect(await run(() => service.status())).toEqual({ state: 'disabled' });
    });

    it('waiting_first_notice sin avisos todavía', async () => {
      settingsDb.findFirst.mockResolvedValue({ enabled: true, notices_email_enabled: true, last_notice_at: null });
      expect(await run(() => service.status())).toEqual({ state: 'waiting_first_notice' });
    });

    it('receiving con aviso en los últimos 7 días: incluye fecha y banco del último no descartado', async () => {
      const last = new Date(Date.now() - 2 * DAY);
      settingsDb.findFirst.mockResolvedValue({ enabled: true, notices_email_enabled: true, last_notice_at: last });
      db.bank_payment_notices.findFirst.mockResolvedValue({ bank: 'bancolombia' });
      expect(await run(() => service.status())).toEqual({ state: 'receiving', last_notice_at: last.toISOString(), last_bank: 'bancolombia' });
      expect(db.bank_payment_notices.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { store_id: STORE_ID, status: { not: 'discarded' } } }),
      );
    });

    it('stale desde 7 días sin avisos, con los días', async () => {
      const last = new Date(Date.now() - 9 * DAY - 1000);
      settingsDb.findFirst.mockResolvedValue({ enabled: true, notices_email_enabled: true, last_notice_at: last });
      expect(await run(() => service.status())).toEqual({ state: 'stale', last_notice_at: last.toISOString(), days_without_notices: 9 });
      const edge = new Date(Date.now() - 7 * DAY - 1000);
      settingsDb.findFirst.mockResolvedValue({ enabled: true, notices_email_enabled: true, last_notice_at: edge });
      expect(await run(() => service.status())).toMatchObject({ state: 'stale', days_without_notices: 7 });
    });
  });
});
