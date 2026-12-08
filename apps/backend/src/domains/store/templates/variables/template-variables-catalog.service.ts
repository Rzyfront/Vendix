import { Injectable } from '@nestjs/common';
import { print_format_type_enum } from '@prisma/client';
import { PrintFormatsService } from '../../print-formats/services/print-formats.service';
import {
  buildEmailVariableCatalog,
  buildWhatsappVariableCatalog,
  type MessageVariableScope,
} from './message-variables.catalog';
import {
  findInvalidEmailVariables,
  findInvalidPrintDefinitionVariables,
  findInvalidPrintVariables,
  findInvalidWhatsappBindings,
} from './template-variables.validator';
import type {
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

  validate(dto: ValidateTemplateVariablesDto): { valid: boolean; issues: TemplateVariableIssue[] } {
    const issues = this.findIssues(dto);
    return { valid: issues.length === 0, issues };
  }

  private findIssues(dto: ValidateTemplateVariablesDto): TemplateVariableIssue[] {
    const texts = dto.texts ?? [];
    switch (dto.channel) {
      case 'print': {
        const catalog = this.printFormats.getVariableCatalog(dto.format_type as print_format_type_enum);
        return [
          ...findInvalidPrintDefinitionVariables(catalog, dto.definition),
          ...texts.flatMap(({ field, text }) => findInvalidPrintVariables(catalog, field, text)),
        ];
      }
      case 'email':
        return findInvalidEmailVariables(texts);
      case 'whatsapp':
        return findInvalidWhatsappBindings(dto.bindings ?? []);
    }
  }
}
