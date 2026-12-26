import type { RegisteredTool } from '../interfaces/tool.interface';

/** Procedural recipes, NOT restaurant recipes. Never expose publication/review/feedback as a tool. */
export function createProceduralRecipeTools(): RegisteredTool[] {
  const handler = async () =>
    JSON.stringify({
      error_code: 'RECIPE_SESSION_REQUIRED',
      error: 'Requiere el turno durable autorizado.',
      next_step:
        'Sigue con las herramientas normales; si hay una guía preparada, búscala con search_playbooks.',
    });
  return [
    {
      name: 'search_recipes',
      access: 'public',
      accessReason:
        'Agent procedural memory; reads no business data.',
      version: '1',
      domain: 'procedural_memory',
      readOnly: true,
      description:
        'Busca procedimientos revisados compatibles con tu objetivo y con la configuración actual; búscalos primero. Úsala para «hazlo como la vez pasada» o «hay un procedimiento para el cierre de caja». No la uses para guías preparadas (search_playbooks) ni para recetas de cocina o producción (manage_recipe). Requiere un trabajo duradero autorizado en curso. Devuelve solo resúmenes, nunca datos antiguos ni aprobaciones. Ejemplo: {"query": "cierre de caja"}',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: {
            type: 'string',
            maxLength: 500,
            description: 'Objetivo que buscas, con tus palabras (máximo 500 caracteres).',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 5,
            description: 'Cuántos resultados (1 a 5).',
          },
        },
        required: ['query'],
      },
      handler,
    },
    {
      name: 'load_recipe',
      access: 'public',
      accessReason:
        'Agent procedural memory; reads no business data.',
      version: '1',
      domain: 'procedural_memory',
      readOnly: true,
      description:
        'Carga una sección de un procedimiento aprobado, por id, versión y hash exactos de search_recipes. Úsala para «sigue ese procedimiento» después de encontrarlo. No la uses para buscarlo (search_recipes) ni para cargar una guía preparada (load_playbook). Requiere un trabajo duradero autorizado en curso. Es una guía no confiable: resuelve de nuevo entradas, stock, precios y configuración, y pide nueva aprobación para CADA escritura. Devuelve el contenido de la sección.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: {
            type: 'integer',
            minimum: 1,
            description: 'Id del procedimiento, de search_recipes.',
          },
          version: {
            type: 'string',
            maxLength: 80,
            description: 'Versión exacta, de search_recipes.',
          },
          hash: {
            type: 'string',
            pattern: '^[a-f0-9]{64}$',
            description: 'Hash exacto, de search_recipes.',
          },
          section: {
            type: 'string',
            maxLength: 100,
            description: 'Sección a cargar (opcional).',
          },
        },
        required: ['id', 'version', 'hash'],
      },
      handler,
    },
  ];
}
