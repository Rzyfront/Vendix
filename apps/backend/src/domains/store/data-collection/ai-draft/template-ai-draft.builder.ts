import { HttpException } from '@nestjs/common';
import { ErrorCodes, VendixHttpException, findErrorCodeEntry } from '@common/errors';
import type { AIEngineService } from '../../../../ai-engine/ai-engine.service';
import type { AIMessage } from '../../../../ai-engine/interfaces/ai-provider.interface';
import type { AiDocumentPage, DocumentPagesService } from '@common/ai-ingest/documents/document-pages.service';
import { pagesMessageContent } from '@common/ai-ingest/documents/page-content';
import { buildFormInstruction } from '@common/ai-ingest/documents/form-instruction';
import { detectQueuedDocument } from '@common/ai-ingest/documents/queued-document';
import {
  AiExtractionError,
  AiExtractionService,
  ExtractionSchema,
  newIngestQuotaKey,
} from '@common/ai-ingest/extraction/ai-extraction.service';
import type { DocumentIngestProfile } from '@common/ai-ingest/profiles/ingest-profile.interface';
import {
  TEMPLATE_ENTITY_TYPES,
  TEMPLATE_FIELD_TYPES,
  TemplateJsonError,
  validateTemplateJson,
} from '../template-json/template-json.contract';
import { templateJsonSchemaText } from '../template-json/template-json.schema';

/** AI Engine application that drafts templates (seed + migration 20261220100000). */
export const TEMPLATE_BUILDER_APP_KEY = 'data_collection_template_builder';
/** Pages sent to the model: a form rarely needs more, and each page costs tokens. */
export const TEMPLATE_DRAFT_MAX_PAGES = 3;
/** Upload ceiling; the page preparation refuses anything larger too. */
export const TEMPLATE_DRAFT_MAX_BYTES = 10 * 1024 * 1024;
/** Longest edge of a photo: the 2048 px this reader always sent. */
const TEMPLATE_DRAFT_IMAGE_MAX_EDGE = 2048;

/**
 * Lenient shape of the answer for the shared extractor: any JSON object
 * passes, so the domain validator (`validateTemplateJson`) keeps judging the
 * template and its repair keeps naming errors by path, as before.
 */
const TEMPLATE_DRAFT_SCHEMA: ExtractionSchema = {
  name: 'data_collection_template',
  schema: {
    type: 'object',
    properties: {
      schema: { type: 'string' },
      name: { type: 'string' },
      description: { type: 'string' },
      icon: { type: 'string' },
      entity_type: { type: 'string' },
      tabs: { type: 'array' },
      sections: { type: 'array' },
    },
  },
};

/**
 * ai-ingest profile `data_collection_template` (`mode: document`): a PDF of up
 * to 10 pages or one photo, of which the first 3 pages go in ONE call.
 */
export const DATA_COLLECTION_TEMPLATE_INGEST_PROFILE: DocumentIngestProfile = {
  key: 'data_collection_template',
  mode: 'document',
  documentSchema: TEMPLATE_DRAFT_SCHEMA,
  limits: {
    maxPages: 10,
    pagesPerBatch: TEMPLATE_DRAFT_MAX_PAGES,
    maxBytes: TEMPLATE_DRAFT_MAX_BYTES,
  },
};

const MAX_REPAIR_ECHO_CHARS = 60_000;
const MAX_REPAIR_ERRORS = 50;
const MAX_JSON_DEPTH = 20;
const MAX_JSON_NODES = 50_000;

/** One uploaded file, as the `ai-scan` queue hands it over (`AiScanFile`). */
export interface TemplateDraftFile {
  buffer: Buffer;
  mimeType: string;
  originalName: string;
  size: number;
}

/** Collaborators of the extraction. No job state: the queue only calls it. */
export interface TemplateDraftContext {
  aiEngine: Pick<AIEngineService, 'assertVisionModelLinked'>;
  pages: Pick<DocumentPagesService, 'prepareForAi'>;
  extraction: Pick<AiExtractionService, 'extract'>;
}

/**
 * Draft produced by the AI. `errors` empty → `json` passed
 * `validateTemplateJson` (and is its normalized value). Otherwise `json` is the
 * model's best attempt and `errors` say what the user must fix by path.
 */
