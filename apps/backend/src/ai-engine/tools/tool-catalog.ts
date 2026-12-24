import { createHash } from 'crypto';
import Ajv, { ValidateFunction } from 'ajv';
import {
  normalizeSearchText,
  tokenizeIntent,
} from '../../common/utils/search-text.util';
import { RegisteredTool } from './interfaces/tool.interface';
import { validateToolArgs } from './tool-args.validator';
import { TOOL_DISCOVERY_QUERIES_ES } from './tool-discovery-queries.es';

export const KNOWLEDGE_DIMENSION = 1536;
export const KNOWLEDGE_TYPES = [
  'tool',
  'skill',
  'process',
  'recipe',
  'help_article',
  'help_video',
  'learning_path',
] as const;
export const BUSINESS_TYPES = [
  'product',
  'customer',
  'order',
  'supplier',
  'expense',
] as const;
export type KnowledgeType = (typeof KNOWLEDGE_TYPES)[number];

/** Stable hashes are cache/manifest identities, never raw prompt keys. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`)
      .join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}
export const catalogHash = (value: unknown): string =>
  createHash('sha256').update(stableJson(value)).digest('hex');

export interface ToolDocument {
  key: string;
  name: string;
  version: string;
  domain: string;
  hash: string;
  content: string;
  lexicalText: string;
  aliases: string[];
  dependencies: string[];
  metadata: Record<string, unknown>;
}
export interface ToolCatalogManifest {
  hash: string;
  documents: ToolDocument[];
}

// A synthetic example is documentation, NOT a preview/permission grant or real ID.
function sample(schema: Record<string, any>, depth = 0): unknown {
  if (depth > 5) return {};
  if (schema.enum?.length) return schema.enum[0];
  switch (schema.type) {
    case 'object':
      return Object.fromEntries(
        (schema.required ?? []).map((key: string) => [
          key,
          sample(schema.properties?.[key] ?? {}, depth + 1),
        ]),
      );
    case 'array':
      return Array.from(
        { length: Math.min(5, Math.max(0, Number(schema.minItems) || 0)) },
        () => sample(schema.items ?? {}, depth + 1),
      );
    case 'integer':
    case 'number':
      return Math.max(1, Number(schema.minimum) || 1);
    case 'boolean':
      return false;
    default:
      return 'ejemplo_sintetico';
  }
}
const SECRET_FIELD =
  /^(?:password|passwd|secret|api_key|access_token|refresh_token|authorization|confirmationToken)$/i;
function safeExample(value: unknown): boolean {
  if (Array.isArray(value)) return value.every(safeExample);
  if (value && typeof value === 'object')
    return Object.entries(value).every(
      ([key, v]) => !SECRET_FIELD.test(key) && safeExample(v),
    );
  return (
    typeof value !== 'string' ||
    !/(?:sk-[a-zA-Z0-9]{16,}|Bearer\s+[a-zA-Z0-9._-]+|-----BEGIN.*PRIVATE KEY)/.test(
      value,
    )
  );
}

const exampleValidator = new Ajv({ strict: false, validateFormats: false });
const schemaValidators = new Map<string, ValidateFunction>();
function validatesExample(
  schema: Record<string, unknown>,
  args: Record<string, unknown>,
): boolean {
  const hash = catalogHash(schema);
  let validate = schemaValidators.get(hash);
  if (!validate) {
    if (schemaValidators.size >= 1000) {
      schemaValidators.clear();
      exampleValidator.removeSchema();
    }
    validate = exampleValidator.compile(structuredClone(schema));
    schemaValidators.set(hash, validate);
  }
  return validate(args) === true;
}

/** Parameter names (snake_case split) and descriptions, one level deep. */
function parameterText(parameters: Record<string, any> | undefined): string[] {
  const properties = parameters?.properties;
  if (!properties || typeof properties !== 'object') return [];
  return Object.entries(properties as Record<string, any>).flatMap(
    ([key, schema]) => [
      key.replace(/_/g, ' '),
      typeof schema?.description === 'string'
        ? schema.description.slice(0, 300)
        : '',
    ],
  );
}

/**
 * What a tool sheet says the tool is FOR: the sentences a person's words may
 * match. «No la uses para X (otra)» and «Requiere…» help the model choose, but
 * in a word search they would make this tool answer for what it does not do or
 * for the records it depends on. The limits stay in the sheet, not here.
 */
