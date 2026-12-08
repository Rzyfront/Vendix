import { Module } from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { PrintFormatsModule } from '../print-formats/print-formats.module';
import { TemplateVariablesCatalogService } from './variables/template-variables-catalog.service';
import { TemplateVariablesController } from './variables/template-variables.controller';

/**
 * QUI-1199 · Configuración → Plantillas. Facade over the three existing
 * template stores (print, email, WhatsApp); it never duplicates their data.
 */
@Module({
  imports: [PrintFormatsModule],
  controllers: [TemplateVariablesController],
  providers: [TemplateVariablesCatalogService, ResponseService],
  exports: [TemplateVariablesCatalogService],
})
export class TemplatesModule {}
