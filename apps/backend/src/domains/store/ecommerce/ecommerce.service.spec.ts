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
    const prisma = {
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