export function searchableDescription(description: string): string {
  return description
    .split(/(?<=[.!?»])\s+(?=[A-ZÁÉÍÓÚÑ¿¡])/)
    .filter(
      (sentence) => !/^(No l[ao] uses|Requiere|No tiene requisitos)\b/.test(sentence),
    )
    .join(' ');
}

export function buildToolDocument(
  tool: RegisteredTool,
  aliases: string[] = [],
): ToolDocument {
  const version = tool.version ?? '1';
  const examples = tool.discovery?.examples ?? [
    {
      intent: `Usar ${tool.name.replace(/_/g, ' ')} (ejemplo sintético)`,
      arguments: sample({ type: 'object', ...tool.parameters }) as Record<
        string,
        unknown
      >,
    },
  ];
  // No execution of a preview/handler at index time. Only explicitly pure preflight.
  const validated = examples.filter(
    (example) =>
      !!example.arguments &&
      typeof example.arguments === 'object' &&
      !Array.isArray(example.arguments) &&
      safeExample(example) &&
      validatesExample(tool.parameters, example.arguments) &&
      validateToolArgs(
        tool.name,
        tool.parameters,
        structuredClone(example.arguments),
      ).ok &&
      (!tool.discovery?.preflight ||
        tool.discovery.preflight(structuredClone(example.arguments))),
  );
  if (tool.discovery?.examples && validated.length !== examples.length)
    throw new Error(`INVALID_CATALOG_EXAMPLE:${tool.name}`);
  const metadata = {
    name: tool.name,
    version,
    domain: tool.domain,
    description: tool.description,
    parameters: tool.parameters,
    required_permissions: [...(tool.requiredPermissions ?? [])].sort(),
    read_only: tool.readOnly === true,
    requires_confirmation: tool.requiresConfirmation === true,
    client_side: tool.clientSide === true,
    irreversible: tool.irreversible === true,
    aliases: [...aliases].sort(),
    deprecated: tool.deprecated ?? null,
    synonyms: tool.discovery?.synonyms ?? [],
    examples: validated,
    dependencies: [...(tool.discovery?.dependencies ?? [])].sort(),
    // How a merchant asks for it: versioned in code, part of the hash (an edit reindexes).
    // What they used to ask the tools that joined this one finds it too.
    queries: [tool.name, ...[...aliases].sort()].flatMap(
      (name) => TOOL_DISCOVERY_QUERIES_ES[name] ?? [],
    ),
  };
  const content = stableJson(metadata);
  // Normalizer is intentionally bounded; normalize each field chunk, not just the first 500 chars.
  const lexicalText = [
    tool.name,
    tool.name.replace(/_/g, ' '),
    ...aliases,
    tool.domain,
    searchableDescription(tool.description),
    ...parameterText(tool.parameters),
    ...(tool.discovery?.synonyms ?? []),
    ...validated.map((e) => e.intent),
    ...metadata.queries,
  ]
    .map(
      (s) =>
        s
          .match(/.{1,500}/gs)
          ?.map(normalizeSearchText)
          .join(' ') ?? '',
    )
    .join(' ');
  return {
    key: `tool:${tool.name}:${version}`,
    name: tool.name,
    version,
    domain: tool.domain,
    hash: catalogHash(metadata),
    content,
    lexicalText,
    aliases: metadata.aliases,
    dependencies: metadata.dependencies,
    metadata,
  };
}

export function buildToolManifest(registry: {
  getAliases(): Record<string, string>;
  getAll(): RegisteredTool[];
}): ToolCatalogManifest {
  const aliases = registry.getAliases();
  const documents = registry
    .getAll()
    .map((tool) =>
      buildToolDocument(
        tool,
        Object.keys(aliases).filter((alias) => aliases[alias] === tool.name),
      ),
    )
    .sort((a, b) => a.key.localeCompare(b.key));
  return {
    hash: catalogHash(documents.map((d) => [d.key, d.hash])),
    documents,
  };
}

/**
 * Business vocabulary groups (normalized). A query token from a group also
 * matches the rest of the group at half weight: «arqueo» finds the cash
 * session tools, «stok» the inventory ones, «FE» the invoicing ones.
 */
