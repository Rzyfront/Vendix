import {
  RegisteredTool,
  type ToolExecutionContext,
} from '../interfaces/tool.interface';
import {
  buildToolErrorEnvelope,
  buildToolSuccessEnvelope,
} from '../interfaces/tool.interface';
import type { VexBlockService } from '../../../domains/store/vex/services/vex-block.service';
import {
  IMPORT_PERMISSIONS,
  IMPORT_TARGET_KEYS,
  isImportTargetKey,
} from '../../../domains/store/imports/contracts/imports-contract';
import type { ImportRunAccessService } from '../../../domains/store/imports/staging/import-run-access.service';
import type { ImportVexEligibility } from '../../../domains/store/imports/vex/import-vex-eligibility';
import {
  importHandoffMessage,
  newImportReason,
} from '../../../domains/store/imports/vex/import-vex-rules';
import {
  PASTED_FILE_NAME,
  importRunUrl,
  mayUseImporter,
  newImportHandoff,
} from './import.tools';

export interface VexBlockToolDeps {
  blocks: VexBlockService;
}

/**
 * UI blocks Vex renders and keeps manipulating: tables, charts, KPIs, images
 * and files whose data stays server-side, plus the read/transform pair that
 * lets a later turn page through a block or derive a new version from it.
 *
 * All seven are `readOnly`: persisting a block mutates `ai_ui_blocks`, but it
 * mutates no business record — it is the agent's own scratch space for the
 * conversation, and routing it through the confirmation circuit would ask the
 * person to approve the agent showing them a table. Reads stay scoped because
 * the service filters every access by the request's store.
 *
 * Registration is owned by wave 2 (wiring) — this factory only declares.
 */
