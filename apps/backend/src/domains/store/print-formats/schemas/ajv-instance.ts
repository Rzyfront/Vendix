/**
 * [print-editor-dsk P1.1] — AJV runtime singleton for `PrintFormatDefinition v2`.
 *
 * Skill: vendix-validation, vendix-error-handling.
 *
 * Validates definitions against `definition-v2.schema.json` AND runs two
 * custom invariants the schema intentionally doesn't enforce:
 *
 *  - `columnsWidthSum100` — `sum(columns[?enabled].width_percent) === 100`.
 *    The schema can't enforce a sum invariant on a user-editable column
 *    set; runtime check is the only option.
 *  - `customTemplateBalanced` — Handlebars `{{` opens must equal `}}`
 *    closes in `custom_template`. Counts literal occurrences; does not
 *    parse Handlebars (that happens at render time in
 *    `PrintTemplateCompilerService`).
 *
 * Exposes `validatePrintFormatDefinition(definition)` for callers in
 * services (e.g. `PrintFormatsService.updateStoreFormat`,
 * `createLibraryTemplate`).
 *
 * Companion spec: `__tests__/ajv-instance.spec.ts`.
 *
 * ## Why two-pass (AJV + manual) instead of AJV `addKeyword`?
 *
 * AJV's `addKeyword({ keyword: 'X', validate: fn })` only fires when the
 * SCHEMA references `X`. The v2 schema is hand-written JSON without these
 * keywords, so registering them on the AJV instance would be a no-op.
 * Two options were possible:
 *
 *  1. Mutate `definition-v2.schema.json` to add `columnsWidthSum100: true`
 *     and `customTemplateBalanced: true` at the root. REJECTED — the schema
 *     is shared with the upstream contract and was authored deliberately to
 *     leave these invariants in code.
 *  2. Run AJV first, then run the two invariants as a second pass and
 *     merge the error arrays. ADOPTED here.
 *
 * The merge is symmetric: callers receive `{ valid, errors }` where
 * `valid === true` only if BOTH passes pass.
 *
 * ## AJV resolution
 *
 * AJV 8.x is hoisted from the workspace root (`node_modules/ajv`) — the
 * peerDependency resolves through npm workspaces, but
 * `apps/backend/package.json` does not declare `ajv` directly. Do NOT add
 * it as a direct dep here without a peer-deps audit: this file already
 * runs in production through the same resolution path the existing
 * `definition-v2.spec.ts` uses.
 *
 * ## Schema loading
 *
 * The schema is loaded with `fs.readFileSync` rather than
 * `import ... from './definition-v2.schema.json'`.
 *
 * OJO: la razón original que daba este bloque ya no es cierta. Decía que
 * `apps/backend/tsconfig.json` no habilitaba `resolveJsonModule`; sí lo
 * habilita desde `print-editor-dsk P1.6`. La ruta del import está disponible,
 * pero no se tomó: el vecino que la intentó (`../lib/page-geometry.ts`) dice
 * que su JSON se copiaría «next to this file at build time» y ese archivo no
 * existe ni en `src/` ni en `dist/` — terminó resolviéndose por
 * `geometry-data.ts`, con los datos inlineados en TS. Mientras nadie pruebe
 * el import contra los DOS builders (tsc en `nest build`, SWC en
 * `nest start --watch`), la ruta del asset es la que está verificada.
 *
 * Precio de esa decisión: el `.json` tiene que viajar al contenedor. Lo
 * declara `nest-cli.json` como asset, y ese asset lleva `"outDir": "dist/src"`
 * a propósito. `tsconfig.json` fija `outDir: "./dist"` sin `rootDir`, así que
 * TS infiere la raíz común en el paquete y conserva el segmento `src/`: el JS
 * sale en `dist/src/...`. Los assets, en cambio, se copian relativos a
 * `sourceRoot` sobre la raíz del `outDir`, o sea `dist/...`. Sin el `outDir`
 * por asset el esquema aterriza un nivel arriba del `__dirname` de este
 * archivo y el arranque muere con ENOENT — con el build en verde, porque nada
 * de esto lo ve el compilador. Ya pasó en producción (deploy del 31 ago 2026).
 *
 * Los dos vecinos que enfrentaron la misma trampa la esquivaron inlineando los
 * datos en TS: ver `../lib/geometry-data.ts` y
 * `../../invoicing/providers/dian-direct/constants/dian-ubl-content-model.ts`.
 * Si algún día hay que mover o duplicar este lector, esa es la salida barata.
 *
 * Y el `dist/src` de arriba es inferido, no declarado: lo fija `prisma.config.ts`
 * en la raíz del paquete, que entra al programa de `tsconfig.build.json` y
 * empuja la raíz común un nivel arriba de `src/`. Ese layout YA se mudó una vez
 * (`15eb47c19` cambió el CMD de `dist/main.js` a `dist/src/main.js`). Si alguien
 * saca ese archivo de la raíz, se mueven a la vez el CMD del Dockerfile,
 * `start:prod` y este asset. La cura de fondo es declarar `rootDir` explícito
 * en el tsconfig y alinear los tres a la vez; es un cambio coordinado, no un
 * parche de deploy.
 */
