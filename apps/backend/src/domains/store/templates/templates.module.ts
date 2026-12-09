import { Module } from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { PrintFormatsModule } from '../print-formats/print-formats.module';
import { SettingsModule } from '../settings/settings.module';
import { CustomerCrmModule } from '../customers/crm/customer-crm.module';
import { TemplatesCoreModule } from './core/templates-core.module';
import { TemplatesController } from './templates.controller';
import { TemplatesService } from './templates.service';
import { TemplateFlowsModule } from '../template-flows/template-flows.module';
import { TemplateSampleDataService } from './variables/template-sample-data.service';
import { TemplateVariablesCatalogService } from './variables/template-variables-catalog.service';
import { TemplateVariablesController } from './variables/template-variables.controller';

/**
 * QUI-1199 · Configuración → Plantillas. Facade over the three existing
 * template stores (print, email, WhatsApp); it never duplicates their data.
 */
@Module({
  imports: [PrintFormatsModule, SettingsModule, CustomerCrmModule, TemplatesCoreModule, TemplateFlowsModule],
  controllers: [TemplateVariablesController, TemplatesController],
  providers: [TemplatesService, TemplateVariablesCatalogService, TemplateSampleDataService, ResponseService],
  exports: [TemplateVariablesCatalogService],
})
export class TemplatesModule {}
