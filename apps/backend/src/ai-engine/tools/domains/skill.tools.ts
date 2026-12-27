import { RegisteredTool } from '../interfaces/tool.interface';
import type { SkillSearchService } from '../../skills/skill-search.service';

export interface SkillToolsDeps {
  /** Published-only search/load; the tools never read skills from the database themselves. */
  skills: Pick<SkillSearchService, 'search' | 'load'>;
}

const ACCESS_REASON =
  'Published how-to guides for Vendix processes; they read no business data and grant no permission (every tool they mention is still permission-checked).';

/**
 * `search_skills` / `load_skill`: Vex finds and reads the published version of
 * a "how is X done in Vendix" guide. Drafts and archived skills never reach it.
 */
export function createSkillTools(deps: SkillToolsDeps): RegisteredTool[] {
  return [
    {
      name: 'search_skills',
      access: 'public',
      accessReason: ACCESS_REASON,
      version: '1',
      domain: 'skills',
      readOnly: true,
      description:
        'Busca guías publicadas de cómo se hace un proceso en Vendix. Úsala para «¿cómo se hace el cierre de caja?» o «enséñame a emitir una factura». No la uses para artículos y videos de ayuda (search_help) ni para procesos publicados (search_playbooks) ni para procedimientos guardados (search_recipes). No tiene requisitos. Devuelve la clave, el título, el módulo y el puntaje de cada guía; léela con load_skill. Ejemplo: {"query":"cerrar la caja","limit":3}',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: {
            type: 'string',
            maxLength: 500,
            description: 'Pregunta o proceso que la persona quiere aprender.',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 10,
            description: 'Cuántas guías devolver (por defecto 5, máximo 10).',
          },
        },
        required: ['query'],
      },
      handler: async (args) => {
        const query = typeof args.query === 'string' ? args.query : '';
        const results = await deps.skills.search(query, { limit: args.limit });
        return JSON.stringify({
          results,
          next_step: results.length
            ? 'Carga la guía más relevante con load_skill y explícala con tus palabras.'
            : 'No hay una guía publicada para esa pregunta; responde con lo que sabes y dilo.',
        });
      },
    },
    {
      name: 'load_skill',
      access: 'public',
      accessReason: ACCESS_REASON,
      version: '1',
      domain: 'skills',
      readOnly: true,
      description:
        'Lee una guía publicada: pantallas, pasos, errores comunes y herramientas sugeridas. Úsala para «explícame esa guía» después de encontrarla. No la uses para buscarla (search_skills) ni para procedimientos guardados (load_recipe). Requiere la clave que devuelve search_skills. Las herramientas sugeridas son pistas, no permisos. Devuelve el texto de la guía.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          key: {
            type: 'string',
            maxLength: 120,
            description: 'Clave de la guía, de search_skills.',
          },
        },
        required: ['key'],
      },
      handler: async (args) => {
        const key = typeof args.key === 'string' ? args.key : '';
        const skill = await deps.skills.load(key);
        if (!skill)
          return JSON.stringify({
            error_code: 'SKILL_NOT_FOUND',
            error: 'No hay una guía publicada con esa clave.',
            next_step: 'Busca de nuevo con search_skills.',
          });
        return JSON.stringify(skill);
      },
    },
  ];
}
