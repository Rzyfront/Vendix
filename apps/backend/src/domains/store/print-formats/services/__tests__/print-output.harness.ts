/**
 * QUI-1200 — shared harness of the output specs that go through the real
 * print pipeline (`print-output-parity.spec.ts`, `print-format-matrix.spec.ts`):
 * real gateway, composer and template compiler, fixed sample data of each
 * format, fixed store logo and a gallery of this store only.
 */
import * as path from 'path';
import { Test, TestingModule } from '@nestjs/testing';
import { print_format_type_enum } from '@prisma/client';
import { SYSTEM_PRINT_TEMPLATES } from '../../../../../../prisma/seeds/print-templates.seed';
import { S3Service } from '../../../../../common/services/s3.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { allPrintFormatProviders } from '../../../../../testing/print-format-providers';
import {
  buildPrintSampleData,
  buildPrintVariableCatalog,
} from '../../../templates/variables/print-variables.catalog';
import type { PrintFormatDefinition } from '../../interfaces/print-format.interface';
import type { StandardPrintDataModel } from '../../interfaces/standard-print-data.model';
import { DocumentDataProviderRegistry } from '../../providers/document-data-provider.registry';
import { FiscalInvoicePdfRenderService } from '../fiscal-invoice-pdf-render.service';
import { PrintFiscalValidatorService } from '../print-fiscal-validator.service';
import { PrintGatewayService } from '../print-gateway.service';
import { PrintLayoutComposerService } from '../print-layout-composer.service';
import { PrintTemplateCompilerService } from '../print-template-compiler.service';

export const PARITY_FIXTURES_DIR = path.join(__dirname, '__fixtures__', 'print-output-parity');
export const STORE_ID = 10;
export const OTHER_STORE_ID = 11;
export const DOCUMENT_ID = 501;
export const STORE_LOGO = 'https://s3.test/stores/10/logo.png?X-Amz-Signature=fixed';

/** Gallery of the harness: two images of the printing store and one of another store. */
export const GALLERY = [
  { id: 101, store_id: STORE_ID, kind: 'image', s3_key: 'stores/10/apps/shared/firma.png', width: 600, height: 200 },
  { id: 102, store_id: STORE_ID, kind: 'image', s3_key: 'stores/10/apps/shared/sello.png', width: 800, height: 800 },
  { id: 201, store_id: OTHER_STORE_ID, kind: 'image', s3_key: 'stores/11/apps/shared/ajena.png', width: 10, height: 10 },
] as const;

export const signedUrlOf = (key: string) => `https://s3.test/${key}?X-Amz-Signature=fixed`;

export type RenderPath = 'render' | 'preview';

export function factoryDefinition(formatType: string): PrintFormatDefinition {
  const seed = SYSTEM_PRINT_TEMPLATES.find((t) => t.format_type === formatType);
  if (!seed) throw new Error(`No factory template for ${formatType}`);
  return structuredClone(seed.definition) as unknown as PrintFormatDefinition;
}

export const FACTORY_FORMAT_TYPES = SYSTEM_PRINT_TEMPLATES.map((t) => t.format_type as print_format_type_enum);

const providers = allPrintFormatProviders();

export function printFormatProviderTypes(): Set<string> {
  return new Set(providers.keys());
}

function sampleData(formatType: print_format_type_enum, storeLogo: string | null): StandardPrintDataModel {
  const catalog = buildPrintVariableCatalog(formatType, providers.get(formatType)?.getAvailableTokens() ?? []);
  const data = buildPrintSampleData(catalog) as unknown as StandardPrintDataModel;
  const store = { ...data.store };
  if (storeLogo === null) delete store.logo_url;
  else store.logo_url = storeLogo;
  data.store = store;
  return data;
}

/**
 * Gateway whose effective (and base) definition is `definition`, printing
 * with the sample data of `formatType`. The gallery query honours `store_id`
 * like the scoped client does.
 */
export async function buildPrintGateway(
  formatType: print_format_type_enum,
  definition: PrintFormatDefinition,
  storeLogo: string | null = STORE_LOGO,
): Promise<PrintGatewayService> {
  const data = sampleData(formatType, storeLogo);
  const provider = {
    fetchDocumentData: jest.fn().mockImplementation(() => Promise.resolve(structuredClone(data))),
    getSampleData: jest.fn().mockImplementation(() => Promise.resolve(structuredClone(data))),
  };
  const findMany = jest
    .fn()
    .mockImplementation(({ where }: { where: { store_id: number; id: { in: number[] }; kind: string } }) =>
      Promise.resolve(
        GALLERY.filter(
          (row) => row.store_id === where.store_id && where.id.in.includes(row.id) && row.kind === where.kind,
        ).map(({ id, s3_key, width, height }) => ({ id, s3_key, width, height })),
      ),
    );
  const prisma = {
    stores: {
      findFirst: jest.fn().mockResolvedValue({
        organization_id: 7,
        name: 'Tienda de ejemplo',
        tax_id: '900123456-7',
        logo_url: null,
        addresses: [{ address_line1: 'Calle 1 # 2-3', city: 'Bogotá' }],
        organizations: { name: 'Org', legal_name: 'Org S.A.S.', logo_url: null },
      }),
    },
    store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
    store_print_format_configs: { findFirst: jest.fn().mockResolvedValue(null) },
    invoices: { findFirst: jest.fn().mockResolvedValue(null) },
    print_templates: { findFirst: jest.fn().mockResolvedValue(null) },
    store_app_media: { findMany },
  };
  const s3 = { signUrl: jest.fn().mockImplementation((key: string) => Promise.resolve(signedUrlOf(key))) };
  const module: TestingModule = await Test.createTestingModule({
    providers: [
      PrintGatewayService,
      PrintLayoutComposerService,
      PrintTemplateCompilerService,
      { provide: StorePrismaService, useValue: prisma },
      { provide: S3Service, useValue: s3 },
      { provide: DocumentDataProviderRegistry, useValue: { getProvider: () => provider } },
      { provide: PrintFiscalValidatorService, useValue: { assertFiscalCompliance: jest.fn() } },
      { provide: FiscalInvoicePdfRenderService, useValue: { renderBuffer: jest.fn() } },
    ],
  }).compile();
  const service = module.get(PrintGatewayService);
  jest.spyOn(service, 'resolveEffectiveConfig').mockImplementation(async () => ({
    definition: structuredClone(definition),
    is_active: true,
    gateway_enabled: false,
    is_customized: false,
  }));
  jest.spyOn(service, 'resolveBaseDefinition').mockResolvedValue(structuredClone(definition));
  return service;
}

/** HTML the store prints (`render`, reprint of a document) or sees in the editor (`preview`). */
export async function printHtml(
  formatType: print_format_type_enum,
  definition: PrintFormatDefinition,
  renderPath: RenderPath = 'render',
  storeLogo: string | null = STORE_LOGO,
): Promise<string> {
  const service = await buildPrintGateway(formatType, definition, storeLogo);
  if (renderPath === 'preview') return (await service.preview(STORE_ID, formatType)).html;
  const { html } = await service.renderDocument(STORE_ID, formatType, DOCUMENT_ID);
  if (html === undefined) throw new Error(`renderDocument returned no HTML for ${formatType}`);
  return html;
}
