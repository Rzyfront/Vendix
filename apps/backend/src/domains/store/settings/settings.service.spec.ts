import { SettingsService } from './settings.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '@common/errors';
import { SessionsService } from '../cash-registers/sessions/sessions.service';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  GeneralSettingsDto,
  HospitalitySettingsDto,
} from './dto/settings-schemas.dto';
import { mergeStoreSettingsWithDefaults } from './defaults/default-store-settings';
import { UpdateSettingsDto } from './dto/update-settings.dto';

/**
 * QUI-560 — regresión del guard de transición de settings.
 *
 * El bug original: `PATCH /store/settings` apagaba `pos.cash_register.enabled`
 * con sesiones de caja abiertas y devolvía 200, dejando la sesión viva pero
 * ciega (cuatro servicios omiten la escritura en `cash_register_movements`
 * cuando el flag está apagado). Los tres caminos de escritura compartían el
 * hueco, así que los tres se prueban aquí: quitar
 * `assertSettingsTransitionAllowed` debe romper exactamente los tres casos
 * "bloquea".
 */

type MockStorePrismaService = {
  store_settings: { findUnique: jest.Mock; upsert: jest.Mock };
  default_templates: { findFirst: jest.Mock };
  stores: { findUnique: jest.Mock; update: jest.Mock };
} & Partial<StorePrismaService>;

const STORE_ID = 10;
const USER_ID = 15;

/** Settings persistidos con la caja ENCENDIDA (estado de partida del bug). */
const STORED_WITH_CASH_REGISTER_ON = {
  pos: { cash_register: { enabled: true } },
};

const OPEN_SESSIONS = {
  count: 1,
  registers: [{ id: 19, name: 'Caja Principal' }],
};

const NO_OPEN_SESSIONS = { count: 0, registers: [] as { id: number; name: string }[] };