export const BUSINESS_SYNONYM_GROUPS: readonly (readonly string[])[] = [
  [
    'caja',
    'cajas',
    'arqueo',
    'cierre',
    'cierres',
    'cuadre',
    'descuadre',
    'turno',
    'cajon',
    'sesion',
  ],
  [
    'stock',
    'stok',
    'existencias',
    'existencia',
    'inventario',
    'inventarios',
    'bodega',
    'agotado',
    'agotados',
    'agotarse',
    'reorden',
    'reponer',
    'reposicion',
  ],
  [
    'factura',
    'facturas',
    'facturacion',
    'fe',
    'dian',
    'electronica',
    'electronicas',
    'comprobante',
    'rechazadas',
    'rechazada',
  ],
  [
    'ventas',
    'venta',
    'vendi',
    'vendido',
    'vendimos',
    'vender',
    'ingresos',
    'facturado',
  ],
  ['cliente', 'clientes', 'comprador', 'compradores', 'tercero'],
  ['proveedor', 'proveedores', 'suplidor', 'distribuidor', 'supplier'],
  ['gasto', 'gastos', 'egreso', 'egresos', 'expense'],
  [
    'nomina',
    'empleados',
    'empleado',
    'liquidacion',
    'sueldo',
    'sueldos',
    'salario',
    'salarios',
    'parafiscales',
    'prestaciones',
    'payroll',
  ],
  [
    'cartera',
    'cobrar',
    'deudas',
    'deuda',
    'vencida',
    'vencidas',
    'debe',
    'deben',
    'receivables',
  ],
  [
    'contabilidad',
    'balance',
    'resultados',
    'pyg',
    'utilidad',
    'perdida',
    'asientos',
    'contable',
  ],
  [
    'envio',
    'envios',
    'domicilio',
    'domicilios',
    'despacho',
    'despachos',
    'entrega',
    'remision',
    'shipping',
  ],
  ['mesa', 'mesas', 'comanda', 'comandas', 'cocina', 'kds', 'kitchen'],
  [
    'receta',
    'recetas',
    'insumo',
    'insumos',
    'ingrediente',
    'ingredientes',
    'preparacion',
    'bom',
    'recipes',
  ],
  ['carta', 'cartas', 'menu', 'menus', 'plato', 'platos'],
  [
    'plantilla',
    'plantillas',
    'whatsapp',
    'correo',
    'correos',
    'email',
    'emails',
    'template',
    'templates',
  ],
  [
    'recordatorio',
    'recordatorios',
    'tarea',
    'tareas',
    'pendiente',
    'pendientes',
    'seguimiento',
    'bitacora',
    'reminders',
  ],
  [
    'cita',
    'citas',
    'agenda',
    'agendar',
    'reserva',
    'reservas',
    'servicio',
    'servicios',
    'duracion',
    'bookings',
    'reservations',
  ],
  ['membresia', 'membresias', 'memberships', 'suscripcion', 'suscripciones'],
  [
    'flujo',
    'flujos',
    'automatizacion',
    'automatizaciones',
    'workflow',
    'workflows',
  ],
  [
    'producto',
    'productos',
    'articulo',
    'articulos',
    'referencia',
    'referencias',
    'item',
  ],
  ['orden', 'ordenes', 'pedido', 'pedidos', 'order', 'orders'],
  ['compra', 'compras', 'purchase', 'oc'],
  ['precio', 'precios', 'pricing', 'tarifa', 'tarifas'],
];
const SYNONYMS = new Map<string, string[]>();
for (const group of BUSINESS_SYNONYM_GROUPS)
  for (const term of group)
    SYNONYMS.set(term, [
      ...(SYNONYMS.get(term) ?? []),
      ...group.filter((other) => other !== term),
    ]);

/**
 * Query tokens for tool retrieval: intent tokens (up to 12, conversational
 * stopwords removed) plus their business synonyms, flagged as secondary.
 */
export function intentTerms(
  query: string,
): Array<{ token: string; weight: number }> {
  const primary = tokenizeIntent(query);
  const terms = new Map<string, number>(primary.map((t) => [t, 1]));
  for (const token of primary)
    for (const synonym of SYNONYMS.get(token) ?? [])
      if (!terms.has(synonym)) terms.set(synonym, 0.5);
  return [...terms].map(([token, weight]) => ({ token, weight }));
}

const documentWords = new WeakMap<ToolDocument, Set<string>>();
function wordsOf(doc: ToolDocument): Set<string> {
  let words = documentWords.get(doc);
  if (!words) {
    words = new Set(doc.lexicalText.split(' '));
    documentWords.set(doc, words);
  }
  return words;
}

