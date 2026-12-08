import { Module } from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { PrintFormatsModule } from '../print-formats/print-formats.module';
import { SettingsModule } from '../settings/settings.module';
import { CustomerCrmModule } from '../customers/crm/customer-crm.module';
import { TemplatesCoreModule } from './core/templates-core.module';
import { TemplatesController } from './templates.controller';
import { TemplatesService } from './templates.service';
import { TemplateVariablesCatalogService } from './variables/template-variables-catalog.service';
import { TemplateVariablesController } from './variables/template-variables.controller';

/**
 * QUI-1199 · Configuración → Plantillas. Facade over the three existing
 * template stores (print, email, WhatsApp); it never duplicates their data.
 */
@Module({
  imports: [PrintFormatsModule, SettingsModule, CustomerCrmModule, TemplatesCoreModule],
  controllers: [TemplateVariablesController, TemplatesController],
  providers: [TemplatesService, TemplateVariablesCatalogService, ResponseService],
  exports: [TemplateVariablesCatalogService],
})
export class TemplatesModule {}
