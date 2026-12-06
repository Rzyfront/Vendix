import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';

import { TenantContextRunner } from '@common/context/tenant-context-runner.service';
import { ResponseModule } from '@common/responses/response.module';
import { S3Module } from '@common/services/s3.module';

import { PrismaModule } from '../../../../prisma/prisma.module';
import { ManualCertificateIssuerAdapter } from '../../../store/invoicing/dian-config/certificates/manual-certificate-issuer.adapter';
import { DianConfigService } from '../../../store/invoicing/dian-config/dian-config.service';
import { DianTestService } from '../../../store/invoicing/dian-config/dian-test.service';
import { DianDirectModule } from '../../../store/invoicing/providers/dian-direct/dian-direct.module';
import { InvoiceProviderModule } from '../../../store/invoicing/providers/invoice-provider.module';
import { ResolutionsService } from '../../../store/invoicing/resolutions/resolutions.service';
import { TenantDianConfigController } from '../../../superadmin/tenant-config/tenant-dian-config.controller';
import { TenantDirectoryService } from '../../../superadmin/tenant-config/tenant-directory.service';
import { TenantResolutionsController } from '../../../superadmin/tenant-config/tenant-resolutions.controller';
import { OrgDianConfigService } from '../../invoicing/dian-config/dian-config.service';

import { ApiPartnerDianController } from './api-partner-dian.controller';
import { ApiPartnerResolutionsController } from './api-partner-resolutions.controller';
import { ApiPartnerStoreContextRunner } from './api-partner-store-context.runner';

/**
 * «Configurar DIAN» del aliado (C2b).
 *
 * Reutiliza la consola DIAN por tienda de super admin SIN copiarla:
 * `TenantDianConfigController`, `TenantResolutionsController` y
 * `TenantDirectoryService` se instancian aquí como PROVIDERS (sus rutas
 * `superadmin/...` no se registran: solo las registra el módulo de super
 * admin), y el token `TenantContextRunner` se resuelve, SOLO en este módulo,
 * a `ApiPartnerStoreContextRunner`. Así cada operación de soporte queda
 * disponible para el aliado únicamente sobre las tiendas de su organización
 * con operación fiscal por tienda.
 *
 * Los providers de facturación replican `TenantDianModule`: misma lista, por
 * los mismos motivos (la cola `dian-test-set` solo como productor; el worker
 * vive en `invoicing.module.ts`).
 */
@Module({
  imports: [
    PrismaModule,
    ResponseModule,
    S3Module,
    DianDirectModule,
    InvoiceProviderModule,
    BullModule.registerQueue({ name: 'dian-test-set' }),
  ],
  controllers: [ApiPartnerDianController, ApiPartnerResolutionsController],
  providers: [
    { provide: TenantContextRunner, useClass: ApiPartnerStoreContextRunner },
    TenantDianConfigController,
    TenantResolutionsController,
    TenantDirectoryService,
    DianConfigService,
    OrgDianConfigService,
    DianTestService,
    ManualCertificateIssuerAdapter,
    ResolutionsService,
  ],
})
export class ApiPartnerFiscalModule {}
