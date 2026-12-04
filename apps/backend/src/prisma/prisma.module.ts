import { Global, Module } from '@nestjs/common';
import { GlobalPrismaService } from './services/global-prisma.service';
import { OrganizationPrismaService } from './services/organization-prisma.service';
import { StorePrismaService } from './services/store-prisma.service';
import { EcommercePrismaService } from './services/ecommerce-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { AccessValidationService } from '@common/services/access-validation.service';
import { StoreContextRunner } from '@common/context/store-context-runner.service';
import { OperatingScopeService } from '@common/services/operating-scope.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { FiscalProcessReadinessService } from '@common/services/fiscal-process-readiness.service';
import { FiscalStatusResolverService } from '@common/services/fiscal-status-resolver.service';
import { FiscalStatusMigrationService } from '@common/services/fiscal-status-migration.service';
import { FiscalGateService } from '@common/services/fiscal-gate.service';
import { FiscalInvoiceThresholdService } from '@common/services/fiscal-invoice-threshold.service';
import { UserRoleAssignmentService } from '@common/services/user-role-assignment.service';
import { FiscalStatusService } from '@common/services/fiscal-status.service';
import { FiscalEmissionPendingService } from '@common/services/fiscal-emission-pending.service';

@Global()
@Module({
  providers: [
    GlobalPrismaService,
    OrganizationPrismaService,
    StorePrismaService,
    EcommercePrismaService,
    RequestContextService,
    AccessValidationService,
    StoreContextRunner,
    OperatingScopeService,
    FiscalScopeService,
    FiscalStatusResolverService,
    FiscalStatusMigrationService,
    FiscalGateService,
    FiscalProcessReadinessService,
    FiscalInvoiceThresholdService,
    UserRoleAssignmentService,
    // F5-R1: the emission pending list is read by the invoicing gate, the
    // fiscal operations checklist and the wizard. `FiscalStatusService` stays
    // private here: it is only this service's source.
    FiscalStatusService,
    FiscalEmissionPendingService,
  ],
  exports: [
    GlobalPrismaService,
    OrganizationPrismaService,
    StorePrismaService,
    EcommercePrismaService,
    RequestContextService,
    AccessValidationService,
    StoreContextRunner,
    OperatingScopeService,
    FiscalScopeService,
    FiscalStatusResolverService,
    FiscalStatusMigrationService,
    FiscalGateService,
    FiscalProcessReadinessService,
    FiscalInvoiceThresholdService,
    UserRoleAssignmentService,
    FiscalEmissionPendingService,
  ],
})
export class PrismaModule {}
