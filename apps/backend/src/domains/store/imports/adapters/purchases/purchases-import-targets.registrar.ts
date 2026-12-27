import { Injectable, OnModuleInit } from '@nestjs/common';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { PurchaseOrdersService } from '../../../orders/purchase-orders/purchase-orders.service';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { PurchaseOrdersImportTarget } from './purchase-orders.import-target';

/**
 * Registers the purchase orders target of the universal importer (u4-07,
 * §5.3.3 «Órdenes de compra»). It wraps no legacy bulk handler: the adapter
 * calls `PurchaseOrdersService.create` / `cancel` with the additive `{ tx }`.
 *
 * Provider of `ImportsModule`: the parent adds the line when it integrates
 * the unit, imports `PurchaseOrdersModule` (it exports the service) and takes
 * `purchase_orders` out of `IMPORT_DEFERRED_KINDS` in its phase; then
 * `prisma-singleton:audit`.
 */
@Injectable()
export class PurchasesImportTargetsRegistrar implements OnModuleInit {
  constructor(
    private readonly registry: ImportTargetRegistry,
    private readonly prisma: StorePrismaService,
    private readonly purchaseOrders: PurchaseOrdersService,
  ) {}

  onModuleInit(): void {
    this.registry.register(new PurchaseOrdersImportTarget(this.prisma, this.purchaseOrders, this.registry));
  }
}
