import { Injectable, Logger } from '@nestjs/common';
import { print_format_type_enum } from '@prisma/client';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { PrintFormatDefinition } from '../interfaces/print-format.interface';
import {
  FISCAL_IMAGE_BETWEEN_MESSAGE,
  FISCAL_WATERMARK_OPACITY_MESSAGE,
  PRINT_FISCAL_IMAGE_MAX_HEIGHT_MM,
  PRINT_FISCAL_WATERMARK_MAX_OPACITY,
  fiscalMisplacedImageSectionIds,
  fiscalWatermarkTooOpaque,
} from '../lib/print-fiscal-images';

/**
 * CP-DTLP-20260827 (Phase B.6) — La lista de formatos FISCALES es explícita y
 * vive en una constante exportada. Cualquier formato que NO esté en este set
 * corta la validación inmediatamente, sin tocar la definición.
 *
 * ¿Por qué un `Set<string>` y no un array? El `print_format_type_enum` del
 * cliente Prisma todavía no conoce `dispatch_ticket` (lo agregará el próximo
 * `prisma generate` tras la migración `20260827120000_add_dispatch_ticket_to_enum`).
 * Un set de strings acepta el literal sin que tsc se queje, y el `.has(...)`
 * sigue siendo O(1).
 */
export const FISCAL_FORMATS: ReadonlySet<string> = new Set([
  'fiscal_electronic_invoice',
  'fiscal_credit_note',
  // `pos_electronic_invoice` — la representación gráfica térmica de 80mm de
  // la factura electrónica en el mostrador POS. Es tan fiscal como las dos
  // de arriba (mismo Anexo Técnico 1.9 de la DIAN, mismos requisitos de
  // CUFE/QR/resolución); sin este valor, un formato guardado sin esos
  // campos pasaba la validación y el cliente se iba con un papel que
  // aparenta ser factura electrónica pero no lo es.
  'pos_electronic_invoice',
]);

/**
 * QUI-1199 (S9) — the rules `assertSaveCompliance` enforces for a format, in
 * words, for «Diseñar con Vex». Kept next to the checks so both change together.
 */
export function describeSaveComplianceRules(formatType: string): string[] {
  if (FISCAL_FORMATS.has(formatType)) {
    return [
      'Formato fiscal DIAN. Con secciones, deben estar habilitadas: cabecera del emisor (fiscal_header o header), bloque de CUFE/CUDE (fiscal_cufe_box o document_info), QR de validación (fiscal_qr_section), tabla de ítems (items_table) y resumen de totales e impuestos (totals_summary).',
      'Con plantilla personalizada (custom_template) debe incluir {{fiscal.cufe}} o {{fiscal.cude}}, {{fiscal.qr_code_png_base64}} o {{fiscal.qr_code_content}}, y {{store.tax_id}}.',
      `Imágenes (secciones type "image"): en línea van antes de la primera sección fiscal obligatoria o después de la última, nunca en medio; miden como máximo ${PRINT_FISCAL_IMAGE_MAX_HEIGHT_MM.sheet} mm de alto en hoja y ${PRINT_FISCAL_IMAGE_MAX_HEIGHT_MM.roll} mm en rollo; la contramarca va con opacidad máxima de ${PRINT_FISCAL_WATERMARK_MAX_OPACITY} %.`,
    ];
  }
  if (formatType === 'pos_sale_ticket') {
    return [
      'El ticket de venta POS debe declarar que no es factura electrónica: con secciones, la sección footer habilitada con el campo { id: "f_disclaimer", enabled: true }; con plantilla personalizada, la variable {{document.non_fiscal_disclaimer}}.',
    ];
  }
  return [];
}

@Injectable()
export class PrintFiscalValidatorService {
  private readonly logger = new Logger(PrintFiscalValidatorService.name);

