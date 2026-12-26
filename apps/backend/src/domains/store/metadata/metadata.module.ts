import { Module, OnModuleInit } from '@nestjs/common';
import { MetadataFieldsController } from './metadata-fields.controller';
import { MetadataFieldsService } from './metadata-fields.service';
import { MetadataValuesController } from './metadata-values.controller';
import { MetadataValuesService } from './metadata-values.service';
import { ResponseModule } from '../../../common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { createCustomFieldTools } from '../../../ai-engine/tools/domains/store-lists.tools';

@Module({
  imports: [ResponseModule, PrismaModule],
  controllers: [MetadataFieldsController, MetadataValuesController],
  providers: [MetadataFieldsService, MetadataValuesService],
  exports: [MetadataFieldsService, MetadataValuesService],
})
export class MetadataModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly metadataFieldsService: MetadataFieldsService,
  ) {}

  onModuleInit(): void {
    this.toolRegistry.registerMany(
      createCustomFieldTools({
        metadataFieldsService: this.metadataFieldsService,
      }),
    );
  }
}
