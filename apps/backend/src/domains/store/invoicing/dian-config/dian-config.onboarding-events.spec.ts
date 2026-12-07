import { FISCAL_ONBOARDING_TRANSITION_EVENT } from '@common/constants/fiscal-onboarding-events';
import { DianConfigService } from './dian-config.service';
import { DianTestService } from './dian-test.service';

/**
 * QUI-1081: las transiciones REALES del onboarding fiscal se emiten una sola
 * vez para el historial append-only; las que no cambian el estado no emiten.
 */
describe('DianConfigService — historial del onboarding fiscal (QUI-1081)', () => {
  const UUID = '0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d';
  const baseConfig = {
    id: 10,
    organization_id: 1,
    store_id: 2,
    accounting_entity_id: 5,
    configuration_type: 'invoicing',
    nit: '',
    nit_dv: null,
    environment: 'test',
    enablement_status: 'test_set_passed',
    certificate_s3_key: null,
    software_id: UUID,
    test_set_id: UUID,
  };

  const build = (config: Record<string, unknown>) => {
    const prisma: any = {
      dian_configurations: {
        findFirst: jest.fn().mockResolvedValue(config),
        update: jest
          .fn()
          .mockImplementation(({ data }) => ({ ...config, ...data })),
      },
    };
    const events = { emit: jest.fn() };
    const service = new DianConfigService(
      prisma,
      { encrypt: jest.fn((v: string) => `enc:${v}`) } as any,
      {} as any,
      { hasPassedTestSetForConfig: jest.fn().mockReturnValue(true) } as any,
      {} as any,
      events as any,
    );
    const transitions = () =>
      events.emit.mock.calls
        .filter(([name]) => name === FISCAL_ONBOARDING_TRANSITION_EVENT)
        .map(([, payload]) => payload);
    return { service, transitions };
  };

  it('marcar «enabled» una config con set aprobado registra production_enabled', async () => {
    const { service, transitions } = build(baseConfig);

    await service.updateStatus(10, 'enabled');

    expect(transitions()).toEqual([
      expect.objectContaining({
        event_type: 'production_enabled',
        organization_id: 1,
        store_id: 2,
        accounting_entity_id: 5,
        dian_configuration_id: 10,
        configuration_type: 'invoicing',
        actor_source: 'system',
        payload: expect.objectContaining({
          previous_status: 'test_set_passed',
          via: 'status_update',
        }),
      }),
    ]);
  });

  it('volver a marcar «enabled» una config ya habilitada no duplica el evento', async () => {
    const { service, transitions } = build({
      ...baseConfig,
      enablement_status: 'enabled',
    });

    await service.updateStatus(10, 'enabled');

    expect(transitions()).toEqual([]);
  });

  it('marcar «test_set_passed» desde «testing» registra test_set_passed', async () => {
    const { service, transitions } = build({
      ...baseConfig,
      enablement_status: 'testing',
    });

    await service.updateStatus(10, 'test_set_passed');

    expect(transitions()).toEqual([
      expect.objectContaining({ event_type: 'test_set_passed' }),
    ]);
  });

  it('pasar a producción registra production_enabled una sola vez', async () => {
    const { service, transitions } = build(baseConfig);
    jest
      .spyOn(service, 'getProductionReadiness')
      .mockResolvedValue({ ready: true, missing: [] } as any);

    await service.promoteToProduction(10);

    expect(transitions()).toEqual([
      expect.objectContaining({
        event_type: 'production_enabled',
        payload: expect.objectContaining({
          previous_environment: 'test',
          environment: 'production',
          via: 'promote_to_production',
        }),
      }),
    ]);
  });

  it('re-promover una config que ya emite en producción no registra nada', async () => {
    const { service, transitions } = build({
      ...baseConfig,
      environment: 'production',
      enablement_status: 'enabled',
    });
    jest
      .spyOn(service, 'getProductionReadiness')
      .mockResolvedValue({ ready: true, missing: [] } as any);

    await service.promoteToProduction(10);

    expect(transitions()).toEqual([]);
  });

  it('cargar el certificado registra certificate_uploaded', async () => {
    const { service, transitions } = build(baseConfig);

    await service.updateCertificate(10, 's3/key.p12', 'secreto', null);

    expect(transitions()).toEqual([
      expect.objectContaining({
        event_type: 'certificate_uploaded',
        dian_configuration_id: 10,
        payload: {
          certificate_source: 'manual_upload_validated',
          replaced_previous: false,
        },
      }),
    ]);
  });

  it('un fallo al emitir nunca rompe la operación', async () => {
    const { service } = build(baseConfig);
    (service as any).events.emit = jest.fn(() => {
      throw new Error('bus caído');
    });

    await expect(service.updateStatus(10, 'enabled')).resolves.toEqual(
      expect.objectContaining({ enablement_status: 'enabled' }),
    );
  });
});

describe('DianTestService — set de pruebas aprobado (QUI-1081)', () => {
  const config = {
    id: 10,
    organization_id: 1,
    store_id: null,
    accounting_entity_id: 5,
    configuration_type: 'invoicing',
    environment: 'test',
  };
  const build = () => {
    const events = { emit: jest.fn() };
    const service = Object.create(DianTestService.prototype);
    Object.assign(service, { events });
    return { service, events };
  };

  it('registra test_set_passed cuando la config aún no lo tenía', () => {
    const { service, events } = build();

    service.recordTestSetPassed(
      { ...config, enablement_status: 'testing' },
      'check_test_set_status',
    );

    expect(events.emit).toHaveBeenCalledWith(
      FISCAL_ONBOARDING_TRANSITION_EVENT,
      expect.objectContaining({
        event_type: 'test_set_passed',
        organization_id: 1,
        store_id: null,
        dian_configuration_id: 10,
        payload: expect.objectContaining({
          previous_status: 'testing',
          via: 'check_test_set_status',
        }),
      }),
    );
  });

  it.each(['test_set_passed', 'enabled'])(
    'no duplica el evento si la config ya estaba en %s (reenvíos y sondeos)',
    (enablement_status) => {
      const { service, events } = build();

      service.recordTestSetPassed(
        { ...config, enablement_status },
        'run_test_set',
      );

      expect(events.emit).not.toHaveBeenCalled();
    },
  );
});
