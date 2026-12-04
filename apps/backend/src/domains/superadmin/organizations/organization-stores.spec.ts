import { ExecutionContext, NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { VendixHttpException } from '../../../common/errors';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { OrganizationsController } from './organizations.controller';
import { OrganizationStoresService } from './organization-stores.service';

const contextFor = (roles: string[]): ExecutionContext =>
  ({
    getHandler: () => OrganizationsController.prototype.getStores,
    getClass: () => OrganizationsController,
    switchToHttp: () => ({ getRequest: () => ({ user: { id: 9, roles } }) }),
  }) as unknown as ExecutionContext;

/**
 * Como Super Admin en el perfil de una organización, quiero la pestaña
 * «Tiendas» con nombre, NIT, estado de suscripción y DIAN por tipo de cada
 * tienda, y ver si la organización es «Aliado API» (S19, C5).
 */
describe('Super Admin · organization stores', () => {
  const guard = new RolesGuard(new Reflector());

  it('is closed to everyone but SUPER_ADMIN (403)', () => {
    for (const role of ['owner', 'admin', 'manager']) {
      try {
        guard.canActivate(contextFor([role]));
        fail('only the Super Admin may list the stores of any organization');
      } catch (e) {
        expect(e).toBeInstanceOf(VendixHttpException);
        expect((e as VendixHttpException).getStatus()).toBe(403);
      }
    }
    expect(guard.canActivate(contextFor(['super_admin']))).toBe(true);
  });

  describe('OrganizationStoresService', () => {
    const prisma: any = {
      organizations: { findUnique: jest.fn() },
      stores: { findMany: jest.fn() },
    };
    const service = new OrganizationStoresService(prisma);

    beforeEach(() => jest.clearAllMocks());

    it('lists the stores with NIT, subscription and one DIAN row per type; marks «Aliado API»', async () => {
      prisma.organizations.findUnique.mockResolvedValue({ id: 10, name: 'Aliado SAS', account_type: 'API_PARTNER' });
      prisma.stores.findMany.mockResolvedValue([
        {
          id: 5,
          name: 'Panadería Sol',
          slug: 'panaderia-sol',
          is_active: true,
          legal_name: 'Panadería Sol SAS',
          tax_id: '900123456',
          tax_id_dv: '7',
          subscription: { state: 'active', current_period_end: new Date('2027-12-03T15:30:00Z'), plan: { name: 'Vendix Factura API' } },
          dian_configurations: [
            { configuration_type: 'invoicing', environment: 'production', enablement_status: 'enabled', is_default: true },
            { configuration_type: 'invoicing', environment: 'test', enablement_status: 'testing', is_default: false },
            { configuration_type: 'support_document', environment: 'test', enablement_status: 'not_started', is_default: true },
          ],
        },
        { id: 6, name: 'Sin plan', slug: 'sin-plan', is_active: true, legal_name: null, tax_id: null, tax_id_dv: null, subscription: null, dian_configurations: [] },
      ]);

      const result = await service.list(10);

      expect(prisma.stores.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { organization_id: 10 } }));
      expect(result.organization).toEqual({ id: 10, name: 'Aliado SAS', account_type: 'API_PARTNER', is_api_partner: true });
      expect(result.stores[0]).toEqual(
        expect.objectContaining({
          nit: '900123456',
          dv: '7',
          subscription: expect.objectContaining({ state: 'active', plan_name: 'Vendix Factura API' }),
          dian: [
            { configuration_type: 'invoicing', environment: 'production', enablement_status: 'enabled' },
            { configuration_type: 'support_document', environment: 'test', enablement_status: 'not_started' },
          ],
        }),
      );
      expect(result.stores[1]).toEqual(expect.objectContaining({ subscription: null, dian: [] }));
    });

    it('a normal organization is not «Aliado API»; an unknown one is 404', async () => {
      prisma.organizations.findUnique.mockResolvedValueOnce({ id: 3, name: 'Tienda', account_type: 'STANDARD' });
      prisma.stores.findMany.mockResolvedValueOnce([]);
      expect((await service.list(3)).organization.is_api_partner).toBe(false);

      prisma.organizations.findUnique.mockResolvedValueOnce(null);
      await expect(service.list(404)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  /**
   * Como Super Admin en el perfil de una organización aliada, quiero abrir la
   * «Configuración fiscal» de cada una de sus tiendas desde la pestaña
   * «Tiendas», para configurarla igual que la de cualquier tienda de Vendix.
   */
  describe('fiscal entry of a store of the organization', () => {
    const prisma: any = {
      organizations: { findUnique: jest.fn() },
      stores: { findFirst: jest.fn() },
    };
    const service = new OrganizationStoresService(prisma);
    const partner = {
      id: 10,
      name: 'Aliado SAS',
      account_type: 'API_PARTNER',
      is_platform: false,
      fiscal_scope: 'STORE',
      operating_scope: 'STORE',
    };

    beforeEach(() => jest.clearAllMocks());

    it('opens the store-level fiscal configuration of a partner store', async () => {
      prisma.organizations.findUnique.mockResolvedValue(partner);
      prisma.stores.findFirst.mockResolvedValue({ id: 5, name: 'Panadería Sol', is_active: true });

      const entry = await service.fiscalEntry(10, 5);

      expect(prisma.stores.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 5, organization_id: 10 } }),
      );
      expect(entry).toEqual({
        organization: { id: 10, name: 'Aliado SAS', account_type: 'API_PARTNER', is_api_partner: true },
        store: { id: 5, name: 'Panadería Sol', is_active: true },
        fiscal_scope: 'STORE',
        target: { scope: 'stores', tenant_id: 5 },
      });
    });

    it('points to the organization when the organization owns the fiscal identity', async () => {
      prisma.organizations.findUnique.mockResolvedValue({
        ...partner,
        account_type: 'MULTI_STORE_ORG',
        fiscal_scope: 'ORGANIZATION',
        operating_scope: 'ORGANIZATION',
      });
      prisma.stores.findFirst.mockResolvedValue({ id: 7, name: 'Sede Norte', is_active: true });

      const entry = await service.fiscalEntry(10, 7);

      expect(entry.fiscal_scope).toBe('ORGANIZATION');
      expect(entry.target).toEqual({ scope: 'organizations', tenant_id: 10 });
    });

    it('attack: a store id of ANOTHER organization is 404, never opened', async () => {
      prisma.organizations.findUnique.mockResolvedValue(partner);
      // Store 99 exists, but belongs to organization 20: the scoped query misses.
      prisma.stores.findFirst.mockResolvedValue(null);

      await expect(service.fiscalEntry(10, 99)).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.stores.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 99, organization_id: 10 } }),
      );
    });

    it('attack: an unknown organization or the platform organization is 404', async () => {
      prisma.organizations.findUnique.mockResolvedValueOnce(null);
      await expect(service.fiscalEntry(404, 5)).rejects.toBeInstanceOf(NotFoundException);

      prisma.organizations.findUnique.mockResolvedValueOnce({ ...partner, is_platform: true });
      await expect(service.fiscalEntry(1, 5)).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.stores.findFirst).not.toHaveBeenCalled();
    });

    it('attack: closed to partner and store users; only SUPER_ADMIN opens it (403)', () => {
      const guard = new RolesGuard(new Reflector());
      const ctx = (roles: string[]) =>
        ({
          getHandler: () => OrganizationsController.prototype.getStoreFiscalEntry,
          getClass: () => OrganizationsController,
          switchToHttp: () => ({ getRequest: () => ({ user: { id: 9, roles } }) }),
        }) as unknown as ExecutionContext;

      // A partner user is an `owner`/`manager` of its own organization.
      for (const role of ['owner', 'admin', 'manager']) {
        try {
          guard.canActivate(ctx([role]));
          fail('only the Super Admin may open the fiscal configuration of a store');
        } catch (e) {
          expect(e).toBeInstanceOf(VendixHttpException);
          expect((e as VendixHttpException).getStatus()).toBe(403);
        }
      }
      expect(guard.canActivate(ctx(['super_admin']))).toBe(true);
    });

    it('keeps requiring the existing tenant-console permission', () => {
      const permissions = new Reflector().get<string[]>(
        'permissions',
        OrganizationsController.prototype.getStoreFiscalEntry,
      );
      expect(permissions).toEqual(['superadmin:tenants:read']);
    });
  });
});
