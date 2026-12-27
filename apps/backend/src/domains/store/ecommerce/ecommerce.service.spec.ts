import { Logger } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { EcommerceService } from './ecommerce.service';
import { EcommerceSettingsDto } from './dto/ecommerce-settings.dto';

/**
 * QUI-1310 — `PATCH /store/ecommerce/settings` only checks `@IsObject` on the
 * nested ecommerce object, so `updateSettings` must normalize
 * `slider.profile_logo` before it reaches `store_settings`.
 */
describe('EcommerceService.updateSettings — slider profile logo (QUI-1310)', () => {
  const STORE_ID = 1;
  let upsert: jest.Mock;
  let service: EcommerceService;

  function build(existingEcommerce?: Record<string, unknown>): void {
    upsert = jest.fn().mockResolvedValue({});
    const prisma: any = {
      $queryRaw: jest.fn(),
      $transaction: jest.fn((run: any) => run(prisma)),
      store_settings: {
        findFirst: jest
          .fn()
          .mockResolvedValue(
            existingEcommerce
              ? { store_id: STORE_ID, settings: { ecommerce: existingEcommerce } }
              : null,
          ),
        upsert,
      },
      domain_settings: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue({ id: 9 }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    service = new EcommerceService(
      prisma as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
  }

  /** Slider that reached the database in the single upsert. */
  function savedSlider(): Record<string, unknown> {
    expect(upsert).toHaveBeenCalledTimes(1);
    const args = upsert.mock.calls[0][0];
    expect(args.where).toEqual({ store_id: STORE_ID });
    return args.update.settings.ecommerce.slider;
  }

  function dtoWithProfileLogo(profileLogo: unknown): EcommerceSettingsDto {
    return {
      slider: { enable: true, photos: [], profile_logo: profileLogo },
    } as unknown as EcommerceSettingsDto;
  }

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(STORE_ID);
  });

  afterEach(() => jest.restoreAllMocks());

  it('does not store a profile_logo that is not an object ("on")', async () => {
    build();

    const result = await service.updateSettings(dtoWithProfileLogo('on'));

    expect(savedSlider()).not.toHaveProperty('profile_logo');
    expect(result.slider).not.toHaveProperty('profile_logo');
  });

  it('normalizes { enabled: "true", shape: "x" } to off, circle and left', async () => {
    build();

    await service.updateSettings(
      dtoWithProfileLogo({ enabled: 'true', shape: 'x' }),
    );

    expect(savedSlider().profile_logo).toEqual({
      enabled: false,
      shape: 'circle',
      position: 'left',
    });
  });

  it('stores a valid configuration as sent', async () => {
    build();

    await service.updateSettings(
      dtoWithProfileLogo({ enabled: true, shape: 'rounded', position: 'right' }),
    );

    expect(savedSlider().profile_logo).toEqual({
      enabled: true,
      shape: 'rounded',
      position: 'right',
    });
  });

  it('keeps the saved logo when the request does not send it', async () => {
    build({
      slider: {
        enable: true,
        photos: [],
        profile_logo: { enabled: true, shape: 'rounded', position: 'right' },
      },
    });

    await service.updateSettings({
      slider: { enable: true, photos: [] },
    } as unknown as EcommerceSettingsDto);

    expect(savedSlider().profile_logo).toEqual({
      enabled: true,
      shape: 'rounded',
      position: 'right',
    });
  });
});

/** QUI-1228 — Configuración › Comercio electrónico. */
describe('EcommerceService.updateRules', () => {
  const STORE_ID = 1;
  let prisma: any;
  let service: EcommerceService;

  function build(settings?: Record<string, unknown>): void {
    prisma = {
      $queryRaw: jest.fn(),
      $transaction: jest.fn((run: any) => run(prisma)),
      store_settings: {
        findFirst: jest
          .fn()
          .mockResolvedValue(settings ? { store_id: STORE_ID, settings } : null),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        create: jest.fn().mockResolvedValue({}),
      },
    };
    const none = {} as never;
    service = new EcommerceService(prisma as never, none, none, none, none);
  }
  const saved = () =>
    prisma.store_settings.updateMany.mock.calls[0][0].data.settings;

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(STORE_ID);
  });
  afterEach(() => jest.restoreAllMocks());

  it('changes only the rule it receives and keeps everything else as stored', async () => {
    const before = {
      pos: { tips: true },
      ecommerce: {
        enabled: true,
        inicio: { logo_url: 'logo.webp' },
        general: { qr_code_url: 'https://x', currency: 'USD' },
        catalog: { products_per_page: 20, allow_reviews: false },
        checkout: {
          terms_required: true,
          whatsapp_pitch: 'Hola',
          cross_sell: { enabled: true, product_ids: [1, 2], max_items: 4 },
        },
      },
    };
    build(before);

    await service.updateRules({
      catalog: { show_out_of_stock: true },
      checkout: { cross_sell: { product_ids: [3], title: undefined } },
    });

    expect(saved()).toEqual({
      ...before,
      ecommerce: {
        ...before.ecommerce,
        catalog: { ...before.ecommerce.catalog, show_out_of_stock: true },
        checkout: {
          ...before.ecommerce.checkout,
          cross_sell: { enabled: true, product_ids: [3], max_items: 4 },
        },
      },
    });
    expect(prisma.store_settings.updateMany.mock.calls[0][0].where).toEqual({
      store_id: STORE_ID,
    });
  });

  it('does not switch on an online store that is off or was never set up', async () => {
    build({ ecommerce: { enabled: false } });
    await service.updateRules({ cart: { max_quantity_per_item: 3 } });
    expect(saved().ecommerce).toEqual({
      enabled: false,
      cart: { max_quantity_per_item: 3 },
    });

    build({ pos: {} });
    await service.updateRules({ cart: { max_quantity_per_item: 3 } });
    expect(saved()).toEqual({
      pos: {},
      ecommerce: { enabled: false, cart: { max_quantity_per_item: 3 } },
    });
  });
});

