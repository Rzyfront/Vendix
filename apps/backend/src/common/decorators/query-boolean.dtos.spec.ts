import { ValidationPipe } from '@nestjs/common';
import {
  AdminStoreQueryDto as OrgAdminStoreQueryDto,
  StoreQueryDto as OrgStoreQueryDto,
} from '../../domains/organization/stores/dto';
import {
  AdminStoreQueryDto,
  StoreQueryDto,
} from '../../domains/store/stores/dto';
import { OrgLocationQueryDto } from '../../domains/organization/inventory/locations/dto/org-location-query.dto';
import { LocationQueryDto } from '../../domains/store/inventory/locations/dto/location-query.dto';
import { LoginAttemptsQueryDto } from '../../domains/organization/login-attempts/dto';
import { PartnerPlanQueryDto } from '../../domains/organization/reseller/partner-plans/dto/partner-plan-query.dto';
import { PurchasesBySupplierQueryDto } from '../../domains/store/analytics/dto/analytics-query.dto';
import { DispatchVehiculosQueryDto } from '../../domains/store/analytics/dto/dispatch-report-query.dto';
import { ArticleSearchQueryDto } from '../../domains/help-center/articles/dto/article-search-query.dto';
import { AddressQueryDto as OrgAddressQueryDto } from '../../domains/organization/addresses/dto';
import { OrgTransferQueryDto } from '../../domains/organization/inventory/transfers/dto/org-transfer-query.dto';
import { UserQueryDto } from '../../domains/organization/users/dto/user-query.dto';
import { UsersDashboardDto } from '../../domains/organization/users/dto/users-dashboard.dto';
import { QueryBankTransactionDto } from '../../domains/store/accounting/bank-reconciliation/dto/query-bank-transaction.dto';
import { QueryAccountDto as StoreQueryAccountDto } from '../../domains/store/accounting/chart-of-accounts/dto/query-account.dto';
import { QueryTransactionsDto } from '../../domains/store/accounting/consolidation/dto/query-transactions.dto';
import { AddressQueryDto as StoreAddressQueryDto } from '../../domains/store/addresses/dto';
import { LowStockBySupplierQueryDto } from '../../domains/store/analytics/dto/low-stock-by-supplier-query.dto';
import { BrandQueryDto } from '../../domains/store/brands/dto';
import { RouteHistoryQueryDto } from '../../domains/store/carrier/dto/route-history-query.dto';
import { CategoryQueryDto } from '../../domains/store/categories/dto';
import { CommissionRuleQueryDto } from '../../domains/store/commissions/dto/commission-query.dto';
import { CouponQueryDto } from '../../domains/store/coupons/dto';
import { BulkCustomerFilterDto } from '../../domains/store/customers/dto/bulk-edit-customers.dto';
import { DeleteKdsQueryDto } from '../../domains/store/kds/dto';
import { ManufacturingPlantQueryDto } from '../../domains/store/manufacturing/dto/plant.dto';
import { CredentialQueryDto } from '../../domains/store/membership-access/dto/credential-query.dto';
import { MembershipPlanQueryDto } from '../../domains/store/membership-plans/dto/membership-plan-query.dto';
import { MenuQueryDto } from '../../domains/store/menus/dto/menu.dto';
import { NotificationQueryDto } from '../../domains/store/notifications/dto/notification-query.dto';
import { OrderQueryDto } from '../../domains/store/orders/dto/order-query.dto';
import { TransferQueryDto } from '../../domains/store/orders/stock-transfers/dto/transfer-query.dto';
import { PriceTierQueryDto } from '../../domains/store/price-tiers/dto/price-tier-query.dto';
import { RecipeQueryDto } from '../../domains/store/recipes/dto/recipe-query.dto';
import { ReviewQueryDto } from '../../domains/store/reviews/dto';
import { TaxCategoryQueryDto } from '../../domains/store/taxes/dto';
import { WorkflowInstancesQueryDto } from '../../domains/store/workflows/dto/workflow-instance.dto';
import { QueryAccountDto as SuperadminQueryAccountDto } from '../../domains/superadmin/accounting/chart-of-accounts/dto/query-account.dto';
import { AIAgentQueryDto } from '../../domains/superadmin/ai-engine/dto/ai-agent-query.dto';
import { AIAppQueryDto } from '../../domains/superadmin/ai-engine/dto/ai-app-query.dto';
import { AIConfigQueryDto } from '../../domains/superadmin/ai-engine/dto/ai-config-query.dto';
import { AdminOrganizationQueryDto } from '../../domains/superadmin/organizations/dto';
import { SuperadminRoleQueryDto } from '../../domains/superadmin/roles/dto/role.dto';
import { StoreActivityQueryDto } from '../../domains/superadmin/stores/activity/dto/store-activity-query.dto';
import { PartnerQueryDto } from '../../domains/superadmin/subscriptions/dto/partner.dto';
import { TemplateQueryDto } from '../../domains/superadmin/templates/dto/template-query.dto';
import { TenantDirectoryQueryDto } from '../../domains/superadmin/tenant-config/dto/tenant-directory-query.dto';
import {
  WorkflowInboxQueryDto,
  WorkflowBoardQueryDto,
  WorkflowBoardAllQueryDto,
} from '../../domains/store/workflows/dto/workflow-operation.dto';
import {
  WorkflowCollectionsQueryDto,
  WorkflowRecordsQueryDto,
  WorkflowRecordGetQueryDto,
} from '../../domains/store/workflows/records/workflow-records.dto';

