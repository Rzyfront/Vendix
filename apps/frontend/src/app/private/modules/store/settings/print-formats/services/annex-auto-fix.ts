import type {
  PrintAnnexValidationRule,
  PrintCompanyField,
  PrintFormatDefinition,
  PrintFormatType,
} from '../../../../../../core/models/print-formats.model';

const DISCLAIMER_KEY = 'document.non_fiscal_disclaimer';

/**
 * «Corregir» of a rule of the DIAN Anexo Técnico panel: turns on what the
 * rule asks for (section, field, column or company field) or, for the POS
 * ticket, puts the «Leyenda No Fiscal» back in its footer. Pure: returns a
 * new definition, or null when the rule does not apply to this format.
 */
export function applyAnnexAutoFix(
  definition: PrintFormatDefinition,
  formatType: PrintFormatType,
  rule: PrintAnnexValidationRule,
): PrintFormatDefinition | null {
  const next = JSON.parse(JSON.stringify(definition)) as PrintFormatDefinition;

  if (rule.id === 'pos_non_fiscal_disclaimer') {
    if (formatType !== 'pos_sale_ticket') return null;
    if (next.custom_template?.trim()) {
      if (!next.custom_template.includes(`{{${DISCLAIMER_KEY}}}`)) {
        next.custom_template = `${next.custom_template}\n<p>{{${DISCLAIMER_KEY}}}</p>`;
      }
      return next;
    }
    ensurePosDisclaimerFooter(next);
    return next;
  }

  const fix = rule.fixAction;
  if (fix?.sectionId) {
    const sectionId = fix.sectionId.replace('sec_', '');
    const section = next.sections?.find((s) => s.id === sectionId || s.id === fix.sectionId);
    if (section) {
      section.enabled = true;
      if (fix.fieldKey) {
        const field = section.fields?.find((f) => f.id === fix.fieldKey || f.key === fix.fieldKey);
        if (field) field.enabled = true;
      }
    }
  }

  if (fix?.columnKey) {
    const columnKey = fix.columnKey.replace('col_', '');
    const column = next.columns?.find((c) => c.id === columnKey || c.key === columnKey || c.id === fix.columnKey);
    if (column) column.enabled = true;
  }

  if (fix?.companyFieldKey) {
    const key = fix.companyFieldKey;
    const fields = [...(next.company_block?.fields ?? [])];
    const index = fields.findIndex((f) => f.key === key);
    if (index >= 0) fields[index] = { ...fields[index], enabled: true };
    else fields.push({ key, enabled: true } as PrintCompanyField);
    next.company_block = { fields };
  }

  return next;
}

/** Footer of the structured POS ticket, enabled and with the disclaimer field (CP-853). */
function ensurePosDisclaimerFooter(next: PrintFormatDefinition): void {
  const sections = [...(next.sections ?? [])];
  let footer = sections.find((section) => section.type === 'footer');
  if (!footer) {
    const occupied = new Set(sections.map((section) => section.id));
    let footerId = 'sec_footer';
    for (let suffix = 2; occupied.has(footerId); suffix += 1) footerId = `sec_footer_${suffix}`;
    footer = {
      id: footerId,
      type: 'footer',
      title: 'Pie de Ticket',
      enabled: true,
      order: sections.reduce((max, section) => Math.max(max, section.order ?? 0), -1) + 1,
      fields: [],
    };
    sections.push(footer);
  }

  footer.enabled = true;
  const fields = [...(footer.fields ?? [])];
  const disclaimer =
    fields.find((field) => field.id === 'f_disclaimer') ?? fields.find((field) => field.key === DISCLAIMER_KEY);
  if (disclaimer) {
    disclaimer.id = 'f_disclaimer';
    disclaimer.key = DISCLAIMER_KEY;
    disclaimer.label = 'Leyenda No Fiscal';
    disclaimer.format = 'text';
    disclaimer.enabled = true;
    disclaimer.position = 'center';
  } else {
    fields.push({
      id: 'f_disclaimer',
      key: DISCLAIMER_KEY,
      label: 'Leyenda No Fiscal',
      format: 'text',
      position: 'center',
      enabled: true,
    });
  }
  footer.fields = fields;
  next.sections = sections;
}
