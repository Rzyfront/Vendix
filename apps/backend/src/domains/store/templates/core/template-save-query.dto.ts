import { IsIn, IsOptional } from 'class-validator';
import type { TemplateSaveOptions } from './templates.types';

/** The only save origin a client may declare: a «Diseñar con Vex» proposal. */
export const TEMPLATE_SAVE_QUERY_SOURCES = ['vex'] as const;

/**
 * QUI-1199 (D14) · `?version_source=vex` on a template save: «Aplicar» a Vex
 * proposal saves it as a new version whose source is `vex`. Any other save
 * keeps the default (`manual`); nothing else changes in the save.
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
