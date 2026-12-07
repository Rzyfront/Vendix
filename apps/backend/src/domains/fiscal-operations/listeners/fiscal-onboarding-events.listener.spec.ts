import {
  emitProductionResolutionLoaded,
  FISCAL_ONBOARDING_TRANSITION_EVENT,
} from '@common/constants/fiscal-onboarding-events';
import { RequestContextService } from '@common/context/request-context.service';
import { FiscalOnboardingEventsListener } from './fiscal-onboarding-events.listener';

/** QUI-1081: el listener solo INSERTA; el estado nunca vive aquí. */
describe('FiscalOnboardingEventsListener (QUI-1081)', () => {
  const build = (fiscal_scope: 'STORE' | 'ORGANIZATION' | null = 'STORE') => {
    const prisma: any = {
      organizations: {
        findUnique: jest
          .fn()
          .mockResolvedValue(fiscal_scope ? { fiscal_scope } : null),
      },
      fiscal_onboarding_events: {
        create: jest.fn().mockResolvedValue({ id: 1 }),
      },
    };
    return { listener: new FiscalOnboardingEventsListener(prisma), prisma };
  };

  it('inserta la transición con el alcance fiscal de la organización', async () => {
    const { listener, prisma } = build('ORGANIZATION');

    const ok = await listener.handle({
      event_type: 'certificate_uploaded',
      organization_id: 7,
      store_id: null,
      accounting_entity_id: 3,
      dian_configuration_id: 12,
      configuration_type: 'invoicing',
      actor_user_id: 44,
      actor_source: 'http',
      payload: { certificate_source: 'manual_upload_validated' },
    });

    expect(ok).toBe(true);
    expect(prisma.fiscal_onboarding_events.create).toHaveBeenCalledWith({
      data: {
        organization_id: 7,
        store_id: null,
        fiscal_scope: 'ORGANIZATION',
        accounting_entity_id: 3,
        event_type: 'certificate_uploaded',
        dian_configuration_id: 12,
        configuration_type: 'invoicing',
        invoice_resolution_id: null,
        actor_user_id: 44,
        actor_source: 'http',
        payload: { certificate_source: 'manual_upload_validated' },
      },
    });
  });

  it('nunca actualiza ni borra: solo create', async () => {
    const { listener, prisma } = build();
    await listener.handle({
      event_type: 'configuration_started',
      organization_id: 7,
      store_id: 2,
    });
    expect(Object.keys(prisma.fiscal_onboarding_events)).toEqual(['create']);
    expect(prisma.fiscal_onboarding_events.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        fiscal_scope: 'STORE',
        store_id: 2,
        actor_source: 'system',
      }),
    });
  });

  it('descarta tipos de evento desconocidos sin escribir', async () => {
    const { listener, prisma } = build();
    const ok = await listener.handle({
      event_type: 'plan_purchased' as any,
      organization_id: 7,
    });
    expect(ok).toBe(false);
    expect(prisma.fiscal_onboarding_events.create).not.toHaveBeenCalled();
  });

  it('descarta la transición si la organización no existe', async () => {
    const { listener, prisma } = build(null);
    const ok = await listener.handle({
      event_type: 'test_set_passed',
      organization_id: 999,
    });
    expect(ok).toBe(false);
    expect(prisma.fiscal_onboarding_events.create).not.toHaveBeenCalled();
  });

  it('un error de base no se propaga', async () => {
    const { listener, prisma } = build();
    prisma.fiscal_onboarding_events.create.mockRejectedValue(
      new Error('fiscal_onboarding_events is append-only'),
    );
    await expect(
      listener.handle({ event_type: 'test_set_passed', organization_id: 7 }),
    ).resolves.toBe(false);
  });
});

describe('emitProductionResolutionLoaded (QUI-1081)', () => {
  const resolution = {
    id: 30,
    organization_id: 7,
    store_id: 2,
    accounting_entity_id: 3,
    document_type: 'sales_invoice',
    prefix: 'FE',
    resolution_number: '18760000001',
    range_from: 1,
    range_to: 5000,
    is_active: true,
  };

  it('emite la resolución de producción con el actor de la petición', () => {
    const events = { emit: jest.fn() };
    RequestContextService.asyncLocalStorage.run({ user_id: 44 } as any, () =>
      emitProductionResolutionLoaded(events as any, resolution, 'manual'),
    );
    expect(events.emit).toHaveBeenCalledWith(
      FISCAL_ONBOARDING_TRANSITION_EVENT,
      expect.objectContaining({
        event_type: 'production_resolution_loaded',
        invoice_resolution_id: 30,
        actor_user_id: 44,
        actor_source: 'http',
        payload: expect.objectContaining({ prefix: 'FE', via: 'manual' }),
      }),
    );
  });

  it('ignora la resolución de habilitación (SETP)', () => {
    const events = { emit: jest.fn() };
    emitProductionResolutionLoaded(
      events as any,
      { ...resolution, prefix: 'setp' },
      'manual',
    );
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('sin emisor (servicio construido a mano) no hace nada', () => {
    expect(() =>
      emitProductionResolutionLoaded(undefined, resolution, 'manual'),
    ).not.toThrow();
  });
});
