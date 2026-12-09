import { Module, OnModuleInit, Optional } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { AIToolRegistry } from '../../../../ai-engine/tools/ai-tool-registry';
import { createVexPrintTemplateDesignTools } from '../../../../ai-engine/tools/domains/vex-print-template-design.tools';
import { AIChatModule } from '../../ai-chat/ai-chat.module';
import { PlanFeatureGateService } from '../../subscriptions/services/plan-feature-gate.service';
import { PrintFormatsModule } from '../print-formats.module';
import { PrintTemplateDesignController } from './print-template-design.controller';
import { PrintTemplateDesignService } from './print-template-design.service';

/** QUI-1199 (S9) — «Diseñar con Vex» del editor de plantillas de impresión. */
@Module({
  imports: [ResponseModule, AIChatModule, PrintFormatsModule],
  controllers: [PrintTemplateDesignController],
  providers: [PrintTemplateDesignService],
})
export class PrintTemplateDesignModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly design: PrintTemplateDesignService,
    @Optional() private readonly planFeatures?: PlanFeatureGateService,
  ) {}

  onModuleInit(): void {
    this.toolRegistry.registerMany(
      createVexPrintTemplateDesignTools({ design: this.design, planFeatures: this.planFeatures }),
    );
  }
}