  /**
   * Verifica que las representaciones gráficas de factura y nota crédito electrónica
   * cumplan los requisitos obligatorios del Anexo Técnico 1.9 de la DIAN.
   *
   * CP-853-fix (paso 2): esta función ya NO valida la leyenda no fiscal del
   * `pos_sale_ticket` (`f_disclaimer`). Esa regla es de PLANTILLA (se exige al
   * guardar en el Hub / biblioteca), no de impresión: un override guardado
   * antes de que la regla existiera nunca debe bloquear la impresión de la
   * tirilla en producción. Ver `assertSaveCompliance` más abajo, que sí la
   * incluye. `print-gateway.service.ts` (impresión) usa este método;
   * `print-formats.service.ts` (guardado) usa `assertSaveCompliance`.
   */
  assertFiscalCompliance(
    formatType: print_format_type_enum,
    definition: PrintFormatDefinition,
  ): void {
    if (!FISCAL_FORMATS.has(formatType as string)) {
      // Los formatos no fiscales no tienen restricciones DIAN obligatorias.
      // Antes de B.6 había dos comparaciones explícitas
      // (`formatType !== 'fiscal_electronic_invoice' && ... !== 'fiscal_credit_note'`);
      // ahora la guarda es declarativa para que añadir el undécimo formato
      // (dispatch_ticket) no requiera tocar este archivo.
      return;
    }

    const missing = this.fiscalMissing(definition);
    if (!missing) return;
    if (missing.kind === 'definition') {
      throw new VendixHttpException(
        ErrorCodes.PRINT_FISCAL_STRUCTURE_VIOLATION_001,
        'La definición del formato fiscal no puede ser nula.',
      );
    }
    throw new VendixHttpException(
      ErrorCodes.PRINT_FISCAL_STRUCTURE_VIOLATION_001,
      missing.kind === 'tokens'
        ? `La plantilla custom fiscal debe incluir obligatoriamente los siguientes elementos DIAN: ${missing.items.join(', ')}.`
        : `El formato fiscal no puede omitir las siguientes secciones exigidas por la DIAN: ${missing.items.join(', ')}.`,
    );
  }

  /**
   * What a fiscal definition lacks: the DIAN tokens of a custom template, or
   * the required sections of a structured one (null when nothing is missing).
   */
  private fiscalMissing(
    definition: PrintFormatDefinition | null | undefined,
  ): { kind: 'definition' } | { kind: 'tokens' | 'sections'; items: string[] } | null {
    if (!definition) return { kind: 'definition' };

    // Si usa plantilla custom, debe contener tokens indispensables de DIAN
    if (definition.custom_template && definition.custom_template.trim().length > 0) {
      const template = definition.custom_template;
      const missingTokens: string[] = [];

      if (!template.includes('fiscal.cufe') && !template.includes('fiscal.cude')) {
        missingTokens.push('{{fiscal.cufe}} o {{fiscal.cude}}');
      }
      if (!template.includes('fiscal.qr_code_png_base64') && !template.includes('fiscal.qr_code_content')) {
        missingTokens.push('{{fiscal.qr_code_png_base64}}');
      }
      if (!template.includes('store.tax_id')) {
        missingTokens.push('{{store.tax_id}} (NIT Emisor)');
      }
      return missingTokens.length > 0 ? { kind: 'tokens', items: missingTokens } : null;
    }

    // Si usa definición estructurada, verificar presencia y activación de secciones obligatorias
    const sections = definition.sections || [];
    const enabledSectionTypes = new Set(
      sections.filter((s) => s.enabled).map((s) => s.type),
    );

    const missingSectionTypes: string[] = [];

    if (!enabledSectionTypes.has('fiscal_header') && !enabledSectionTypes.has('header')) {
      missingSectionTypes.push('Cabecera Fiscal (Datos del Emisor)');
    }
    if (!enabledSectionTypes.has('fiscal_cufe_box') && !enabledSectionTypes.has('document_info')) {
      missingSectionTypes.push('Bloque de CUFE / CUDE');
    }
    if (!enabledSectionTypes.has('fiscal_qr_section')) {
      missingSectionTypes.push('Código QR de Validación DIAN');
    }
    if (!enabledSectionTypes.has('items_table')) {
      missingSectionTypes.push('Tabla de Ítems / Bienes y Servicios');
    }
    if (!enabledSectionTypes.has('totals_summary')) {
      missingSectionTypes.push('Resumen de Totales e Impuestos');
    }

    return missingSectionTypes.length > 0 ? { kind: 'sections', items: missingSectionTypes } : null;
  }

  /**
   * QUI-1199 · Every save rule a definition breaks, one id per rule (the
   * missing DIAN token or section, the ticket's legend). Saving compares these
   * sets, not the error text: fixing one of two missing sections changes the
   * message but is not worse than what was stored.
   */
  saveComplianceViolations(
    formatType: print_format_type_enum,
    definition: PrintFormatDefinition | null | undefined,
  ): string[] {
    const violations: string[] = [];
    if (FISCAL_FORMATS.has(formatType as string)) {
      const missing = this.fiscalMissing(definition);
      if (missing?.kind === 'definition') violations.push('definition');
      else if (missing) violations.push(...missing.items.map((item) => `${missing.kind}:${item}`));
      violations.push(...this.fiscalImageViolations(definition).map((violation) => violation.rule));
    }
    if ((formatType as string) === 'pos_sale_ticket' && definition && !this.hasTicketDisclaimer(definition)) {
      violations.push('ticket_disclaimer');
    }
    return violations;
  }

