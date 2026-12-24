import { RegisteredTool } from '../interfaces/tool.interface';

/** State is injected ONLY by the in-process agent loop, never by MCP/voice arguments. */
export function createPlaybookTools(): RegisteredTool[] {
  const outsideLoop = async () =>
    JSON.stringify({
      error_code: 'PLAYBOOK_SESSION_REQUIRED',
      error:
        'Los procesos requieren una sesión autorizada del turno de Vex/Vexi.',
      next_step:
        'Usa las herramientas autorizadas de tu superficie actual; no se cargó ningún proceso.',
    });
  return [
    {
      name: 'search_playbooks',
      access: 'public',
      accessReason:
        'Agent procedure guides; reads no business data, and their steps run permission-checked tools.',
      version: '1',
      domain: 'playbooks',
      readOnly: true,
      description:
        'Busca, por intención, guías paso a paso de procesos de Vendix ya publicadas. Úsala para «¿cómo hago el cierre del mes?» o «guíame para abrir la tienda del día», antes de un proceso de varios pasos. No la uses para instrucciones de una tarea puntual (search_skills), recetas de productos (search_recipes) ni artículos de ayuda (search_help). Requiere un turno de Vex o Vexi que autorice procesos. Devuelve títulos, datos de entrada, disponibilidad y costo, no el contenido ni permisos nuevos. Ejemplo: {"query":"cierre de caja","limit":3}.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: {
            type: 'string',
            maxLength: 500,
            description: 'Intención concreta del proceso.',
          },
          limit: { type: 'integer', minimum: 1, maximum: 10, description: 'Cuántos procesos traer (máximo 10).' },
        },
        required: ['query'],
      },
      handler: outsideLoop,
    },
    {
      name: 'load_playbook',
      access: 'public',
      accessReason:
        'Agent procedure guides; reads no business data, and their steps run permission-checked tools.',
      version: '1',
      domain: 'playbooks',
      readOnly: true,
      description:
        'Carga una sección de una guía de proceso publicada, con su id y versión exactos. Úsala para «sigamos ese proceso» después de encontrarlo. No la uses para buscar cuál existe (search_playbooks) ni para cargar una receta de producto (load_recipe). Requiere un turno de Vex o Vexi que autorice procesos y el id y la versión que dio search_playbooks; máximo dos procesos activos y 2000 tokens iniciales por proceso. Devuelve la sección, sin las herramientas que no tengas permitidas; no autoriza cambios ni reemplaza las verificaciones.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', maxLength: 100, description: 'Id del proceso, de search_playbooks.' },
          version: { type: 'string', maxLength: 40, description: 'Versión exacta del proceso.' },
          section: {
            type: 'string',
            maxLength: 100,
            description: 'Identificador de sección publicado, opcional.',
          },
        },
        required: ['id', 'version'],
      },
      handler: outsideLoop,
    },
  ];
}
