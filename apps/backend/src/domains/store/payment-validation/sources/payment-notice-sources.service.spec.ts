import { mockRequestContext } from 'src/testing/prisma-mock';
import { PaymentNoticeSourcesService } from './payment-notice-sources.service';

/** QUI-1467 — «Correos que avisan»: agregar, pausar, quitar y repartir sin afectar a los demás. */
describe('PaymentNoticeSourcesService (QUI-1467)', () => {
  const STORE = 7;
  const OTHER_STORE = 8;

  afterEach(() => jest.restoreAllMocks());

  const mail = (id: number, over: Record<string, any> = {}) => ({
    id, organization_id: 1, scope: 'store', store_id: STORE, name: `Correo ${id}`, email: `correo${id}@example.com`,
    status: 'active', is_primary: id === 1, mailbox_local_part: `pagos-${id}`, mailbox_domain: 'avisos.example',
    mailbox_rotated_at: null, confirmed_at: new Date(), last_notice_at: new Date(), gmail_code_encrypted: null,
    gmail_code_received_at: null, gmail_code_expires_at: null, connection_guide: null, stores: [STORE], accounts: [], ...over,
  });

  function build(opts: { mails?: any[]; settings?: any; unlisted?: any[]; owner?: boolean; storesOfUser?: any[]; reception?: boolean; inactive?: number[]; held?: any[] } = {}) {
    const context = { store_id: STORE, organization_id: 1, user_id: 9, is_owner: opts.owner ?? true };
    mockRequestContext(context);
    const mails: any[] = opts.mails ?? [];
    const row = (m: any) => ({
      ...m,
      stores: m.stores.map((store_id: number) => ({ store_id, store: { is_active: !opts.inactive?.includes(store_id) } })),
      accounts: m.accounts.map((bank_account_id: number) => ({ bank_account_id })),
    });
    const accounts = [
      { id: 2, name: 'Ahorros', bank_name: 'Bancolombia', bank_code: null, account_number: '99990002' },
      { id: 3, name: 'Nequi', bank_name: 'Nequi', bank_code: null, account_number: '3000000003' },
    ];
    const settings: { current: any; mirror: any; destinations: number[] } = {
      current: opts.settings === undefined ? { id: 5, store_id: STORE, destination_accounts: [] } : opts.settings,
      mirror: null,
      destinations: [],
    };
    const prisma: any = {
      $executeRaw: jest.fn(async () => 1),
      payment_notice_source_stores: {
        findMany: jest.fn(async ({ where }: any) => mails.filter((m) => m.stores.includes(where.store_id)).map((m) => ({ source: row(m) }))),
        findFirst: jest.fn(async () => null),
        deleteMany: jest.fn(async ({ where }: any) => {
          const target = mails.find((m) => m.id === where.source_id);
          target.stores = target.stores.filter((id: number) => where.store_id.notIn.includes(id));
        }),
        createMany: jest.fn(async ({ data }: any) => {
          for (const { source_id, store_id } of data) {
            const target = mails.find((m) => m.id === source_id);
            target.stores = [...new Set([...target.stores, store_id])];
          }
        }),
      },
      payment_notice_sources: {
        create: jest.fn(async ({ data }: any) => {
          const { stores, accounts: own, ...rest } = data;
          const created = {
            ...mail(100 + mails.length), confirmed_at: null, last_notice_at: null, status: 'pending', ...rest,
            stores: stores.create.map((s: any) => s.store_id), accounts: (own?.create ?? []).map((a: any) => a.bank_account_id),
          };
          mails.push(created);
          return row(created);
        }),
        update: jest.fn(async ({ where, data }: any) => Object.assign(mails.find((m) => m.id === where.id), data)),
      },
      payment_notice_source_accounts: {
        deleteMany: jest.fn(async ({ where }: any) => {
          const target = mails.find((m) => m.id === where.source_id);
          target.accounts = target.accounts.filter((id: number) => where.bank_account_id.notIn.includes(id));
        }),
        createMany: jest.fn(async ({ data }: any) => {
          for (const { source_id, bank_account_id } of data) mails.find((m) => m.id === source_id).accounts.push(bank_account_id);
        }),
      },
      payment_assistant_settings: {
        findFirst: jest.fn(async ({ where }: any) =>
          where.mailbox_local_part && !settings.current?.mailbox_local_part ? null : settings.current,
        ),
        create: jest.fn(async ({ data }: any) => ({ id: 6, ...data })),
        updateMany: jest.fn(async ({ where, data }: any) => {
          if (where.store_id === STORE) settings.mirror = data;
        }),
      },
      payment_assistant_destination_accounts: {
        deleteMany: jest.fn(async () => undefined),
        createMany: jest.fn(async ({ data }: any) => {
          settings.destinations = data.filter((d: any) => d.store_id === STORE).map((d: any) => d.bank_account_id);
        }),
      },
      bank_accounts: { findMany: jest.fn(async ({ where }: any) => accounts.filter((a) => where.id.in.includes(a.id))) },
      bank_payment_notices: { findMany: jest.fn(async () => opts.unlisted ?? []) },
      payment_notice_holds: { findMany: jest.fn(async () => opts.held ?? []) },
      stores: {
        findMany: jest.fn(async () => opts.storesOfUser ?? [{ id: STORE, name: 'Centro' }, { id: OTHER_STORE, name: 'Norte' }]),
      },
    };
    prisma.$transaction = jest.fn(async (fn: any) => fn(prisma));
    prisma.withoutScope = () => prisma;
    const audit: any = { log: jest.fn(async () => undefined) };
    const env: Record<string, string> = opts.reception === false ? {} : {
      EMAIL_RECEPTION_ENVIRONMENT: 'staging',
      EMAIL_RECEPTION_SNS_TOPIC_ARN: 'arn:aws:sns:us-east-1:123456789012:email-reception',
      EMAIL_RECEPTION_RAW_BUCKET: 'vendix-email-raw',
      EMAIL_RECEPTION_SQS_QUEUE_URL: 'https://sqs.us-east-1.amazonaws.com/123456789012/email-reception',
    };
    const config: any = { get: (key: string, def?: string) => env[key] ?? def };
    return { service: new PaymentNoticeSourcesService(prisma, audit, config), prisma, mails, settings };
  }

  it('muestra cada correo con sus cuentas y un estado que se entiende', async () => {
    const old = new Date(Date.now() - 9 * 86_400_000);
    const { service } = build({
      mails: [
        mail(1, { accounts: [2] }),
        mail(2, { accounts: [3], last_notice_at: old }),
        mail(3, { accounts: [3], status: 'pending' }),
        mail(4),
        mail(5, { accounts: [2], status: 'paused' }),
        mail(6, { status: 'removed' }),
      ],
    });
    const { sources } = await service.list();
    expect(sources.map((s) => [s.id, s.state])).toEqual([
      [1, 'connected'], [2, 'stale'], [3, 'unconfirmed'], [4, 'unfinished'], [5, 'paused'],
    ]);
    expect(sources[0]).toMatchObject({ accounts: [{ id: 2, name: 'Ahorros', last4: '0002' }], banks: ['bancolombia'] });
    expect(sources[1].days_without_notices).toBe(9);
  });

  it('ofrece agregar un correo que ya reenvió avisos sin estar en la lista', async () => {
    const received_at = new Date();
    const { service } = build({
      mails: [mail(1)],
      unlisted: [
        { unlisted_forwarder_email: 'nuevo@example.com', received_at, signature_verified: false },
        { unlisted_forwarder_email: 'correo1@example.com', received_at },
      ],
    });
    expect((await service.list()).unlisted).toEqual([
      { email: 'nuevo@example.com', last_notice_at: received_at.toISOString(), verified: false },
    ]);
  });

  it('en un correo compartido también lo ofrece mientras el aviso espera tienda, una sola vez y con el más reciente', async () => {
    const [old, recent] = [new Date(Date.now() - 86_400_000), new Date()];
    const held = [{ received_at: recent, notice: { unlisted_forwarder_email: 'nuevo@example.com', signature_verified: true } }];
    const { service } = build({
      mails: [mail(1, { scope: 'organization', store_id: null, stores: [STORE, OTHER_STORE] })],
      unlisted: [{ unlisted_forwarder_email: 'nuevo@example.com', received_at: old, signature_verified: false }],
      held,
    });
    expect((await service.list()).unlisted).toEqual([
      { email: 'nuevo@example.com', last_notice_at: recent.toISOString(), verified: true },
    ]);
    // El de una sola tienda también puede tener avisos en espera: el mismo pago llegó al correo de otra.
    const own = build({ mails: [mail(1)], held });
    expect((await own.service.list()).unlisted).toMatchObject([{ email: 'nuevo@example.com' }]);
  });

  it('agregar otro correo le da su propia dirección y no toca el primero', async () => {
    const { service, mails, settings } = build({ mails: [mail(1)] });
    const before = { ...mails[0] };
    const added = await service.create({ email: ' Nuevo@Example.com ' });
    expect(added).toMatchObject({ email: 'nuevo@example.com', name: 'Correo 2', state: 'unfinished' });
    expect(added.mailbox_address).toMatch(/^pagos-[0-9a-f]{32}@/);
    expect(mails[0]).toEqual(before);
    expect(settings.mirror).toMatchObject({ mailbox_local_part: 'pagos-1', authorized_forwarder_email: 'correo1@example.com' });
    await expect(service.create({ email: 'correo1@example.com' })).rejects.toMatchObject({ errorCode: 'PAYVAL_SOURCE_EMAIL_TAKEN' });
  });

  it('empezar dos veces sin terminar sigue con el mismo', async () => {
    const { service, mails } = build({ mails: [mail(1)] });
    const first = await service.create({});
    expect((await service.create({})).id).toBe(first.id);
    expect(mails).toHaveLength(2);
  });

  it('sin recepción de correo en el entorno no se puede agregar', async () => {
    const { service, mails } = build({ reception: false });
    await expect(service.create({})).rejects.toMatchObject({ errorCode: 'PAYVAL_MAILBOX_UNAVAILABLE' });
    expect(mails).toHaveLength(0);
  });

  it('pausar y reanudar solo cambia ese correo', async () => {
    const { service, mails } = build({ mails: [mail(1), mail(2)] });
    expect((await service.update(2, { paused: true })).status).toBe('paused');
    expect(mails[0].status).toBe('active');
    expect((await service.update(2, { paused: false })).status).toBe('active');
    mails[1].confirmed_at = null;
    await service.update(2, { paused: true });
    // Nunca probó que funciona: vuelve a quedar por confirmar.
    expect((await service.update(2, { paused: false })).status).toBe('pending');
  });

  it('cambiar las cuentas de un correo conserva las de los demás', async () => {
    const { service, settings } = build({
      mails: [mail(1, { accounts: [2] }), mail(2)],
      settings: { id: 5, store_id: STORE, destination_accounts: [{ bank_account_id: 2 }] },
    });
    await service.update(2, { bank_account_ids: [3] });
    expect(settings.destinations).toEqual([2, 3]);
    await expect(service.update(2, { bank_account_ids: [99] })).rejects.toMatchObject({ errorCode: 'PAYVAL_BANK_ACCOUNT_INVALID' });
  });

  it('quitar el primero: deja de valer, los demás siguen y su historia queda', async () => {
    const { service, mails, settings } = build({ mails: [mail(1), mail(2)] });
    await service.remove(1);
    expect(mails[0]).toMatchObject({ status: 'removed', gmail_code_encrypted: null });
    expect(mails[1].status).toBe('active');
    expect((await service.list()).sources.map((s) => s.id)).toEqual([2]);
    expect(settings.mirror).toMatchObject({ mailbox_local_part: 'pagos-2' });
    expect(settings.mirror).not.toHaveProperty('notices_email_enabled');
  });

  it('quitar el último borra la dirección de antes: no puede volver a valer', async () => {
    const { service, settings } = build({ mails: [mail(1)] });
    await service.remove(1);
    expect(settings.mirror).toMatchObject({ mailbox_local_part: null, authorized_forwarder_email: null, notices_email_enabled: false });
  });

  it('un correo de otra tienda no se ve ni se puede cambiar', async () => {
    const { service } = build({ mails: [mail(1), mail(2, { stores: [OTHER_STORE], store_id: OTHER_STORE })] });
    expect((await service.list()).sources.map((s) => s.id)).toEqual([1]);
    await expect(service.update(2, { name: 'X' })).rejects.toMatchObject({ errorCode: 'PAYVAL_SOURCE_NOT_FOUND' });
    await expect(service.remove(2)).rejects.toMatchObject({ errorCode: 'PAYVAL_SOURCE_NOT_FOUND' });
  });

  it('repartirlo entre tiendas lo hace de la organización; solo quien las maneja todas', async () => {
    const { service, mails } = build({ mails: [mail(1)] });
    expect(await service.update(1, { store_ids: [STORE, OTHER_STORE] })).toMatchObject({ scope: 'organization', store_ids: [STORE, OTHER_STORE] });
    expect(mails[0].store_id).toBeNull();
    // Desde Centro no se saca a Centro: el mensaje dice cómo hacerlo.
    await expect(service.update(1, { store_ids: [OTHER_STORE] })).rejects.toMatchObject({ errorCode: 'PAYVAL_SOURCE_STORE_CURRENT' });
    expect(await service.update(1, { store_ids: [STORE] })).toMatchObject({ scope: 'store', store_ids: [STORE] });

    const limited = build({ mails: [mail(1)], owner: false, storesOfUser: [{ id: STORE, name: 'Centro' }] });
    await expect(limited.service.update(1, { store_ids: [STORE, OTHER_STORE] })).rejects.toMatchObject({
      errorCode: 'PAYVAL_SOURCE_STORES_FORBIDDEN',
    });
    const shared = build({
      mails: [mail(1, { scope: 'organization', store_id: null, stores: [STORE, OTHER_STORE] })],
      owner: false, storesOfUser: [{ id: STORE, name: 'Centro' }],
    });
    await expect(shared.service.update(1, { paused: true })).rejects.toMatchObject({ errorCode: 'PAYVAL_SOURCE_STORES_FORBIDDEN' });
    await expect(shared.service.remove(1)).rejects.toMatchObject({ errorCode: 'PAYVAL_SOURCE_STORES_FORBIDDEN' });
  });

  it('el mismo correo ya puesto en la otra tienda: dice en cuál y qué hacer', async () => {
    const { service, prisma } = build({ mails: [mail(1)] });
    prisma.payment_notice_source_stores.findFirst.mockImplementation(async ({ where }: any) =>
      where.store_id === STORE ? null : { store_id: OTHER_STORE, store: { name: 'Norte' } });
    await expect(service.update(1, { store_ids: [STORE, OTHER_STORE] })).rejects.toMatchObject({
      errorCode: 'PAYVAL_SOURCE_EMAIL_TAKEN',
      response: { message: expect.stringContaining('«Norte»') },
    });
  });

  it('el correo que se queda en una tienda con su propio principal deja de ser el primero', async () => {
    const shared = mail(1, { scope: 'organization', store_id: null, stores: [STORE, OTHER_STORE] });
    const taken = build({ mails: [{ ...shared }, mail(2, { is_primary: true })] });
    await taken.service.update(1, { store_ids: [STORE] });
    expect(taken.mails.map((m) => m.is_primary)).toEqual([false, true]);
    const alone = build({ mails: [{ ...shared }, mail(2)] });
    await alone.service.update(1, { store_ids: [STORE] });
    expect(alone.mails[0].is_primary).toBe(true);
  });

  it('con una de sus tiendas desactivada, quien maneja las demás lo pausa, lo quita y saca esa tienda', async () => {
    const shared = () => build({
      mails: [mail(1, { scope: 'organization', store_id: null, stores: [STORE, OTHER_STORE] })],
      storesOfUser: [{ id: STORE, name: 'Centro' }], inactive: [OTHER_STORE],
    });
    const { service, mails } = shared();
    expect((await service.list()).sources[0]).toMatchObject({ can_edit: true, store_ids: [STORE, OTHER_STORE] });
    expect((await service.update(1, { paused: true })).status).toBe('paused');
    // Guardar sin tocar las tiendas la conserva: si se reactiva, sigue ahí.
    await service.update(1, { store_ids: [STORE, OTHER_STORE] });
    expect(mails[0].stores).toEqual([STORE, OTHER_STORE]);
    expect(await service.update(1, { store_ids: [STORE] })).toMatchObject({ scope: 'store', store_ids: [STORE] });
    const other = shared();
    await other.service.remove(1);
    expect(other.mails[0].status).toBe('removed');
  });
});
