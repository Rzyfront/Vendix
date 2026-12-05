import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, OpenAPIObject, SwaggerModule } from '@nestjs/swagger';
import { ApiV1Module } from '../api-v1.module';
import { API_V1_FISCAL_DESCRIPTION as DESCRIPTION } from './api-v1-openapi.description';
import { filterFiscalDocument } from './api-v1-openapi.filter';

export {
  API_V1_FISCAL_PATH_PREFIXES,
  API_V1_FISCAL_TAGS,
  filterFiscalDocument,
} from './api-v1-openapi.filter';

/** Where the public invoicing reference is served (P13 = A). */
export const API_V1_FISCAL_DOCS_PATH = 'api-docs/factura-api';

export function buildApiV1FiscalDocument(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('Vendix Factura API')
    .setDescription(DESCRIPTION)
    .setVersion('1.0')
    .addServer('/api')
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        description: 'Llave de API del comercio (vdx_live_… o vdx_test_…).',
      },
      'api-key',
    )
    .build();
  const doc = SwaggerModule.createDocument(app, config, {
    include: [ApiV1Module],
  });
  return filterFiscalDocument(doc);
}

/**
 * Separate from the internal `api-docs`: only `/v1` invoicing, so a partner's
 * developer sees nothing else. Called where the internal docs are set up.
 */
export function setupApiV1FiscalDocs(app: INestApplication): void {
  SwaggerModule.setup(API_V1_FISCAL_DOCS_PATH, app, buildApiV1FiscalDocument(app));
}