/** How alike two words are, 0..1: same family («facturando»/«factura») or a typo. */
function wordLikeness(a: string, b: string): number {
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix])
    prefix++;
  const family = prefix >= 4 ? prefix / Math.min(a.length, b.length) : 0;
  const pairs = (word: string) =>
    Array.from({ length: word.length - 1 }, (_, i) => word.slice(i, i + 2));
  const left = pairs(a);
  const right = pairs(b);
  const total = left.length + right.length;
  let shared = 0;
  for (const pair of left) {
    const at = right.indexOf(pair);
    if (at < 0) continue;
    right.splice(at, 1);
    shared++;
  }
  return Math.max(family, (2 * shared) / total);
}

/**
 * Second look when no layer found evidence: the words of the message against
 * the words of each tool, by likeness instead of equality. Every tool scores
 * the sum of its best word per term, counting only what reaches `floor`.
 */
export function wideToolScores(
  query: string,
  docs: ToolDocument[],
  floor: number,
): Record<string, number> {
  const terms = tokenizeIntent(query).filter((term) => term.length >= 4);
  const scores: Record<string, number> = {};
  if (!terms.length) return scores;
  const likeness = new Map<string, number[]>();
  for (const doc of docs) {
    const best = terms.map(() => 0);
    for (const word of wordsOf(doc)) {
      if (word.length < 4) continue;
      let row = likeness.get(word);
      if (!row) {
        row = terms.map((term) => wordLikeness(term, word));
        likeness.set(word, row);
      }
      row.forEach((value, i) => {
        if (value >= floor && value > best[i]) best[i] = value;
      });
    }
    const score = best.reduce((sum, value) => sum + value, 0);
    if (score > 0) scores[doc.name] = score;
  }
  return scores;
}

/**
 * Local lexical score per document. ts_rank is not BM25. Local branch shares
 * Spanish accent/ñ normalization. Score 0 means "no lexical evidence at all".
 */
export function localToolScores(
  query: string,
  docs: ToolDocument[],
  domain?: string,
): Map<string, number> {
  const normalized = normalizeSearchText(query);
  const terms = intentTerms(query);
  return new Map(
    docs.map((doc) => {
      const exact = [doc.name, ...doc.aliases].some(
        (name) => normalizeSearchText(name) === normalized,
      );
      const name = new Set(
        normalizeSearchText(
          [doc.name, ...doc.aliases].join(' ').replace(/_/g, ' '),
        ).split(' '),
      );
      const words = wordsOf(doc);
      const score =
        (exact ? 10000 : 0) +
        (domain === doc.domain || normalized === normalizeSearchText(doc.domain)
          ? 500
          : 0) +
        terms.reduce(
          (n, { token, weight }) =>
            n +
            weight *
              ((name.has(token) ? 30 : 0) +
                (words.has(token)
                  ? 5
                  : token.length >= 4 && doc.lexicalText.includes(token)
                    ? 2
                    : 0)),
          0,
        );
      return [doc.name, score] as const;
    }),
  );
}

/**
 * Score ties break by domain strength (the summed evidence of the tool's
 * domain for this query) and only then by name, so «cierre de caja» keeps
 * the cash-register family together instead of an alphabetical neighbor.
 */
export function localToolRanking(
  query: string,
  docs: ToolDocument[],
  domain?: string,
): string[] {
  const scores = localToolScores(query, docs, domain);
  const domainScore = new Map<string, number>();
  for (const doc of docs)
    domainScore.set(
      doc.domain,
      (domainScore.get(doc.domain) ?? 0) + (scores.get(doc.name) ?? 0),
    );
  return docs
    .map((doc) => ({
      name: doc.name,
      score: scores.get(doc.name) ?? 0,
      domain: domainScore.get(doc.domain) ?? 0,
    }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.domain - a.domain ||
        a.name.localeCompare(b.name),
    )
    .map((d) => d.name);
}

export function reciprocalRankFusion(rankings: string[][]): string[] {
  const scores = new Map<string, number>();
  rankings.forEach((ranking) =>
    ranking.forEach((name, i) =>
      scores.set(name, (scores.get(name) ?? 0) + 1 / (60 + i + 1)),
    ),
  );
  return [...scores]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name]) => name);
}
