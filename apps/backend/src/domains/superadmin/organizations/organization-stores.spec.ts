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
});
