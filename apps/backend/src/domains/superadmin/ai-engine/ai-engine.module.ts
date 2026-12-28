import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../prisma/prisma.module';
import { ResponseModule } from '../../../common/responses/response.module';
import { AIEngineController } from './ai-engine.controller';
import { AIEngineConfigService } from './ai-engine.service';
import { AIEngineAppsController } from './ai-engine-apps.controller';
import { AIEngineAppsService } from './ai-engine-apps.service';
import { AIAgentsController } from './ai-agents.controller';
import { AIAgentsService } from './ai-agents.service';
import { AgentRuntimeController } from './agent-runtime.controller';
import { AISkillsController } from './ai-skills.controller';
import { AISkillsService } from './ai-skills.service';
import { AIVoiceProfilesController } from './ai-voice-profiles.controller';
import { AIVoiceProfilesService } from './ai-voice-profiles.service';
import { AIApiKeysController } from './ai-api-keys.controller';
import { AIApiKeysService } from './ai-api-keys.service';
import { CodeModeRunsController } from './codemode-runs.controller';
import { CodeModeRunsService } from './codemode-runs.service';
import { AICostReportService } from './ai-cost-report.service';
import { SkillsModule } from '../../../ai-engine/skills/skills.module';

@Module({
  imports: [PrismaModule, ResponseModule, SkillsModule],
  // Orden intencional: los controladores con prefijo largo van antes que
  // AIEngineController, cuyo @Get(':id') atraparía '/agents' como id='agents'.
  controllers: [
    AIEngineAppsController,
    AgentRuntimeController,
    AIAgentsController,
    AISkillsController,
    AIVoiceProfilesController,
    AIApiKeysController,
    CodeModeRunsController,
    AIEngineController,
  ],
  providers: [
    AIEngineConfigService,
    AIEngineAppsService,
    AIAgentsService,
    AISkillsService,
    AIVoiceProfilesService,
    AIApiKeysService,
    CodeModeRunsService,
    AICostReportService,
  ],
  exports: [AIEngineConfigService, AIEngineAppsService, AIAgentsService],
})
export class AIEngineConfigModule {}