/**
 * QUI-742 — cada DTO de `@Query()` con un filtro booleano, contra el
 * ValidationPipe REAL (mismas `transformOptions` que `main.ts`).
 *
 * Con `@Type(() => Boolean)` + `enableImplicitConversion`, `?campo=false`
 * llegaba como `true` (`Boolean('false') === true`). Un `plainToInstance`
 * aislado no lleva la conversión implícita y da verde con el código roto.
 * `ProductQueryDto` tiene su propio spec en `domains/store/products/dto`.
 */
describe('Filtros booleanos de query por DTO (QUI-742, ValidationPipe real)', () => {
  const pipe = new ValidationPipe({
    transform: true,
    whitelist: true,
    forbidNonWhitelisted: true,
    transformOptions: { enableImplicitConversion: true },
  });

  // [endpoint, clase, campo]
  const cases: Array<[string, new () => object, string]> = [
    ['GET organization/stores', OrgStoreQueryDto, 'is_active'],
    ['AdminStoreQueryDto (organization)', OrgAdminStoreQueryDto, 'is_active'],
    ['GET store/stores', StoreQueryDto, 'is_active'],
    ['GET superadmin/stores', AdminStoreQueryDto, 'is_active'],
    ['GET organization/inventory/locations', OrgLocationQueryDto, 'is_active'],
    ['GET store/inventory/locations', LocationQueryDto, 'is_active'],
    ['GET organization/login-attempts', LoginAttemptsQueryDto, 'success'],
    ['GET organization/reseller/plans', PartnerPlanQueryDto, 'is_active'],
    [
      'GET store/analytics/purchases/by-supplier',
      PurchasesBySupplierQueryDto,
      'include_zero',
    ],
    [
      'GET store/analytics/dispatch/vehiculos',
      DispatchVehiculosQueryDto,
      'is_active',
    ],
  ];

  describe.each(cases)('%s → %p.%s', (_endpoint, metatype, field) => {
    const transform = (payload: Record<string, unknown>) =>
      pipe.transform(payload, { type: 'query', metatype }) as Promise<
        Record<string, unknown>
      >;

    it("'false' llega como false (antes llegaba invertido)", async () => {
      const result = await transform({ [field]: 'false' });
      expect(result[field]).toBe(false);
    });

    it("'true' llega como true", async () => {
      const result = await transform({ [field]: 'true' });
      expect(result[field]).toBe(true);
    });

    it('omitido no filtra (undefined)', async () => {
      const result = await transform({});
      expect(result[field]).toBeUndefined();
    });

    it('rechaza un valor que no es true/false', async () => {
      await expect(transform({ [field]: 'quizas' })).rejects.toMatchObject({
        status: 400,
      });
    });
  });
});