describe('SettingsService — guard de transición de caja (QUI-560)', () => {
  let service: SettingsService;
  let prisma: MockStorePrismaService;
  let sessionsService: { countOpenSessions: jest.Mock };
  let auditService: { logUpdate: jest.Mock };

  beforeEach(() => {
    jest.clearAllMocks();

    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: STORE_ID, user_id: USER_ID } as any);

    prisma = {
      store_settings: {
        findUnique: jest.fn().mockResolvedValue({
          store_id: STORE_ID,
          settings: STORED_WITH_CASH_REGISTER_ON,
        }),
        upsert: jest.fn().mockImplementation(({ update }: any) => ({
          store_id: STORE_ID,
          settings: update?.settings ?? {},
        })),
      },
      default_templates: { findFirst: jest.fn() },
      // The JSON is written under the row lock, inside a transaction.
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn(function (this: unknown, fn: (tx: unknown) => unknown) {
        return fn(this);
      }),
      stores: { findUnique: jest.fn(), update: jest.fn() },
    } as unknown as MockStorePrismaService;

    sessionsService = { countOpenSessions: jest.fn() };
    auditService = { logUpdate: jest.fn().mockResolvedValue(undefined) };

    service = new SettingsService(
      prisma as unknown as StorePrismaService,
      {} as any, // organizationPrisma
      {} as any, // globalPrisma
      {} as any, // s3Service
      {} as any, // s3PathHelper
      auditService as any,
      {} as any, // migrator
      {} as any, // fiscalScope
      sessionsService as unknown as SessionsService,
      // La suite entera dejaba de correr por este argumento faltante
      // (`pwaCache`): «Test suite failed to run» no es un test que pasa.
      { invalidateStore: jest.fn() } as any, // pwaCache
    );
  });

  // ---------------------------------------------------------------- updateSettings

  describe('updateSettings', () => {
    const disablePayload = { pos: { cash_register: { enabled: false } } };

    it('bloquea el apagado con sesiones abiertas y NO persiste', async () => {
      sessionsService.countOpenSessions.mockResolvedValue(OPEN_SESSIONS);

      await expect(service.updateSettings(disablePayload)).rejects.toThrow(
        VendixHttpException,
      );
      await expect(
        service.updateSettings(disablePayload),
      ).rejects.toMatchObject({ errorCode: 'CASH_REGISTER_DISABLE_001' });

      expect(prisma.store_settings.upsert).not.toHaveBeenCalled();
    });

    // QUI-1196: the notification flows screen writes single keys of
    // `notifications` under the same row lock. A settings PATCH read before
    // that save must not put the old values back.
    describe('notifications y la pantalla de flujos (QUI-1196)', () => {
      const stale = { store_id: STORE_ID, settings: { notifications: { low_stock_alerts: true, ap_due_soon_days: 3 } } };
      const fresh = { store_id: STORE_ID, settings: { notifications: { low_stock_alerts: false, ap_due_soon_days: 7 } } };

      it('mezcla clave por clave sobre la fila bloqueada y releída', async () => {
        prisma.store_settings.findUnique.mockResolvedValueOnce(stale).mockResolvedValue(fresh);
        await service.updateSettings({ notifications: { sound_id: null } });

        expect(prisma.$queryRaw).toHaveBeenCalled();
        const persisted = (prisma.store_settings.upsert as jest.Mock).mock.calls[0][0].update.settings;
        expect(persisted.notifications).toMatchObject({
          low_stock_alerts: false,
          ap_due_soon_days: 7,
          sound_id: null,
        });
      });

      it('un PATCH sin notifications no devuelve la sección a su copia vieja', async () => {
        sessionsService.countOpenSessions.mockResolvedValue(NO_OPEN_SESSIONS);
        prisma.store_settings.findUnique.mockResolvedValueOnce(stale).mockResolvedValue(fresh);
        await service.updateSettings(disablePayload);

        const persisted = (prisma.store_settings.upsert as jest.Mock).mock.calls[0][0].update.settings;
        expect(persisted.notifications).toMatchObject({ low_stock_alerts: false, ap_due_soon_days: 7 });
        expect(persisted.pos.cash_register.enabled).toBe(false);
      });

      // The flows screen also writes `inventory.low_stock_threshold` and
      // `hospitality.guest_email_*` under the lock (r11 H2).
      const staleSections = {
        store_id: STORE_ID,
        settings: {
          inventory: { low_stock_threshold: 10, costing_method: 'cpp' },
          hospitality: { guest_email_pre_arrival: true, guest_email_pre_arrival_hours: 48, rnt_number: 'A' },
        },
      };
      const freshSections = {
        store_id: STORE_ID,
        settings: {
          inventory: { low_stock_threshold: 3, costing_method: 'cpp' },
          hospitality: { guest_email_pre_arrival: false, guest_email_pre_arrival_hours: 24, rnt_number: 'A' },
        },
      };

      it('una sección enviada sin las claves de los flujos conserva las guardadas desde la pantalla de avisos', async () => {
        prisma.store_settings.findUnique.mockResolvedValueOnce(staleSections).mockResolvedValue(freshSections);
        await service.updateSettings({
          inventory: { low_stock_threshold: 10, costing_method: 'fifo' },
          hospitality: { guest_email_pre_arrival: true, guest_email_pre_arrival_hours: 48, rnt_number: 'B' },
        } as any);

        const persisted = (prisma.store_settings.upsert as jest.Mock).mock.calls[0][0].update.settings;
        // What the PATCH sends explicitly wins, also for the flow keys.
        expect(persisted.inventory).toMatchObject({ low_stock_threshold: 10, costing_method: 'fifo' });
        expect(persisted.hospitality).toMatchObject({
          guest_email_pre_arrival: true,
          guest_email_pre_arrival_hours: 48,
          rnt_number: 'B',
        });
      });

      it('una sección vieja que no trae las claves de los flujos no las devuelve a su valor anterior', async () => {
        prisma.store_settings.findUnique.mockResolvedValueOnce(staleSections).mockResolvedValue(freshSections);
        await service.updateSettings({
          inventory: { costing_method: 'fifo' },
          hospitality: { rnt_number: 'B' },
        } as any);

        const persisted = (prisma.store_settings.upsert as jest.Mock).mock.calls[0][0].update.settings;
        expect(persisted.inventory).toMatchObject({ low_stock_threshold: 3, costing_method: 'fifo' });
        expect(persisted.hospitality).toMatchObject({
          guest_email_pre_arrival: false,
          guest_email_pre_arrival_hours: 24,
          rnt_number: 'B',
        });
      });

      it('un PATCH sin esas secciones conserva lo guardado desde la pantalla de avisos', async () => {
        sessionsService.countOpenSessions.mockResolvedValue(NO_OPEN_SESSIONS);
        prisma.store_settings.findUnique.mockResolvedValueOnce(staleSections).mockResolvedValue(freshSections);
        await service.updateSettings(disablePayload);

        const persisted = (prisma.store_settings.upsert as jest.Mock).mock.calls[0][0].update.settings;
        expect(persisted.inventory.low_stock_threshold).toBe(3);
        expect(persisted.hospitality).toMatchObject({ guest_email_pre_arrival: false, guest_email_pre_arrival_hours: 24 });
      });
    });

    it('permite el apagado cuando no hay sesiones abiertas', async () => {
      sessionsService.countOpenSessions.mockResolvedValue(NO_OPEN_SESSIONS);

      await service.updateSettings(disablePayload);

      expect(prisma.store_settings.upsert).toHaveBeenCalledTimes(1);
      const persisted = (prisma.store_settings.upsert as jest.Mock).mock
        .calls[0][0].update.settings;
      expect(persisted.pos.cash_register.enabled).toBe(false);
    });

    it('nunca consulta sesiones cuando la transición no apaga la caja', async () => {
      sessionsService.countOpenSessions.mockResolvedValue(OPEN_SESSIONS);

      // `inventory` no toca `pos.cash_register.enabled`: el guard ni se activa.
      await service.updateSettings({ inventory: { low_stock_threshold: 5 } });

      expect(sessionsService.countOpenSessions).not.toHaveBeenCalled();
      expect(prisma.store_settings.upsert).toHaveBeenCalledTimes(1);
    });
  });

  // QUI-1196: el gate de avisos cachea el sonido por defecto y los
  // interruptores enlazados; cada guardado avisa para que suelte su copia.
  describe('aviso de ajustes guardados (QUI-1196)', () => {
    const withEmitter = () => {
      const emit = jest.fn();
      const emitting = new SettingsService(
        prisma as unknown as StorePrismaService,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        auditService as any,
        {} as any,
        {} as any,
        sessionsService as unknown as SessionsService,
        { invalidateStore: jest.fn() } as any,
        { emit, emitAsync: jest.fn() } as any,
      );
      return { emitting, emit };
    };

    it('updateSettings emite store_settings.updated con la tienda tras persistir', async () => {
      const { emitting, emit } = withEmitter();
      await emitting.updateSettings({ inventory: { low_stock_threshold: 5 } });
      expect(emit).toHaveBeenCalledWith('store_settings.updated', { store_id: STORE_ID });
    });

    it('resetToDefault y applyTemplate también lo emiten; un guardado rechazado no', async () => {
      sessionsService.countOpenSessions.mockResolvedValue(NO_OPEN_SESSIONS);
      const { emitting, emit } = withEmitter();
      jest.spyOn(emitting, 'getSettings').mockResolvedValue({} as any);
      await emitting.resetToDefault();
      prisma.default_templates.findFirst.mockResolvedValue({
        template_name: 'retail',
        template_data: {},
      });
      await emitting.applyTemplate('retail');
      expect(emit).toHaveBeenCalledTimes(2);

      emit.mockClear();
      sessionsService.countOpenSessions.mockResolvedValue(OPEN_SESSIONS);
      await expect(emitting.updateSettings({ pos: { cash_register: { enabled: false } } })).rejects.toBeDefined();
      expect(emit).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------- resetToDefault

  describe('resetToDefault', () => {
    it('bloquea el reset con sesiones abiertas y NO persiste', async () => {
      sessionsService.countOpenSessions.mockResolvedValue(OPEN_SESSIONS);

      await expect(service.resetToDefault()).rejects.toMatchObject({
        errorCode: 'CASH_REGISTER_DISABLE_001',
      });
      expect(prisma.store_settings.upsert).not.toHaveBeenCalled();
    });

    it('permite el reset cuando no hay sesiones abiertas', async () => {
      sessionsService.countOpenSessions.mockResolvedValue(NO_OPEN_SESSIONS);
      jest.spyOn(service, 'getSettings').mockResolvedValue({} as any);

      await service.resetToDefault();

      expect(prisma.store_settings.upsert).toHaveBeenCalledTimes(1);
    });
  });

  // ---------------------------------------------------------------- applyTemplate

  describe('applyTemplate', () => {
    beforeEach(() => {
      prisma.default_templates.findFirst.mockResolvedValue({
        template_name: 'retail',
        template_data: { pos: { cash_register: { enabled: false } } },
      });
    });

    it('bloquea una plantilla que apaga la caja con sesiones abiertas', async () => {
      sessionsService.countOpenSessions.mockResolvedValue(OPEN_SESSIONS);

      await expect(service.applyTemplate('retail')).rejects.toMatchObject({
        errorCode: 'CASH_REGISTER_DISABLE_001',
      });
      expect(prisma.store_settings.upsert).not.toHaveBeenCalled();
    });

    it('permite la plantilla cuando no hay sesiones abiertas', async () => {
      sessionsService.countOpenSessions.mockResolvedValue(NO_OPEN_SESSIONS);

      await service.applyTemplate('retail');

      expect(prisma.store_settings.upsert).toHaveBeenCalledTimes(1);
    });
  });

  // ------------------------------------------------- QUI-289: tri-estado del logo

  /**
   * QUI-289 — el borrado del logo respondía `success: true` sin borrar nada.
   * `extractS3KeyFromUrl(x) ?? undefined` convertía el `null` explícito en
   * `undefined`, y las tres compuertas de escritura filtran por `!== undefined`.
   *
   * Estos tres casos fijan el contrato tri-estado. Reintroducir el
   * `?? undefined` debe romper el caso "borra".
   */
  describe('updateSettings — tri-estado de logo_url (QUI-289)', () => {
    const EXISTING_LOGO = 'organizations/roku-6/stores/roku-10/logos/old.webp';
    const NEW_LOGO = 'organizations/roku-6/stores/roku-10/logos/new.webp';

    /** Fila `store_settings` simulada; el mock la lee y la escribe. */
    let stored: any;

    /** Estado persistido tras la última escritura. */
    const persisted = () => stored;

    beforeEach(() => {
      sessionsService.countOpenSessions.mockResolvedValue(NO_OPEN_SESSIONS);

      stored = {
        ...STORED_WITH_CASH_REGISTER_ON,
        branding: { logo_url: EXISTING_LOGO, favicon_url: EXISTING_LOGO },
      };

      // Mock CON ESTADO: `updateSettings` escribe el branding vía
      // `updateStoreBranding` y RE-LEE la fila antes del upsert final, justo
      // para no pisar lo que acaba de escribir. Con un `findUnique` fijo esa
      // relectura devolvería el estado viejo y el test mediría el mock en lugar
      // del servicio.
      prisma.store_settings.findUnique.mockImplementation(async () => ({
        store_id: STORE_ID,
        settings: stored,
      }));
      prisma.store_settings.upsert.mockImplementation(async ({ update }: any) => {
        stored = update?.settings ?? stored;
        return { store_id: STORE_ID, settings: stored };
      });

      // `generateFaviconForStore` es fire-and-forget y sale temprano si la
      // tienda no trae organización; así el test no depende de S3.
      prisma.stores.findUnique.mockResolvedValue(null);
    });

    it('borra el logo cuando llega null explícito', async () => {
      await service.updateSettings({ app: { logo_url: null } });

      expect(prisma.stores.update).toHaveBeenCalledWith({
        where: { id: STORE_ID },
        data: { logo_url: null },
      });
      expect(persisted().branding.logo_url).toBeNull();
    });

    it('borra el favicon cuando llega null explícito', async () => {
      await service.updateSettings({ app: { favicon_url: null } });

      expect(persisted().branding.favicon_url).toBeNull();
    });

    it('fija la clave saneada cuando llega un string', async () => {
      await service.updateSettings({ app: { logo_url: NEW_LOGO } });

      expect(prisma.stores.update).toHaveBeenCalledWith({
        where: { id: STORE_ID },
        data: { logo_url: NEW_LOGO },
      });
      expect(persisted().branding.logo_url).toBe(NEW_LOGO);
    });

    it('no toca el logo vigente cuando la clave no viene en el payload', async () => {
      await service.updateSettings({ app: { primary_color: '#123456' } });

      expect(prisma.stores.update).not.toHaveBeenCalled();
      expect(persisted().branding.logo_url).toBe(EXISTING_LOGO);
    });

    it('propaga el borrado a la tabla stores cuando llega por general', async () => {
      await service.updateSettings({ general: { logo_url: null } });

      expect(prisma.stores.update).toHaveBeenCalledWith({
        where: { id: STORE_ID },
        data: { logo_url: null },
      });
    });

    it('el null de app gana sobre la URL vieja que traiga general', async () => {
      // El panel manda ambas secciones: al borrar sólo anula `app`, mientras
      // `general` conserva la URL firmada anterior. El bloque de `general` corre
      // después y revivía el logo dentro de la misma peticion.
      await service.updateSettings({
        app: { logo_url: null },
        general: { logo_url: `https://s3.amazonaws.com/${EXISTING_LOGO}?X-Amz-Signature=abc` },
      });

      const updates = (prisma.stores.update as jest.Mock).mock.calls.map(
        (c) => c[0].data.logo_url,
      );
      expect(updates.every((v) => v === null)).toBe(true);
      expect(persisted().branding.logo_url).toBeNull();
    });
  });

  // ------------------------------------------------- sync de industrias (H0.1)

  /**
   * H0.1 (hospitality): marcar "Hotelería" en Configuración → General debe
   * llegar a `stores.industries`, que es lo que lee el gating del menú. El
   * sync no filtra valores, así que el riesgo está en la validación del DTO:
   * si `hospitality` no estuviera en `StoreIndustry`, el PATCH respondería 400.
   */
  describe('updateSettings — sync de industrias (H0.1)', () => {
    beforeEach(() => {
      sessionsService.countOpenSessions.mockResolvedValue(NO_OPEN_SESSIONS);
      prisma.stores.findUnique.mockResolvedValue(null);
    });

    it('sincroniza hospitality + restaurant a la tabla stores', async () => {
      await service.updateSettings({
        general: { industries: ['hospitality', 'restaurant'] },
      } as any);

      expect(prisma.stores.update).toHaveBeenCalledWith({
        where: { id: STORE_ID },
        data: { industries: ['hospitality', 'restaurant'] },
      });
    });

    it('el DTO de ajustes generales acepta hospitality', async () => {
      const dto = plainToInstance(GeneralSettingsDto, {
        industries: ['hospitality'],
      });

      expect(await validate(dto)).toEqual([]);
    });

    it('el DTO sigue rechazando una industria desconocida', async () => {
      const dto = plainToInstance(GeneralSettingsDto, {
        industries: ['hotel'],
      });
      const errors = await validate(dto);

      expect(errors.map((e) => e.property)).toEqual(['industries']);
    });
  });

  describe('updateSettings — sobreventa por defecto (H1.6)', () => {
    beforeEach(() => {
      sessionsService.countOpenSessions.mockResolvedValue(NO_OPEN_SESSIONS);
    });

    it('sin rates:write no se puede cambiar la sobreventa por defecto', async () => {
      const error = await service
        .updateSettings({ hospitality: { default_overbooking_allowance: 5 } } as any)
        .catch((e) => e);

      expect(error).toBeInstanceOf(VendixHttpException);
      expect(error.getResponse()).toMatchObject({ error_code: 'LODGING_UNIT_TYPE_OVERBOOKING_001' });
      expect(prisma.store_settings.upsert).not.toHaveBeenCalled();
    });

    it('con rates:write se cambia, y reenviar el mismo valor no lo exige', async () => {
      await service.updateSettings({ hospitality: { default_overbooking_allowance: 0 } } as any);
      expect(prisma.store_settings.upsert).toHaveBeenCalledTimes(1);

      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        store_id: STORE_ID,
        user_id: USER_ID,
        permissions: ['store:lodging:rates:write'],
      } as any);
      await service.updateSettings({ hospitality: { default_overbooking_allowance: 5 } } as any);
      expect(prisma.store_settings.upsert).toHaveBeenCalledTimes(2);
    });
  });

  // ------------------------------------------- merge por clave de la sección vexi

  /**
   * El bucle de merge de `updateSettings` REEMPLAZA la sección enviada. Para
   * `vexi` eso es destructivo, porque sus dos campos se editan desde controles
   * distintos de la misma pantalla: el interruptor maestro manda
   * `{ enabled }` y el selector de motor manda `{ voice_engine }`. Con reemplazo
   * de sección, cada uno borraba al otro y la tienda volvía al default sin aviso.
   *
   * Quitar el bloque de merge de `vexi` debe romper exactamente los dos primeros
   * casos de aquí.
   */
  describe('updateSettings — merge por clave de vexi', () => {
    let stored: any;

    beforeEach(() => {
      sessionsService.countOpenSessions.mockResolvedValue(NO_OPEN_SESSIONS);

      // Cualquier PATCH sobre `vexi` pasa por una compuerta de rol propia
      // (owner/admin), independiente del permiso `store:settings:update`. Sin
      // este mock los cuatro casos fallan con SYS_FORBIDDEN_001 y no se llega a
      // medir el merge.
      jest
        .spyOn(RequestContextService, 'getRoles')
        .mockReturnValue(['owner'] as any);

      stored = {
        ...STORED_WITH_CASH_REGISTER_ON,
        vexi: { enabled: true, voice_engine: 'realtime' },
      };

      prisma.store_settings.findUnique.mockImplementation(async () => ({
        store_id: STORE_ID,
        settings: stored,
      }));
      prisma.store_settings.upsert.mockImplementation(
        async ({ update }: any) => {
          stored = update?.settings ?? stored;
          return { store_id: STORE_ID, settings: stored };
        },
      );
    });

    it('mover el interruptor conserva el motor elegido', async () => {
      await service.updateSettings({ vexi: { enabled: false } });

      expect(stored.vexi.enabled).toBe(false);
      // Éste es el aserto que importa: sin el merge por clave, `voice_engine`
      // desaparecía del objeto persistido y la tienda caía al default.
      expect(stored.vexi.voice_engine).toBe('realtime');
    });

    it('el motor (obsoleto, T16) se ignora y conserva el interruptor', async () => {
      await service.updateSettings({ vexi: { voice_engine: 'pipeline' } });

      expect(stored.vexi.voice_engine).toBe('realtime');
      expect(stored.vexi.enabled).toBe(true);
    });

    it('un PATCH que no menciona vexi no toca la sección', async () => {
      await service.updateSettings({ inventory: { low_stock_threshold: 5 } });

      expect(stored.vexi).toEqual({
        enabled: true,
        voice_engine: 'realtime',
      });
    });

    it('acepta la sección completa sin duplicar ni perder claves', async () => {
      await service.updateSettings({
        vexi: { enabled: false, voice_engine: 'pipeline' },
      });

      // `voice_engine` obsoleto: se ignora, queda el valor legado.
      expect(stored.vexi).toEqual({
        enabled: false,
        voice_engine: 'realtime',
      });
    });

    it('un manager no puede cambiar el motor, no sólo el interruptor', async () => {
      // El motor no es una preferencia cosmética: sólo el pipeline pasa por la
      // tarjeta de confirmación, así que elegirlo amplía lo que la asistente
      // puede escribir. `store:settings:update` lo tiene también un manager, de
      // modo que la compuerta de rol es lo único que separa a un manager de
      // ampliar la capacidad de Vexi con un curl.
      jest
        .spyOn(RequestContextService, 'getRoles')
        .mockReturnValue(['manager'] as any);

      await expect(
        service.updateSettings({ vexi: { voice_engine: 'pipeline' } }),
      ).rejects.toMatchObject({ errorCode: 'SYS_FORBIDDEN_001' });

      expect(stored.vexi.voice_engine).toBe('realtime');
    });
  });

  // -------------------------------------------- interruptor maestro de Vex

  /**
   * `vex.enabled` es el tercer interruptor opt-in de la tienda, con el mismo
   * contrato fail-closed que `vexi`: default `false`, solo `true` explícito
   * habilita, merge por clave y compuerta owner/admin propia. Quitar
   * cualquiera de las cuatro patas (`VexSettings`, default, `KNOWN_SECTIONS`
   * + DTO, merge, compuerta) debe romper al menos un caso de aquí.
   */
  describe('updateSettings — interruptor maestro de vex', () => {
    let stored: any;

    beforeEach(() => {
      sessionsService.countOpenSessions.mockResolvedValue(NO_OPEN_SESSIONS);

      jest
        .spyOn(RequestContextService, 'getRoles')
        .mockReturnValue(['owner'] as any);

      stored = {
        ...STORED_WITH_CASH_REGISTER_ON,
        vex: { enabled: true },
      };

      prisma.store_settings.findUnique.mockImplementation(async () => ({
        store_id: STORE_ID,
        settings: stored,
      }));
      prisma.store_settings.upsert.mockImplementation(
        async ({ update }: any) => {
          stored = update?.settings ?? stored;
          return { store_id: STORE_ID, settings: stored };
        },
      );
    });

    it('un PATCH que no menciona vex conserva el true explícito', async () => {
      await service.updateSettings({ inventory: { low_stock_threshold: 5 } });

      expect(stored.vex).toEqual({ enabled: true, floating_avatar: false });
    });

    it('el interruptor se mueve en ambas direcciones', async () => {
      // Sin `vex` en `KNOWN_SECTIONS` o sin la propiedad en el DTO, estos dos
      // PATCH responden 200 con el valor viejo: el interruptor que se niega
      // a moverse en silencio.
      await service.updateSettings({ vex: { enabled: false } });
      expect(stored.vex).toEqual({ enabled: false, floating_avatar: false });

      await service.updateSettings({ vex: { enabled: true } });
      expect(stored.vex).toEqual({ enabled: true, floating_avatar: false });
    });

    it('una tienda sin bloque vex lo lee apagado', async () => {
      stored = { ...STORED_WITH_CASH_REGISTER_ON };

      const settings: any = await service.updateSettings({
        inventory: { low_stock_threshold: 5 },
      });

      expect(settings.vex.enabled).toBe(false);
    });

    it('vexi y vex son independientes', async () => {
      stored = {
        ...STORED_WITH_CASH_REGISTER_ON,
        vexi: { enabled: true, voice_engine: 'pipeline' },
        vex: { enabled: false },
      };

      await service.updateSettings({ vex: { enabled: true } });

      expect(stored.vex).toEqual({ enabled: true, floating_avatar: false });
      expect(stored.vexi).toEqual({
        enabled: true,
        voice_engine: 'pipeline',
      });
    });

    it('un manager no puede encender Vex aunque edite settings', async () => {
      stored.vex = { enabled: false };
      jest
        .spyOn(RequestContextService, 'getRoles')
        .mockReturnValue(['manager'] as any);

      await expect(
        service.updateSettings({ vex: { enabled: true } }),
      ).rejects.toMatchObject({ errorCode: 'SYS_FORBIDDEN_001' });

      expect(stored.vex).toEqual({ enabled: false });
    });
  });

  // ------------------------------------- interruptor del módulo Apps (T8)

  // QUI-967 — Panel Principal de la tienda.
  describe('updateSettings — panel principal (home_panel)', () => {
    let stored: any;
    const crm = {
      default_panel: 'crm_pipeline',
      enabled_panels: ['crm_pipeline', 'summary'],
    };

    beforeEach(() => {
      sessionsService.countOpenSessions.mockResolvedValue(NO_OPEN_SESSIONS);
      jest
        .spyOn(RequestContextService, 'getRoles')
        .mockReturnValue(['owner'] as any);
      stored = { ...STORED_WITH_CASH_REGISTER_ON };
      prisma.store_settings.findUnique.mockImplementation(async () => ({
        store_id: STORE_ID,
        settings: stored,
      }));
      prisma.store_settings.upsert.mockImplementation(
        async ({ update }: any) => {
          stored = update?.settings ?? stored;
          return { store_id: STORE_ID, settings: stored };
        },
      );
    });

    it('una tienda sin configurar no recibe home_panel (sigue en Resumen)', async () => {
      const settings: any = await service.updateSettings({
        inventory: { low_stock_threshold: 5 },
      });
      expect(settings.home_panel).toBeUndefined();
    });

    it('el owner guarda la sección completa y la reemplaza', async () => {
      await service.updateSettings({ home_panel: crm } as any);
      expect(stored.home_panel).toEqual(crm);

      await service.updateSettings({
        home_panel: { default_panel: 'summary', enabled_panels: ['summary'] },
      } as any);
      expect(stored.home_panel).toEqual({
        default_panel: 'summary',
        enabled_panels: ['summary'],
      });
    });

    it('rechaza un default_panel fuera de enabled_panels y no persiste', async () => {
      const error = await service
        .updateSettings({
          home_panel: { default_panel: 'crm_pipeline', enabled_panels: ['summary'] },
        } as any)
        .catch((e) => e);
      expect(error).toBeInstanceOf(Error);
      expect(prisma.store_settings.upsert).not.toHaveBeenCalled();
    });

    it('rechaza ids fuera del catálogo', async () => {
      const error = await service
        .updateSettings({
          home_panel: { default_panel: 'widgets', enabled_panels: ['widgets'] },
        } as any)
        .catch((e) => e);
      expect(error).toBeInstanceOf(Error);
      expect(prisma.store_settings.upsert).not.toHaveBeenCalled();
    });

    it('un manager no puede cambiarlo, pero sí reenviar el valor vigente', async () => {
      stored = { ...stored, home_panel: crm };
      jest
        .spyOn(RequestContextService, 'getRoles')
        .mockReturnValue(['manager'] as any);

      const error = await service
        .updateSettings({
          home_panel: { default_panel: 'summary', enabled_panels: ['summary'] },
        } as any)
        .catch((e) => e);
      expect(error).toBeInstanceOf(VendixHttpException);
      expect(stored.home_panel).toEqual(crm);

      await service.updateSettings({
        home_panel: crm,
        inventory: { low_stock_threshold: 7 },
      } as any);
      expect(stored.home_panel).toEqual(crm);
      expect(prisma.store_settings.upsert).toHaveBeenCalledTimes(1);
    });
  });

  /**
   * `apps.enabled` (odd/tasks/apps-module.md, D3/T8) decide si el sidebar
   * muestra el padre «Apps». Desde apps-vistas-f1 (S1) el default es `true`
   * (Apps es el estándar); merge por clave como `vex`, y compuerta propia —
   * aquí más estrecha: solo el propietario.
   */
  describe('updateSettings — interruptor del módulo Apps', () => {
    let stored: any;

    beforeEach(() => {
      sessionsService.countOpenSessions.mockResolvedValue(NO_OPEN_SESSIONS);
      jest
        .spyOn(RequestContextService, 'getRoles')
        .mockReturnValue(['owner'] as any);

      stored = { ...STORED_WITH_CASH_REGISTER_ON };

      prisma.store_settings.findUnique.mockImplementation(async () => ({
        store_id: STORE_ID,
        settings: stored,
      }));
      prisma.store_settings.upsert.mockImplementation(
        async ({ update }: any) => {
          stored = update?.settings ?? stored;
          return { store_id: STORE_ID, settings: stored };
        },
      );
    });

    it('una tienda sin bloque apps lo lee encendido (Apps es el estándar)', async () => {
      const settings: any = await service.updateSettings({
        inventory: { low_stock_threshold: 5 },
      });

      expect(settings.apps).toEqual({ enabled: true });
    });

    it('el propietario lo enciende y lo apaga', async () => {
      await service.updateSettings({ apps: { enabled: true } });
      expect(stored.apps).toEqual({ enabled: true });

      await service.updateSettings({ apps: { enabled: false } });
      expect(stored.apps).toEqual({ enabled: false });
    });

    it('un PATCH que no menciona apps conserva el true explícito', async () => {
      stored = { ...STORED_WITH_CASH_REGISTER_ON, apps: { enabled: true } };

      await service.updateSettings({ inventory: { low_stock_threshold: 5 } });

      expect(stored.apps).toEqual({ enabled: true });
    });

    it.each([['admin'], ['manager']])(
      'un %s no puede moverlo aunque edite settings',
      async (role) => {
        jest
          .spyOn(RequestContextService, 'getRoles')
          .mockReturnValue([role] as any);

        await expect(
          service.updateSettings({ apps: { enabled: true } }),
        ).rejects.toMatchObject({ errorCode: 'SYS_FORBIDDEN_001' });

        expect(prisma.store_settings.upsert).not.toHaveBeenCalled();
      },
    );
  });

  /**
   * QUI-1198 P6: `crm.email_replies_to_inbox` decide si las respuestas de los
   * clientes llegan a la Bandeja. Apagado por defecto; el saneador debe dejar
   * pasar la sección o el interruptor respondería 200 sin moverse.
   */
  describe('updateSettings — respuestas de correo a la Bandeja (crm)', () => {
    let stored: any;

    beforeEach(() => {
      sessionsService.countOpenSessions.mockResolvedValue(NO_OPEN_SESSIONS);
      jest
        .spyOn(RequestContextService, 'getRoles')
        .mockReturnValue(['owner'] as any);
      stored = { ...STORED_WITH_CASH_REGISTER_ON };
      prisma.store_settings.findUnique.mockImplementation(async () => ({
        store_id: STORE_ID,
        settings: stored,
      }));
      prisma.store_settings.upsert.mockImplementation(
        async ({ update }: any) => {
          stored = update?.settings ?? stored;
          return { store_id: STORE_ID, settings: stored };
        },
      );
    });

    it('una tienda sin bloque crm lo lee apagado', async () => {
      const settings: any = await service.updateSettings({
        inventory: { low_stock_threshold: 5 },
      });
      expect(settings.crm).toEqual({ email_replies_to_inbox: false });
    });

    it('se enciende y se apaga; un PATCH que no lo menciona lo conserva', async () => {
      await service.updateSettings({ crm: { email_replies_to_inbox: true } });
      expect(stored.crm).toEqual({ email_replies_to_inbox: true });

      await service.updateSettings({ inventory: { low_stock_threshold: 5 } });
      expect(stored.crm).toEqual({ email_replies_to_inbox: true });

      await service.updateSettings({ crm: { email_replies_to_inbox: false } });
      expect(stored.crm).toEqual({ email_replies_to_inbox: false });
    });
  });

  // ------------------- QUI-1005: adiciones en la tienda en línea (product_options)

  /**
   * «Permitir adiciones en la tienda en línea» (`product_options.allow_online`)
   * vive junto al interruptor «Adiciones» (`product_options.enabled`). Merge por
   * clave, como `vex`: un PATCH que solo trae `enabled` no puede devolver la
   * tienda en línea a «permitidas» sin que el dueño lo pida.
   */
  describe('updateSettings — adiciones en la tienda en línea (QUI-1005)', () => {
    let stored: any;

    beforeEach(() => {
      sessionsService.countOpenSessions.mockResolvedValue(NO_OPEN_SESSIONS);
      jest
        .spyOn(RequestContextService, 'getRoles')
        .mockReturnValue(['owner'] as any);

      stored = {
        ...STORED_WITH_CASH_REGISTER_ON,
        product_options: { enabled: true, allow_online: false },
      };

      prisma.store_settings.findUnique.mockImplementation(async () => ({
        store_id: STORE_ID,
        settings: stored,
      }));
      prisma.store_settings.upsert.mockImplementation(
        async ({ update }: any) => {
          stored = update?.settings ?? stored;
          return { store_id: STORE_ID, settings: stored };
        },
      );
    });

    it('el flag se mueve en ambas direcciones', async () => {
      await service.updateSettings({ product_options: { allow_online: true } });
      expect(stored.product_options).toEqual({ enabled: true, allow_online: true });

      await service.updateSettings({ product_options: { allow_online: false } });
      expect(stored.product_options).toEqual({ enabled: true, allow_online: false });
    });

    it('un PATCH que solo trae enabled conserva allow_online en false', async () => {
      await service.updateSettings({ product_options: { enabled: false } });
      expect(stored.product_options).toEqual({ enabled: false, allow_online: false });
    });

    it('un PATCH que no menciona product_options lo conserva', async () => {
      await service.updateSettings({ inventory: { low_stock_threshold: 5 } });
      expect(stored.product_options).toEqual({ enabled: true, allow_online: false });
    });
  });

  describe('sección carrier: tarifa por defecto del repartidor (QUI-1228)', () => {
    const tariff = { mode: 'per_route', amount: '12500.50', currency: 'COP' };

    it('se guarda y deja lo demás como estaba', async () => {
      sessionsService.countOpenSessions.mockResolvedValue(NO_OPEN_SESSIONS);
      let stored: any = { ...STORED_WITH_CASH_REGISTER_ON, dispatch: { order_state_update_mode: 'live' } };
      prisma.store_settings.findUnique.mockImplementation(async () => ({ store_id: STORE_ID, settings: stored }));
      prisma.store_settings.upsert.mockImplementation(async ({ update }: any) => {
        stored = update.settings;
        return { store_id: STORE_ID, settings: stored };
      });
      await service.updateSettings({ carrier: { default_tariff: tariff } } as any);
      expect(stored.carrier).toEqual({ default_tariff: tariff });
      expect(stored.dispatch.order_state_update_mode).toBe('live');
      expect(stored.pos.cash_register.enabled).toBe(true);
    });

    it('rechaza un modo desconocido y un valor negativo', async () => {
      const check = (default_tariff: unknown) =>
        validate(plainToInstance(UpdateSettingsDto, { carrier: { default_tariff } }));
      expect(await check(tariff)).toEqual([]);
      expect(await check({ ...tariff, mode: 'por-kilo' })).toHaveLength(1);
      expect(await check({ ...tariff, amount: '-1' })).toHaveLength(1);
    });
  });

  // ------------------------------------------------ sección hotelería (H0.5)

  /**
   * Configuración → Hotelería guarda check-in, check-out y RNT. Una sección
   * fuera de `KNOWN_SECTIONS` o de `UpdateSettingsDto` se pierde en silencio
   * con 200, así que se prueba el PATCH completo y los defaults al leer.
   */
  describe('sección hospitality (H0.5)', () => {
    let stored: any;

    beforeEach(() => {
      sessionsService.countOpenSessions.mockResolvedValue(NO_OPEN_SESSIONS);
      stored = { ...STORED_WITH_CASH_REGISTER_ON };
      prisma.store_settings.findUnique.mockImplementation(async () => ({
        store_id: STORE_ID,
        settings: stored,
      }));
      prisma.store_settings.upsert.mockImplementation(
        async ({ update }: any) => {
          stored = update?.settings ?? stored;
          return { store_id: STORE_ID, settings: stored };
        },
      );
    });

    it('una tienda sin la sección lee check-in 15:00, check-out 12:00, no-show 06:00, RNT vacío y sobreventa 0', () => {
      expect(mergeStoreSettingsWithDefaults({}).hospitality).toMatchObject({
        check_in_time: '15:00',
        check_out_time: '12:00',
        no_show_time: '06:00',
        rnt_number: '',
        default_overbooking_allowance: 0,
      });
    });

    it('persiste los ajustes guardados', async () => {
      await service.updateSettings({
        hospitality: {
          check_in_time: '14:00',
          check_out_time: '11:30',
          rnt_number: '12345',
        },
      } as any);

      expect(stored.hospitality).toEqual({
        check_in_time: '14:00',
        check_out_time: '11:30',
        rnt_number: '12345',
      });
    });

    it('el DTO acepta la sección y rechaza una hora fuera de HH:mm', async () => {
      const ok = plainToInstance(UpdateSettingsDto, {
        hospitality: { check_in_time: '15:00', rnt_number: '12345' },
      });
      expect(await validate(ok)).toEqual([]);

      const bad = plainToInstance(HospitalitySettingsDto, {
        check_in_time: '3pm',
        check_out_time: '24:00',
        no_show_time: '6',
        default_overbooking_allowance: -1,
      });
      const errors = await validate(bad);
      expect(errors.map((e) => e.property).sort()).toEqual([
        'check_in_time',
        'check_out_time',
        'default_overbooking_allowance',
        'no_show_time',
      ]);
    });
  });
});

