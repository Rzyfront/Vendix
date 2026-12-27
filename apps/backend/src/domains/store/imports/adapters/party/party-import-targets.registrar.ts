import { Injectable, OnModuleInit } from '@nestjs/common';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { CustomersBulkImportHandler } from '../../../bulk-import/handlers/customers-bulk-import.handler';
import { MembershipsBulkImportHandler } from '../../../bulk-import/handlers/memberships-bulk-import.handler';
import { SuppliersBulkImportHandler } from '../../../bulk-import/handlers/suppliers-bulk-import.handler';
import { CustomersService } from '../../../customers/customers.service';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { CustomersImportTargetAdapter } from './customers-import-target.adapter';
import { MembershipsImportTargetAdapter } from './memberships-import-target.adapter';
import {
  CustomersImportTarget,
  MembershipsImportTarget,
  SuppliersImportTarget,
} from './party-import-target.handler';
import { SuppliersImportTargetAdapter } from './suppliers-import-target.adapter';

/**
 * Registers the customers, suppliers and memberships targets of the universal
 * importer (T0.4, S4 · S7) over the legacy writers of `BulkImportModule`, as
 * handlers of the v2 contract (§18.4).
 * Lives in that module because the writers are its providers.
 */
@Injectable()
export class PartyImportTargetsRegistrar implements OnModuleInit {
  constructor(
    private readonly registry: ImportTargetRegistry,
    private readonly prisma: StorePrismaService,
    private readonly customers: CustomersBulkImportHandler,
    private readonly suppliers: SuppliersBulkImportHandler,
    private readonly memberships: MembershipsBulkImportHandler,
    private readonly customersService: CustomersService,
  ) {}

  onModuleInit(): void {
    this.registry.register(
      new CustomersImportTarget(
        new CustomersImportTargetAdapter(this.customers, this.prisma),
        this.customersService,
      ),
    );
    this.registry.register(
      new SuppliersImportTarget(
        new SuppliersImportTargetAdapter(this.suppliers, this.prisma),
      ),
    );
    this.registry.register(
      new MembershipsImportTarget(
        new MembershipsImportTargetAdapter(this.memberships, this.prisma),
      ),
    );
  }
}
