import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { StockTransfersController } from './stock-transfers.controller';
import { StockTransfersService } from './stock-transfers.service';
import { StockLevelManager } from '../../inventory/shared/services/stock-level-manager.service';
import { InventoryTransactionsService } from '../../inventory/transactions/inventory-transactions.service';
import { SettingsModule } from '../../settings/settings.module';
import { OrgTransfersService } from '../../../organization/inventory/transfers/org-transfers.service';
import { StoreTransferShortageService } from './store-transfer-shortage.service';

@Module({
  imports: [PrismaModule, SettingsModule],
  controllers: [StockTransfersController],
  providers: [
    StockTransfersService,
    StockLevelManager,
    InventoryTransactionsService,
    // QUI-1452 — lo que falta de un traslado usa el flujo de la organización.
    OrgTransfersService,
    StoreTransferShortageService,
  ],
  exports: [StockTransfersService],
})
export class StockTransfersModule {}
