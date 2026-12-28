import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Client } from 'pg';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { PaymentNoticeReceiverService } from '../inbound/payment-notice-receiver.service';
import { PaymentMatchingService } from '../services/payment-matching.service';
import { PaymentNoticeHoldsService } from './payment-notice-holds.service';
import { PaymentNoticeSourcesService } from './payment-notice-sources.service';

/**
 * QUI-1467 — como dueño, quiero varios correos en el mismo asistente sin que un
 * pago cuente dos veces ni llegue a otra tienda.
 *
 * Aquí corren de verdad la migración, los candados y los índices únicos. Los
 * dobles en memoria no los ven.
 */
describeDestructiveE2E('Varios correos que avisan, contra Postgres real (QUI-1467)', () => {
  jest.setTimeout(60_000);
  const prisma = new StorePrismaService();
  const db = prisma.withoutScope();
  const run = Date.now();
  const DOMAIN = 'avisos.example';
  /** Hora de Bogotá de todos los avisos: fija, para que dos envíos nunca caigan en minutos distintos. */
  const [TODAY, NOW] = new Date(run - 5 * 3600_000).toISOString().slice(0, 16).split('T');
  const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
  let sequence = 0;
  let organizationId: number;
  let userId: number;
  let transferId: number;

  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const reception: Record<string, string> = {
    EMAIL_RECEPTION_ENVIRONMENT: 'staging',
    EMAIL_RECEPTION_SNS_TOPIC_ARN: 'arn:aws:sns:us-east-1:123456789012:email-reception',
    EMAIL_RECEPTION_RAW_BUCKET: 'vendix-email-raw',
    EMAIL_RECEPTION_SQS_QUEUE_URL: 'https://sqs.us-east-1.amazonaws.com/123456789012/email-reception',
  };
  const config = { get: (key: string, def?: string) => reception[key] ?? def };
  const signed = { method: 'dkim', verified: true, signing_domain: 'notificacionesbancolombia.com', reason: 'ok' };
  const signatures = { verify: jest.fn(async (): Promise<Record<string, unknown>> => signed) };
  const matching = new PaymentMatchingService(prisma);
  const holds = new PaymentNoticeHoldsService(prisma, matching, audit as any);
  /** Otra instancia, como otro servidor. */
  const receiver = () => new PaymentNoticeReceiverService(prisma, {} as any, signatures as any, holds);
  const sources = new PaymentNoticeSourcesService(prisma, audit as any, config as any);

  const asOwner = <T>(storeId: number, fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated(
      { store_id: storeId, organization_id: organizationId, user_id: userId, is_super_admin: false, is_owner: true, permissions: [] } as never,
      fn,
    );

  const nextAmount = () => 100_000 + ++sequence * 1_000;

  async function migrate(times: number) {
    const sql = readFileSync(
      join(__dirname, '../../../../../prisma/migrations/20270620110000_payment_notice_sources/migration.sql'),
      'utf8',
    );
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      for (let i = 0; i < times; i++) await client.query(`BEGIN;\n${sql}\nCOMMIT;`);
    } finally {
      await client.end();
    }
  }

  /** Una tienda con el asistente encendido, una cuenta (Bancolombia si no se dice otra) y ningún correo todavía. */
  async function seedStore(last4: string, settings: Record<string, unknown> = {}, bank = 'Bancolombia') {
    const tag = `correos-${run}-${++sequence}`;
    const store = await db.stores.create({ data: { name: tag, slug: tag, organization_id: organizationId } });
    const account = await db.bank_accounts.create({
      data: { organization_id: organizationId, store_id: store.id, name: 'Ahorros', account_number: `${run}${last4}`, bank_name: bank },
    });
    await db.payment_assistant_settings.create({
      data: {
        store_id: store.id, enabled: true, notices_email_enabled: true, ...settings,
        destination_accounts: { create: [{ store_id: store.id, bank_account_id: account.id }] },
      },
    });
    return { storeId: store.id, accountId: account.id, last4 };
  }

  async function addMail(storeIds: number[], accountIds: number[], primary = false) {
    const tag = `${run}${++sequence}`;
    const shared = storeIds.length > 1;
    return db.payment_notice_sources.create({
      data: {
        organization_id: organizationId, scope: shared ? 'organization' : 'store', store_id: shared ? null : storeIds[0],
        name: `Correo ${tag}`, email: `correo${tag}@example.com`, status: 'active', is_primary: primary,
        mailbox_local_part: `pagos-${tag.padStart(32, '0')}`, mailbox_domain: DOMAIN,
        stores: { create: storeIds.map((store_id) => ({ store_id })) },
        accounts: { create: accountIds.map((bank_account_id) => ({ bank_account_id })) },
      },
    });
  }

  interface Mail { mailbox_local_part: string; email: string | null }

  /** El aviso del banco, reenviado por ese correo. `messageId` igual = el mismo mensaje. */
  function send(mail: Mail, amount: number, last4: string, messageId?: string) {
    const day = TODAY.split('-').reverse().join('/');
    const text =
      `Bancolombia: Recibiste una transferencia por $${amount.toLocaleString('en-US')} de ANA RUIZ en tu cuenta *${last4}, ` +
      `el ${day} a las ${NOW}.`;
    return deliverMail(mail, 'Avisos <alertasynotificaciones@notificacionesbancolombia.com>', text, messageId);
  }

  /** Un aviso de Nequi: nunca dice la cuenta. `recipient` es a quién lo firmó el banco. */
  function sendNequi(mail: Mail, amount: number, recipient = mail.email) {
    const [year, month, day] = TODAY.split('-').map(Number);
    const [hour, minute] = NOW.split(':');
    const time = `${Number(hour) % 12 || 12}:${minute} ${Number(hour) < 12 ? 'a.m' : 'p.m'}`;
    signatures.verify.mockResolvedValueOnce({ ...signed, signed_recipient: recipient });
    return deliverMail(
      mail,
      'notificaciones@nequi.com.co',
      `Recibiste plata por Bre-B. Recibiste ${amount.toLocaleString('de-DE')} de ANA RUIZ el ${day} de ${MONTHS[month - 1]} de ${year} a las ${time}, desde el banco Daviplata.`,
    );
  }

  function deliverMail(mail: Mail, from: string, text: string, messageId = `${run}-${++sequence}`) {
    const id = `${run}-${++sequence}`;
    const raw = Buffer.from(
      `From: ${from}\r\nSubject: Notificacion\r\n` +
      `Message-ID: <${messageId}@banco.example>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${text}\r\n`,
    );
    return receiver().receive({
      recipient: `${mail.mailbox_local_part}@${DOMAIN}`,
      ses_message_id: id,
      from_header: from,
      envelope_sender: mail.email ?? 'nadie@example.com',
      spf_status: 'PASS',
      received_at: new Date(),
      raw_bucket: 'bucket',
      raw_key: `raw/${id}`,
      facts: { virus_status: 'PASS', spam_status: 'PASS', gmail_authenticated: false },
      openRaw: async () => Readable.from([raw]),
    });
  }

  const noticesOf = (storeId: number, amount: number) =>
    db.bank_payment_notices.findMany({ where: { store_id: storeId, amount }, orderBy: { id: 'asc' } });
  const usable = async (storeId: number, amount: number) =>
    (await noticesOf(storeId, amount)).filter((notice) => notice.status === 'unassigned');

  async function pendingSale(storeId: number, accountId: number, amount: number) {
    return db.orders.create({
      data: {
        store_id: storeId, order_number: `CO-${run}-${++sequence}`, state: 'pending_payment', channel: 'ecommerce',
        subtotal_amount: amount, grand_total: amount, remaining_balance: amount,
        order_items: { create: [{ product_name: 'Camisa', quantity: 1, unit_price: amount, total_price: amount }] },
        payments: {
          create: [{ amount, state: 'pending', store_payment_method_id: await methodOf(storeId), bank_account_id: accountId }],
        },
      },
    });
  }
  /** Una transferencia de mostrador: nace cobrada, sin pasar por «Por validar». */
  async function collectedSale(storeId: number, accountId: number, amount: number) {
    return db.orders.create({
      data: {
        store_id: storeId, order_number: `CO-${run}-${++sequence}`, state: 'finished', channel: 'pos',
        subtotal_amount: amount, grand_total: amount, remaining_balance: 0,
        order_items: { create: [{ product_name: 'Camisa', quantity: 1, unit_price: amount, total_price: amount }] },
        payments: {
          create: [{ amount, state: 'succeeded', store_payment_method_id: await methodOf(storeId), bank_account_id: accountId }],
        },
      },
      include: { payments: true },
    });
  }
  const methodOf = async (storeId: number) =>
    (
      (await db.store_payment_methods.findFirst({ where: { store_id: storeId, system_payment_method_id: transferId } })) ??
      (await db.store_payment_methods.create({ data: { store_id: storeId, system_payment_method_id: transferId, state: 'enabled' } }))
    ).id;

  beforeAll(async () => {
    assertDisposableDatabase();
    const organization = await db.organizations.create({
      data: { name: `Correos ${run}`, slug: `correos-${run}`, email: `correos-${run}@example.com` },
    });
    organizationId = organization.id;
    const user = await db.users.create({
      data: {
        organization_id: organizationId, email: `duena-${run}@example.com`, username: `duena-${run}`, password: 'x',
        first_name: 'Dueña', last_name: 'Prueba',
      },
    });
    userId = user.id;
    const system = await db.system_payment_methods.create({
      data: { name: `transfer-${run}`, display_name: 'Transferencia', type: 'bank_transfer', provider: 'internal' },
    });
    transferId = system.id;
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('la configuración de hoy pasa sola a la lista, una sola vez, y su dirección recibe igual antes y después', async () => {
    const mail: Mail = { mailbox_local_part: `pagos-${'a'.repeat(19)}${run}`, email: `antes-${run}@example.com` };
    const old = { mailbox_local_part: mail.mailbox_local_part, mailbox_domain: DOMAIN, authorized_forwarder_email: mail.email, last_notice_at: new Date() };
    const store = await seedStore('1111', old);
    const removed = await seedStore('1112', { ...old, mailbox_local_part: `pagos-${'b'.repeat(19)}${run}` });
    const unproven = await seedStore('1114', { ...old, mailbox_local_part: `pagos-${'d'.repeat(19)}${run}` });
    const received = (storeId: number, authentic: boolean) =>
      db.bank_payment_notices.create({
        data: {
          store_id: storeId, status: authentic ? 'unassigned' : 'untrusted', bank: 'bancolombia', parse_status: 'template',
          signature_verified: authentic, forwarder_authorized: true, ses_message_id: `antes-${storeId}`,
          content_hash: `antes-${storeId}`, received_at: new Date(),
        },
      });
    await received(store.storeId, true);
    await received(unproven.storeId, false);
    await migrate(1);
    // Solo le habían llegado avisos sin comprobar: recibe igual, pero no dice «Conectado».
    expect((await asOwner(unproven.storeId, () => sources.list())).sources).toMatchObject([{ state: 'unconfirmed', last_notice_at: null }]);
    const listed = await asOwner(store.storeId, () => sources.list());
    expect(listed.sources).toMatchObject([{ name: 'Correo principal', email: mail.email, state: 'connected', bank_account_ids: [store.accountId] }]);

    // Quitado y aplicada otra vez: no se repite ni vuelve a la lista.
    const [gone] = (await asOwner(removed.storeId, () => sources.list())).sources;
    await asOwner(removed.storeId, () => sources.remove(gone.id));
    await migrate(1);
    expect((await asOwner(store.storeId, () => sources.list())).sources).toHaveLength(1);
    expect((await asOwner(removed.storeId, () => sources.list())).sources).toHaveLength(0);

    const amount = nextAmount();
    await send(mail, amount, '1111');
    expect(await usable(store.storeId, amount)).toHaveLength(1);
  });

  it('una dirección que solo está en la configuración de antes también recibe', async () => {
    const mail: Mail = { mailbox_local_part: `pagos-${'c'.repeat(19)}${run}`, email: `durante-${run}@example.com` };
    const store = await seedStore('1113', {
      mailbox_local_part: mail.mailbox_local_part, mailbox_domain: DOMAIN, authorized_forwarder_email: mail.email,
    });
    const [amount, second] = [nextAmount(), nextAmount()];
    await Promise.all([send(mail, amount, '1113'), send(mail, second, '1113')]);
    expect(await usable(store.storeId, amount)).toHaveLength(1);
    expect(await usable(store.storeId, second)).toHaveLength(1);
    expect(await db.payment_notice_source_stores.count({ where: { store_id: store.storeId } })).toBe(1);
  });

  it('el mismo pago por dos correos a la vez: un solo aviso usable', async () => {
    const store = await seedStore('2222');
    const [one, two] = [await addMail([store.storeId], [store.accountId], true), await addMail([store.storeId], [store.accountId])];
    for (let round = 0; round < 5; round++) {
      const amount = nextAmount();
      await Promise.all([send(one, amount, '2222'), send(two, amount, '2222')]);
      const all = await noticesOf(store.storeId, amount);
      expect(all).toHaveLength(2);
      const [kept, copy] = [all.find((n) => n.status === 'unassigned'), all.find((n) => n.status === 'discarded')];
      expect(copy).toMatchObject({ status_reason: 'duplicate_source', duplicate_of_notice_id: kept?.id });
    }
  });

  it('dos transferencias iguales de verdad, avisadas a dos correos: dos usables', async () => {
    const store = await seedStore('3333');
    const [one, two] = [await addMail([store.storeId], [store.accountId], true), await addMail([store.storeId], [store.accountId])];
    const amount = nextAmount();
    for (const mail of [one, one, two, two]) await send(mail, amount, '3333');
    expect(await noticesOf(store.storeId, amount)).toHaveLength(4);
    expect(await usable(store.storeId, amount)).toHaveLength(2);
  });

  it('quitar un correo lo deja sin valor desde ese momento; el otro sigue igual', async () => {
    const store = await seedStore('4444');
    const [one, two] = [await addMail([store.storeId], [store.accountId], true), await addMail([store.storeId], [store.accountId])];
    const before = nextAmount();
    await send(one, before, '4444');
    await asOwner(store.storeId, () => sources.remove(one.id));
    const [after, other] = [nextAmount(), nextAmount()];
    await send(one, after, '4444');
    await send(two, other, '4444');
    expect(await usable(store.storeId, before)).toHaveLength(1);
    expect(await noticesOf(store.storeId, after)).toMatchObject([{ status: 'untrusted', status_reason: 'source_removed' }]);
    expect(await usable(store.storeId, other)).toHaveLength(1);
  });

  it('uno sin comprobar, descartado a mano, no descarta el auténtico que llega por el otro correo', async () => {
    const store = await seedStore('4545');
    const [one, two] = [await addMail([store.storeId], [store.accountId], true), await addMail([store.storeId], [store.accountId])];
    const discard = (id: number) =>
      db.bank_payment_notices.update({ where: { id }, data: { status: 'discarded', status_reason: 'manual' } });
    const [doubtful, authentic] = [nextAmount(), nextAmount()];
    signatures.verify.mockResolvedValueOnce({ ...signed, verified: false });
    await send(one, doubtful, '4545');
    await discard((await noticesOf(store.storeId, doubtful))[0].id);
    await send(two, doubtful, '4545');
    expect(await usable(store.storeId, doubtful)).toHaveLength(1);
    // Si el descartado sí era auténtico, su copia tampoco es dinero nuevo.
    await send(one, authentic, '4545');
    await discard((await noticesOf(store.storeId, authentic))[0].id);
    await send(two, authentic, '4545');
    expect(await usable(store.storeId, authentic)).toHaveLength(0);
  });

  it('el aviso que llega a la dirección de otro correo de la lista lo dice, y no ofrece agregarlo', async () => {
    const store = await seedStore('4646');
    const [one, two] = [await addMail([store.storeId], [store.accountId], true), await addMail([store.storeId], [store.accountId])];
    const amount = nextAmount();
    await send({ ...one, email: two.email }, amount, '4646');
    expect(await noticesOf(store.storeId, amount)).toMatchObject([
      { status: 'untrusted', status_reason: 'other_mailbox', unlisted_forwarder_email: null },
    ]);
  });

  it('una tienda nunca ve los correos ni los avisos de otra', async () => {
    const [a, b] = [await seedStore('5551'), await seedStore('5552')];
    const mail = await addMail([b.storeId], [b.accountId], true);
    const amount = nextAmount();
    await send(mail, amount, '5552');
    expect(await noticesOf(a.storeId, amount)).toHaveLength(0);
    await asOwner(a.storeId, async () => {
      expect(await sources.list()).toMatchObject({ sources: [], unlisted: [] });
      expect(await prisma.bank_payment_notices.count({ where: { amount } })).toBe(0);
      await expect(sources.remove(mail.id)).rejects.toMatchObject({ errorCode: 'PAYVAL_SOURCE_NOT_FOUND' });
    });
  });

  describe('un correo para varias tiendas', () => {
    /** Dos tiendas que reciben en la misma cuenta. */
    async function sharedPair(last4: string, bank?: string) {
      const [a, b] = [await seedStore(last4, {}, bank), await seedStore('0000')];
      await db.bank_account_stores.create({
        data: { bank_account_id: a.accountId, store_id: b.storeId, organization_id: organizationId },
      });
      await db.payment_assistant_destination_accounts.updateMany({ where: { store_id: b.storeId }, data: { bank_account_id: a.accountId } });
      return { a, b, mail: await addMail([a.storeId, b.storeId], [a.accountId]) };
    }

    it('va a la única que tiene la venta', async () => {
      const { a, b, mail } = await sharedPair('6661');
      const amount = nextAmount();
      await pendingSale(b.storeId, a.accountId, amount);
      await send(mail, amount, '6661');
      expect(await usable(b.storeId, amount)).toHaveLength(1);
      expect(await noticesOf(a.storeId, amount)).toHaveLength(0);
    });

    it('si la otra ya cobró una transferencia igual en mostrador, pregunta; con su propio aviso, no', async () => {
      const { a, b, mail } = await sharedPair('6670');
      const amount = nextAmount();
      const sale = await collectedSale(a.storeId, a.accountId, amount);
      await pendingSale(b.storeId, a.accountId, amount);
      await send(mail, amount, '6670');
      expect([...(await noticesOf(a.storeId, amount)), ...(await noticesOf(b.storeId, amount))]).toHaveLength(0);
      const [held] = await asOwner(a.storeId, () => holds.list());
      expect(held).toMatchObject({ reason: 'several_stores' });
      expect(held.stores.map((store) => store.id).sort()).toEqual([a.storeId, b.storeId].sort());

      // Era el de mostrador. El siguiente ya solo puede ser de la otra.
      const { notice_id } = await asOwner(a.storeId, () => holds.assign(held.id, a.storeId));
      await db.bank_payment_notice_uses.create({
        data: { store_id: a.storeId, notice_id, source_type: 'order_payment', source_id: sale.payments[0].id, method: 'manual' },
      });
      await send(mail, amount, '6670');
      expect(await usable(b.storeId, amount)).toHaveLength(1);
    });

    it('el mismo mensaje entregado dos veces a la vez no queda en espera y además usable', async () => {
      const { a, b, mail } = await sharedPair('6671');
      const [amount, id] = [nextAmount(), `${run}-repetido`];
      await send(mail, amount, '6671', id);
      expect(await asOwner(a.storeId, () => holds.list())).toHaveLength(1);
      await pendingSale(b.storeId, a.accountId, amount);
      // La segunda entrega miró antes de que la primera terminara.
      const seen = jest.spyOn(holds, 'alreadySeen').mockResolvedValueOnce(false).mockResolvedValueOnce(false);
      expect(await send(mail, amount, '6671', id)).toEqual({ status: 'duplicate' });
      seen.mockRestore();
      expect(await noticesOf(b.storeId, amount)).toHaveLength(0);
      expect(await asOwner(a.storeId, () => holds.list())).toHaveLength(1);
    });

    it('el correo que pasa a una tienda que ya tiene el suyo deja su propia copia', async () => {
      const [a, b] = [await seedStore('6672'), await seedStore('6673')];
      const [moved, own] = [await addMail([a.storeId], [a.accountId], true), await addMail([b.storeId], [b.accountId], true)];
      await asOwner(a.storeId, () =>
        sources.update(moved.id, { store_ids: [a.storeId, b.storeId], bank_account_ids: [a.accountId, b.accountId] }));
      await asOwner(b.storeId, () => sources.update(moved.id, { store_ids: [b.storeId], bank_account_ids: [b.accountId] }));
      const [amount, id] = [nextAmount(), `${run}-movido`];
      await send(own, amount, '6673', id);
      await send(moved, amount, '6673', id);
      const all = await noticesOf(b.storeId, amount);
      expect(all).toMatchObject([{ source_id: own.id, status: 'unassigned' }, { source_id: moved.id, status: 'discarded' }]);
    });

    it('si las dos tienen una venta igual, ninguna lo usa hasta que una persona elige, y solo una vez', async () => {
      const { a, b, mail } = await sharedPair('6662');
      const amount = nextAmount();
      await pendingSale(a.storeId, a.accountId, amount);
      await pendingSale(b.storeId, a.accountId, amount);
      await send(mail, amount, '6662');
      expect([...(await noticesOf(a.storeId, amount)), ...(await noticesOf(b.storeId, amount))]).toHaveLength(0);
      const [held] = await asOwner(a.storeId, () => holds.list());
      expect(held).toMatchObject({ reason: 'several_stores', amount });

      const chosen = await Promise.allSettled([
        asOwner(a.storeId, () => holds.assign(held.id, a.storeId)),
        asOwner(a.storeId, () => holds.assign(held.id, b.storeId)),
      ]);
      expect(chosen.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect([...(await usable(a.storeId, amount)), ...(await usable(b.storeId, amount))]).toHaveLength(1);
      expect(await asOwner(a.storeId, () => holds.list())).toHaveLength(0);
    });

    it('la venta se registra después del aviso: se entrega solo', async () => {
      const { a, b, mail } = await sharedPair('6663');
      const amount = nextAmount();
      await send(mail, amount, '6663');
      expect(await asOwner(a.storeId, () => holds.list())).toMatchObject([{ reason: 'no_sale' }]);
      await pendingSale(b.storeId, a.accountId, amount);
      await holds.retry();
      expect(await usable(b.storeId, amount)).toHaveLength(1);
      expect(await asOwner(a.storeId, () => holds.list())).toHaveLength(0);
    });

    const both = async (a: { storeId: number }, b: { storeId: number }, amount: number) =>
      [...(await usable(a.storeId, amount)), ...(await usable(b.storeId, amount))];

    it('el mismo pago por dos correos compartidos: una sola pregunta y un solo aviso usable', async () => {
      const { a, b, mail } = await sharedPair('6664');
      const second = await addMail([a.storeId, b.storeId], [a.accountId]);
      for (let round = 0; round < 3; round++) {
        const amount = nextAmount();
        await pendingSale(a.storeId, a.accountId, amount);
        await pendingSale(b.storeId, a.accountId, amount);
        await Promise.all([send(mail, amount, '6664'), send(second, amount, '6664')]);
        const held = await asOwner(a.storeId, () => holds.list());
        expect(held).toHaveLength(1);
        await asOwner(a.storeId, () => holds.assign(held[0].id, b.storeId));
        expect(await both(a, b, amount)).toMatchObject([{ store_id: b.storeId }]);
        expect(await noticesOf(b.storeId, amount)).toHaveLength(2);
        expect(await asOwner(a.storeId, () => holds.list())).toHaveLength(0);
      }
    });

    it('ya entregado a una tienda, el correo propio de la otra solo trae una copia', async () => {
      const { a, b, mail } = await sharedPair('6665');
      const own = await addMail([b.storeId], [a.accountId]);
      const amount = nextAmount();
      await pendingSale(a.storeId, a.accountId, amount);
      await send(mail, amount, '6665');
      const [kept] = await usable(a.storeId, amount);
      await send(own, amount, '6665');
      expect(await noticesOf(b.storeId, amount)).toMatchObject([{ status: 'discarded', duplicate_of_notice_id: kept.id }]);
      expect(await both(a, b, amount)).toHaveLength(1);
    });

    it('si esperaba tienda y llega por el correo propio de una, es de esa y no se pregunta más', async () => {
      const { a, b, mail } = await sharedPair('6666');
      const own = await addMail([b.storeId], [a.accountId]);
      const amount = nextAmount();
      await send(mail, amount, '6666');
      expect(await asOwner(a.storeId, () => holds.list())).toHaveLength(1);
      await send(own, amount, '6666');
      expect(await both(a, b, amount)).toMatchObject([{ store_id: b.storeId }]);
      expect(await asOwner(a.storeId, () => holds.list())).toHaveLength(0);
    });

    it('dos pagos iguales de verdad por dos correos compartidos: dos preguntas, dos usables', async () => {
      const { a, b, mail } = await sharedPair('6667');
      const second = await addMail([a.storeId, b.storeId], [a.accountId]);
      const amount = nextAmount();
      for (const each of [mail, mail, second, second]) await send(each, amount, '6667');
      const held = await asOwner(a.storeId, () => holds.list());
      expect(held).toHaveLength(2);
      await asOwner(a.storeId, () => holds.assign(held[0].id, a.storeId));
      await asOwner(a.storeId, () => holds.assign(held[1].id, b.storeId));
      expect(await usable(a.storeId, amount)).toHaveLength(1);
      expect(await usable(b.storeId, amount)).toHaveLength(1);
    });

    it('descartado mientras esperaba, su copia por otro correo tampoco es dinero nuevo', async () => {
      const { a, b, mail } = await sharedPair('6668');
      const [second, own] = [await addMail([a.storeId, b.storeId], [a.accountId]), await addMail([b.storeId], [a.accountId])];
      const amount = nextAmount();
      await send(mail, amount, '6668');
      const [held] = await asOwner(a.storeId, () => holds.list());
      await asOwner(a.storeId, () => holds.discard(held.id));
      for (const each of [second, own]) await send(each, amount, '6668');
      expect(await asOwner(a.storeId, () => holds.list())).toHaveLength(0);
      expect(await both(a, b, amount)).toHaveLength(0);
    });

    it('uno sin comprobar, descartado mientras esperaba, no descarta el auténtico', async () => {
      const { a, b, mail } = await sharedPair('6674');
      const second = await addMail([a.storeId, b.storeId], [a.accountId]);
      const amount = nextAmount();
      signatures.verify.mockResolvedValueOnce({ ...signed, verified: false });
      await send(mail, amount, '6674');
      const [held] = await asOwner(a.storeId, () => holds.list());
      await asOwner(a.storeId, () => holds.discard(held.id));
      await send(second, amount, '6674');
      expect(await asOwner(a.storeId, () => holds.list())).toMatchObject([{ trusted: true }]);
    });

    it('el auténtico toma el lugar del que no se pudo comprobar', async () => {
      const { a, b, mail } = await sharedPair('6669');
      const second = await addMail([a.storeId, b.storeId], [a.accountId]);
      const amount = nextAmount();
      signatures.verify.mockResolvedValueOnce({ ...signed, verified: false });
      await send(mail, amount, '6669');
      expect(await asOwner(a.storeId, () => holds.list())).toMatchObject([{ trusted: false }]);
      await send(second, amount, '6669');
      const held = await asOwner(a.storeId, () => holds.list());
      expect(held).toMatchObject([{ trusted: true }]);
      await asOwner(a.storeId, () => holds.assign(held[0].id, a.storeId));
      expect(await usable(a.storeId, amount)).toHaveLength(1);
      expect(await noticesOf(a.storeId, amount)).toHaveLength(2);
    });

    it('repartirlo desde la pantalla lo conecta de verdad a las dos tiendas, con sus cuentas', async () => {
      const [a, b] = [await seedStore('7771'), await seedStore('7772')];
      const mail = await addMail([a.storeId], [a.accountId], true);
      await asOwner(a.storeId, () =>
        sources.update(mail.id, { store_ids: [a.storeId, b.storeId], bank_account_ids: [a.accountId, b.accountId] }));
      expect((await asOwner(b.storeId, () => sources.list())).sources).toMatchObject([
        { id: mail.id, scope: 'organization', store_ids: [a.storeId, b.storeId] },
      ]);
      const amount = nextAmount();
      await send(mail, amount, '7772');
      expect(await both(a, b, amount)).toMatchObject([{ store_id: b.storeId }]);
    });

    describe('Nequi, que no dice a qué cuenta entró', () => {
      /** El correo del dueño atiende a Centro y a Norte, cada una con su propia Nequi. */
      async function twoNequis(last4s: [string, string]) {
        const [a, b] = [await seedStore(last4s[0], {}, 'Nequi'), await seedStore(last4s[1], {}, 'Nequi')];
        return { a, b, mail: await addMail([a.storeId, b.storeId], [a.accountId, b.accountId]) };
      }
      const candidateOf = (storeId: number, paymentId: number) =>
        asOwner(storeId, async () => (await matching.candidatesForPayment(`order_payment:${paymentId}`)).candidates[0]);

      it('dos tiendas con su Nequi en el mismo correo: pregunta, aunque una sola tenga la venta', async () => {
        const { a, b, mail } = await twoNequis(['8811', '8822']);
        const amount = nextAmount();
        await pendingSale(a.storeId, a.accountId, amount);
        await sendNequi(mail, amount);
        await holds.retry();
        expect(await both(a, b, amount)).toHaveLength(0);
        const [held] = await asOwner(a.storeId, () => holds.list());
        expect(held).toMatchObject({ reason: 'several_accounts', destination_account_last4: null, trusted: true });
        expect(held.stores.map((store) => store.id).sort()).toEqual([a.storeId, b.storeId].sort());

        // Era de Norte, que todavía no había registrado su venta.
        await asOwner(a.storeId, () => holds.assign(held.id, b.storeId));
        expect(await both(a, b, amount)).toMatchObject([{ store_id: b.storeId, destination_account_last4: null }]);
      });

      it('ninguna de las dos lo ve como «Verificado», ni uno que ya se había guardado con la cuenta', async () => {
        const { a, mail } = await twoNequis(['8833', '8844']);
        const amount = nextAmount();
        const order = await pendingSale(a.storeId, a.accountId, amount);
        const payment = await db.payments.findFirstOrThrow({ where: { order_id: order.id } });
        await sendNequi(mail, amount);
        const [held] = await asOwner(a.storeId, () => holds.list());
        const { notice_id } = await asOwner(a.storeId, () => holds.assign(held.id, a.storeId));
        expect(await candidateOf(a.storeId, payment.id)).toMatchObject({ notice_id, band: 'review' });
        await db.bank_payment_notices.update({ where: { id: notice_id }, data: { destination_account_last4: a.last4 } });
        expect(await candidateOf(a.storeId, payment.id)).toMatchObject({ notice_id, band: 'review' });
      });

      it('con una sola Nequi entre las dos tiendas va a su dueña, aunque la otra tenga una venta igual', async () => {
        const [a, b] = [await seedStore('8855'), await seedStore('8866', {}, 'Nequi')];
        const mail = await addMail([a.storeId, b.storeId], [a.accountId, b.accountId]);
        const amount = nextAmount();
        await pendingSale(a.storeId, a.accountId, amount);
        await sendNequi(mail, amount);
        expect(await both(a, b, amount)).toMatchObject([{ store_id: b.storeId, destination_account_last4: '8866' }]);
      });

      it('la Nequi de la otra tienda que avisa a su propio correo no confunde', async () => {
        const [a, b] = [await seedStore('8877', {}, 'Nequi'), await seedStore('8888', {}, 'Nequi')];
        const mail = await addMail([a.storeId, b.storeId], [a.accountId]);
        await addMail([b.storeId], [b.accountId]);
        const amount = nextAmount();
        await sendNequi(mail, amount);
        expect(await both(a, b, amount)).toMatchObject([{ store_id: a.storeId, destination_account_last4: '8877' }]);
      });

      it('sin saber la cuenta, una venta a otro banco no decide la tienda', async () => {
        const { a, b, mail } = await sharedPair('8899', 'Nequi');
        const other = await db.bank_accounts.create({
          data: { organization_id: organizationId, store_id: a.storeId, name: 'Ahorros', account_number: `${run}8800`, bank_name: 'Bancolombia' },
        });
        const amount = nextAmount();
        await pendingSale(a.storeId, other.id, amount);
        await sendNequi(mail, amount, 'otra@example.com');
        expect(await both(a, b, amount)).toHaveLength(0);
        // La venta de Norte sí es a Nequi: se entrega sola.
        await pendingSale(b.storeId, a.accountId, amount);
        await holds.retry();
        expect(await both(a, b, amount)).toMatchObject([{ store_id: b.storeId }]);
      });
    });

    it('ofrece agregar el correo desconocido aunque el aviso todavía espere tienda', async () => {
      const { a, mail } = await sharedPair('7774');
      const email = `nuevo-${run}@example.com`;
      await send({ ...mail, email }, nextAmount(), '7774');
      expect(await asOwner(a.storeId, () => holds.list())).toHaveLength(1);
      expect((await asOwner(a.storeId, () => sources.list())).unlisted).toMatchObject([{ email }]);
    });

    it('al desactivar una tienda, el correo se puede pausar y sus avisos en duda los ve la que sigue', async () => {
      const { a, b, mail } = await sharedPair('7773');
      const amount = nextAmount();
      await send(mail, amount, '7773');
      const [waiting] = await asOwner(a.storeId, () => holds.list());
      // Solo estaba en duda para la tienda que se desactiva.
      await db.payment_notice_holds.update({ where: { id: waiting.id }, data: { candidate_store_ids: [b.storeId] } });
      expect(await asOwner(a.storeId, () => holds.list())).toHaveLength(0);
      await db.stores.update({ where: { id: b.storeId }, data: { is_active: false } });
      const [held] = await asOwner(a.storeId, () => holds.list());
      expect(held.stores).toMatchObject([{ id: a.storeId }]);
      await asOwner(a.storeId, () => holds.assign(held.id, a.storeId));
      expect(await usable(a.storeId, amount)).toHaveLength(1);

      expect((await asOwner(a.storeId, () => sources.list())).sources[0]).toMatchObject({ id: mail.id, can_edit: true });
      expect((await asOwner(a.storeId, () => sources.update(mail.id, { paused: true }))).status).toBe('paused');
      await asOwner(a.storeId, () => sources.update(mail.id, { store_ids: [a.storeId] }));
      expect(await db.payment_notice_source_stores.count({ where: { source_id: mail.id } })).toBe(1);
    });
  });
});
