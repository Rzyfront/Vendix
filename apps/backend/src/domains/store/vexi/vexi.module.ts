import { Module, OnModuleInit } from '@nestjs/common';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { createBusinessTools } from '../../../ai-engine/tools/domains/business.tools';
import { createTaskTools } from '../../../ai-engine/tools/domains/tasks.tools';
import { ResponseModule } from '../../../common/responses/response.module';
import { AiAgentMemoryModule } from '../ai-agent-memory/ai-agent-memory.module';
import { AIEngineModule } from '../../../ai-engine/ai-engine.module';
import { SubscriptionsModule } from '../subscriptions/subscriptions.module';
import { SettingsModule } from '../settings/settings.module';
import { WeeklyReportModule } from '../weekly-report/weekly-report.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { VexiRealtimeController } from './vexi-realtime.controller';
import { VexiRealtimeService } from './vexi-realtime.service';
import { VexiVoiceController } from './vexi-voice.controller';
import { VexiVoiceService } from './vexi-voice.service';
import { VexiSpeechService } from './vexi-speech.service';
import { VexiSpeechCache } from './vexi-speech.cache';
import { VexiController } from './vexi.controller';
import { VexiObjectiveResultsController } from './vexi-objective-results.controller';
import { VexiContextService } from './vexi-context.service';
import { VexiStreamIntentService } from './vexi-stream-intent.service';
import { VexiTaskService } from './vexi-task.service';
import { VexiActivityService } from './vexi-activity.service';
import { VexiAttachmentsService } from './vexi-attachments.service';
import { VexiPlanStateService } from './vexi-plan-state.service';
import { VexiEnabledGuard } from './guards/vexi-enabled.guard';
import { VexiSurfaceEnabledGuard } from './guards/vexi-surface-enabled.guard';
import { VexiVoiceConsentService } from './vexi-voice-consent.service';
import { VexiVoiceAuthorityService } from './vexi-voice-authority.service';
import { VexiVoiceConfirmationService } from './vexi-voice-confirmation.service';

/**
 * Vexi realtime voice and business context. Text chat still lives in
 * `AIChatModule` under `store/ai-chat` — that contract is unchanged; Vexi is
 * the product name for the assistant, not a rename of the persistence layer.
 *
 * Note which services are NOT provided here: `VexiAttachmentsService`,
 * `VexiUiChannelService` and `VexiConfirmationService` live in this folder but are
 * provided by `AIEngineModule`, because the tool registry and the agent loop depend
 * on them and that module is `@Global()` — providing them in both places would give
 * the two consumers different instances of a service whose whole job is correlating
 * state across them.
 */
@Module({
  imports: [
    ResponseModule,
    AIEngineModule,
    SubscriptionsModule,
    SettingsModule,
    WeeklyReportModule,
    // A background task's only way to reach the person after they walked away.
    NotificationsModule,
    // F4 T31: AgentMemoryService for the "Memoria de la tienda" snapshot block.
    AiAgentMemoryModule,
  ],
  controllers: [
    VexiRealtimeController,
    VexiVoiceController,
    VexiController,
    // Lectores de artefactos propios sin candado de rol: el chat Vexi lo usa
    // cualquier usuario de la tienda (ver el controller).
    VexiObjectiveResultsController,
  ],
  providers: [
    VexiRealtimeService,
    VexiSurfaceEnabledGuard,
    VexiVoiceConsentService,
    VexiVoiceAuthorityService,
    VexiVoiceConfirmationService,
    VexiVoiceService,
    VexiSpeechService,
    // Singleton on purpose: the pinned filler bank is only worth warming once
    // per process, and a per-request instance would resynthesize it every turn.
    VexiSpeechCache,
    VexiContextService,
    VexiStreamIntentService,
    VexiTaskService,
    VexiActivityService,
    VexiPlanStateService,
    VexiEnabledGuard,
  ],
  exports: [
    // QUI-1380: audios que llegan por el WhatsApp de Vendix.
    VexiVoiceService,
    // QUI-1380: cambios aprobados por el WhatsApp de Vendix.
    VexiActivityService,
    VexiVoiceConfirmationService,
    VexiRealtimeService,
    VexiContextService,
    VexiStreamIntentService,
    VexiTaskService,
    VexiPlanStateService,
    // Exported so `AIChatModule` can synthesize the answer segments on the chat
    // stream — the pipeline's whole premise is that a voice turn is a chat turn.
    VexiSpeechService,
  ],
})
export class VexiModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly vexiContext: VexiContextService,
    private readonly tasks: VexiTaskService,
    private readonly attachments: VexiAttachmentsService,
  ) {}

  onModuleInit(): void {
    this.toolRegistry.registerMany(
      createBusinessTools({ vexiContext: this.vexiContext }),
    );
    // Registered from here rather than from AIEngineModule because
    // `VexiTaskService` needs the notifications stack, and importing that into a
    // `@Global()` module is how cycles start.
    this.toolRegistry.registerMany(
      createTaskTools({
        tasks: this.tasks,
        attachments: this.attachments,
      }),
    );
  }
}
