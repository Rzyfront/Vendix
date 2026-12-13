import { renderEmailTemplate } from './email-template-variables';
import { stripEmailPreheader, withEmailPreheader } from './email-preheader';

describe('email-preheader (QUI-1199 r5)', () => {
  it('H16 · el texto alternativo de una variable no se escapa dos veces: la bandeja muestra «Ana & Luis»', () => {
    const stored = withEmailPreheader('<body><p>x</p></body>', 'Hola {{customer.first_name|Ana & Luis}} <hoy>');
    const sent = renderEmailTemplate({ subject: 's', body_html: stored }, {}).body_html;
    expect(sent).toContain('Hola Ana &amp; Luis &lt;hoy&gt;');
    expect(sent).not.toContain('&amp;amp;');
  });

  it('el texto fuera de variables se sigue escapando al guardar', () => {
    expect(withEmailPreheader('<body></body>', 'a < b & c')).toContain('a &lt; b &amp; c');
  });

  it('NIT · sin <body> la prevista va después del doctype, nunca antes', () => {
    const html = withEmailPreheader('<!DOCTYPE html><html><head><title>t</title></head><div>x</div></html>', 'Prevista');
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html.indexOf('vendix-preheader')).toBeGreaterThan(html.indexOf('</head>'));
    expect(stripEmailPreheader(html)).toBe('<!DOCTYPE html><html><head><title>t</title></head><div>x</div></html>');
    expect(withEmailPreheader('<!DOCTYPE html><div>x</div>', 'P').startsWith('<!DOCTYPE html><!--vendix-preheader-->')).toBe(true);
  });

  it('un fragmento sin etiquetas de documento lleva la prevista al inicio, y sin prevista no cambia ni un byte', () => {
    expect(withEmailPreheader('<p>x</p>', 'P').startsWith('<!--vendix-preheader-->')).toBe(true);
    expect(withEmailPreheader('<!DOCTYPE html><p>x</p>', '')).toBe('<!DOCTYPE html><p>x</p>');
  });
});
