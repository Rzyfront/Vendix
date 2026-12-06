import {
  EMAIL_TEMPLATE_VARIABLE_GROUPS,
  buildSampleEmailTemplateData,
  extractEmailTemplateVariables,
  renderEmailTemplate,
  renderEmailTemplateText,
} from './email-template-variables';

describe('email template variables (QUI-1131)', () => {
  it('replaces customer, order and promotion variables with real data', () => {
    const rendered = renderEmailTemplate(
      {
        subject: 'Hola {{customer.first_name}}',
        body_html:
          '<p>Tu orden {{order.number}} por {{order.total}}. Código {{promotion.code}}</p>',
      },
      {
        customer: { first_name: 'Ana' },
        order: { number: 'ORD-9', total: '$ 10.000' },
        promotion: { code: 'VIP10' },
      },
    );

    expect(rendered.subject).toBe('Hola Ana');
    expect(rendered.body_html).toBe(
      '<p>Tu orden ORD-9 por $ 10.000. Código VIP10</p>',
    );
  });

  it('uses the inline fallback, then the catalog fallback, for a missing value', () => {
    expect(
      renderEmailTemplateText('Hola {{customer.first_name|amigo}}', {}),
    ).toBe('Hola amigo');
    expect(renderEmailTemplateText('Hola {{customer.first_name}}', {})).toBe(
      'Hola cliente',
    );
    expect(
      renderEmailTemplateText('Hola {{ customer.first_name | amigo }}', {
        customer: { first_name: '   ' },
      }),
    ).toBe('Hola amigo');
  });

  it('never leaks the technical name of an unknown variable', () => {
    const text = renderEmailTemplateText('A{{foo.bar}}B{{ nope }}C', {});
    expect(text).toBe('ABC');
    expect(text).not.toContain('foo');
  });

  it('escapes values inside the HTML body but not in the subject', () => {
    const rendered = renderEmailTemplate(
      {
        subject: '{{customer.first_name}}',
        body_html: '<b>{{customer.first_name}}</b>',
      },
      { customer: { first_name: '<Ana & Co>' } },
    );
    expect(rendered.subject).toBe('<Ana & Co>');
    expect(rendered.body_html).toBe('<b>&lt;Ana &amp; Co&gt;</b>');
  });

  it('keeps resolving flat legacy keys', () => {
    expect(
      renderEmailTemplateText('{{customer_name}}', { customer_name: 'Luis' }),
    ).toBe('Luis');
  });

  it('builds sample data for every catalog variable', () => {
    const sample = buildSampleEmailTemplateData();
    for (const group of EMAIL_TEMPLATE_VARIABLE_GROUPS) {
      for (const variable of group.variables) {
        expect(renderEmailTemplateText(`{{${variable.key}}}`, sample)).toBe(
          variable.sample,
        );
      }
    }
  });

  it('extracts the variables a template uses', () => {
    expect(
      extractEmailTemplateVariables(
        '{{customer.first_name}} {{order.total|0}} {{customer.first_name}}',
      ),
    ).toEqual(['customer.first_name', 'order.total']);
  });
});