/** QUI-1228 (P4) — the online logo never changes the icon of the panel. */
describe('EcommerceService.updateSettings — online icon', () => {
  const FOLDER = 'organizations/o-1/stores/s-1/favicons';
  const PANEL = { logo_url: 'panel.webp', favicon_url: `${FOLDER}/favicon-16.png` };
  const ONLINE_ICON = `${FOLDER}/ecommerce/favicon-16.png`;
  let upsert: jest.Mock;
  let s3: { downloadImage: jest.Mock; generateAndUploadFaviconFromLogo: jest.Mock };

  async function save(
    inicio: Record<string, unknown>,
    stored: Record<string, unknown> = { logo_url: 'old.webp' },
    savedMeanwhile: Record<string, unknown> = {},
    panelIcon = PANEL.favicon_url,
  ) {
    const row = { branding: { ...PANEL, favicon_url: panelIcon }, ecommerce: { inicio: stored } };
    upsert = jest.fn().mockResolvedValue({});
    s3 = {
      downloadImage: jest.fn().mockResolvedValue(Buffer.from('')),
      generateAndUploadFaviconFromLogo: jest.fn((_logo, folder: string) =>
        Promise.resolve({ faviconKey: `${folder}/favicon-16.png`, sizes: [16] }),
      ),
    };
    const prisma: any = {
      $queryRaw: jest.fn(),
      $transaction: jest.fn((run: any) => run(prisma)),
      store_settings: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ settings: { ...row, ...savedMeanwhile } })
          .mockResolvedValueOnce({ settings: row }),
        upsert,
      },
      stores: {
        findUnique: jest.fn().mockResolvedValue({
          id: 1,
          slug: 's',
          organizations: { id: 1, slug: 'o' },
        }),
      },
      domain_settings: {
        findFirst: jest.fn().mockResolvedValue({ id: 9 }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const service = new EcommerceService(
      prisma as never,
      {} as never,
      s3 as never,
      { buildFaviconPath: () => FOLDER } as never,
      {} as never,
    );
    await service.updateSettings({ inicio } as unknown as EcommerceSettingsDto);
    return upsert.mock.calls[0][0].update.settings;
  }

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(1);
  });
  afterEach(() => jest.restoreAllMocks());

  it('makes its icon in its own folder and leaves the panel as it was', async () => {
    const settings = await save({ logo_url: 'new.webp', favicon_url: PANEL.favicon_url });
    expect(s3.generateAndUploadFaviconFromLogo.mock.calls[0][1]).toBe(`${FOLDER}/ecommerce`);
    expect(settings.ecommerce.inicio.favicon_url).toBe(ONLINE_ICON);
    expect(settings.branding).toMatchObject(PANEL);
    expect(upsert).toHaveBeenCalledTimes(1);
  });

  it('keeps the icon the merchant uploaded', async () => {
    const settings = await save({ logo_url: 'new.webp', favicon_url: 'slider/mine.webp' });
    expect(s3.generateAndUploadFaviconFromLogo).not.toHaveBeenCalled();
    expect(settings.ecommerce.inicio.favicon_url).toBe('slider/mine.webp');
  });

  it('an icon taken from the panel is not an own icon', async () => {
    const settings = await save({ logo_url: 'new.webp', favicon_url: 'panel/mine.webp' }, undefined, {}, 'panel/mine.webp');
    expect(settings.ecommerce.inicio.favicon_url).toBe(ONLINE_ICON);
    expect(settings.branding.favicon_url).toBe('panel/mine.webp');
  });

  it('keeps what another screen saved while the icon was being made', async () => {
    const settings = await save({ logo_url: 'new.webp' }, { logo_url: 'old.webp' }, {
      pos: { allow_anonymous_sales: false },
    });
    expect(settings.pos.allow_anonymous_sales).toBe(false);
    expect(settings.ecommerce.inicio).toMatchObject({ logo_url: 'new.webp', favicon_url: ONLINE_ICON });
  });

  it('does nothing when the logo is the same', async () => {
    await save({ logo_url: 'old.webp' });
    expect(s3.generateAndUploadFaviconFromLogo).not.toHaveBeenCalled();
  });

  it('saves the logo even if the icon cannot be made', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const pending = save({ logo_url: 'https://cdn.example.com/new.webp' });
    expect((await pending).ecommerce.inicio.logo_url).toBeTruthy();
    expect(s3.generateAndUploadFaviconFromLogo).not.toHaveBeenCalled();
  });
});

describe('EcommerceService — two saves almost at once', () => {
  afterEach(() => jest.restoreAllMocks());

  it('keeps the accounting entry another person has just switched off', async () => {
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(1);
    const row = (payroll: boolean) => ({ settings: { module_flows: { accounting: { payroll } }, ecommerce: { enabled: true } } });
    const upsert = jest.fn();
    const tx = { $queryRaw: jest.fn(), store_settings: { findFirst: jest.fn().mockResolvedValue(row(false)), upsert } };
    const prisma = {
      store_settings: { findFirst: jest.fn().mockResolvedValue(row(true)) },
      $transaction: jest.fn((run: any) => run(tx)),
    };
    const none = {} as never;
    const service = new EcommerceService(prisma as never, none, none, none, none);
    await service.updateAvailability({ store_available: false });
    const { settings } = upsert.mock.calls[0][0].update;
    expect(tx.$queryRaw).toHaveBeenCalled();
    expect(settings.module_flows.accounting.payroll).toBe(false);
    expect(settings.ecommerce.general.store_available).toBe(false);
  });
});
