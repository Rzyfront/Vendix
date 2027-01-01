import { SettingsService } from './settings.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import {
  getPersistableDefaultStoreSettings,
  mergeStoreSettingsWithDefaults,
} from './defaults/default-store-settings';

/**
 * T16 / N5 — la tienda ya no configura el motor de voz.
 *
 * `vexi.voice_engine` sigue aceptándose (una pestaña vieja lo envía) pero se
 * ignora: nunca se persiste ni sobrescribe el valor legado.
 */
const STORE_ID = 10;
const USER_ID = 15;

describe('SettingsService — vexi.voice_engine obsoleto (T16)', () => {
  let service: SettingsService;
  let stored: any;
  let prisma: any;
  let auditService: { logUpdate: jest.Mock };

  beforeEach(() => {
    jest.restoreAllMocks();
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: STORE_ID, user_id: USER_ID } as any);
    jest
      .spyOn(RequestContextService, 'getRoles')
      .mockReturnValue(['owner'] as any);

    stored = {
      inventory: { low_stock_threshold: 3 },
      vexi: { enabled: true, voice_engine: 'realtime' },
      vex: { enabled: true },
    };

    prisma = {
      store_settings: {
        findUnique: jest.fn(async () => ({
          store_id: STORE_ID,
          settings: stored,
        })),
        upsert: jest.fn(async ({ update }: any) => {
          stored = update?.settings ?? stored;
          return { store_id: STORE_ID, settings: stored };
        }),
      },
      default_templates: { findFirst: jest.fn() },
      // The JSON is written under the row lock, inside a transaction.
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn(function (this: unknown, fn: (tx: unknown) => unknown) {
        return fn(this);
      }),
      stores: { findUnique: jest.fn(), update: jest.fn() },
    };
    auditService = { logUpdate: jest.fn().mockResolvedValue(undefined) };

    service = new SettingsService(
      prisma as unknown as StorePrismaService,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      auditService as any,
      {} as any,
      {} as any,
      { countOpenSessions: jest.fn() } as any,
      { invalidateStore: jest.fn() } as any,
    );
  });

  it('un PATCH solo con voice_engine no lanza y no cambia lo persistido', async () => {
    await expect(
      service.updateSettings({ vexi: { voice_engine: 'realtime' } } as any),
    ).resolves.toBeDefined();

    expect(stored.vexi).toEqual({ enabled: true, voice_engine: 'realtime' });
    // Sin cambio real no hay fila de auditoría espuria.
    expect(auditService.logUpdate).not.toHaveBeenCalled();
  });

  it('un PATCH parcial de `restaurant` conserva las demás claves (QUI-1272)', async () => {
    stored.restaurant = { kitchen_mode: 'virtual', qr_auto_fire: true };

    await service.updateSettings({ restaurant: { kds_voice_enabled: true } } as any);
    expect(stored.restaurant).toMatchObject({ kds_voice_enabled: true, qr_auto_fire: true });

    // Configuración → Restaurante no conoce la clave de la voz y no debe apagarla.
    await service.updateSettings({ restaurant: { qr_auto_fire: false } } as any);
    expect(stored.restaurant).toMatchObject({ kds_voice_enabled: true, qr_auto_fire: false });
  });

  it('«Qué se entrega desde cocina»: cambiar un interruptor conserva los demás (QUI-1505)', async () => {
    stored.restaurant = { kitchen_mode: 'virtual', kds_deliverable_types: { counter: false } };
    await service.updateSettings({ restaurant: { kds_deliverable_types: { table: true } } } as any);
    expect(stored.restaurant).toMatchObject({
      kitchen_mode: 'virtual',
      kds_deliverable_types: { counter: false, table: true },
    });
  });

  it('Despachos: guardar un ajuste conserva los demás, y `false` queda elegido', async () => {
    stored.dispatch = { order_state_update_mode: 'live', ticket_print: 'both' };
    await service.updateSettings({ dispatch: { deliver_dishes_on_dispatch: false } } as any);
    expect(stored.dispatch).toMatchObject({
      order_state_update_mode: 'live',
      ticket_print: 'both',
      deliver_dishes_on_dispatch: false,
    });
  });

  it('«Permitir reabrir» no apaga la conciliación nueva, ni al revés (QUI-1330)', async () => {
    stored = { bank_reconciliation: { enabled: true } };
    await service.updateSettings({ bank_reconciliation: { allow_reopen: false } } as any);
    expect(stored.bank_reconciliation).toEqual({ enabled: true, allow_reopen: false });
  });

  describe('asientos automáticos (QUI-1228)', () => {
    const toggle = (accounting: Record<string, boolean>) =>
      service.updateSettings({ module_flows: { accounting } } as any);

    it('apagar uno no enciende los que ya estaban apagados', async () => {
      await toggle({ payroll: false });
      await toggle({ inventory: false });
      expect(stored.module_flows.accounting).toMatchObject({ payroll: false, inventory: false, payments: true });

      await toggle({ payroll: true });
      expect(stored.module_flows.accounting).toMatchObject({ payroll: true, inventory: false });
    });

    it('conserva el interruptor de cada módulo', async () => {
      stored.module_flows = { accounting: { enabled: true }, payroll: { enabled: true }, invoicing: { enabled: true } };
      await toggle({ inventory: false });
      expect(stored.module_flows).toMatchObject({
        accounting: { enabled: true, inventory: false }, payroll: { enabled: true }, invoicing: { enabled: true },
      });
    });

    it('dos interruptores casi a la vez: ninguno borra al otro', async () => {
      // El candado de la fila: la segunda escritura espera a la primera.
      let last: Promise<unknown> = Promise.resolve();
      prisma.$transaction = jest.fn((fn: (tx: unknown) => unknown) => (last = last.then(() => fn(prisma))));
      await Promise.all([toggle({ payroll: false }), toggle({ inventory: false })]);
      expect(stored.module_flows.accounting).toMatchObject({ payroll: false, inventory: false });
    });

    it.each([
      ['otra sección', { inventory: { low_stock_threshold: 9 } }],
      ['la marca', { app: { name: 'Nueva' } }],
    ])('guardar %s a la vez no enciende el asiento recién apagado', async (_name, patch) => {
      stored.module_flows = { accounting: { payroll: true } };
      // Otra persona acaba de apagar «Nómina»: lo que se lea sin el candado ya es viejo.
      const underLock = {
        ...prisma,
        store_settings: { ...prisma.store_settings, findUnique: jest.fn(async () => ({ store_id: STORE_ID, settings: stored })) },
      };
      prisma.$transaction = jest.fn((fn: (tx: unknown) => unknown) => fn(underLock));
      prisma.store_settings.findUnique.mockImplementation(async () => {
        const settings = { ...stored, module_flows: { accounting: { payroll: true } } };
        stored = { ...stored, module_flows: { accounting: { payroll: false } } };
        return { store_id: STORE_ID, settings };
      });
      await service.updateSettings(patch as any);
      expect(prisma.store_settings.upsert).toHaveBeenCalled();
      expect(stored.module_flows.accounting.payroll).toBe(false);
    });

    it('la clave anterior `accounting_flows` sigue sumando a la vigente', async () => {
      await toggle({ payroll: false });
      await service.updateSettings({ accounting_flows: { inventory: false } } as any);
      expect(stored.module_flows.accounting).toMatchObject({ payroll: false, inventory: false });
    });
  });

  it('el valor ignorado nunca sobrescribe el legado', async () => {
    await service.updateSettings({ vexi: { voice_engine: 'pipeline' } } as any);

    expect(stored.vexi.voice_engine).toBe('realtime');
  });

  it('aplica enabled e ignora voice_engine en el mismo PATCH', async () => {
    await service.updateSettings({
      vexi: { voice_engine: 'pipeline', enabled: false },
    } as any);

    expect(stored.vexi).toEqual({ enabled: false, voice_engine: 'realtime' });
    expect(auditService.logUpdate).toHaveBeenCalledTimes(1);
    const changed = auditService.logUpdate.mock.calls[0][4];
    expect(changed.vexi.new.enabled).toBe(false);
  });

  it('una tienda sin valor legado tampoco lo recibe', async () => {
    stored = { vexi: { enabled: false } };

    await service.updateSettings({
      vexi: { voice_engine: 'pipeline', enabled: true },
    } as any);

    expect(stored.vexi).toEqual({ enabled: true });
    expect('voice_engine' in stored.vexi).toBe(false);
  });

  it('el default ya no trae voice_engine', () => {
    expect((getPersistableDefaultStoreSettings() as any).vexi).not.toHaveProperty(
      'voice_engine',
    );
    expect(
      (mergeStoreSettingsWithDefaults({}) as any).vexi,
    ).not.toHaveProperty('voice_engine');
  });

  it('regresión: un PATCH de otra sección se comporta igual', async () => {
    await service.updateSettings({ vex: { enabled: false } });
    expect(stored.vex).toEqual({ enabled: false, floating_avatar: false });
    expect(stored.vexi).toEqual({ enabled: true, voice_engine: 'realtime' });

    await service.updateSettings({ inventory: { low_stock_threshold: 5 } });
    expect(stored.inventory.low_stock_threshold).toBe(5);
    expect(auditService.logUpdate).toHaveBeenCalledTimes(2);
  });

  // QUI-1466 — la voz de toda la tienda.
  describe('voice.default_mode', () => {
    it('una tienda que nunca la eligió usa la del dispositivo', () => {
      expect(getPersistableDefaultStoreSettings().voice).toEqual({ default_mode: 'device' });
      expect(mergeStoreSettingsWithDefaults({} as any).voice).toEqual({ default_mode: 'device' });
    });

    it('el dueño la cambia y el resto de los ajustes sigue igual', async () => {
      await service.updateSettings({ voice: { default_mode: 'auto' } });
      expect(stored.voice).toEqual({ default_mode: 'auto' });
      expect(stored.vex.enabled).toBe(true);
    });

    it('un gerente no puede activar una voz que gasta saldo', async () => {
      jest.spyOn(RequestContextService, 'getRoles').mockReturnValue(['manager'] as any);
      await expect(
        service.updateSettings({ voice: { default_mode: 'vendix' } }),
      ).rejects.toMatchObject({ errorCode: 'SYS_FORBIDDEN_001' });
      expect(stored.voice).toBeUndefined();
    });
  });
});
