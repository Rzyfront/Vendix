// `nodemailer` no está instalado en este árbol y EmailService solo se usa como
// tipo del constructor: se sustituye para poder cargar el servicio.
jest.mock('../../../email/email.service', () => ({ EmailService: class {} }));

import { VendixHttpException } from '@common/errors';
import { createInMemoryDb, InMemoryDb } from '../../../testing/in-memory-db';
import { OnboardingWizardService } from './onboarding-wizard.service';
import { OnboardingService } from './onboarding.service';

/**
 * Como Vendix (la organización plataforma que factura las suscripciones),
 * quiero que el onboarding nunca pueda cambiar la configuración de mi
 * organización, para que una cuenta nueva de la plataforma que entre al
 * asistente no deje la facturación electrónica de suscripciones sin entidad
 * fiscal ni resolución (incidente del 18-nov-2026: la cuenta de ventas eligió
 * «una tienda» y la plataforma quedó en STORE/STORE/SINGLE_STORE).
 *
 * Criterio: con la org `is_platform`, todo paso del wizard que escribe la
 * organización responde 403 `ONBOARDING_PLATFORM_ORG_FORBIDDEN` y la fila de
 * la organización queda exactamente igual. Una organización normal sigue
 * pudiendo elegir su camino.
 */
describe('Onboarding · guarda de la organización plataforma', () => {
  const USER_ID = 3627;
  const PLATFORM_ORG_ID = 1;
  const TENANT_ORG_ID = 42;

  const platformOrg = {
    id: PLATFORM_ORG_ID,
    name: 'Vendix Platform',
    slug: 'vendix',
    is_platform: true,
    fiscal_scope: 'ORGANIZATION',
    operating_scope: 'ORGANIZATION',
    account_type: 'MULTI_STORE_ORG',
    onboarding: false,
    state: 'active',
  };

  let db: InMemoryDb;

  function build(org: Record<string, any>) {
    db = createInMemoryDb({
      users: [
        {
          id: USER_ID,
          organization_id: org.id,
          email_verified: true,
          user_roles: [{ roles: { name: 'owner' } }],
        },
      ],
      organizations: [{ ...org }],
      stores: [
        { id: 1, organization_id: org.id, name: 'CRM', slug: 'vendix-crm' },
      ],
      user_settings: [],
    });
    const wizard = new OnboardingWizardService(
      db.client as any,
      db.client as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { ensureCentralWarehouse: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const onboarding = new OnboardingService(db.client as any);
    return { wizard, onboarding };
  }

  const orgRow = (id: number) =>
    (db.tables.organizations ?? []).find((o) => o.id === id);

  async function expectForbidden(run: () => Promise<unknown>) {
    let error: unknown = null;
    try {
      await run();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(VendixHttpException);
    const http = error as VendixHttpException;
    expect(http.getStatus()).toBe(403);
    expect(http.getResponse()).toEqual(
      expect.objectContaining({
        error_code: 'ONBOARDING_PLATFORM_ORG_FORBIDDEN',
        message: expect.stringContaining('organización plataforma'),
      }),
    );
  }

  const wizardSteps: Array<[string, (w: OnboardingWizardService) => Promise<unknown>]> = [
    ['selectAppType (una tienda)', (w) => w.selectAppType(USER_ID, { app_type: 'STORE_ADMIN' } as any)],
    ['selectAppType (organización)', (w) => w.selectAppType(USER_ID, { app_type: 'ORG_ADMIN', fiscal_scope: 'STORE' } as any)],
    ['setupOrganization', (w) => w.setupOrganization(USER_ID, { name: 'X' } as any)],
    ['setupStore', (w) => w.setupStore(USER_ID, { name: 'Tienda' } as any)],
    ['setupAppConfig', (w) => w.setupAppConfig(USER_ID, { app_type: 'STORE_ADMIN' } as any)],
    ['completeWizard', (w) => w.completeWizard(USER_ID)],
    ['setupApiPartner', (w) => w.setupApiPartner(USER_ID, { plan_id: 9 } as any)],
  ];

  it.each(wizardSteps)(
    'org is_platform: %s se rechaza y la organización queda intacta',
    async (_name, step) => {
      const { wizard } = build(platformOrg);
      const before = { ...orgRow(PLATFORM_ORG_ID) };

      await expectForbidden(() => step(wizard));

      expect(orgRow(PLATFORM_ORG_ID)).toEqual(before);
      expect(db.tables.user_settings).toEqual([]);
    },
  );

  it('org is_platform: no se puede reabrir ni marcar su onboarding', async () => {
    const { onboarding } = build({ ...platformOrg, onboarding: true });
    const before = { ...orgRow(PLATFORM_ORG_ID) };

    await expectForbidden(() =>
      onboarding.resetOrganizationOnboarding(PLATFORM_ORG_ID),
    );
    await expectForbidden(() =>
      onboarding.completeOrganizationOnboarding(PLATFORM_ORG_ID, {}),
    );

    expect(orgRow(PLATFORM_ORG_ID)).toEqual(before);
  });

  it('una organización normal sigue eligiendo «una tienda» en el wizard', async () => {
    const { wizard } = build({
      ...platformOrg,
      id: TENANT_ORG_ID,
      name: 'Café Luna',
      slug: 'cafe-luna',
      is_platform: false,
    });

    const result = await wizard.selectAppType(USER_ID, {
      app_type: 'STORE_ADMIN',
    } as any);

    expect(result.success).toBe(true);
    expect(orgRow(TENANT_ORG_ID)).toEqual(
      expect.objectContaining({
        fiscal_scope: 'STORE',
        operating_scope: 'STORE',
        account_type: 'SINGLE_STORE',
      }),
    );
  });
});