/**
 * QUI-742 ronda 2 — mismos campos con `@Transform(({ value }) => ...)`
 * (`value === 'true'`, `value === 'true' || value === true`, `typeof value
 * === 'string' ? ...`) o con `@IsBoolean()` a secas. Con la conversión
 * implícita el `value` ya llega como `Boolean('false') === true`: los que
 * comparaban con `'true'` daban siempre false y los demás invertían el false.
 */
describe('Filtros booleanos de query, ronda 2 (QUI-742, ValidationPipe real)', () => {
  const pipe = new ValidationPipe({
    transform: true,
    whitelist: true,
    forbidNonWhitelisted: true,
    transformOptions: { enableImplicitConversion: true },
  });

  // [clase, campo, campos obligatorios de la clase, valor si se omite]
  const cases: Array<
    [new () => object, string, Record<string, string>, boolean | undefined]
  > = [
    [ArticleSearchQueryDto, 'include_content', { q: 'x' }, undefined],
    [OrgAddressQueryDto, 'is_primary', {}, undefined],
    [OrgTransferQueryDto, 'with_alert', {}, undefined],
    [UserQueryDto, 'include_non_production', {}, undefined],
    [QueryBankTransactionDto, 'is_reconciled', { bank_account_id: '1' }, undefined],
    [StoreQueryAccountDto, 'accepts_entries', {}, undefined],
    [StoreQueryAccountDto, 'is_active', {}, undefined],
    [StoreQueryAccountDto, 'tree', {}, undefined],
    [QueryTransactionsDto, 'eliminated', {}, undefined],
    [StoreAddressQueryDto, 'is_primary', {}, undefined],
    [LowStockBySupplierQueryDto, 'without_supplier', {}, undefined],
    [BrandQueryDto, 'is_featured', {}, undefined],
    [RouteHistoryQueryDto, 'active', {}, undefined],
    [CategoryQueryDto, 'is_featured', {}, undefined],
    [CommissionRuleQueryDto, 'is_active', {}, undefined],
    [CouponQueryDto, 'is_active', {}, undefined],
    [BulkCustomerFilterDto, 'without_price_tier', {}, undefined],
    [DeleteKdsQueryDto, 'hard', {}, undefined],
    [ManufacturingPlantQueryDto, 'include_inactive', {}, undefined],
    [CredentialQueryDto, 'is_active', {}, undefined],
    [MembershipPlanQueryDto, 'is_active', {}, undefined],
    [MenuQueryDto, 'is_active', {}, undefined],
    [NotificationQueryDto, 'is_read', {}, undefined],
    [OrderQueryDto, 'has_customer', {}, undefined],
    [OrderQueryDto, 'missing_shipping_method', {}, undefined],
    [OrderQueryDto, 'dispatchable', {}, undefined],
    [TransferQueryDto, 'with_alert', {}, undefined],
    [PriceTierQueryDto, 'is_active', {}, undefined],
    [RecipeQueryDto, 'is_active', {}, undefined],
    [ReviewQueryDto, 'verified_purchase', {}, undefined],
    [AdminStoreQueryDto, 'include_non_production', {}, undefined],
    [WorkflowInstancesQueryDto, 'overdue', {}, undefined],
    [SuperadminQueryAccountDto, 'accepts_entries', {}, undefined],
    [SuperadminQueryAccountDto, 'is_active', {}, undefined],
    [SuperadminQueryAccountDto, 'tree', {}, undefined],
    [AIAgentQueryDto, 'is_active', {}, undefined],
    [AIAppQueryDto, 'is_active', {}, undefined],
    [AIConfigQueryDto, 'is_active', {}, undefined],
    [AdminOrganizationQueryDto, 'is_active', {}, undefined],
    [AdminOrganizationQueryDto, 'include_non_production', {}, undefined],
    [SuperadminRoleQueryDto, 'is_system_role', {}, undefined],
    [StoreActivityQueryDto, 'is_active', {}, undefined],
    [TemplateQueryDto, 'is_active', {}, undefined],
    [TemplateQueryDto, 'is_system', {}, undefined],
    [TenantDirectoryQueryDto, 'is_active', {}, undefined],
    [WorkflowInboxQueryDto, 'overdue', {}, undefined],
    [WorkflowBoardQueryDto, 'overdue', {}, undefined],
    [WorkflowBoardAllQueryDto, 'overdue', {}, undefined],
    [WorkflowCollectionsQueryDto, 'include_archived', {}, undefined],
    [WorkflowRecordsQueryDto, 'include_archived', { collection_id: '1' }, undefined],
    [WorkflowRecordGetQueryDto, 'include_archived', {}, undefined],
  ];

  describe.each(cases)('%p.%s', (metatype, field, base, omitted) => {
    const transform = (payload: Record<string, unknown>) =>
      pipe.transform({ ...base, ...payload }, { type: 'query', metatype }) as Promise<
        Record<string, unknown>
      >;

    it("'false' llega como false", async () => {
      const result = await transform({ [field]: 'false' });
      expect(result[field]).toBe(false);
    });

    it("'true' llega como true", async () => {
      const result = await transform({ [field]: 'true' });
      expect(result[field]).toBe(true);
    });

    it('omitido no filtra o usa el default de la clase', async () => {
      const result = await transform({});
      expect(result[field]).toBe(omitted);
    });

    it('rechaza un valor que no es true/false', async () => {
      await expect(transform({ [field]: 'quizas' })).rejects.toMatchObject({
        status: 400,
      });
    });
  });
});