import * as fs from 'fs';
import * as path from 'path';
import Ajv, { ValidateFunction } from 'ajv';
import {
  PRINT_IMAGE_MAX_PER_FORMAT,
  PRINT_IMAGE_SECTION_TYPE,
  PRINT_WATERMARK_MAX_OPACITY,
  PRINT_WATERMARK_MAX_PER_FORMAT,
} from '../lib/print-image';

const resolveSchemaPath = (): string => {
  const candidates = [
    path.join(__dirname, 'definition-v2.schema.json'),
    path.join(__dirname, '../../../../src/domains/store/print-formats/schemas/definition-v2.schema.json'),
    path.join(process.cwd(), 'src/domains/store/print-formats/schemas/definition-v2.schema.json'),
    path.join(process.cwd(), 'apps/backend/src/domains/store/print-formats/schemas/definition-v2.schema.json'),
    path.join('/app/src/domains/store/print-formats/schemas/definition-v2.schema.json'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0];
};

const SCHEMA_PATH = resolveSchemaPath();
const definitionV2Schema = JSON.parse(
  fs.readFileSync(SCHEMA_PATH, 'utf-8'),
) as Record<string, unknown>;

const ajv = new Ajv({
  allErrors: true,
  strict: false,
  // No `addFormats(ajv)` — `ajv-formats` is not declared as a backend dep
  // and the schema only annotates `format: "uri"` (which AJV leaves as a
  // no-op annotation without the format package). Adding formats would
  // introduce a hidden runtime dep not in `apps/backend/package.json`.
});

/**
 * Compile the v2 schema. AJV caches the closure so subsequent
 * `validateDefinitionV2(definition)` calls are O(n) over the definition
 * shape with no recompilation.
 */
const validateDefinitionV2: ValidateFunction = ajv.compile(definitionV2Schema);

/**
 * Custom invariant #1 — `sum(columns[?enabled].width_percent) === 100`.
 *
 * Returns an AJV-shaped error or `null` when the invariant holds. Skips
 * when `columns` is absent or not an array (column set is optional).
 * Skips columns with `enabled === false` (column hidden).
 */
function checkColumnsWidthSum100(definition: any): unknown | null {
  if (!Array.isArray(definition?.columns)) return null;
  // Sin columnas (`[]`) no hay nada que sumar: formatos sin tabla de ítems
  // (`cash_session_close`) las declaran vacías. Una tabla con TODAS sus
  // columnas deshabilitadas sigue fallando abajo (hay columnas, suman 0).
  if (definition.columns.length === 0) return null;
  const enabled = definition.columns.filter(
    (c: any) => c && c.enabled !== false,
  );
  const total = enabled.reduce(
    (sum: number, c: any) => sum + (Number(c.width_percent) || 0),
    0,
  );
  if (total === 100) return null;
  return {
    keyword: 'columnsWidthSum100',
    instancePath: '/columns',
    schemaPath: '#/columnsWidthSum100',
    params: { total, enabledCount: enabled.length },
    message: `enabled columns width_percent must sum to 100 (got ${total})`,
  };
}

/**
 * Custom invariant #3 — roll `printable_width_mm` must lie within
 * [width - 16, width - 4] (thermal_80: 64..76; thermal_58: 42..54).
 * Skips when absent, or when the paper is not a roll with known width.
 */
function checkPrintableWidthRange(definition: any): unknown | null {
  const paper = definition?.paper;
  if (!paper || paper.printable_width_mm === undefined) return null;
  let width: number | null = null;
  if (paper.format === 'thermal_80') width = 80;
  else if (paper.format === 'thermal_58') width = 58;
  else if (paper.is_roll === true && Number(paper.width_mm) > 0) {
    width = Number(paper.width_mm);
  }
  if (width === null) return null;
  const printable = Number(paper.printable_width_mm);
  const min = width - 16;
  const max = width - 4;
  if (printable >= min && printable <= max) return null;
  return {
    keyword: 'printableWidthRange',
    instancePath: '/paper/printable_width_mm',
    schemaPath: '#/printableWidthRange',
    params: { printable, min, max, width },
    message: `paper.printable_width_mm must be within [${min}, ${max}] for a ${width} mm roll (got ${printable})`,
  };
}

/**
 * Custom invariant #4 — QUI-1200 (S3, D5, D6) «Imagen» blocks: at most 8 per
 * format and one watermark, a gallery image names its `media_id`, and a
 * watermark stays between 5 % and 30 % opacity. Disabled blocks count too
 * (enabling one must never break a saved format). Whether the `media_id`
 * belongs to the store is checked by the service (it needs the database).
 */
function checkImageSections(definition: any): unknown[] {
  const sections: any[] = Array.isArray(definition?.sections) ? definition.sections : [];
  const errors: unknown[] = [];
  const images = sections
    .map((section, index) => ({ section, index }))
    .filter(({ section }) => section && typeof section === 'object' && section.type === PRINT_IMAGE_SECTION_TYPE);
  if (images.length > PRINT_IMAGE_MAX_PER_FORMAT) {
    errors.push({
      keyword: 'printImageLimit',
      instancePath: '/sections',
      schemaPath: '#/printImageLimit',
      params: { count: images.length, limit: PRINT_IMAGE_MAX_PER_FORMAT },
      message: `a format admits at most ${PRINT_IMAGE_MAX_PER_FORMAT} image sections (got ${images.length})`,
    });
  }
  const watermarks = images.filter(({ section }) => section.image?.mode === 'watermark');
  if (watermarks.length > PRINT_WATERMARK_MAX_PER_FORMAT) {
    errors.push({
      keyword: 'printWatermarkLimit',
      instancePath: '/sections',
      schemaPath: '#/printWatermarkLimit',
      params: { count: watermarks.length, limit: PRINT_WATERMARK_MAX_PER_FORMAT },
      message: `a format admits at most ${PRINT_WATERMARK_MAX_PER_FORMAT} watermark (got ${watermarks.length})`,
    });
  }
  for (const { section, index } of images) {
    const image = section.image;
    if (!image || typeof image !== 'object') continue;
    if (image.source === 'media' && !(Number.isInteger(image.media_id) && image.media_id > 0)) {
      errors.push({
        keyword: 'printImageMediaRequired',
        instancePath: `/sections/${index}/image/media_id`,
        schemaPath: '#/printImageMediaRequired',
        params: {},
        message: 'an image from the gallery needs its media_id',
      });
    }
    if (image.mode === 'watermark' && typeof image.opacity === 'number' && image.opacity > PRINT_WATERMARK_MAX_OPACITY) {
      errors.push({
        keyword: 'printWatermarkOpacity',
        instancePath: `/sections/${index}/image/opacity`,
        schemaPath: '#/printWatermarkOpacity',
        params: { opacity: image.opacity, max: PRINT_WATERMARK_MAX_OPACITY },
        message: `a watermark opacity must be at most ${PRINT_WATERMARK_MAX_OPACITY} (got ${image.opacity})`,
      });
    }
  }
  return errors;
}

/**
 * Custom invariant #2 — balanced Handlebars braces in `custom_template`.
 *
 * Skips when `custom_template` is absent or not a string. Counts every `{{`
 * and only the `}}` that close an open one, like the print compiler's
 * `validateSyntax`: a lone `}}` is text (the CSS `@media print{body{margin:0}}`
 * of a `<style>`) and prints as is.
 */
function checkCustomTemplateBalanced(definition: any): unknown | null {
  if (typeof definition?.custom_template !== 'string') return null;
  const template: string = definition.custom_template;
  let opens = 0;
  let closes = 0;
  for (let i = 0; i < template.length - 1; i++) {
    if (template[i] === '{' && template[i + 1] === '{') {
      opens++;
      i++;
    } else if (opens > closes && template[i] === '}' && template[i + 1] === '}') {
      closes++;
      i++;
    }
  }
  if (opens === closes) return null;
  return {
    keyword: 'customTemplateBalanced',
    instancePath: '/custom_template',
    schemaPath: '#/customTemplateBalanced',
    params: { opens, closes },
    message: `custom_template has unbalanced Handlebars braces (${opens} '{{' vs ${closes} '}}')`,
  };
}

/**
 * Public API for callers (services + tests).
 *
 * Returns `{ valid, errors }` where:
 *  - `valid === true` ⇔ BOTH the schema pass AND the custom invariants
 *    pass.
 *  - `errors` is the concatenation of AJV errors + custom invariant
 *    errors. AJV errors are reset on every call (AJV mutates
 *    `validateDefinitionV2.errors`), so the merge must run inside one
 *    synchronous frame.
 *
 * Service callers wrap this in `VendixHttpException` under
 * `PRINT_CONFIG_VALIDATION_001` for HTTP 422.
 *
 * NOTE: callers must guard with `if (dto.overrides && 'v' in dto.overrides && dto.overrides.v === 2)`
 * to preserve v1 backward compatibility. v1 overrides have no `v` field;
 * passing them through would reject them because the schema requires
 * `v: 2`. The guard lives in the service, not here, so this function
 * stays a thin wrapper.
 */
export function validatePrintFormatDefinition(definition: unknown): {
  valid: boolean;
  errors: unknown[];
} {
  const schemaValid = validateDefinitionV2(definition);
  const schemaErrors = schemaValid ? [] : [...(validateDefinitionV2.errors || [])];

  const customErrors: unknown[] = [];
  const def = definition as any;
  const e1 = checkColumnsWidthSum100(def);
  if (e1) customErrors.push(e1);
  const e2 = checkCustomTemplateBalanced(def);
  if (e2) customErrors.push(e2);
  const e3 = checkPrintableWidthRange(def);
  if (e3) customErrors.push(e3);
  customErrors.push(...checkImageSections(def));

  return {
    valid: schemaValid && customErrors.length === 0,
    errors: [...schemaErrors, ...customErrors],
  };
}

/**
 * QUI-1199 · The `pattern` rules of ids and `styles.font_family`, and the
 * `maxItems` / `maxLength` caps, came after stores had saved definitions.
 * What the stored definition already had at the same place (array indexes
 * ignored, since sections and columns move) never blocks a save, the same
 * tolerance the variables have:
 * - `pattern`: the same value was already stored there;
 * - `maxItems` / `maxLength`: a stored list or text there was already at
 *   least as long (it may shrink, never grow past what was saved).
 * A new value still has to follow the rule. Every other error stays.
 */
export function withoutStoredLegacyErrors(
  errors: unknown[],
  definition: unknown,
  baseline: unknown,
): unknown[] {
  if (!baseline || typeof baseline !== 'object') return errors;
  return errors.filter((error) => {
    const { keyword, instancePath } = (error ?? {}) as { keyword?: string; instancePath?: string };
    if (typeof instancePath !== 'string') return true;
    if (keyword !== 'pattern' && keyword !== 'maxItems' && keyword !== 'maxLength') return true;
    const segments = pointerSegments(instancePath);
    const value = valueAt(definition, segments);
    const stored = valuesAtShape(baseline, segments);
    if (keyword === 'pattern') return !stored.some((previous) => previous === value);
    const size = sizeOf(value);
    return size === null || !stored.some((previous) => (sizeOf(previous) ?? -1) >= size);
  });
}

/** Length of a text or a list (`maxLength` / `maxItems`); `null` otherwise. */
function sizeOf(value: unknown): number | null {
  if (Array.isArray(value)) return value.length;
  if (typeof value === 'string') return [...value].length;
  return null;
}

function pointerSegments(pointer: string): string[] {
  return pointer
    .split('/')
    .slice(1)
    .map((segment) => segment.replace(/~1/g, '/').replace(/~0/g, '~'));
}

function valueAt(root: unknown, segments: string[]): unknown {
  let node: unknown = root;
  for (const segment of segments) {
    if (node === null || typeof node !== 'object') return undefined;
    node = (node as Record<string, unknown>)[segment];
  }
  return node;
}

/** Every value at the same path in `root`, with any index of each array. */
function valuesAtShape(root: unknown, segments: string[]): unknown[] {
  let nodes: unknown[] = [root];
  for (const segment of segments) {
    const isIndex = /^\d+$/.test(segment);
    nodes = nodes.flatMap((node) => {
      if (node === null || typeof node !== 'object') return [];
      if (isIndex) return Array.isArray(node) ? node : [];
      return [(node as Record<string, unknown>)[segment]];
    });
  }
  return nodes;
}

export { ajv, validateDefinitionV2 };