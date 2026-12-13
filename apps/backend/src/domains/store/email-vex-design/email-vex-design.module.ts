import { Module, OnModuleInit, Optional } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { createVexEmailDesignTools } from '../../../ai-engine/tools/domains/vex-email-design.tools';
import { AIChatModule } from '../ai-chat/ai-chat.module';
import { SettingsModule } from '../settings/settings.module';
import { PlanFeatureGateService } from '../subscriptions/services/plan-feature-gate.service';
import { EmailVexDesignController } from './email-vex-design.controller';
import { EmailVexDesignService } from './email-vex-design.service';

/** QUI-1131 — «Diseñar con Vex» del diseñador de plantillas de correo. */
@Module({
  imports: [ResponseModule, AIChatModule, SettingsModule],
  controllers: [EmailVexDesignController],
  providers: [EmailVexDesignService],
  exports: [EmailVexDesignService],
})
export class EmailVexDesignModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly design: EmailVexDesignService,
    @Optional() private readonly planFeatures?: PlanFeatureGateService,
  ) {}

  onModuleInit(): void {
    this.toolRegistry.registerMany(
      createVexEmailDesignTools({ design: this.design, planFeatures: this.planFeatures }),
    );
  }
}
