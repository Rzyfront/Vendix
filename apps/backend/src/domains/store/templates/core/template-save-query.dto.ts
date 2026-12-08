import { IsIn, IsOptional } from 'class-validator';
import type { TemplateSaveOptions } from './templates.types';

/** The only save origin a client may declare: a «Diseñar con Vex» proposal. */
export const TEMPLATE_SAVE_QUERY_SOURCES = ['vex'] as const;

/**
 * QUI-1199 (D14) · `?version_source=vex` on a template save: «Aplicar» a Vex
 * proposal saves it as a new version whose source is `vex`. Any other save
 * keeps the default (`manual`); nothing else changes in the save.
 *
 * H28 (decision): the client may send it on any save of a template it can
 * already manage; it only changes the history label (no access, no content
 * change). Vex sessions are kept per conversation in Redis, not per template,
 * so there is no cheap way to prove a live proposal for that template.
 */
export class TemplateSaveQueryDto {
  @IsOptional()
  @IsIn(TEMPLATE_SAVE_QUERY_SOURCES)
  version_source?: (typeof TEMPLATE_SAVE_QUERY_SOURCES)[number];
}

/** Version options of a save request. */
export function templateSaveOptions(query?: TemplateSaveQueryDto): TemplateSaveOptions {
  return query?.version_source === 'vex' ? { source: 'vex', label: 'Propuesta de Vex' } : {};
}