/**
 * CP-PURCHASE-TRANSPARENCY B.2 — herencia de `tax_responsibilities` y
 * `tax_regime` desde la organización.
 *
 * La herencia que ya existía cubría la identidad (NIT, razón social) pero no
 * estos dos campos: una tienda dentro de una organización que declaró O-48
 * resolvía «no responsable» y capitalizaba el IVA al costo sin que nadie lo
 * hubiera decidido. Lo que estos casos fijan es la dirección de la herencia —
 * sólo hacia el vacío, nunca pisando un valor propio — porque aplicarla al
 * revés haría descontar a una tienda O-49 un IVA que no puede descontar.
 */
describe('SettingsService.getFiscalData — herencia fiscal tienda ← organización (B.2)', () => {
  const ORG_ID = 6;
  const FISCAL_STORE_ID = 10;

  const build = (params: {
    storeFiscalData: Record<string, unknown>;
    orgFiscalData: Record<string, unknown>;
    fiscalScope?: 'STORE' | 'ORGANIZATION';
  }) => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({
        store_id: FISCAL_STORE_ID,
        organization_id: ORG_ID,
        user_id: USER_ID,
      } as any);

    const prisma = {
      store_settings: {
        findUnique: jest.fn().mockResolvedValue({
          store_id: FISCAL_STORE_ID,
          settings: { fiscal_data: params.storeFiscalData },
        }),
        upsert: jest.fn().mockResolvedValue({}),
      },
      default_templates: { findFirst: jest.fn() },
      // The JSON is written under the row lock, inside a transaction.
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn(function (this: unknown, fn: (tx: unknown) => unknown) {
        return fn(this);
      }),
      stores: { findUnique: jest.fn(), update: jest.fn() },
      withoutScope: () => ({
        stores: {
          findUnique: jest.fn().mockResolvedValue({
            organization_id: ORG_ID,
            legal_name: null,
            tax_id: null,
            tax_id_dv: null,
            nit_type: null,
            municipality_code: null,
            ciiu_code: null,
            name: 'Tienda',
          }),
        },
        organizations: {
          findUnique: jest.fn().mockResolvedValue({
            legal_name: 'Organización S.A.S.',
            tax_id: '900123456',
            name: 'Organización',
          }),
        },
      }),
    };

    const organizationPrisma = {
      withoutScope: () => ({
        organization_settings: {
          findFirst: jest
            .fn()
            .mockResolvedValue({ settings: { fiscal_data: params.orgFiscalData } }),
        },
      }),
    };

    const service = new SettingsService(
      prisma as any,
      organizationPrisma as any,
      {} as any,
      {} as any,
      {} as any,
      { logUpdate: jest.fn() } as any,
      {} as any,
      {
        requireFiscalScope: jest
          .fn()
          .mockResolvedValue(params.fiscalScope ?? 'STORE'),
      } as any,
      {} as any,
      { invalidateStore: jest.fn() } as any, // pwaCache
    );
    return service;
  };

  it('tienda SIN datos propios: hereda responsabilidades y régimen, y lo declara', async () => {
    const service = build({
      storeFiscalData: {},
      orgFiscalData: {
        tax_responsibilities: ['O-48', 'O-13'],
        tax_regime: 'COMUN',
      },
    });

    const out: any = await service.getFiscalData();

    expect(out.tax_responsibilities).toEqual(['O-48', 'O-13']);
    expect(out.tax_regime).toBe('COMUN');
    expect(out.tax_responsibilities_source).toBe('organization');
    expect(out.tax_regime_source).toBe('organization');
  });

  it('tienda CON datos propios: no se ve alterada por la organización', async () => {
    const service = build({
      storeFiscalData: {
        tax_responsibilities: ['O-49'],
        tax_regime: 'SIMPLIFICADO',
      },
      orgFiscalData: {
        tax_responsibilities: ['O-48'],
        tax_regime: 'COMUN',
      },
    });

    const out: any = await service.getFiscalData();

    // El riesgo que este caso cubre: una tienda que declaró O-49 pasando a
    // tratarse como O-48 descontaría un IVA que no puede descontar.
    expect(out.tax_responsibilities).toEqual(['O-49']);
    expect(out.tax_regime).toBe('SIMPLIFICADO');
    expect(out.tax_responsibilities_source).toBe('store');
    expect(out.tax_regime_source).toBe('store');
  });

  it('la herencia es POR CAMPO: régimen propio + responsabilidades heredadas', async () => {
    const service = build({
      storeFiscalData: { tax_regime: 'SIMPLIFICADO' },
      orgFiscalData: {
        tax_responsibilities: ['O-48'],
        tax_regime: 'COMUN',
      },
    });

    const out: any = await service.getFiscalData();

    expect(out.tax_responsibilities).toEqual(['O-48']);
    expect(out.tax_responsibilities_source).toBe('organization');
    expect(out.tax_regime).toBe('SIMPLIFICADO');
    expect(out.tax_regime_source).toBe('store');
  });

  it('ni tienda ni organización declaran nada: no se inventa un valor', async () => {
    const service = build({ storeFiscalData: {}, orgFiscalData: {} });

    const out: any = await service.getFiscalData();

    expect(out.tax_responsibilities).toBeUndefined();
    expect(out.tax_regime).toBeUndefined();
    expect(out.tax_responsibilities_source).toBe('store');
    expect(out.tax_regime_source).toBe('store');
  });

  it('un arreglo vacío de responsabilidades cuenta como ausencia, no como declaración', async () => {
    const service = build({
      storeFiscalData: { tax_responsibilities: [] },
      orgFiscalData: { tax_responsibilities: ['O-48'] },
    });

    const out: any = await service.getFiscalData();

    expect(out.tax_responsibilities).toEqual(['O-48']);
    expect(out.tax_responsibilities_source).toBe('organization');
  });

  it('bajo alcance fiscal ORGANIZATION todo el bloque viene de la organización', async () => {
    const service = build({
      storeFiscalData: { tax_responsibilities: ['O-49'] },
      orgFiscalData: { tax_responsibilities: ['O-48'], tax_regime: 'COMUN' },
      fiscalScope: 'ORGANIZATION',
    });

    const out: any = await service.getFiscalData();

    expect(out.tax_responsibilities).toEqual(['O-48']);
    expect(out.tax_responsibilities_source).toBe('organization');
    expect(out.tax_regime_source).toBe('organization');
  });
});
