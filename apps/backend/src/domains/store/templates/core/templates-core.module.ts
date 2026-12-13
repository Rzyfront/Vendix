import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../../prisma/prisma.module';
import { TemplateVersionsService } from './template-versions.service';
import { TemplatesUsageService } from './templates-usage.service';

/**
 * QUI-1199 · Pieces the three channel services (print, email, WhatsApp) and
 * the Configuración → Plantillas facade share. It only depends on Prisma, so
 * every channel module can import it without import cycles.
 */
@Module({
  imports: [PrismaModule],
  providers: [TemplateVersionsService, TemplatesUsageService],
  exports: [TemplateVersionsService, TemplatesUsageService],
})
export class TemplatesCoreModule {}
