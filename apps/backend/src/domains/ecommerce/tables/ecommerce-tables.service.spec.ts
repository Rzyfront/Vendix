import { Test, TestingModule } from '@nestjs/testing';
import { EcommerceTablesService } from './ecommerce-tables.service';
import { EcommerceTablesController } from './ecommerce-tables.controller';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { TablesService } from '../../store/tables/tables.service';
import { TableSessionsService } from '../../store/tables/table-sessions.service';
import { SettingsService } from '../../store/settings/settings.service';
import { KitchenFireService } from '../../store/kitchen-fire/kitchen-fire.service';
import { MenuAvailabilityCheckerService } from '../../store/menus/menu-availability-checker.service';
import { NotificationsSseService } from '../../store/notifications/notifications-sse.service';

describe('EcommerceTablesService — resolveByToken (QR-por-mesa)', () => {
  let receiptUploads: any;
  let eventEmitter: any;
  let reportedPayments: { report: jest.Mock; correct: jest.Mock; withdraw: jest.Mock };
  let service: EcommerceTablesService;
  let prismaMock: any;
  let tablesService: any;
  let tableSessionsService: any;
  let settingsService: any;
  let kitchenFireService: any;
  let menuAvailabilityChecker: any;
  let sseService: any;
  let notificationsService: any;
  let context: any;

  const STORE_ID = 100;
  const TABLE_ID = 5;
  const TOKEN = 'abc-123-xyz';
  const SESSION_ID = 77;
  const ORDER_ID = 901;

  beforeEach(() => {
    context = {
      store_id: STORE_ID,
      organization_id: 1,
      user_id: undefined,
      is_super_admin: false,
    };

    prismaMock = {
      accounts_receivable: { findMany: jest.fn().mockResolvedValue([]) },
      tables: {
        findFirst: jest.fn(),
      },
      store_settings: {
        findUnique: jest.fn(),
      },
      table_sessions: {
        update: jest.fn(),
        // HIGH-6 — lectura de la sesión que el cliente creía tener, para
        // decidir si se movió a otra mesa. Por defecto "no existe abierta".
        findFirst: jest.fn().mockResolvedValue(null),
      },
      orders: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };

    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue(context);
    jest
      .spyOn(RequestContextService, 'getStoreId')
      .mockReturnValue(STORE_ID);
    jest
      .spyOn(RequestContextService, 'getUserId')
      .mockReturnValue(undefined);

    tablesService = {
      update: jest.fn(),
      getActiveSession: jest.fn(),
      // Step 2 (QR-mesa): per-table waiter resolution used by
      // dispatchStaffNotification. Default = no waiters → broadcast fallback.
      getAssignedWaiterUserIds: jest.fn().mockResolvedValue([]),
    };

    tableSessionsService = {
      openTableSessionPublic: jest.fn(),
      addItems: jest.fn(),
    };

    settingsService = {};

    kitchenFireService = {};

    menuAvailabilityChecker = {
      getBlockedProductIds: jest.fn().mockResolvedValue(new Set()),
    };

    sseService = {
      push: jest.fn(),
    };

    // Step 3 (QR-mesa): staff notifications now route per-user via
    // sendToUsers (assigned waiters) with a createAndBroadcast fallback.
    notificationsService = {
      sendToUsers: jest.fn().mockResolvedValue([]),
      createAndBroadcast: jest.fn().mockResolvedValue(undefined),
    };

    // Payment / infra deps — not exercised by resolveByToken, mocked as
    // empty stubs so the 14-arg constructor is satisfied.
    // `customersService` entró al constructor (posición 5) sin que este spec
    // se actualizara: la suite entera dejó de compilar (TS2554) y por tanto
    // de correr. Se repone aquí como stub vacío — `resolveByToken` no lo usa.
    const customersService = {};
    const storePaymentMethodsService = {};
    const paymentEncryptionService = {};
    const wompiClientFactory = {};
    const s3Service = { signUrl: jest.fn(), signThumbnailUrl: jest.fn().mockResolvedValue(null) };
    const redis = {};

    receiptUploads = { uploadForDiner: jest.fn().mockResolvedValue({}) };
    eventEmitter = { emit: jest.fn() };
    reportedPayments = {
      report: jest.fn().mockResolvedValue({ payment_id: 9 }),
      correct: jest.fn().mockResolvedValue(undefined),
      withdraw: jest.fn().mockResolvedValue(undefined),
    };
    service = new EcommerceTablesService(
      prismaMock as any,
      tablesService as any,
      tableSessionsService as any,
      settingsService as any,
      customersService as any,
      kitchenFireService as any,
      menuAvailabilityChecker as any,
      sseService as any,
      notificationsService as any,
      storePaymentMethodsService as any,
      paymentEncryptionService as any,
      wompiClientFactory as any,
      s3Service as any,
      redis as any,
      {} as any, // webhookHandler
      receiptUploads as any,
      eventEmitter as any,
      reportedPayments as any,
    );
  });

  afterEach(() => jest.clearAllMocks());

  // Helper: configure the store_settings row to return a given behavior.
  const setBehavior = (
    behavior: string,
    auto_fire = false,
  ) => {
    prismaMock.store_settings.findUnique.mockResolvedValue({
      settings: { restaurant: { qr_scan_behavior: behavior, qr_auto_fire: auto_fire } },
    });
  };

  const mockTableFound = () => {
    prismaMock.tables.findFirst.mockResolvedValue({
      id: TABLE_ID,
      name: 'Mesa 1',
      status: 'available',
    });
  };

  describe('QUI-1351: comprobante del comensal', () => {
    const FILE = { buffer: Buffer.from('x') } as Express.Multer.File;
    const arrange = (row: unknown, attempts = 1) => {
      jest.spyOn(service as any, 'resolveActiveSessionByToken').mockResolvedValue({
        store_id: STORE_ID, table: { id: TABLE_ID, name: 'M5' }, session: { id: SESSION_ID, order_id: ORDER_ID },
      });
      jest.spyOn(service as any, 'getQrSettings').mockResolvedValue({ enable_table_checkout: true });
      prismaMock.payments = {
        findFirst: jest.fn().mockResolvedValue(row),
        findMany: jest.fn().mockResolvedValue([
          { id: 8, amount: '106000', receipt_s3_key: 'k', store_payment_method: { system_payment_method: { type: 'bank_transfer' } } },
        ]),
      };
      const chain: any = { set: jest.fn(() => chain), incr: jest.fn(() => chain), expire: jest.fn(() => chain), exec: jest.fn(async () => [[null, null], [null, attempts]]) };
      (service as any).redis = { multi: () => chain };
      return chain;
    };

    it('lo sube al pago pendiente de SU mesa; la respuesta no trae enlace al archivo', async () => {
      arrange({ id: 8, state: 'pending' });
      await expect(service.uploadPaymentReceipt(TOKEN, 8, FILE)).resolves.toEqual({ payment_id: 8, has_receipt: true });
      expect(prismaMock.payments.findFirst.mock.calls[0][0].where).toMatchObject({ id: 8, order_id: ORDER_ID });
      expect(receiptUploads.uploadForDiner).toHaveBeenCalledWith(ORDER_ID, 8, FILE);
    });

    it('el pago de otra mesa no existe para este enlace', async () => {
      arrange(null);
      await expect(service.uploadPaymentReceipt(TOKEN, 99, FILE)).rejects.toMatchObject({ errorCode: 'PAYVAL_PAYMENT_NOT_FOUND' });
      expect(receiptUploads.uploadForDiner).not.toHaveBeenCalled();
    });

    it('cuando caja ya confirmó, no recibe más archivos', async () => {
      arrange({ id: 8, state: 'succeeded' });
      await expect(service.uploadPaymentReceipt(TOKEN, 8, FILE)).rejects.toMatchObject({ errorCode: 'PAYVAL_RECEIPT_DINER_NOT_PENDING' });
      expect(receiptUploads.uploadForDiner).not.toHaveBeenCalled();
    });

    it('pasado el máximo de intentos de la mesa, lo dice y no sube', async () => {
      const chain = arrange({ id: 8, state: 'pending' }, 11);
      await expect(service.uploadPaymentReceipt(TOKEN, 8, FILE)).rejects.toMatchObject({ errorCode: 'PAYVAL_RECEIPT_DINER_LIMIT' });
      expect(receiptUploads.uploadForDiner).not.toHaveBeenCalled();
      // El vencimiento se fija solo con el primer intento: insistir no lo alarga.
      expect(chain.set).toHaveBeenCalledWith(expect.any(String), 0, 'EX', 3600, 'NX');
      expect(chain.expire).not.toHaveBeenCalled();
    });

    it('la cuenta del comensal dice qué pagos esperan a caja y si ya envió comprobante, sin la llave del archivo', async () => {
      arrange(null);
      tableSessionsService.findOne = jest.fn().mockResolvedValue({ order: {} });
      prismaMock.orders.findFirst.mockResolvedValue({ grand_total: 106000, total_paid: 0 });
      prismaMock.order_items = { findMany: jest.fn().mockResolvedValue([]) };
      const bill = await service.getBill(TOKEN);
      expect(bill.pending_payments).toEqual([
        {
          payment_id: 8, amount: 106000, method_type: 'bank_transfer', has_receipt: true, awaiting_bank: false, bank_rejected: false,
          store_payment_method_id: null, method_name: null, reference: null, editable: false,
        },
      ]);
    });

    it('un pago pendiente que ya no cabe en lo que falta no deja al comensal esperando', async () => {
      arrange(null);
      tableSessionsService.findOne = jest.fn().mockResolvedValue({ order: {} });
      prismaMock.orders.findFirst.mockResolvedValue({
        grand_total: 106000, total_paid: 106000,
        payments: [{ state: 'succeeded', amount: 106000, withheld_amount: 0 }],
      });
      prismaMock.order_items = { findMany: jest.fn().mockResolvedValue([]) };
      const bill = await service.getBill(TOKEN);
      expect(bill.balance_due).toBe(0);
      expect(bill.pending_payments).toEqual([]);
    });
  });

  describe('QUI-1343: regreso del comensal desde Wompi', () => {
    const wompiPayment = (state: string) => ({
      id: 8, order_id: ORDER_ID, amount: 59500, state, gateway_reference: 'vendix_100_901_1', transaction_id: null,
      // Turned off while the diner was paying: it is confirmed all the same (QUI-1405).
      store_payment_method: { state: 'disabled', custom_config: { a: 1 }, system_payment_method: { type: 'wompi' } },
    });
    const arrange = (state: string) => {
      jest.spyOn(service as any, 'resolveActiveSessionByToken').mockResolvedValue({
        store_id: STORE_ID, table: { id: TABLE_ID, name: 'Mesa 1' }, session: { id: SESSION_ID, order_id: ORDER_ID },
      });
      jest.spyOn(service as any, 'getQrSettings').mockResolvedValue({ enable_table_checkout: true });
      prismaMock.payments = {
        findFirst: jest.fn().mockResolvedValue(wompiPayment(state)),
        findUnique: jest.fn().mockResolvedValue({ state: 'succeeded' }),
        update: jest.fn(),
      };
      prismaMock.store_payment_methods = { findFirst: jest.fn().mockResolvedValue(null) };
      (service as any).paymentEncryptionService = { decryptConfig: () => ({}) };
      (service as any).wompiClientFactory = {
        getClient: () => ({ getTransactionsByReference: async () => ({ data: [txn] }) }),
      };
      (service as any).webhookHandler = { applyWompiTransaction: jest.fn().mockResolvedValue('succeeded') };
      return (service as any).webhookHandler.applyWompiTransaction as jest.Mock;
    };
    const txn = { id: 'w-1', status: 'APPROVED', reference: 'vendix_100_901_1', created_at: '2026-12-22T10:00:00Z' };

    it('aplica el pago por el mismo camino del webhook, que asienta y actualiza el saldo', async () => {
      const apply = arrange('pending');
      await expect(service.confirmWompiTablePayment(TOKEN, 8)).resolves.toMatchObject({ state: 'succeeded' });
      expect(apply).toHaveBeenCalledWith(txn, STORE_ID);
      expect(prismaMock.payments.update).not.toHaveBeenCalled();
      // Las pantallas las avisa el evento del webhook, una sola vez.
      expect(sseService.push).not.toHaveBeenCalled();
      expect(notificationsService.createAndBroadcast).toHaveBeenCalledTimes(1);
    });

    it('si el webhook llegó primero, solo refresca las pantallas', async () => {
      const apply = arrange('succeeded');
      await service.confirmWompiTablePayment(TOKEN, 8);
      expect(apply).not.toHaveBeenCalled();
      expect(sseService.push).toHaveBeenCalledWith(STORE_ID, expect.objectContaining({ type: 'payment.confirmed' }));
      expect(notificationsService.createAndBroadcast).not.toHaveBeenCalled();
    });
  });

  describe('menu_only', () => {
    it('returns context without session_id and does not mutate table', async () => {
      mockTableFound();
      setBehavior('menu_only');

      const result = await service.resolveByToken(TOKEN);

      expect(result.table).toEqual({ id: TABLE_ID, name: 'Mesa 1' });
      expect(result.behavior).toBe('menu_only');
      expect(result.auto_fire).toBe(false);
      expect(result.session_id).toBeUndefined();
      expect(tablesService.update).not.toHaveBeenCalled();
      expect(tableSessionsService.openTableSessionPublic).not.toHaveBeenCalled();
    });
  });

  describe('QUI-1492: orden a nombre de un cliente por una tarjeta sin confirmar', () => {
    const card = (holder_name: string | null) => ({ card: { holder_name, account: { customer_id: 9 } } });
    const seen = async (loyalty_card_orders: object[], customer_id: number | null = 9) => {
      mockTableFound();
      setBehavior('menu_only');
      tablesService.getActiveSession.mockResolvedValue({ id: SESSION_ID, order_id: ORDER_ID });
      prismaMock.orders.findFirst.mockImplementation(async ({ select }: any) =>
        select.loyalty_card_orders
          ? { loyalty_card_orders }
          : { customer_id },
      );
      prismaMock.users = {
        findFirst: jest.fn().mockResolvedValue({ first_name: 'Guardado', last_name: 'Reservado' }),
      };
      return (await service.resolveByToken(TOKEN)).customer;
    };

    it('en la mesa se ve el nombre que escribió, no el guardado', async () => {
      expect(await seen([card('Ana Prueba')])).toEqual({ id: 9, name: 'Ana' });
    });

    it('si la orden sigue sin cliente, se ve igual', async () => {
      expect(await seen([card('Ana Prueba')], null)).toEqual({ id: 9, name: 'Ana' });
      expect(await seen([], null)).toBeNull();
    });

    it('solo cuenta la tarjeta del cliente que tiene hoy la orden', async () => {
      await seen([]);
      const asked = prismaMock.orders.findFirst.mock.calls.find(([args]: any) => args.select?.loyalty_card_orders);
      expect(asked[0].select.loyalty_card_orders.where).toEqual({
        card: { confirmed_at: null, account: { customer_id: 9 } },
      });
    });

    it('si eliminó la tarjeta, «Cliente»', async () => {
      expect(await seen([card(null)])).toEqual({ id: 9, name: 'Cliente' });
    });

    it('sin tarjeta, el primer nombre de siempre', async () => {
      expect(await seen([])).toEqual({ id: 9, name: 'Guardado' });
    });
  });

  describe('mark_occupied', () => {
    it('calls tablesService.update with status=occupied', async () => {
      mockTableFound();
      setBehavior('mark_occupied');

      const result = await service.resolveByToken(TOKEN);

      expect(tablesService.update).toHaveBeenCalledWith(TABLE_ID, {
        status: 'occupied',
      });
      expect(result.session_id).toBeUndefined();
      expect(tableSessionsService.openTableSessionPublic).not.toHaveBeenCalled();
    });

    it('skips update when table is already occupied (idempotent)', async () => {
      prismaMock.tables.findFirst.mockResolvedValue({
        id: TABLE_ID,
        name: 'Mesa 1',
        status: 'occupied',
      });
      setBehavior('mark_occupied');

      const result = await service.resolveByToken(TOKEN);

      expect(tablesService.update).not.toHaveBeenCalled();
      expect(result.session_id).toBeUndefined();
    });
  });

  describe('open_tab', () => {
    it('opens a public session and returns session_id', async () => {
      mockTableFound();
      setBehavior('open_tab');
      tableSessionsService.openTableSessionPublic.mockResolvedValue({
        id: SESSION_ID,
        order_id: ORDER_ID,
        opened_by: null,
      });

      const result = await service.resolveByToken(TOKEN);

      expect(tableSessionsService.openTableSessionPublic).toHaveBeenCalledWith(
        TABLE_ID,
      );
      expect(result.session_id).toBe(SESSION_ID);
    });
  });

  describe('require_staff', () => {
    it('does NOT open a session and broadcasts a persisted notification when no waiters are assigned', async () => {
      mockTableFound();
      setBehavior('require_staff');

      const result = await service.resolveByToken(TOKEN);
      // notifyStaffTableScan is fire-and-forget (`void dispatch...`); flush
      // the micro/macrotask queue so the dispatch completes before asserting.
      await new Promise((resolve) => setImmediate(resolve));

      expect(tableSessionsService.openTableSessionPublic).not.toHaveBeenCalled();
      expect(result.session_id).toBeUndefined();
      // No assigned waiters → store-wide fallback (createAndBroadcast) with
      // the qr_table_scan type and public_token baked into the payload (Step 4b).
      expect(notificationsService.createAndBroadcast).toHaveBeenCalledWith(
        STORE_ID,
        'qr_table_scan',
        expect.any(String),
        expect.any(String),
        expect.objectContaining({
          table_id: TABLE_ID,
          public_token: TOKEN,
        }),
      );
      expect(notificationsService.sendToUsers).not.toHaveBeenCalled();
    });

    it('sends one notice to every assigned waiter via sendToUsers', async () => {
      mockTableFound();
      setBehavior('require_staff');
      tablesService.getAssignedWaiterUserIds.mockResolvedValue([42, 43]);

      await service.resolveByToken(TOKEN);
      await new Promise((resolve) => setImmediate(resolve));

      expect(notificationsService.sendToUsers).toHaveBeenCalledTimes(1);
      expect(notificationsService.sendToUsers).toHaveBeenCalledWith(
        STORE_ID,
        [42, 43],
        'qr_table_scan',
        expect.any(String),
        expect.any(String),
        expect.objectContaining({ table_id: TABLE_ID, public_token: TOKEN }),
      );
      expect(notificationsService.createAndBroadcast).not.toHaveBeenCalled();
    });
  });

  describe('edge cases', () => {
    it('throws TABLE_NOT_FOUND when token does not resolve', async () => {
      prismaMock.tables.findFirst.mockResolvedValue(null);
      setBehavior('menu_only');

      await expect(service.resolveByToken('unknown')).rejects.toThrow(
        VendixHttpException,
      );
    });

    it('throws when token is empty', async () => {
      await expect(service.resolveByToken('')).rejects.toThrow(
        VendixHttpException,
      );
    });

    it('defaults to menu_only when restaurant block is absent', async () => {
      mockTableFound();
      prismaMock.store_settings.findUnique.mockResolvedValue({
        settings: {},
      });

      const result = await service.resolveByToken(TOKEN);

      expect(result.behavior).toBe('menu_only');
      expect(result.session_id).toBeUndefined();
    });
  });

  // ------------------------------------------------------------------
  // HIGH-6 — cambio de mesa: defensa en frío de `resolveByToken`.
  //
  // El `public_token` está pegado a la MESA, no a la sesión. Tras un
  // traslado/intercambio, el comensal que recarga la página trae en su
  // `localStorage` una sesión que ya no vive en esta mesa. El parámetro
  // OPCIONAL `knownSessionId` deja que el servidor lo detecte y responda un
  // marcador; su AUSENCIA debe preservar el contrato viejo intacto.
  // ------------------------------------------------------------------
  describe('session_moved (HIGH-6 — defensa en frío del cambio de mesa)', () => {
    const OTHER_TABLE_ID = TABLE_ID + 1;

    it('marca session_moved cuando la sesión conocida sigue abierta en OTRA mesa', async () => {
      mockTableFound();
      setBehavior('open_tab');
      tableSessionsService.openTableSessionPublic.mockResolvedValue({
        id: SESSION_ID,
      });
      tablesService.getActiveSession.mockResolvedValue(null);
      // La sesión que el cliente creía tener sigue viva, pero en otra mesa.
      prismaMock.table_sessions.findFirst.mockResolvedValue({
        table_id: OTHER_TABLE_ID,
      });

      const result = await service.resolveByToken(TOKEN, 4242);

      expect(prismaMock.table_sessions.findFirst).toHaveBeenCalledWith({
        where: { id: 4242, closed_at: null },
        select: { table_id: true },
      });
      expect(result.session_moved).toBe(true);
      // Reabrir el link de la mesa anterior no abre allí otra cuenta.
      expect(tableSessionsService.openTableSessionPublic).not.toHaveBeenCalled();
      expect(result.session_id).toBeUndefined();
    });

    it('NO marca session_moved cuando la sesión conocida es la activa de esta mesa', async () => {
      mockTableFound();
      setBehavior('mark_occupied');
      tablesService.getActiveSession.mockResolvedValue({
        id: SESSION_ID,
        order_id: ORDER_ID,
      });

      const result = await service.resolveByToken(TOKEN, SESSION_ID);

      // Coinciden: ni siquiera se consulta la tabla de sesiones.
      expect(prismaMock.table_sessions.findFirst).not.toHaveBeenCalled();
      expect(result.session_moved).toBeUndefined();
    });

    it('NO marca session_moved cuando la sesión conocida ya se cerró (ese carril es session_closed)', async () => {
      mockTableFound();
      setBehavior('mark_occupied');
      tablesService.getActiveSession.mockResolvedValue(null);
      // `closed_at: null` no matchea → la sesión conocida está cerrada.
      prismaMock.table_sessions.findFirst.mockResolvedValue(null);

      const result = await service.resolveByToken(TOKEN, 4242);

      expect(result.session_moved).toBeUndefined();
    });

    it('omite la consulta y el marcador cuando el cliente NO manda session_id (cliente viejo)', async () => {
      mockTableFound();
      setBehavior('mark_occupied');
      tablesService.getActiveSession.mockResolvedValue(null);

      const result = await service.resolveByToken(TOKEN);

      expect(prismaMock.table_sessions.findFirst).not.toHaveBeenCalled();
      expect(result.session_moved).toBeUndefined();
      expect(Object.keys(result)).not.toContain('session_moved');
    });
  });

  // R54 — recargar la página de la mesa no es volver a escanear el QR.
  describe('resume (recarga de una visita en curso)', () => {
    const expectNoEffects = async () => {
      await new Promise((resolve) => setImmediate(resolve));
      expect(tablesService.update).not.toHaveBeenCalled();
      expect(tableSessionsService.openTableSessionPublic).not.toHaveBeenCalled();
      expect(notificationsService.createAndBroadcast).not.toHaveBeenCalled();
      expect(notificationsService.sendToUsers).not.toHaveBeenCalled();
    };

    it.each(['menu_only', 'mark_occupied', 'open_tab', 'require_staff'])(
      'no repite los efectos del escaneo en %s',
      async (behavior) => {
        mockTableFound();
        setBehavior(behavior);
        tablesService.getActiveSession.mockResolvedValue(null);
        await service.resolveByToken(TOKEN, undefined, true);
        await expectNoEffects();
      },
    );

    it('devuelve la cuenta que sigue abierta en esta mesa', async () => {
      mockTableFound();
      setBehavior('require_staff');
      tablesService.getActiveSession.mockResolvedValue({ id: SESSION_ID, order_id: ORDER_ID });
      const result = await service.resolveByToken(TOKEN, SESSION_ID, true);
      expect(result.session_id).toBe(SESSION_ID);
      expect(result.session_closed).toBeUndefined();
      await expectNoEffects();
    });

    it('cuenta cerrada: lo dice, no la reabre ni entrega la de otro grupo', async () => {
      mockTableFound();
      setBehavior('open_tab');
      tablesService.getActiveSession.mockResolvedValue({ id: SESSION_ID, order_id: ORDER_ID });
      const result = await service.resolveByToken(TOKEN, 4242, true);
      expect(result.session_closed).toBe(true);
      expect(result.session_id).toBeUndefined();
      expect(result.customer).toBeNull();
      expect(prismaMock.orders.findFirst).not.toHaveBeenCalled();
      await expectNoEffects();
    });

    it('cuenta movida a otra mesa: session_moved, no session_closed', async () => {
      mockTableFound();
      setBehavior('open_tab');
      tablesService.getActiveSession.mockResolvedValue(null);
      prismaMock.table_sessions.findFirst.mockResolvedValue({ table_id: TABLE_ID + 1 });
      const result = await service.resolveByToken(TOKEN, 4242, true);
      expect(result.session_moved).toBe(true);
      expect(result.session_closed).toBeUndefined();
      await expectNoEffects();
    });

    it('reescanear con la cuenta aún abierta vuelve a ella sin avisar otra vez', async () => {
      mockTableFound();
      setBehavior('require_staff');
      tablesService.getActiveSession.mockResolvedValue({ id: SESSION_ID, order_id: ORDER_ID });
      const result = await service.resolveByToken(TOKEN, SESSION_ID);
      expect(result.session_id).toBe(SESSION_ID);
      await expectNoEffects();
    });
  });

  describe('QUI-1343: payTable en línea cuando la cuenta crece', () => {
    const arrange = (total: number, pending: any[], txns: any[] = []) => {
      jest.spyOn(service as any, 'resolveActiveSessionByToken').mockResolvedValue({
        store_id: STORE_ID, table: { id: TABLE_ID, name: 'M5' }, session: { id: SESSION_ID, order_id: ORDER_ID },
      });
      jest.spyOn(service as any, 'getQrSettings').mockResolvedValue({ enable_table_checkout: true });
      prismaMock.orders.findFirst.mockResolvedValue({
        id: ORDER_ID, grand_total: total, total_paid: 0, currency: 'COP', active_financial_split_id: null,
      });
      const method = { id: 1, state: 'enabled', custom_config: { a: 1 }, system_payment_method: { type: 'wompi' } };
      prismaMock.store_payment_methods = { findFirst: jest.fn().mockResolvedValue(method) };
      (service as any).storePaymentMethodsService = { findOne: jest.fn().mockResolvedValue(method) };
      prismaMock.payments = {
        findMany: jest.fn().mockResolvedValue(pending),
        create: jest.fn().mockResolvedValue({ id: 9 }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      };
      const client = {
        generateIntegritySignature: jest.fn(() => 'firma'),
        getAcceptanceTokens: async () => ({ acceptance_token: 'a', personal_auth_token: 'b' }),
        getTransactionsByReference: jest.fn(async () => ({ data: txns })),
      };
      (service as any).paymentEncryptionService = { decryptConfig: () => ({ public_key: 'pub' }) };
      (service as any).wompiClientFactory = { getClient: () => client };
      return client;
    };
    const pay = () => service.payTable(TOKEN, { store_payment_method_id: 1 } as any) as Promise<any>;
    const opened = { id: 8, amount: 50000, gateway_reference: 'ref-50' };

    it('50.000 abierto sin pagar y la cuenta sube a 60.000: pago y referencia nuevos por 60.000', async () => {
      arrange(60000, [opened]);
      const result = await pay();
      const created = prismaMock.payments.create.mock.calls[0][0].data;
      expect(created).toMatchObject({ amount: 60000, state: 'pending' });
      expect(result.payment_id).toBe(9);
      expect(result.wompi_data).toMatchObject({ amount_in_cents: 6000000, reference: created.gateway_reference });
      expect(created.gateway_reference).not.toBe('ref-50');
    });

    it('con el mismo monto reutiliza el pago pendiente', async () => {
      const client = arrange(50000, [opened]);
      const result = await pay();
      expect(result).toMatchObject({ payment_id: 8, wompi_data: { reference: 'ref-50', amount_in_cents: 5000000 } });
      expect(prismaMock.payments.updateMany).toHaveBeenCalledWith({
        where: { id: 8, state: 'pending' }, data: { updated_at: expect.any(Date) },
      });
      expect(prismaMock.payments.create).not.toHaveBeenCalled();
      expect(client.getTransactionsByReference).not.toHaveBeenCalled();
    });

    it.each(['PENDING', 'APPROVED'])('con el pago de 50.000 %s en Wompi no abre otro por 60.000', async (status) => {
      arrange(60000, [opened], [{ id: 'w', status, amount_in_cents: 5000000 }]);
      await expect(pay()).rejects.toMatchObject({ errorCode: 'POS_TABLE_CHARGE_IN_PROGRESS_001' });
      expect(prismaMock.payments.create).not.toHaveBeenCalled();
    });

    it('si no se puede consultar el pago anterior en Wompi, no abre otro', async () => {
      const client = arrange(60000, [opened]);
      client.getTransactionsByReference.mockRejectedValue(new Error('timeout'));
      await expect(pay()).rejects.toMatchObject({ errorCode: 'POS_TABLE_CHARGE_IN_PROGRESS_001' });
      expect(prismaMock.payments.create).not.toHaveBeenCalled();
    });

    describe('la tienda cambió de cuenta de Wompi después del intento (QUI-1405)', () => {
      const before = { ...opened, created_at: new Date('2026-12-26T08:00:00Z') };
      const after = { ...opened, created_at: new Date('2026-12-26T10:00:00Z') };
      const change = (pending: any, txns: any[] = []) => {
        const client = arrange(50000, [pending], txns);
        const method = {
          id: 1, state: 'enabled', system_payment_method: { type: 'wompi' },
          custom_config: { a: 1, previous_keys: [{ a: 0, replaced_at: '2026-12-26T09:00:00Z' }] },
        };
        prismaMock.store_payment_methods.findFirst.mockResolvedValue(method);
        (service as any).storePaymentMethodsService.findOne.mockResolvedValue(method);
        return client;
      };

      const during = { ...opened, created_at: new Date('2026-12-26T09:00:03Z') };

      it.each([
        ['PENDING', 'antes del cambio', before],
        ['APPROVED', 'antes del cambio', before],
        ['PENDING', 'mientras se cambiaban las llaves', during],
      ])('con el mismo monto %s en la anterior, creado %s, no cobra otra vez', async (status, _when, pending) => {
        change(pending, [{ id: 'w', status, amount_in_cents: 5000000 }]);
        await expect(pay()).rejects.toMatchObject({ errorCode: 'POS_TABLE_CHARGE_IN_PROGRESS_001' });
        expect(prismaMock.payments.create).not.toHaveBeenCalled();
      });

      it.each([
        ['no responde', undefined, 'Vuelve a intentar'],
        ['ya no acepta sus llaves', 401, 'ya no acepta las llaves'],
      ])('si la anterior %s, no cobra y dice qué hacer', async (_how, statusCode, message) => {
        change(before).getTransactionsByReference.mockRejectedValue(
          Object.assign(new Error('no'), { statusCode }),
        );
        await expect(pay()).rejects.toMatchObject({
          errorCode: 'POS_TABLE_CHARGE_IN_PROGRESS_001', message: expect.stringContaining(message),
        });
        expect(prismaMock.payments.create).not.toHaveBeenCalled();
      });

      it('si no llegó a pagarse, cobra en la nueva con otra referencia', async () => {
        change(before);
        const result = await pay();
        expect(result.payment_id).toBe(9);
        expect(result.wompi_data.reference).not.toBe('ref-50');
      });

      it('un intento ya hecho en la nueva se reutiliza', async () => {
        const client = change(after);
        await expect(pay()).resolves.toMatchObject({ payment_id: 8, wompi_data: { reference: 'ref-50' } });
        expect(client.getTransactionsByReference).not.toHaveBeenCalled();
      });

      it.each([
        ['cerrado sin pagar', []],
        ['rechazado', [{ id: 'w', status: 'DECLINED', amount_in_cents: 5000000 }]],
      ])('un intento %s en la nueva no estorba aunque la anterior ya no acepte sus llaves', async (_how, txns) => {
        const current = change(after, txns);
        prismaMock.orders.findFirst.mockResolvedValue({
          id: ORDER_ID, grand_total: 60000, total_paid: 0, currency: 'COP', active_financial_split_id: null,
        });
        const previous = {
          getTransactionsByReference: jest.fn().mockRejectedValue(
            Object.assign(new Error('unauthorized'), { statusCode: 401 }),
          ),
        };
        (service as any).wompiClientFactory = {
          getClient: (key: string) => (key.includes('previous') ? previous : current),
        };
        await expect(pay()).resolves.toMatchObject({ payment_id: 9, wompi_data: { amount_in_cents: 6000000 } });
        expect(previous.getTransactionsByReference).not.toHaveBeenCalled();
      });
    });

    it('un intento rechazado en Wompi no estorba', async () => {
      arrange(60000, [opened], [{ id: 'w', status: 'DECLINED', amount_in_cents: 5000000 }]);
      await expect(pay()).resolves.toMatchObject({ payment_id: 9 });
    });
  });

  describe('QUI-1343: el comensal no paga dos veces aunque total_paid esté desactualizado', () => {
    const TOTAL = 60000;
    const arrange = (order: Record<string, unknown>) => {
      jest.spyOn(service as any, 'resolveActiveSessionByToken').mockResolvedValue({
        store_id: STORE_ID, table: { id: TABLE_ID, name: 'M5' }, session: { id: SESSION_ID, order_id: ORDER_ID },
      });
      jest.spyOn(service as any, 'getQrSettings').mockResolvedValue({ enable_table_checkout: true });
      prismaMock.orders.findFirst.mockResolvedValue({
        id: ORDER_ID, grand_total: TOTAL, total_paid: 0, currency: 'COP', payment_form: '1',
        active_financial_split_id: null, payments: [], ...order,
      });
      (service as any).storePaymentMethodsService = {
        findOne: jest.fn().mockResolvedValue({ id: 1, state: 'enabled', system_payment_method: { type: 'cash' } }),
      };
      prismaMock.payments = { findMany: jest.fn().mockResolvedValue([]), create: jest.fn().mockResolvedValue({ id: 9 }) };
      prismaMock.order_items = { findMany: jest.fn().mockResolvedValue([]) };
      tableSessionsService.findOne = jest.fn().mockResolvedValue({ order: { grand_total: TOTAL } });
    };
    const pay = () => service.payTable(TOKEN, { store_payment_method_id: 1 } as any);
    const voided = { state: 'cancelled', amount: TOTAL };

    it('cobro anulado y luego pago completo en línea: cuenta en $0 y otro pago rechazado', async () => {
      arrange({ payments: [voided, { state: 'succeeded', amount: TOTAL }] });
      await expect(service.getBill(TOKEN)).resolves.toMatchObject({ total_paid: TOTAL, balance_due: 0 });
      await expect(pay()).rejects.toMatchObject({ errorCode: 'PAY_INVALID_AMOUNT_001' });
      expect(prismaMock.payments.create).not.toHaveBeenCalled();
    });

    it('cobro anulado sin otro pago: puede pagar el total', async () => {
      arrange({ payments: [voided] });
      await expect(service.getBill(TOKEN)).resolves.toMatchObject({ total_paid: 0, balance_due: TOTAL });
      await pay();
      expect(reportedPayments.report.mock.calls[0][1].amount).toBe(TOTAL);
    });

    it.each([
      ['bank_transfer', 6000],
      ['cash', undefined],
    ])('QUI-1449: %s guarda la propina que vio el comensal (%s), sin cobrarla', async (type, tip) => {
      arrange({
        subtotal_amount: TOTAL, tax_amount: 0,
        stores: { store_settings: { settings: { pos: { tips: { suggested_enabled: true, suggested_type: 'percentage', suggested_value: 10 } } } } },
      });
      tableSessionsService.findOne.mockResolvedValue({ order: { grand_total: TOTAL, subtotal_amount: TOTAL, tax_amount: 0 } });
      (service as any).storePaymentMethodsService.findOne.mockResolvedValue({ id: 1, state: 'enabled', system_payment_method: { type } });
      await expect(service.getBill(TOKEN)).resolves.toMatchObject({ suggested_tip: { amount: 6000, total_with_tip: TOTAL + 6000 } });
      await pay();
      const [orderId, data, , actor] = reportedPayments.report.mock.calls[0];
      expect(orderId).toBe(ORDER_ID);
      expect(data.amount).toBe(TOTAL);
      expect(actor).toMatchObject({ source: 'diner' });
      expect(actor.extra.suggested_tip).toBe(tip);
    });

    it('pago parcial en línea: solo puede pagar lo que falta', async () => {
      arrange({ payments: [{ state: 'succeeded', amount: 50000 }] });
      await pay();
      expect(reportedPayments.report.mock.calls[0][1].amount).toBe(10000);
    });

    describe('QUI-1488: el mesero confirmó una transferencia y falta el banco', () => {
      const awaited = (amount: number, metadata: Record<string, unknown> = {}) => ({
        id: 5, state: 'pending', amount,
        gateway_response: { table_session_id: SESSION_ID, metadata: { awaiting_bank: true, ...metadata } },
      });

      it.each(['wompi', 'cash', 'bank_transfer'])('por el total: no puede pagar otra vez con %s', async (type) => {
        arrange({ payments: [awaited(TOTAL)] });
        (service as any).storePaymentMethodsService.findOne.mockResolvedValue({
          id: 1, state: 'enabled', system_payment_method: { type },
        });
        for (const amount of [undefined, TOTAL]) {
          await expect(
            service.payTable(TOKEN, { store_payment_method_id: 1, amount } as any),
          ).rejects.toMatchObject({ errorCode: 'POS_TABLE_AWAITING_TRANSFER_001' });
        }
        expect(prismaMock.payments.create).not.toHaveBeenCalled();
        expect(reportedPayments.report).not.toHaveBeenCalled();
      });

      it('por una parte: solo puede pagar el resto', async () => {
        arrange({ payments: [awaited(40000)] });
        await expect(
          service.payTable(TOKEN, { store_payment_method_id: 1, amount: TOTAL } as any),
        ).rejects.toMatchObject({ errorCode: 'POS_TABLE_AWAITING_TRANSFER_001' });
        await expect(service.getBill(TOKEN)).resolves.toMatchObject({ balance_due: TOTAL, payable_amount: 20000 });
        await pay();
        expect(reportedPayments.report.mock.calls[0][1].amount).toBe(20000);
      });

      it('si Pagos la rechazó, puede volver a pagar', async () => {
        arrange({ payments: [awaited(TOTAL, { bank_rejected_at: '2026-12-29T10:00:00.000Z' })] });
        await pay();
        expect(reportedPayments.report.mock.calls[0][1].amount).toBe(TOTAL);
      });

      it('la cuenta le dice al celular cuál espera al banco', async () => {
        arrange({ payments: [awaited(TOTAL)] });
        const method = { store_payment_method: { system_payment_method: { type: 'bank_transfer' } } };
        prismaMock.payments.findMany.mockResolvedValue([
          { ...awaited(40000), ...method },
          { id: 6, state: 'pending', amount: 20000, gateway_response: { table_session_id: SESSION_ID }, ...method },
          { ...awaited(9000, { bank_rejected_at: '2026-12-29T10:00:00.000Z' }), id: 7, ...method },
        ]);
        await expect(service.getBill(TOKEN)).resolves.toMatchObject({
          pending_payments: [
            { payment_id: 5, awaiting_bank: true, bank_rejected: false },
            { payment_id: 6, awaiting_bank: false, bank_rejected: false },
            { payment_id: 7, awaiting_bank: false, bank_rejected: true },
          ],
        });
      });
    });

    it('orden a crédito: conserva los abonos que no están en los pagos', async () => {
      arrange({ payment_form: '2', total_paid: 20000, remaining_balance: 40000 });
      await expect(service.getBill(TOKEN)).resolves.toMatchObject({ total_paid: 20000, balance_due: 40000 });
    });

    describe('QUI-1519: el comensal avisa su pago con comprobante', () => {
      const FILE = { buffer: Buffer.from('x') } as Express.Multer.File;
      const reported = (amount: number, receipt = true) => ({
        id: 5, state: 'pending', amount, receipt_uploaded_at: receipt ? new Date() : null,
        gateway_response: { table_session_id: SESSION_ID, reported_payment: { source: 'diner', by_user_id: null, by_name: null, at: 'x' } },
      });
      const method = (type: string) =>
        (service as any).storePaymentMethodsService.findOne.mockResolvedValue({
          id: 1, state: 'enabled', system_payment_method: { type, processing_mode: 'DIRECT' },
        });
      const allowAttempts = () => jest.spyOn(service as any, 'assertDinerReceiptAttempts').mockResolvedValue(undefined);

      it.each(['bank_transfer', 'card', 'voucher', 'paypal'])('%s: el aviso viaja con su archivo y su parte del total', async (type) => {
        arrange({});
        method(type);
        allowAttempts();
        await expect(
          service.payTable(TOKEN, { store_payment_method_id: 1, amount: 20000, idempotency_key: 'k-1' } as any, undefined, FILE),
        ).resolves.toEqual({ payment_id: 9, state: 'pending' });
        expect(reportedPayments.report).toHaveBeenCalledWith(
          ORDER_ID, expect.objectContaining({ store_payment_method_id: 1, amount: 20000, idempotency_key: 'k-1' }), FILE,
          expect.objectContaining({ source: 'diner' }),
        );
        expect(prismaMock.payments.create).not.toHaveBeenCalled();
      });

      it('lo que ya avisó con comprobante no se paga otra vez', async () => {
        arrange({ payments: [reported(40000)] });
        await expect(service.getBill(TOKEN)).resolves.toMatchObject({ balance_due: TOTAL, payable_amount: 20000 });
        await expect(
          service.payTable(TOKEN, { store_payment_method_id: 1, amount: TOTAL } as any),
        ).rejects.toMatchObject({ errorCode: 'REPORTED_PAYMENT_NOT_ALLOWED_001' });
      });

      it('si la red repite el envío, responde con el aviso que ya quedó', async () => {
        const row = reported(TOTAL);
        const sent = {
          ...row, store_payment_method_id: 1,
          gateway_response: { ...row.gateway_response, reported_payment: { ...row.gateway_response.reported_payment, request_key: 'k-1' } },
        };
        arrange({ payments: [sent] });
        method('bank_transfer');
        for (const amount of [TOTAL, undefined]) {
          await expect(
            service.payTable(TOKEN, { store_payment_method_id: 1, amount, idempotency_key: 'k-1' } as any, undefined, FILE),
          ).resolves.toEqual({ payment_id: 5, state: 'pending' });
        }
        expect(reportedPayments.report).not.toHaveBeenCalled();
        await expect(
          service.payTable(TOKEN, { store_payment_method_id: 1, amount: TOTAL, idempotency_key: 'k-2' } as any, undefined, FILE),
        ).rejects.toMatchObject({ errorCode: 'REPORTED_PAYMENT_NOT_ALLOWED_001' });
      });

      it('lo avisado que no llegó al banco se puede volver a pagar', async () => {
        const row = reported(TOTAL);
        const gateway_response = {
          ...row.gateway_response, metadata: { bank_rejected_at: new Date(Date.now() + 1000).toISOString() },
        };
        arrange({ payments: [{ ...row, gateway_response }] });
        await expect(service.getBill(TOKEN)).resolves.toMatchObject({ payable_amount: TOTAL });
      });

      it('pedir que cobren en efectivo no le impide pagar en línea', async () => {
        arrange({ payments: [reported(TOTAL, false)] });
        await expect(service.getBill(TOKEN)).resolves.toMatchObject({ payable_amount: TOTAL });
      });

      it('corrige y retira solo si la tienda cobra desde la mesa', async () => {
        arrange({});
        const dto = { store_payment_method_id: 1, amount: 10000 };
        await service.correctReportedPayment(TOKEN, 5, dto);
        expect(reportedPayments.correct).toHaveBeenCalledWith(ORDER_ID, 5, dto, undefined, 'diner');
        await service.withdrawReportedPayment(TOKEN, 5);
        expect(reportedPayments.withdraw).toHaveBeenCalledWith(ORDER_ID, 5, 'diner');
        (service as any).getQrSettings.mockResolvedValue({ enable_table_checkout: false });
        await expect(service.withdrawReportedPayment(TOKEN, 5)).rejects.toMatchObject({ errorCode: 'TABLE_INVALID_STATUS' });
      });

      it('ofrece los métodos encendidos y dice cuáles piden comprobante', async () => {
        arrange({});
        const row = (id: number, type: string, state = 'enabled') => ({
          id, state, display_name: type, system_payment_method: { type, name: type, processing_mode: 'DIRECT' },
        });
        (service as any).storePaymentMethodsService.getEnabledForStore = jest.fn().mockResolvedValue([
          row(1, 'cash'), row(2, 'bank_transfer'), row(3, 'card'), row(4, 'wompi'), row(5, 'wallet'), row(6, 'voucher', 'disabled'),
        ]);
        const methods = await service.getTablePaymentMethods(TOKEN);
        expect(methods.map(({ type, requires_receipt }) => [type, requires_receipt])).toEqual([
          ['cash', false], ['bank_transfer', true], ['card', true], ['wompi', false],
        ]);
      });
    });

    it('QUI-1360: a crédito con una cuota condonada, solo se le cobra lo que aún debe', async () => {
      arrange({ payment_form: '2', total_paid: 20000, remaining_balance: 25000 });
      await expect(service.getBill(TOKEN)).resolves.toMatchObject({ balance_due: 25000 });
      await pay();
      expect(prismaMock.payments.create.mock.calls[0][0].data.amount).toBe(25000);
    });

    it('QUI-1360: a crédito, un pago en línea aprobado tarde no cuenta como pagado', async () => {
      arrange({
        payment_form: '2', total_paid: 0, remaining_balance: TOTAL,
        payments: [{
          state: 'succeeded', amount: 50000,
          gateway_response: { reconciliation_required: true, reconciliation_reason: 'approved_after_local_cancellation' },
        }],
      });
      await expect(service.getBill(TOKEN)).resolves.toMatchObject({ total_paid: 0, balance_due: TOTAL });
    });

    it('QUI-1361: a crédito pagada, devuelta y reactivada, el comensal no debe nada y no puede pagar', async () => {
      arrange({ payment_form: '2', total_paid: 0, remaining_balance: 0 });
      prismaMock.accounts_receivable.findMany.mockResolvedValue([{ paid_amount: TOTAL, balance: 0 }]);
      await expect(service.getBill(TOKEN)).resolves.toMatchObject({ balance_due: 0 });
      await expect(pay()).rejects.toMatchObject({ errorCode: 'PAY_INVALID_AMOUNT_001' });
      expect(prismaMock.payments.create).not.toHaveBeenCalled();
    });

    it('QUI-1360: a crédito sin saldo guardado todavía, se le cobra el total', async () => {
      arrange({ payment_form: '2', total_paid: 0, remaining_balance: 0 });
      await expect(service.getBill(TOKEN)).resolves.toMatchObject({ balance_due: TOTAL });
    });
  });

  describe('payTable — cuenta dividida', () => {
    it('rechaza con SPLIT_ACCOUNT_LOCKED y no inserta pagos si la orden tiene split activo', async () => {
      jest.spyOn(service as any, 'resolveActiveSessionByToken').mockResolvedValue({
        store_id: STORE_ID,
        table: { id: TABLE_ID, name: 'M5' },
        session: { id: SESSION_ID, order_id: ORDER_ID },
      });
      jest.spyOn(service as any, 'getQrSettings').mockResolvedValue({ enable_table_checkout: true });
      (service as any).storePaymentMethodsService = {
        findOne: jest.fn().mockResolvedValue({
          id: 1,
          state: 'enabled',
          system_payment_method: { type: 'cash' },
        }),
      };
      prismaMock.payments = { create: jest.fn() };
      prismaMock.orders.findFirst.mockResolvedValue({
        id: ORDER_ID,
        grand_total: 100,
        total_paid: 0,
        remaining_balance: 0,
        currency: 'COP',
        active_financial_split_id: 12,
      });

      const err: any = await service
        .payTable(TOKEN, { store_payment_method_id: 1 } as any)
        .catch((e) => e);

      expect(err).toBeInstanceOf(VendixHttpException);
      expect(err.errorCode).toBe('SPLIT_ACCOUNT_LOCKED');
      expect(prismaMock.payments.create).not.toHaveBeenCalled();
      expect(prismaMock.orders.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({ active_financial_split_id: true }),
        }),
      );
    });
  });

  describe('addOrderItems — adiciones desde el QR (QUI-1277)', () => {
    it('envía las adiciones a la cuenta como canal en línea, con el mismo validador de mesa', async () => {
      jest.spyOn(service as any, 'getQrSettings').mockResolvedValue({ behavior: 'open_tab', auto_fire: false });
      prismaMock.tables.findFirst.mockResolvedValue({ id: TABLE_ID, name: 'M5' });
      tablesService.getActiveSession.mockResolvedValue({ id: SESSION_ID, order_id: ORDER_ID });
      tableSessionsService.addItems.mockResolvedValue({
        order: { id: ORDER_ID, order_items: [{}], subtotal_amount: 55000 },
      });
      const dto = { items: [{ product_id: 100, quantity: 1, option_ids: [11, 12] }] };

      await service.addOrderItems(TOKEN, dto as any);

      expect(tableSessionsService.addItems).toHaveBeenCalledWith(SESSION_ID, dto, { channel: 'ecommerce' });
    });

    it('si la selección no es válida, el comensal recibe el rechazo y no se avisa a la mesa', async () => {
      jest.spyOn(service as any, 'getQrSettings').mockResolvedValue({ behavior: 'open_tab', auto_fire: true });
      prismaMock.tables.findFirst.mockResolvedValue({ id: TABLE_ID, name: 'M5' });
      tablesService.getActiveSession.mockResolvedValue({ id: SESSION_ID, order_id: ORDER_ID });
      tableSessionsService.addItems.mockRejectedValue(new Error('Puedes elegir máximo 2 en Ingredientes'));

      await expect(
        service.addOrderItems(TOKEN, { items: [{ product_id: 100, quantity: 1, option_ids: [11, 12, 13] }] } as any),
      ).rejects.toThrow('Puedes elegir máximo 2 en Ingredientes');
      expect(sseService.push).not.toHaveBeenCalled();
    });
  });

  describe('QUI-1484: el pedido del QR no se pudo enviar a cocina', () => {
    const arrange = (kitchen_auto_fire?: { enabled: boolean }) => {
      prismaMock.stores = {
        ...prismaMock.stores,
        findUnique: jest.fn().mockResolvedValue({ industries: ['restaurant'] }),
      };
      prismaMock.store_settings.findFirst = jest.fn().mockResolvedValue({
        settings: { restaurant: { kitchen_auto_fire } },
      });
      notificationsService.createAndBroadcast = jest.fn().mockResolvedValue(null);
    };
    const fail = (kitchen_auto_fire?: { enabled: boolean }) => {
      arrange(kitchen_auto_fire);
      prismaMock.orders.findFirst.mockResolvedValue({ order_number: 'ORD5', order_items: [{ id: 1 }] });
      kitchenFireService.prepareFireContext = jest.fn().mockRejectedValue(new Error('sin insumo'));
      return (service as any).tryAutoFire(STORE_ID, ORDER_ID);
    };

    it('avisa a la tienda y no rompe el pedido', async () => {
      await expect(fail({ enabled: true })).resolves.toBe(false);
      expect(notificationsService.createAndBroadcast).toHaveBeenCalledTimes(1);
      expect(notificationsService.createAndBroadcast).toHaveBeenCalledWith(
        STORE_ID,
        'kitchen_dispatch_failed',
        'Un pedido no llegó a cocina',
        expect.stringContaining('ORD5'),
        expect.objectContaining({ order_id: ORDER_ID }),
      );
    });

    describe('dos pedidos de la misma mesa casi a la vez', () => {
      const taken = () => new VendixHttpException(ErrorCodes.KITCHEN_FIRE_ALL_ALREADY_CONSUMED);
      /** Lo que queda sin enviar en cada lectura de la cuenta. */
      const race = (...reads: number[][]) => {
        arrange({ enabled: true });
        for (const ids of reads) {
          prismaMock.orders.findFirst.mockResolvedValueOnce({ order_items: ids.map((id) => ({ id })) });
        }
        prismaMock.orders.findFirst.mockResolvedValue({ order_number: 'ORD5', order_items: [] });
        prismaMock.$transaction = jest.fn((run: any) => run(prismaMock));
        kitchenFireService.prepareFireContext = jest.fn(async (_id: number, ids: number[]) => ({
          firedItemIds: ids,
        }));
        kitchenFireService.emitKitchenFiredAfterCommit = jest.fn();
        kitchenFireService.sendPendingDeliveryLines = jest.fn().mockResolvedValue(null);
        return (service as any).tryAutoFire(STORE_ID, ORDER_ID);
      };

      it('si el otro envío tomó uno, el plato que quedó sí llega a cocina', async () => {
        kitchenFireService.fireOrderItemsInTx = jest
          .fn()
          .mockRejectedValueOnce(taken())
          .mockResolvedValue({ ticketId: 8, firedItemSnapshots: [{}] });
        await expect(race([1, 2], [2])).resolves.toBe(true);
        expect(kitchenFireService.prepareFireContext.mock.calls.map((c: any[]) => c[1])).toEqual([[1, 2], [2]]);
        expect(kitchenFireService.emitKitchenFiredAfterCommit).toHaveBeenCalledTimes(1);
        expect(notificationsService.createAndBroadcast).not.toHaveBeenCalled();
      });

      it('si el otro envío los tomó todos, calla', async () => {
        kitchenFireService.fireOrderItemsInTx = jest.fn().mockRejectedValue(taken());
        await expect(race([1, 2], [])).resolves.toBe(false);
        expect(kitchenFireService.fireOrderItemsInTx).toHaveBeenCalledTimes(1);
        expect(notificationsService.createAndBroadcast).not.toHaveBeenCalled();
      });

      it('si tras reintentar aún queda uno, avisa a la tienda', async () => {
        kitchenFireService.fireOrderItemsInTx = jest.fn().mockRejectedValue(taken());
        await expect(race([1, 2], [2], [2], [2])).resolves.toBe(false);
        expect(kitchenFireService.fireOrderItemsInTx).toHaveBeenCalledTimes(3);
        expect(notificationsService.createAndBroadcast).toHaveBeenCalledTimes(1);
      });
    });

    it('sin «Enviar a cocina al pedir», como antes: sin aviso', async () => {
      await expect(fail()).resolves.toBe(false);
      expect(notificationsService.createAndBroadcast).not.toHaveBeenCalled();
    });
  });

  describe('getBill — bruto por línea (tax_amount_item es por unidad, ADR-10)', () => {
    const runBill = async (line: Record<string, unknown>) => {
      jest.spyOn(service as any, 'resolveActiveSessionByToken').mockResolvedValue({
        store_id: STORE_ID,
        table: { id: TABLE_ID, name: 'M5' },
        session: { id: SESSION_ID, order_id: ORDER_ID },
      });
      tableSessionsService.findOne = jest.fn().mockResolvedValue({ order: {} });
      prismaMock.orders.findFirst.mockResolvedValue({ grand_total: 0, total_paid: 0 });
      prismaMock.order_items = {
        findMany: jest.fn().mockResolvedValue([
          { product_name: 'X', variant_image_url: null, products: null, notes: null, ...line },
        ]),
      };
      prismaMock.payments = { findMany: jest.fn().mockResolvedValue([]) };
      const bill = await service.getBill(TOKEN);
      expect(tableSessionsService.findOne).toHaveBeenCalledWith(SESSION_ID, { signImages: false });
      return bill.items[0];
    };

    it('neto 100, impuesto 19/u, qty 3 => bruto 119 / 357', async () => {
      const item = await runBill({
        quantity: 3,
        unit_price: 100,
        total_price: 300,
        tax_amount_item: 19,
        final_unit_price: null,
        price_unit_quantity: null,
      });
      expect(item.unit_price_gross).toBe(119);
      expect(item.line_total_gross).toBe(357);
      expect(item.tax_amount).toBe(57);
    });

    it('QUI-1152: la nota de la línea llega sin el marcador de la reserva', async () => {
      const item = await runBill({
        quantity: 1,
        unit_price: 100,
        total_price: 100,
        tax_amount_item: 0,
        final_unit_price: null,
        price_unit_quantity: null,
        notes: 'Sin hielo [BOOKING:{"booking_id":7,"notes":"a}]b"}]',
      });
      expect(item.notes).toBe('Sin hielo');
    });

    it('QUI-1277: las adiciones van debajo de su producto y el valor ya está en la línea', async () => {
      const item = await runBill({
        quantity: 1,
        unit_price: 55000,
        total_price: 55000,
        tax_amount_item: 0,
        final_unit_price: null,
        price_unit_quantity: null,
        order_item_options: [
          { option_name: 'Tocineta', note: null },
          { option_name: 'Maíz', note: 'poco' },
        ],
      });
      expect(item.addons).toEqual(['Tocineta', 'Maíz (poco)']);
      expect(item.line_total_gross).toBe(55000);
    });

    it('tax_amount_item null (pre-ADR-08) => bruto = neto', async () => {
      const item = await runBill({
        quantity: 3,
        unit_price: 100,
        total_price: 300,
        tax_amount_item: null,
        final_unit_price: null,
        price_unit_quantity: null,
      });
      expect(item.unit_price_gross).toBe(100);
      expect(item.line_total_gross).toBe(300);
    });

    it('expone cancelled_at por línea y se pide en el select (U2-H1)', async () => {
      jest.spyOn(service as any, 'resolveActiveSessionByToken').mockResolvedValue({
        store_id: STORE_ID,
        table: { id: TABLE_ID, name: 'M5' },
        session: { id: SESSION_ID, order_id: ORDER_ID },
      });
      tableSessionsService.findOne = jest.fn().mockResolvedValue({ order: {} });
      prismaMock.orders.findFirst.mockResolvedValue({ grand_total: 119, total_paid: 0 });
      const cancelledAt = new Date('2026-01-01T10:00:00Z');
      const base = {
        variant_image_url: null,
        products: null,
        notes: null,
        quantity: 1,
        final_unit_price: null,
        price_unit_quantity: null,
      };
      const findMany = jest.fn().mockResolvedValue([
        { ...base, product_name: 'A', unit_price: 100, total_price: 100, tax_amount_item: 19, cancelled_at: null },
        { ...base, product_name: 'B', unit_price: 50, total_price: 50, tax_amount_item: 9.5, cancelled_at: cancelledAt },
      ]);
      prismaMock.order_items = { findMany };
      prismaMock.payments = { findMany: jest.fn().mockResolvedValue([]) };

      const bill = await service.getBill(TOKEN);

      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({ cancelled_at: true }),
        }),
      );
      expect(bill.items[0].cancelled_at).toBeNull();
      expect(bill.items[1].cancelled_at).toEqual(cancelledAt);
      const grossActive = bill.items
        .filter((i) => !i.cancelled_at)
        .reduce((sum, i) => sum + i.line_total_gross, 0);
      expect(grossActive).toBe(119);
    });
  });
});

