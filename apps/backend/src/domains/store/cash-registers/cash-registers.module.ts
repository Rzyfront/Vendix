import { Module, OnModuleInit, forwardRef } from '@nestjs/common';
import { CashRegistersController } from './cash-registers.controller';
import { CashRegistersService } from './cash-registers.service';
import { SessionsController } from './sessions/sessions.controller';
import { SessionsService, SETTINGS_SERVICE } from './sessions/sessions.service';
import { SessionReversalsService } from './sessions/session-reversals.service';
import { SaleReversalsAnalyticsService } from '../analytics/services/sale-reversals/sale-reversals-analytics.service';
import { OrderHistoryModule } from '../orders/order-history/order-history.module';
import { MovementsService } from './movements/movements.service';
import { ResponseModule } from '../../../common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { SettingsModule } from '../settings/settings.module';
import { SettingsService } from '../settings/settings.service';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { createCashRegisterTools } from '../../../ai-engine/tools/domains/cash-register.tools';
import { createCashRegisterListTools } from '../../../ai-engine/tools/domains/store-lists.tools';
import { StoreLookupsService } from '../../../ai-engine/store-lookups.service';
import { StoreModuleGateService } from '../../../common/access/store-module-gate.service';

@Module({
  imports: [
    ResponseModule,
    PrismaModule,
    OrderHistoryModule,
    forwardRef(() => SettingsModule),
  ],
  controllers: [SessionsController, CashRegistersController],
  providers: [
    CashRegistersService,
    SessionsService,
    MovementsService,
    SessionReversalsService,
    SaleReversalsAnalyticsService,
    { provide: SETTINGS_SERVICE, useExisting: SettingsService },
  ],
  exports: [SessionsService, MovementsService],
})
export class CashRegistersModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly sessions: SessionsService,
    private readonly movements: MovementsService,
    private readonly cashRegisters: CashRegistersService,
    private readonly storeLookups: StoreLookupsService,
    private readonly storeModuleGate: StoreModuleGateService,
  ) {}

  onModuleInit(): void {
    this.toolRegistry.registerMany(
      createCashRegisterTools({
        sessionsService: this.sessions,
        movementsService: this.movements,
      }),
    );
    this.toolRegistry.registerMany(
      createCashRegisterListTools({
        cashRegistersService: this.cashRegisters,
        lookups: this.storeLookups,
        moduleGate: this.storeModuleGate,
      }),
    );
  }
}