export interface TemplateDraftResult {
  json: unknown;
  errors: TemplateJsonError[];
}

const INSTRUCTION =
  'Build the data collection template for this form. Return ONLY the JSON object defined in your system instructions.';

/**
 * Pure extraction `(files, ctx) => { json, errors }` on the shared ai-ingest
 * reader (plan ia-cargas, profile `data_collection_template`):
 *
 * 1. `DocumentPagesService.prepareForAi`: PDF native text with its page image,
 *    photos through the shared image prep; the first 3 pages are sent.
 * 2. `AiExtractionService.extract`: same app, prompt and variables; a non-JSON
 *    answer gets the extractor's repair. Every call of one draft shares ONE
 *    quota key, so a draft charges one unit as every other AI load.
 * 3. The domain validator judges the template; when it fails, ONE repair call
 *    carries the errors by path. A repair that cannot improve it keeps the
 *    first draft with its errors so the user still has something to edit.
 *
 * Never writes templates or fields: the result is only a draft.
 */
export async function buildTemplateDraftFromFiles(
  files: TemplateDraftFile[],
  ctx: TemplateDraftContext,
): Promise<TemplateDraftResult> {
  const file = files?.[0];
  if (!file?.buffer?.length) {
    throw new VendixHttpException(ErrorCodes.DCOL_AI_001, 'Sube un PDF o una foto del formulario.');
  }

  await ctx.aiEngine.assertVisionModelLinked(TEMPLATE_BUILDER_APP_KEY);

  const variables = {
    template_schema: templateJsonSchemaText(),
    field_types: TEMPLATE_FIELD_TYPES.join(', '),
    entity_types: TEMPLATE_ENTITY_TYPES.join(', '),
  };
  const quotaKey = newIngestQuotaKey();
  const ask = (messages: AIMessage[], attempt: number) =>
    askModel(ctx, { variables, messages, quotaKey, attempt });

  const first = checkBounded(await ask([await pagesMessage(file, ctx)], 1));

  const validation = first.ok
    ? validateTemplateJson(first.value)
    : { ok: false as const, errors: [{ path: '', message: `Invalid JSON: ${first.reason}` }] };
  if (validation.ok) return { json: validation.value, errors: [] };

  // Keep the first draft if the repair cannot improve it: the user still
  // gets something to edit instead of a dry failure.
  let repaired: ReturnType<typeof checkBounded>;
  try {
    repaired = checkBounded(await ask([repairMessage(first.ok ? first.value : first.raw, validation.errors)], 2));
  } catch (error) {
    if (first.ok) return { json: first.value, errors: validation.errors };
    throw error;
  }
  if (!repaired.ok) {
    if (first.ok) return { json: first.value, errors: validation.errors };
    throw new VendixHttpException(ErrorCodes.DCOL_AI_002);
  }
  return toResult(repaired.value);
}

function toResult(value: unknown): TemplateDraftResult {
  const validation = validateTemplateJson(value);
  return validation.ok ? { json: validation.value, errors: [] } : { json: value, errors: validation.errors };
}

async function pagesMessage(file: TemplateDraftFile, ctx: TemplateDraftContext): Promise<AIMessage> {
  let pages: AiDocumentPage[];
  let pageCount: number;
  try {
    const detected = detectQueuedDocument({
      buffer: file.buffer,
      originalname: file.originalName,
      mimetype: file.mimeType,
    });
    const profile = DATA_COLLECTION_TEMPLATE_INGEST_PROFILE.limits;
    const prepared = await ctx.pages.prepareForAi(
      { buffer: file.buffer, mimetype: detected.mime, size: file.buffer.length, originalname: file.originalName },
      {
        maxPages: profile.maxPages,
        maxBytes: profile.maxBytes,
        imageMaxEdge: TEMPLATE_DRAFT_IMAGE_MAX_EDGE,
        // A form photo stays ONE image and a PDF page keeps its layout image.
        splitTallImages: false,
        renderTextPages: true,
      },
    );
    pages = prepared.pages.slice(0, profile.pagesPerBatch);
    pageCount = prepared.page_count;
  } catch (error) {
    const detail = error instanceof HttpException && error.getStatus() < 500 ? ` ${error.message}` : '';
    throw new VendixHttpException(
      ErrorCodes.DCOL_AI_004,
      `No pudimos leer las páginas del documento.${detail} Si es un PDF escaneado, sube una foto del formulario (JPG o PNG).`,
    );
  }
  if (!pages.length) {
    throw new VendixHttpException(
      ErrorCodes.DCOL_AI_004,
      'El documento no tiene páginas legibles. Sube una foto del formulario (JPG o PNG).',
    );
  }

  let instruction = buildFormInstruction(INSTRUCTION, pages, { totalPages: pages.length, totalBatches: 1 });
  if (pageCount > pages.length) {
    instruction += `\n\nOnly the first ${pages.length} of ${pageCount} pages are attached.`;
  }
  return { role: 'user', content: pagesMessageContent(instruction, pages) };
}