/**
 * QUI-742, decisión 23C — campos de query que la API aceptaba y ningún
 * servicio leía: quien los enviaba creía filtrar y recibía la lista completa.
 * Se quitan del DTO, así que con `forbidNonWhitelisted` ahora responden 400.
 * Ningún llamador web ni la app móvil los enviaba (verificado con grep), y el
 * catálogo de API de Vexi se arma desde la metadata de class-validator, por lo
 * que deja de publicarlos solo.
 */
describe('Filtros de query que no filtraban nada, quitados (QUI-742 23C)', () => {
  const pipe = new ValidationPipe({
    transform: true,
    whitelist: true,
    forbidNonWhitelisted: true,
    transformOptions: { enableImplicitConversion: true },
  });

  // [endpoint, clase, campo quitado]
  const removed: Array<[string, new () => object, string]> = [
    ['GET organization/addresses', OrgAddressQueryDto, 'include_inactive'],
    ['GET store/addresses', StoreAddressQueryDto, 'include_inactive'],
    ['GET organization/users/stats', UsersDashboardDto, 'include_inactive'],
    ['GET store|organization/taxes', TaxCategoryQueryDto, 'is_inclusive'],
    ['GET store|organization/taxes', TaxCategoryQueryDto, 'is_compound'],
    ['GET store|organization/taxes', TaxCategoryQueryDto, 'include_inactive'],
    ['GET superadmin/subscriptions/partners', PartnerQueryDto, 'is_partner'],
  ];

  describe.each(removed)('%s → %p.%s', (_endpoint, metatype, field) => {
    const transform = (payload: Record<string, unknown>) =>
      pipe.transform(payload, { type: 'query', metatype }) as Promise<
        Record<string, unknown>
      >;

    it.each(['true', 'false'])(
      '?%s responde 400 nombrando el campo',
      async (value) => {
        let caught: unknown;
        try {
          await transform({ [field]: value });
        } catch (error) {
          caught = error;
        }
        expect(caught).toMatchObject({ status: 400 });
        const messages = (
          caught as { getResponse(): { message: string[] } }
        ).getResponse().message;
        expect(messages).toContain(`property ${field} should not exist`);
      },
    );

    it('el resto de la query sigue igual', async () => {
      const result = await transform({ page: '2', limit: '5', search: 'x' });
      expect(result).toMatchObject({ page: 2, limit: 5, search: 'x' });
      expect(result).not.toHaveProperty(field);
    });
  });
});
