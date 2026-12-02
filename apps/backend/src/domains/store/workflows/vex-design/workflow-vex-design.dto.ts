import { IsObject, IsOptional } from 'class-validator';

/**
 * QUI-1094 — cuerpo del botón «Deshacer» de «Diseñar con Vex». `draft` es el
 * borrador que el editor tiene en pantalla: si difiere del último estado de
 * Vex, no se pisa la edición manual.
 */
export class VexFlowDiscardDto {
  @IsOptional()
  @IsObject()
  draft?: Record<string, unknown>;
}