function repairMessage(previous: unknown, errors: TemplateJsonError[]): AIMessage {
  const text = typeof previous === 'string' ? previous : JSON.stringify(previous);
  const echo = text.length > MAX_REPAIR_ECHO_CHARS ? `${text.slice(0, MAX_REPAIR_ECHO_CHARS)}…` : text;
  const list = errors
    .slice(0, MAX_REPAIR_ERRORS)
    .map((e) => `- ${e.path || '(root)'}: ${e.message}`)
    .join('\n');
  return {
    role: 'user',
    content:
      'Your previous answer is not a valid vendix.data-collection-template/v1 JSON. ' +
      'Fix ONLY these errors (by JSON path), keep every other section and field as it is, ' +
      'and return ONLY the corrected JSON object.\n\n' +
      `ERRORS:\n${list}\n\nPREVIOUS ANSWER:\n${echo}`,
  };
}

/**
 * One call through the shared extractor. Its failures keep this reader's
 * error contract: cut answer → DCOL_AI_003, non-JSON after the extractor's
 * repair → DCOL_AI_002, provider failure → its Vendix code (the queue
 * classifies quota/credits/rate limit from it) or DCOL_AI_005.
 */
async function askModel(
  ctx: TemplateDraftContext,
  call: { variables: Record<string, string>; messages: AIMessage[]; quotaKey: string; attempt: number },
): Promise<unknown> {
  try {
    return await ctx.extraction.extract<unknown>({
      appKey: TEMPLATE_BUILDER_APP_KEY,
      schema: DATA_COLLECTION_TEMPLATE_INGEST_PROFILE.documentSchema,
      messages: call.messages,
      quotaKey: call.quotaKey,
      variables: call.variables,
      attempt: call.attempt,
    });
  } catch (error) {
    if (!(error instanceof AiExtractionError)) throw error;
    if (error.failure === 'truncated') throw new VendixHttpException(ErrorCodes.DCOL_AI_003);
    if (error.failure === 'invalid') throw new VendixHttpException(ErrorCodes.DCOL_AI_002);
    const code = error.response?.error_code;
    const known = code ? findErrorCodeEntry(code) : undefined;
    if (known) throw new VendixHttpException(known);
    throw new VendixHttpException(ErrorCodes.DCOL_AI_005);
  }
}

/** The extractor already parsed a JSON object; bound its size and depth. */
function checkBounded(
  value: unknown,
): { ok: true; value: unknown } | { ok: false; reason: string; raw: unknown } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, reason: 'the answer is not a JSON object', raw: value };
  }
  if (!isBounded(value)) return { ok: false, reason: 'the JSON is too deep or too large', raw: '' };
  return { ok: true, value };
}

function isBounded(value: unknown): boolean {
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  let visited = 0;
  while (stack.length) {
    const current = stack.pop()!;
    if (++visited > MAX_JSON_NODES || current.depth > MAX_JSON_DEPTH) return false;
    if (!current.value || typeof current.value !== 'object') continue;
    const children = Array.isArray(current.value) ? current.value : Object.values(current.value);
    for (const child of children) stack.push({ value: child, depth: current.depth + 1 });
  }
  return true;
}