  /**
   * QUI-1200 (S5, D10) · Image rules of a fiscal format, one rule id each:
   * an inline image between the mandatory fiscal sections (it would move the
   * CUFE or the QR) and a watermark above 15 % (it would cover them).
   */
  private fiscalImageViolations(
    definition: PrintFormatDefinition | null | undefined,
  ): Array<{ rule: string; message: string }> {
    if (!definition) return [];
    const violations = fiscalMisplacedImageSectionIds(definition).map((id) => ({
      rule: `image_between:${id}`,
      message: FISCAL_IMAGE_BETWEEN_MESSAGE,
    }));
    if (fiscalWatermarkTooOpaque(definition)) {
      violations.push({ rule: 'watermark_opacity', message: FISCAL_WATERMARK_OPACITY_MESSAGE });
    }
    return violations;
  }

  /** The POS ticket declares it is not an electronic invoice (see `assertSaveCompliance`). */
  private hasTicketDisclaimer(definition: PrintFormatDefinition): boolean {
    const customTemplate = definition?.custom_template;
    const usesCustomTemplate = typeof customTemplate === 'string' && customTemplate.trim().length > 0;
    // QUI-1199 (E-P2, D12): `{{ document.non_fiscal_disclaimer }}` con espacios
    // es la misma variable para el compilador; exigir la forma compacta
    // bloqueaba guardar tickets cuya leyenda se insertó desde el editor.
    const hasToken =
      usesCustomTemplate && /\{\{\s*document\.non_fiscal_disclaimer\s*\}\}/.test(customTemplate);
    const hasStructuredDisclaimer =
      !usesCustomTemplate &&
      (definition?.sections ?? []).some(
        (section) =>
          section?.type === 'footer' &&
          section.enabled === true &&
          (section.fields ?? []).some(
            (field) => field?.id === 'f_disclaimer' && field?.enabled === true,
          ),
      );
    return hasToken || hasStructuredDisclaimer;
  }

  /**
   * CP-853-fix (paso 2): validación exigida SOLO al guardar (Hub y biblioteca
   * de plantillas), nunca al imprimir. Compone la validación fiscal DIAN
   * (`assertFiscalCompliance`) más la regla de la leyenda no fiscal del
   * `pos_sale_ticket`, que antes vivía dentro de `assertFiscalCompliance` y
   * bloqueaba la impresión de overrides guardados antes de que la regla
   * existiera. Usada por `print-formats.service.ts` en create/update.
   */
  assertSaveCompliance(
    formatType: print_format_type_enum,
    definition: PrintFormatDefinition,
  ): void {
    // QUI-1200 (D10): images first, so a format whose stored sections predate
    // a DIAN rule (accepted as "no worse") still reports a new image problem
    // with its own message.
    if (FISCAL_FORMATS.has(formatType as string)) {
      const [imageViolation] = this.fiscalImageViolations(definition);
      if (imageViolation) {
        throw new VendixHttpException(ErrorCodes.PRINT_FISCAL_STRUCTURE_VIOLATION_001, imageViolation.message);
      }
    }
    this.assertFiscalCompliance(formatType, definition);

    // Tiquete POS: la leyenda no fiscal es obligatoria (espejo del requisito
    // CUFE/QR en formatos fiscales). Estructurada: campo `f_disclaimer`
    // habilitado en el footer; custom: substring del token. Cualquier otro
    // formato no fiscal sigue pasando sin chequeos (B.6 intacto).
    if ((formatType as string) === 'pos_sale_ticket') {
      if (!this.hasTicketDisclaimer(definition)) {
        throw new VendixHttpException(
          // Código propio (no el 001 fiscal): el invariante B.6 reserva
          // PRINT_FISCAL_STRUCTURE_VIOLATION_001 a formatos fiscales.
          ErrorCodes.PRINT_TICKET_DISCLAIMER_REQUIRED_001,
          'El Ticket de Venta POS debe declarar que no es factura electrónica: ' +
            'incluya el campo "Leyenda No Fiscal" habilitado en el pie, o el token ' +
            '{{document.non_fiscal_disclaimer}} en plantillas personalizadas.',
        );
      }
    }
  }
}