// ====================================================================
// HIGH-6 — filtro y proyección del stream del comensal para
// `session_moved`. Se prueba el controlador directamente (sólo tiene dos
// dependencias) porque `matchesDiner` / `projectForDiner` son privados y
// no hay otra superficie desde la que sean alcanzables.
// ====================================================================
describe('EcommerceTablesController — session_moved en el stream del comensal', () => {
  const SOURCE_TABLE_ID = 5;
  const TARGET_TABLE_ID = 9;
  const SOURCE_SESSION_ID = 77;
  const TARGET_SESSION_ID = 88;

  let controller: EcommerceTablesController;

  /** Evento crudo tal como lo empuja `TableSessionsService.emitSessionMoved`. */
  const swapEvent = () => ({
    id: 0,
    type: 'session_moved',
    title: 'Cuenta trasladada',
    body: 'Dos mesas intercambiaron sus cuentas',
    data: {
      mode: 'swap',
      source_table_id: SOURCE_TABLE_ID,
      target_table_id: TARGET_TABLE_ID,
      source_session_id: SOURCE_SESSION_ID,
      target_session_id: TARGET_SESSION_ID,
      source_order_id: 888901,
      target_order_id: 888902,
    },
    created_at: new Date().toISOString(),
  });

  const match = (
    ev: Record<string, unknown>,
    binding: { table_id: number; session_id: number | null; order_id: number | null } | null,
  ): boolean =>
    (controller as any).matchesDiner(ev, binding) as boolean;

  beforeEach(() => {
    controller = new EcommerceTablesController({} as any, {} as any);
  });

  describe('QUI-1351: la cuenta quedó pagada', () => {
    const paid = {
      type: 'session_paid',
      data: { table_session_id: SOURCE_SESSION_ID, order_id: 888901, payment_id: 5 },
    };
    const binding = { table_id: SOURCE_TABLE_ID, session_id: SOURCE_SESSION_ID, order_id: 888901 };

    it('le llega al comensal de esa mesa, sin el id de la orden, y a ninguna otra', () => {
      expect(match(paid, binding)).toBe(true);
      expect(match(paid, { ...binding, session_id: TARGET_SESSION_ID })).toBe(false);
      const projected = (controller as any).projectForDiner(paid);
      expect(projected).toMatchObject({ type: 'session_paid', table_session_id: SOURCE_SESSION_ID });
      expect(projected).not.toHaveProperty('order_id');
    });
  });

  describe('QUI-1488: cambió un pago de la cuenta', () => {
    const changed = (order_id: number, reason = 'payment') => ({ type: 'order.list_updated', data: { order_id, reason } });
    const binding = { table_id: SOURCE_TABLE_ID, session_id: SOURCE_SESSION_ID, order_id: 888901 };

    it('le avisa solo al comensal de esa cuenta que la vuelva a leer, sin datos', () => {
      expect(match(changed(888901), binding)).toBe(true);
      expect(match(changed(888902), binding)).toBe(false);
      expect(match(changed(888901, 'dispatch'), binding)).toBe(false);
      expect(match(changed(888901), { ...binding, order_id: null })).toBe(false);
      const projected = (controller as any).projectForDiner(changed(888901));
      expect(Object.keys(projected).sort()).toEqual(['ts', 'type']);
      expect(projected.type).toBe('bill_updated');
    });
  });

  describe('matchesDiner (default-deny)', () => {
    it('ACEPTA cuando el binding coincide por session_id de ORIGEN', () => {
      expect(
        match(swapEvent(), {
          table_id: SOURCE_TABLE_ID,
          session_id: SOURCE_SESSION_ID,
          order_id: 888901,
        }),
      ).toBe(true);
    });

    it('ACEPTA cuando el binding coincide por session_id de DESTINO (grupo desplazado en un swap)', () => {
      expect(
        match(swapEvent(), {
          table_id: TARGET_TABLE_ID,
          session_id: TARGET_SESSION_ID,
          order_id: 902,
        }),
      ).toBe(true);
    });

    it('ACEPTA cuando sólo coincide por table_id con session_id === null (ventana pre-sesión)', () => {
      expect(
        match(swapEvent(), {
          table_id: TARGET_TABLE_ID,
          session_id: null,
          order_id: null,
        }),
      ).toBe(true);
    });

    it('RECHAZA cuando no coincide ni por sesión ni por mesa (otro comensal del salón)', () => {
      expect(
        match(swapEvent(), {
          table_id: 999,
          session_id: 12345,
          order_id: 777,
        }),
      ).toBe(false);
    });

    it('RECHAZA a un comensal pre-sesión de una mesa ajena — null NO debe casar con target_session_id null', () => {
      const transferEvent = swapEvent();
      // Modo `transfer`: la mesa destino estaba libre, así que no hay sesión
      // destino. Un `null === null` ingenuo colaría a todo el salón.
      (transferEvent.data as any).mode = 'transfer';
      (transferEvent.data as any).target_session_id = null;
      (transferEvent.data as any).target_order_id = null;

      expect(
        match(transferEvent, {
          table_id: 999,
          session_id: null,
          order_id: null,
        }),
      ).toBe(false);
    });

    it('RECHAZA cuando el evento llega sin data', () => {
      expect(
        match(
          { type: 'session_moved' },
          { table_id: SOURCE_TABLE_ID, session_id: SOURCE_SESSION_ID, order_id: 901 },
        ),
      ).toBe(false);
    });
  });

  describe('projectForDiner (mínimo privilegio)', () => {
    const project = (ev: Record<string, unknown>): Record<string, unknown> =>
      (controller as any).projectForDiner(ev) as Record<string, unknown>;

    it('NO filtra los order_id ni los session_id del otro grupo', () => {
      const projected = project(swapEvent());

      // Ancla primero el tipo: sin la rama dedicada, `projectForDiner` cae al
      // fallback KDS (`kitchen.update`) y las aserciones de abajo pasarían en
      // vacío sobre un payload que ni siquiera es este evento.
      expect(projected.type).toBe('session_moved');
      expect(projected).not.toHaveProperty('source_order_id');
      expect(projected).not.toHaveProperty('target_order_id');
      expect(projected).not.toHaveProperty('source_session_id');
      expect(projected).not.toHaveProperty('target_session_id');
      // Ni anidados bajo `data` — la proyección aplana a nivel raíz.
      expect(projected).not.toHaveProperty('data');
      expect(JSON.stringify(projected)).not.toContain('888901');
      expect(JSON.stringify(projected)).not.toContain('888902');
    });

    it('proyecta sólo type + mode + las dos mesas + ts', () => {
      const projected = project(swapEvent());

      expect(Object.keys(projected).sort()).toEqual(
        ['mode', 'source_table_id', 'target_table_id', 'ts', 'type'].sort(),
      );
      expect(projected.type).toBe('session_moved');
      expect(projected.mode).toBe('swap');
      expect(projected.source_table_id).toBe(SOURCE_TABLE_ID);
      expect(projected.target_table_id).toBe(TARGET_TABLE_ID);
    });
  });
});