export function createVexBlockTools({
  blocks,
}: VexBlockToolDeps): RegisteredTool[] {
  const conversationIdOf = (args: Record<string, any>): number | null => {
    const id = Number(args.conversation_id);
    return Number.isInteger(id) && id > 0 ? id : null;
  };

  const needsConversation = (tool: string) =>
    JSON.stringify(
      buildToolErrorEnvelope(
        tool,
        'Falta conversation_id: no sé en qué conversación guardar el bloque.',
        'Vuelve a llamar pasando el conversation_id del turno actual.',
      ),
    );

  return [
    {
      name: 'vex_render_table',
      // «ordénala», «solo las de Medellín»: what comes after showing a table.
      discovery: { dependencies: ['vex_block_transform'] },
      access: 'public',
      accessReason:
        "Renders or reads blocks of the caller's own Vex conversation from data already in the turn; reads no business table.",
      version: '1',
      domain: 'vex_blocks',
      readOnly: true,
      description:
        'Muestra una tabla a la persona y guarda sus datos para seguir trabajando con ellos. Úsala para «muéstrame las ventas por día» o «cuáles productos tienen poco stock», cuando la respuesta SON los datos: no repitas las filas en prosa además de la tabla. No la uses para una sola cifra (vex_render_kpi) ni para una gráfica (vex_render_chart). Requiere una conversación de Vex abierta (el sistema pone su conversation_id). Máximo 5000 filas; si hay más, resume el criterio y ofrece filtros. Devuelve el block_id: guárdalo para leer o transformar la tabla en turnos siguientes. Ejemplo: {"title":"Ventas por día","columns":[{"key":"dia","label":"Día"},{"key":"total","label":"Total"}],"rows":[{"dia":"2026-03-01","total":120000}]}.',
      parameters: {
        type: 'object',
        properties: {
          conversation_id: {
            type: 'number',
            description:
              'Conversación donde vive el bloque. Opcional: el servidor usa la actual.',
          },
          title: { type: 'string', description: 'Título de la tabla.' },
          columns: {
            type: 'array',
            description:
              'Columnas: [{key, label}]. key es el campo de cada fila.',
            items: {
              type: 'object',
              properties: {
                key: { type: 'string' },
                label: { type: 'string' },
              },
              required: ['key', 'label'],
            },
          },
          rows: {
            type: 'array',
            description: 'Filas como objetos. Máximo 5000.',
            items: { type: 'object' },
          },
        },
        required: ['columns', 'rows'],
      },
      handler: async (args) => {
        const conversationId = conversationIdOf(args);
        if (!conversationId) return needsConversation('vex_render_table');
        try {
          const block = await blocks.create({
            conversation_id: conversationId,
            kind: 'table',
            spec: { title: args.title },
            data: { columns: args.columns, rows: args.rows },
          });
          return JSON.stringify(
            buildToolSuccessEnvelope('vex_render_table', {
              block_id: block.id,
              kind: 'table',
              rows: (args.rows as unknown[]).length,
              version: block.version,
              block: await blocks.toUiBlock(block),
            }),
          );
        } catch (error: any) {
          return JSON.stringify(
            buildToolErrorEnvelope(
              'vex_render_table',
              error?.message ?? 'No pude guardar la tabla.',
              'Revisa columns/rows y el tope de 5000 filas, y vuelve a intentarlo.',
            ),
          );
        }
      },
    },
    {
      name: 'vex_render_chart',
      access: 'public',
      accessReason:
        "Renders or reads blocks of the caller's own Vex conversation from data already in the turn; reads no business table.",
      version: '1',
      domain: 'vex_blocks',
      readOnly: true,
      description:
        'Muestra una gráfica a la persona y guarda sus datos para seguir trabajando con ellos. Úsala para «grafícame las ventas de la semana» o «compáralo en una torta». No la uses para listar registros (vex_render_table) ni para una sola cifra (vex_render_kpi). Requiere una conversación de Vex abierta (el sistema pone su conversation_id). chart_type: bar, line, pie, area, radar, scatter, gauge, rose, stacked_bar, combo, funnel o heatmap; series es la lista de series con sus datos y labels el eje de categorías cuando aplica. rose y funnel van como pie (una serie y labels); stacked_bar como bar con varias series; combo como bar y cada serie puede traer type "bar" o "line" (si falta, la primera es barra y el resto línea); en heatmap labels es el eje X y cada serie es una fila del eje Y (name) con un valor por label. Devuelve el block_id. Ejemplo: {"chart_type":"bar","labels":["Lun","Mar"],"series":[{"name":"Ventas","data":[120000,90000]}]}.',
      parameters: {
        type: 'object',
        properties: {
          conversation_id: {
            type: 'number',
            description:
              'Conversación donde vive el bloque. Opcional: el servidor usa la actual.',
          },
          title: { type: 'string', description: 'Título del gráfico.' },
          chart_type: {
            type: 'string',
            enum: [
              'bar',
              'line',
              'pie',
              'area',
              'radar',
              'scatter',
              'gauge',
              'rose',
              'stacked_bar',
              'combo',
              'funnel',
              'heatmap',
            ],
            description: 'Tipo de gráfico.',
          },
          labels: {
            type: 'array',
            items: { type: 'string' },
            description: 'Etiquetas del eje de categorías, cuando aplica.',
          },
          series: {
            type: 'array',
            description:
              'Series con sus datos: [{name, data, type?}]. type (bar|line) solo aplica a combo.',
            items: { type: 'object' },
          },
        },
        required: ['chart_type', 'series'],
      },
      handler: async (args) => {
        const conversationId = conversationIdOf(args);
        if (!conversationId) return needsConversation('vex_render_chart');
        try {
          const block = await blocks.create({
            conversation_id: conversationId,
            kind: 'chart',
            spec: { title: args.title, chart_type: args.chart_type },
            data: { labels: args.labels ?? [], series: args.series },
          });
          return JSON.stringify(
            buildToolSuccessEnvelope('vex_render_chart', {
              block_id: block.id,
              kind: 'chart',
              version: block.version,
              block: await blocks.toUiBlock(block),
            }),
          );
        } catch (error: any) {
          return JSON.stringify(
            buildToolErrorEnvelope(
              'vex_render_chart',
              error?.message ?? 'No pude guardar el gráfico.',
              'Revisa chart_type y que series no venga vacía, y vuelve a intentarlo.',
            ),
          );
        }
      },
    },
    {
      name: 'vex_render_kpi',
      access: 'public',
      accessReason:
        "Renders or reads blocks of the caller's own Vex conversation from data already in the turn; reads no business table.",
      version: '1',
      domain: 'vex_blocks',
      readOnly: true,
      description:
        'Muestra un indicador (KPI): un número grande con su etiqueta y, si quieres, su variación y un texto de apoyo. Úsala para «¿cuánto vendí hoy?» o totales y métricas puntuales. No la uses para listados (vex_render_table) ni para series en el tiempo (vex_render_chart). Requiere una conversación de Vex abierta (el sistema pone su conversation_id). Devuelve el block_id.',
      parameters: {
        type: 'object',
        properties: {
          conversation_id: {
            type: 'number',
            description:
              'Conversación donde vive el bloque. Opcional: el servidor usa la actual.',
          },
          label: { type: 'string', description: 'Etiqueta del indicador.' },
          value: {
            description: 'Valor del indicador (número o texto corto).',
          },
          delta: {
            type: 'number',
            description:
              'Variación frente al periodo anterior, en fracción (0.12 = +12 %).',
          },
          hint: {
            type: 'string',
            description: 'Texto de apoyo bajo el valor (periodo, comparativo).',
          },
        },
        required: ['label', 'value'],
      },
      handler: async (args) => {
        const conversationId = conversationIdOf(args);
        if (!conversationId) return needsConversation('vex_render_kpi');
        try {
          const block = await blocks.create({
            conversation_id: conversationId,
            kind: 'kpi',
            spec: {},
            data: {
              label: args.label,
              value: args.value,
              delta: args.delta,
              hint: args.hint,
            },
          });
          return JSON.stringify(
            buildToolSuccessEnvelope('vex_render_kpi', {
              block_id: block.id,
              kind: 'kpi',
              version: block.version,
              block: await blocks.toUiBlock(block),
            }),
          );
        } catch (error: any) {
          return JSON.stringify(
            buildToolErrorEnvelope(
              'vex_render_kpi',
              error?.message ?? 'No pude guardar el indicador.',
              'Revisa label/value y vuelve a intentarlo.',
            ),
          );
        }
      },
    },
    {
      name: 'vex_render_timeline',
      access: 'public',
      accessReason:
        "Renders or reads blocks of the caller's own Vex conversation from data already in the turn; reads no business table.",
      version: '1',
      domain: 'vex_blocks',
      readOnly: true,
      description:
        'Muestra una línea de tiempo: eventos en orden con título, fecha, estado y responsable. Úsala para «qué le ha pasado a esta orden» o historiales de estados, cambios y pagos. No la uses para registros sin orden temporal (vex_render_list) ni para cifras (vex_render_chart). Requiere una conversación de Vex abierta (el sistema pone su conversation_id). De 1 a 200 eventos. Devuelve el block_id.',
      parameters: {
        type: 'object',
        properties: {
          conversation_id: {
            type: 'number',
            description:
              'Conversación donde vive el bloque. Opcional: el servidor usa la actual.',
          },
          title: { type: 'string', description: 'Título de la línea de tiempo.' },
          events: {
            type: 'array',
            description:
              'Eventos: [{id?, title, description?, timestamp? (ISO 8601), status? (success|warning|error|info|neutral), actor?}]. Máximo 200.',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                description: { type: 'string' },
                timestamp: { type: 'string' },
                status: {
                  type: 'string',
                  enum: ['success', 'warning', 'error', 'info', 'neutral'],
                },
                actor: { type: 'string' },
              },
              required: ['title'],
            },
          },
        },
        required: ['events'],
      },
      handler: async (args) => {
        const conversationId = conversationIdOf(args);
        if (!conversationId) return needsConversation('vex_render_timeline');
        try {
          const block = await blocks.create({
            conversation_id: conversationId,
            kind: 'timeline',
            spec: { title: args.title },
            data: { events: args.events },
          });
          return JSON.stringify(
            buildToolSuccessEnvelope('vex_render_timeline', {
              block_id: block.id,
              kind: 'timeline',
              version: block.version,
              block: await blocks.toUiBlock(block),
            }),
          );
        } catch (error: any) {
          return JSON.stringify(
            buildToolErrorEnvelope(
              'vex_render_timeline',
              error?.message ?? 'No pude guardar la línea de tiempo.',
              'Revisa que events traiga de 1 a 200 eventos con title y fechas ISO 8601, y vuelve a intentarlo.',
            ),
          );
        }
      },
    },
    {
      name: 'vex_render_list',
      access: 'public',
      accessReason:
        "Renders or reads blocks of the caller's own Vex conversation from data already in the turn; reads no business table.",
      version: '1',
      domain: 'vex_blocks',
      readOnly: true,
      description:
        'Muestra una lista de tarjetas o filas, cada una con título, subtítulo, insignia y campos. Úsala para «muéstrame esos pedidos con su detalle» o pocos clientes o alertas. No la uses para muchas filas homogéneas (vex_render_table) ni para una secuencia con fechas (vex_render_timeline). Requiere una conversación de Vex abierta (el sistema pone su conversation_id). De 1 a 200 ítems. Devuelve el block_id.',
      parameters: {
        type: 'object',
        properties: {
          conversation_id: {
            type: 'number',
            description:
              'Conversación donde vive el bloque. Opcional: el servidor usa la actual.',
          },
          title: { type: 'string', description: 'Título de la lista.' },
          layout: {
            type: 'string',
            enum: ['cards', 'rows'],
            description: 'Presentación: tarjetas o filas.',
          },
          items: {
            type: 'array',
            description:
              'Ítems: [{id?, title, subtitle?, description?, badge? {label, tone?}, fields? [{label, value}] (máx 8)}]. Máximo 200.',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                subtitle: { type: 'string' },
                description: { type: 'string' },
                badge: {
                  type: 'object',
                  properties: {
                    label: { type: 'string' },
                    tone: {
                      type: 'string',
                      enum: ['success', 'warning', 'error', 'info', 'neutral'],
                    },
                  },
                  required: ['label'],
                },
                fields: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      label: { type: 'string' },
                      value: { type: ['string', 'number'] },
                    },
                    required: ['label', 'value'],
                  },
                },
              },
              required: ['title'],
            },
          },
        },
        required: ['items'],
      },
      handler: async (args) => {
        const conversationId = conversationIdOf(args);
        if (!conversationId) return needsConversation('vex_render_list');
        try {
          const block = await blocks.create({
            conversation_id: conversationId,
            kind: 'list',
            spec: { title: args.title, layout: args.layout },
            data: { items: args.items },
          });
          return JSON.stringify(
            buildToolSuccessEnvelope('vex_render_list', {
              block_id: block.id,
              kind: 'list',
              version: block.version,
              block: await blocks.toUiBlock(block),
            }),
          );
        } catch (error: any) {
          return JSON.stringify(
            buildToolErrorEnvelope(
              'vex_render_list',
              error?.message ?? 'No pude guardar la lista.',
              'Revisa que items traiga de 1 a 200 ítems con title y hasta 8 fields, y vuelve a intentarlo.',
            ),
          );
        }
      },
    },
    {
      name: 'vex_render_image',
      access: 'public',
      accessReason:
        "Renders or reads blocks of the caller's own Vex conversation from data already in the turn; reads no business table.",
      version: '1',
      domain: 'vex_blocks',
      readOnly: true,
      description:
        'Muestra una imagen a la persona a partir de su s3_key, la que devuelve ai_generate_image. Úsala para «muéstrame la imagen que creaste». No la uses para entregar un archivo descargable (vex_render_file) ni para crear la imagen (ai_generate_image). Requiere una conversación de Vex abierta (el sistema pone su conversation_id). Requiere además la s3_key: pasa SIEMPRE la clave, nunca una URL firmada, porque las URL vencen y el bloque quedaría roto. Devuelve el block_id.',
      parameters: {
        type: 'object',
        properties: {
          conversation_id: {
            type: 'number',
            description:
              'Conversación donde vive el bloque. Opcional: el servidor usa la actual.',
          },
          s3_key: {
            type: 'string',
            description: 'Clave S3 de la imagen. Nunca una URL firmada.',
          },
          alt: { type: 'string', description: 'Texto alternativo.' },
        },
        required: ['s3_key'],
      },
      handler: async (args) => {
        const conversationId = conversationIdOf(args);
        if (!conversationId) return needsConversation('vex_render_image');
        try {
          const block = await blocks.create({
            conversation_id: conversationId,
            kind: 'image',
            spec: {},
            data: { s3_key: args.s3_key, alt: args.alt },
          });
          return JSON.stringify(
            buildToolSuccessEnvelope('vex_render_image', {
              block_id: block.id,
              kind: 'image',
              version: block.version,
              block: await blocks.toUiBlock(block),
            }),
          );
        } catch (error: any) {
          return JSON.stringify(
            buildToolErrorEnvelope(
              'vex_render_image',
              error?.message ?? 'No pude guardar la imagen.',
              'Verifica que s3_key sea una clave S3 válida, no una URL, y vuelve a intentarlo.',
            ),
          );
        }
      },
    },
    {
      name: 'vex_render_file',
      access: 'public',
      accessReason:
        "Renders or reads blocks of the caller's own Vex conversation from data already in the turn; reads no business table.",
      version: '1',
      domain: 'vex_blocks',
      readOnly: true,
      description:
        'Entrega un archivo descargable a la persona a partir de su s3_key, la que devuelve export_report. Úsala para «mándame el Excel de ese reporte». No la uses para mostrar una imagen (vex_render_image) ni para generar el reporte (export_report). Requiere una conversación de Vex abierta (el sistema pone su conversation_id). Requiere además la s3_key y el filename: pasa SIEMPRE la clave, nunca una URL firmada, porque las URL vencen y el bloque quedaría roto, e incluye filename para que la descarga tenga buen nombre. Devuelve el block_id.',
      parameters: {
        type: 'object',
        properties: {
          conversation_id: {
            type: 'number',
            description:
              'Conversación donde vive el bloque. Opcional: el servidor usa la actual.',
          },
          s3_key: {
            type: 'string',
            description: 'Clave S3 del archivo. Nunca una URL firmada.',
          },
          filename: {
            type: 'string',
            description: 'Nombre con el que la persona descarga el archivo.',
          },
          mime_type: { type: 'string', description: 'Tipo MIME del archivo.' },
        },
        required: ['s3_key', 'filename'],
      },
      handler: async (args) => {
        const conversationId = conversationIdOf(args);
        if (!conversationId) return needsConversation('vex_render_file');
        try {
          const block = await blocks.create({
            conversation_id: conversationId,
            kind: 'file',
            spec: {},
            data: {
              s3_key: args.s3_key,
              filename: args.filename,
              mime_type: args.mime_type,
            },
          });
          return JSON.stringify(
            buildToolSuccessEnvelope('vex_render_file', {
              block_id: block.id,
              kind: 'file',
              version: block.version,
              block: await blocks.toUiBlock(block),
            }),
          );
        } catch (error: any) {
          return JSON.stringify(
            buildToolErrorEnvelope(
              'vex_render_file',
              error?.message ?? 'No pude guardar el archivo.',
              'Verifica s3_key y filename, y vuelve a intentarlo.',
            ),
          );
        }
      },
    },
    {
      name: 'vex_block_read',
      access: 'public',
      accessReason:
        "Renders or reads blocks of the caller's own Vex conversation from data already in the turn; reads no business table.",
      version: '1',
      domain: 'vex_blocks',
      readOnly: true,
      description:
        'Vuelve a leer un bloque ya guardado sin repetir la consulta. Úsala para «sigue mostrándome la tabla» o para revisar un resultado largo que se guardó resumido. No la uses para filtrar o agrupar una tabla (vex_block_transform) ni para mostrar datos nuevos (vex_render_table). Requiere el block_id de un bloque de esta tienda. Devuelve las tablas en rows por page y page_size. El texto (incluidos resultados compactados) llega por fragmentos en text: empieza en text_offset=0 y sigue con next_offset hasta has_more=false. total_chars NO es un total de registros; un fragmento puede traer solo parte de un JSON, así que reúne el texto completo antes de interpretarlo como datos y no asumas totales desde páginas parciales.',
      parameters: {
        type: 'object',
        properties: {
          block_id: {
            type: 'string',
            description:
              'Identificador de un bloque renderizado o block_id de un resultado compactado.',
          },
          page: { type: 'number', description: 'Página, desde 1.' },
          page_size: {
            type: 'number',
            description: 'Filas por página (por defecto 50, máximo 500).',
          },
          text_offset: {
            type: 'integer',
            minimum: 0,
            description:
              'Solo markdown: posición de texto, desde 0. Para continuar usa next_offset.',
          },
          text_limit: {
            type: 'integer',
            minimum: 1,
            maximum: 3000,
            description:
              'Solo markdown: máximo de caracteres por fragmento (por defecto 3000). Puede devolver menos para mantener la respuesta acotada.',
          },
          ...{
            cursor: {
              type: 'string',
              maxLength: 400,
              description:
                'Cursor devuelto por este lector. Continúa la misma instantánea/proyección sin repetir consultas.',
            },
            columns: {
              type: 'array',
              maxItems: 32,
              minItems: 1,
              items: {
                type: 'string',
                pattern: '^[a-zA-Z_][a-zA-Z0-9_]{0,99}$',
              },
              description:
                'Solo tabla: campos directos a devolver. No admite rutas, expresiones ni SQL.',
            },
            aggregate: {
              type: 'object',
              additionalProperties: false,
              properties: {
                field: {
                  type: 'string',
                  pattern: '^[a-zA-Z_][a-zA-Z0-9_]{0,99}$',
                },
                function: {
                  type: 'string',
                  enum: ['sum', 'avg', 'count', 'min', 'max'],
                },
              },
              required: ['field', 'function'],
              description:
                'Solo tabla: resumen servidor de TODAS las filas guardadas, no solo la página.',
            },
          },
        },
        required: ['block_id'],
      },
      handler: async (args) => {
        try {
          const page = await blocks.readPaged(
            String(args.block_id),
            Number(args.page) || 1,
            Number(args.page_size) || 50,
            {
              offset:
                args.text_offset === undefined
                  ? undefined
                  : Number(args.text_offset),
              limit:
                args.text_limit === undefined
                  ? undefined
                  : Number(args.text_limit),
              ...{
                cursor: args.cursor,
                columns: args.columns,
                aggregate: args.aggregate,
              },
            },
          );
          return JSON.stringify(
            buildToolSuccessEnvelope('vex_block_read', page),
          );
        } catch (error: any) {
          return JSON.stringify(
            buildToolErrorEnvelope(
              'vex_block_read',
              error?.message ?? 'No pude leer el bloque.',
              'Verifica el block_id con la conversación actual y vuelve a intentarlo.',
            ),
          );
        }
      },
    },
    {
      name: 'vex_block_transform',
      access: 'public',
      accessReason:
        "Renders or reads blocks of the caller's own Vex conversation from data already in the turn; reads no business table.",
      version: '1',
      domain: 'vex_blocks',
      readOnly: true,
      description:
        'Crea una NUEVA versión de una tabla guardada filtrando, ordenando, agrupando o calculando; la original queda intacta. Úsala para «ordénalo por margen» o «súmalo por categoría», en vez de calcular de cabeza. No la uses para releer una tabla sin cambiarla (vex_block_read) ni para cuentas sueltas (compute). Requiere el block_id de una tabla y que el resultado no pase de 5000 filas. filter: [{field, op, value}] con op en eq, neq, gt, gte, lt, lte, contains, in; sort: [{field, direction}]; group_by con aggregate {field, function: sum|avg|count|min|max} resume por grupo; derive: [{name, expression}] añade columnas calculadas por fila con decimales exactos (las columnas numéricas son las variables; funciones round, abs, min, max, pct, pct_change, margin), p. ej. {name: "margen", expression: "margin(ingreso, costo)"}; compare: {key, period_field, current, previous, value_field} compara dos periodos y deja una fila por key con current, previous, delta y pct_change (null si no hay base); join: {block_id, on, right_on?, type: inner|left} une otra tabla de esta conversación. Orden: join, derive, compare, filter, sort, aggregate; las columnas calculadas se tratan como números y gt, gte, lt y lte solo aplican a columnas numéricas (sobre texto dan error). Devuelve el block_id de la versión nueva, que usas de ahí en adelante, con su número de filas y una muestra.',
      parameters: {
        type: 'object',
        properties: {
          block_id: {
            type: 'string',
            description: 'Bloque de tabla a transformar.',
          },
          filter: {
            type: 'array',
            description: 'Filtros a aplicar sobre las filas.',
            items: { type: 'object' },
          },
          sort: {
            type: 'array',
            description: 'Orden: [{field, direction: asc|desc}].',
            items: { type: 'object' },
          },
          group_by: {
            type: 'string',
            description: 'Campo por el que agrupar antes de agregar.',
          },
          aggregate: {
            type: 'object',
            description: 'Agregación: {field, function}.',
            properties: {
              field: { type: 'string' },
              function: {
                type: 'string',
                enum: ['sum', 'avg', 'count', 'min', 'max'],
              },
            },
            required: ['field', 'function'],
          },
          derive: {
            type: 'array',
            description:
              'Columnas derivadas: [{name, expression}], máximo 10.',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                expression: { type: 'string' },
              },
              required: ['name', 'expression'],
            },
          },
          compare: {
            type: 'object',
            description:
              'Comparación entre periodos: {key, period_field, current, previous, value_field}.',
            properties: {
              key: { type: 'string' },
              period_field: { type: 'string' },
              current: { type: 'string' },
              previous: { type: 'string' },
              value_field: { type: 'string' },
            },
            required: [
              'key',
              'period_field',
              'current',
              'previous',
              'value_field',
            ],
          },
          join: {
            type: 'object',
            description:
              'Unión con otra tabla de la conversación: {block_id, on, right_on?, type}.',
            properties: {
              block_id: { type: 'string' },
              on: { type: 'string' },
              right_on: { type: 'string' },
              type: { type: 'string', enum: ['inner', 'left'] },
              right_prefix: { type: 'string' },
            },
            required: ['block_id', 'on'],
          },
        },
        required: ['block_id'],
      },
      handler: async (args) => {
        // group_by sin aggregate es no-op en el servicio (devuelve las filas
        // intactas): fallar explícito para que el modelo corrija el llamado
        // en vez de narrar un resumen que nunca ocurrió.
        if (args.group_by && !args.aggregate) {
          return JSON.stringify(
            buildToolErrorEnvelope(
              'vex_block_transform',
              'Pasaste group_by sin aggregate: agrupar sin resumir no cambia las filas.',
              'Añade aggregate {field, function} con function en sum|avg|count|min|max, o quita group_by si solo quieres filtrar u ordenar.',
            ),
          );
        }
        try {
          const block = await blocks.transform(String(args.block_id), {
            filter: args.filter,
            sort: args.sort,
            group_by: args.group_by,
            aggregate: args.aggregate,
            derive: args.derive,
            compare: args.compare,
            join: args.join,
          });
          const rows = ((block.data as Record<string, any>)?.rows ??
            []) as unknown[];
          return JSON.stringify(
            buildToolSuccessEnvelope('vex_block_transform', {
              block_id: block.id,
              kind: 'table',
              version: block.version,
              rows: rows.length,
              preview: rows.slice(0, 5),
              block: await blocks.toUiBlock(block),
            }),
          );
        } catch (error: any) {
          return JSON.stringify(
            buildToolErrorEnvelope(
              'vex_block_transform',
              error?.message ?? 'No pude transformar el bloque.',
              'Verifica que el bloque sea una tabla y que los campos existan, y vuelve a intentarlo.',
            ),
          );
        }
      },
    },
  ];
}

