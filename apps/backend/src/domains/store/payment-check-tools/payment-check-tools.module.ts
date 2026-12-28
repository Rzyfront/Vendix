import { Module, OnModuleInit } from '@nestjs/common';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { createPaymentCheckTools } from '../../../ai-engine/tools/domains/payment-check.tools';
import { PrismaModule } from '../../../prisma/prisma.module';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { VEX_WHATSAPP_CONVERSATION_SURFACE } from '../ai-chat/ai-chat.service';
import { PaymentCheckService } from '../payment-validation/check/payment-check.service';
import { PaymentValidationModule } from '../payment-validation/payment-validation.module';
import { VexBlockService } from '../vex/services/vex-block.service';
import { VexModule } from '../vex/vex.module';

/**
 * QUI-1462 — «¿entró este pago?» como herramienta de Vex. Aparte de Pagos y de
 * Vex para que ninguno de los dos módulos tenga que importar al otro.
 */
@Module({ imports: [PrismaModule, PaymentValidationModule, VexModule] })
export class PaymentCheckToolsModule implements OnModuleInit {
  constructor(
    private readonly registry: AIToolRegistry,
    private readonly prisma: StorePrismaService,
    private readonly checks: PaymentCheckService,
    private readonly blocks: VexBlockService,
  ) {}

  onModuleInit(): void {
    this.registry.registerMany(
      createPaymentCheckTools({
        checks: this.checks,
        blocks: this.blocks,
        channelOf: (conversation_id) => this.channelOf(conversation_id),
      }),
    );
  }

  private async channelOf(conversation_id: number | undefined): Promise<'vex' | 'whatsapp'> {
    if (!conversation_id) return 'vex';
    const conversation = await this.prisma.ai_conversations.findFirst({
      where: { id: conversation_id },
      select: { metadata: true },
    });
    const surface = (conversation?.metadata as { surface?: unknown } | null)?.surface;
    return surface === VEX_WHATSAPP_CONVERSATION_SURFACE ? 'whatsapp' : 'vex';
  }
}
