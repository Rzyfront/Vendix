import { Injectable } from '@nestjs/common';
import { print_format_type_enum } from '@prisma/client';
import { PrintFormatsService } from '../../print-formats/services/print-formats.service';
import {
  buildEmailVariableCatalog,
  buildWhatsappVariableCatalog,
  type MessageVariableScope,
} from './message-variables.catalog';
import {
  capIssues,
  findInvalidEmailVariables,
  findInvalidPrintDefinitionVariables,
  findInvalidPrintVariables,
  findInvalidWhatsappBindings,
  markLegacyIssues,
} from './template-variables.validator';
import type {
  TemplateTextField,
  TemplateVariableCatalog,
  TemplateVariableIssue,
} from './template-variables.types';
import type {
  QueryTemplateVariablesDto,
  ValidateTemplateVariablesDto,
} from './template-variables.dto';

/**
 * QUI-1199 (S7, D11) · Single source of the template variables of the three
 * channels. The editors download this catalog and run the same rules the
 * services apply when saving, so what the editor marks is exactly what the
 * save rejects.
 */
@Injectable()
export class TemplateVariablesCatalogService {
  constructor(private readonly printFormats: PrintFormatsService) {}

  getCatalog(query: QueryTemplateVariablesDto): TemplateVariableCatalog {
    switch (query.channel) {
      case 'print':
        return this.printFormats.getVariableCatalog(query.format_type as print_format_type_enum);
      case 'email':
        return buildEmailVariableCatalog(query.scope as MessageVariableScope | undefined);
      case 'whatsapp':
        return buildWhatsappVariableCatalog(query.scope as MessageVariableScope | undefined);
    }
  }

  /**
   * `valid` is true when nothing NEW is invalid. With a `baseline` (the saved
   * content the editor opened), invalid variables already there are returned
   * with `legacy: true` and do not count (H10).
   */
  validate(dto: ValidateTemplateVariablesDto): { valid: boolean; issues: TemplateVariableIssue[]; issues_total: number } {
    const found = this.findIssues(dto, dto);
    const issues = dto.baseline ? markLegacyIssues(found, this.findIssues(dto, dto.baseline)) : found;
    return { valid: !issues.some((item) => !item.legacy), ...capIssues(issues) };
  }

  private findIssues(
    dto: ValidateTemplateVariablesDto,
    content: { texts?: TemplateTextField[]; definition?: Record<string, unknown>; bindings?: { field: string; token: string }[] },
  ): TemplateVariableIssue[] {
    const texts = content.texts ?? [];
    switch (dto.channel) {
      case 'print': {
        const catalog = this.printFormats.getVariableCatalog(dto.format_type as print_format_type_enum);
        return [
          ...findInvalidPrintDefinitionVariables(catalog, content.definition),
          ...texts.flatMap(({ field, text }) => findInvalidPrintVariables(catalog, field, text)),
        ];
      }
      // r4 H13 · with the use known, a variable it never fills is reported too.
      case 'email':
        return findInvalidEmailVariables(texts, dto.scope as MessageVariableScope | undefined);
      case 'whatsapp':
        return findInvalidWhatsappBindings(content.bindings ?? [], dto.scope as MessageVariableScope | undefined);
    }
  }
}