export interface ImportHandoffBlockDeps {
  /** Read when the tool runs: the module of Vex and the one of the importer do not import each other. */
  blocks: () => Pick<VexBlockService, 'create' | 'toUiBlock'>;
  access: Pick<ImportRunAccessService, 'visible'>;
  eligibility: Pick<ImportVexEligibility, 'evaluate'>;
}

const HANDOFF_TOOL = 'vex_render_import_handoff';

/**
 * Block with the link to the Importer (u5-13, §10.4). It keeps the way to the
 * import, never its data: the screen reads the state live. The reason, its text
 * and the link are the ones of the server; whatever the model writes there is
 * ignored. Registered by `ImportToolsRegistrar`, which holds the importer.
 */
export function createImportHandoffBlockTool({
  blocks,
  access,
  eligibility,
}: ImportHandoffBlockDeps): RegisteredTool {
  /** What the link leads to: the import, or a new one of a module (rows that were only pasted). */
  const handoffTo = async (
    args: Record<string, any>,
    context: ToolExecutionContext,
  ) => {
    const publicId =
      typeof args.public_id === 'string' ? args.public_id.trim() : '';
    if (!publicId) {
      const target = isImportTargetKey(args.context) ? args.context : undefined;
      const reason = newImportReason(target);
      const { url, message } = newImportHandoff(
        reason,
        importHandoffMessage(reason, target),
        target,
        context,
      );
      return { public_id: null, context: target ?? null, reason, message, url, from_attachment: false };
    }
    // Another store's import, or one the person cannot see, is the usual 404.
    const run = await access.visible(publicId);
    const { view, handoff } = await eligibility.evaluate(run, context.conversation_id);
    return {
      public_id: view.public_id,
      context: view.context_hint ?? view.tables.find((t) => t.target)?.target ?? null,
      reason: handoff?.reason ?? null,
      message: handoff?.message ?? null,
      url: importRunUrl(view.public_id, context),
      from_attachment: view.origin === 'vex' && view.sources.some((s) => s.file_name !== PASTED_FILE_NAME),
    };
  };

  return {
    name: HANDOFF_TOOL,
    version: '1',
    domain: 'vex_blocks',
    requiredPermissions: [IMPORT_PERMISSIONS.use],
    permissionCheck: mayUseImporter,
    readOnly: true,
    description:
      'Deja en la conversación una tarjeta con el botón que abre el Importador; ella sola muestra el motivo, los conteos, el costo y cómo va la carga. Úsala cuando import_start, import_status o import_confirm respondan requires_importer, o si la persona pide «ábreme esa importación». No la uses para saber cómo va (import_status) ni para cargar (import_confirm). Requiere el public_id de la importación o, si aún no existe, el módulo en context. Una sola vez por importación: la tarjeta se actualiza sola. Devuelve el block_id; el enlace lo pone el servidor, no lo escribas.',
    discovery: {
      synonyms: ['abrir el importador', 'enlace de la importación', 'botón para revisar la carga'],
    },
    parameters: {
      type: 'object',
      properties: {
        public_id: {
          type: 'string',
          description: 'Importación que devolvió import_start o import_status.',
        },
        context: {
          type: 'string',
          enum: [...IMPORT_TARGET_KEYS],
          description: 'Módulo de una importación nueva. Solo sin public_id.',
        },
      },
      required: [],
    },
    handler: async (args, context) => {
      const conversationId = context.conversation_id;
      if (!conversationId) {
        return JSON.stringify(
          buildToolErrorEnvelope(
            HANDOFF_TOOL,
            'No hay una conversación de Vex abierta donde dejar la tarjeta.',
            'Escribe el enlace de handoff.url tal como llegó.',
          ),
        );
      }
      const data = await handoffTo(args, context);
      try {
        const block = await blocks().create({
          conversation_id: conversationId,
          kind: 'import_handoff',
          spec: {},
          data,
        });
        return JSON.stringify(
          buildToolSuccessEnvelope(HANDOFF_TOOL, {
            block_id: block.id,
            kind: 'import_handoff',
            version: block.version,
            block: await blocks().toUiBlock(block),
            note: 'La tarjeta ya muestra el motivo, los conteos y el botón: dilo en una frase, sin repetir el enlace.',
          }),
        );
      } catch {
        return JSON.stringify(
          buildToolErrorEnvelope(
            HANDOFF_TOOL,
            'No pude dejar la tarjeta en la conversación.',
            `Muestra el enlace tal cual: ${data.url}`,
          ),
        );
      }
    },
  };
}
