import { sanitizeEmailHtml } from './email-html-sanitizer';

const EXECUTABLE = /<svg|<script|<iframe|\son[a-z]+\s*=|javascript:|jav&#x61;script/i;

describe('sanitizeEmailHtml (QUI-1131)', () => {
  it.each([
    ['<svg/onload=alert(1)>', ''],
    ['<img src="x"/onerror=alert(1)>', '<img src="x">'],
    ['<a href=javascript:alert(1)>a</a>', '<a href="#">a</a>'],
    ['<a href="jav&#x61;script:alert(1)">a</a>', '<a href="#">a</a>'],
    ['<a href="java&Tab;script:alert(1)">a</a>', '<a href="#">a</a>'],
    ['<a href=" JaVaScRiPt&colon;alert(1)">a</a>', '<a href="#">a</a>'],
    ['<img src=x onerror="alert(1)" onload=\'y\'>', '<img src="x">'],
    ['<IMG SRC=x ONERROR=alert(1)>', '<img src="x">'],
    // A variable whose fallback, or the text after it, is a script URL.
    ['<a href="{{x.y|javascript:alert(document.domain)}}">Ver</a>', '<a href="#">Ver</a>'],
    ['<a href="{{x.y}}javascript:alert(1)">Ver</a>', '<a href="#">Ver</a>'],
    ['<a href="{{x.y|jav&#x61;script:alert(1)}}">Ver</a>', '<a href="#">Ver</a>'],
    ['<img src="{{x.y|data:text/html,a}}">', '<img src="#">'],
  ])('neutralizes %s', (payload, expected) => {
    const clean = sanitizeEmailHtml(payload);
    expect(clean).toBe(expected);
    expect(clean).not.toMatch(EXECUTABLE);
  });

  it('removes dangerous containers with their content and unknown tags', () => {
    expect(
      sanitizeEmailHtml(
        '<p>a</p><script>alert(1)</script><iframe src="x"></iframe><object data="x"></object><embed src="x"><base href="https://evil"><meta http-equiv="refresh" content="0;url=x"><img srcdoc="x" src="y"><form action="x"><input value="v"></form>',
      ),
    ).toBe('<p>a</p><img src="y">');
  });

  it('never lets removed pieces join into new markup', () => {
    const clean = sanitizeEmailHtml(
      '<<script>x</script>img src=x onerror=alert(1)>',
    );
    expect(clean).toBe('&lt;img src=x onerror=alert(1)>');
    expect(clean).not.toMatch(/<img/);
  });

  it('closes <style> where the browser closes it', () => {
    const clean = sanitizeEmailHtml(
      `<style>a{color:red}</style ><p title="</style><img src=x onerror=alert(1)>">t</p>`,
    );
    expect(clean).toBe(
      '<style>a{color:red}</style><p title="</style><img src=x onerror=alert(1)>">t</p>',
    );
  });

  it('keeps legitimate text that looks like a handler', () => {
    expect(sanitizeEmailHtml('<p>Compra online = ahorro</p>')).toBe(
      '<p>Compra online = ahorro</p>',
    );
    expect(sanitizeEmailHtml('<p>2 < 3 y 5 > 4</p>')).toBe('<p>2 &lt; 3 y 5 > 4</p>');
  });

  it('keeps the email-safe markup, variables, comments and safe links intact', () => {
    const html =
      '<!DOCTYPE html>\n<html lang="es"><head><meta charset="utf-8"><title>{{store.name}}</title></head>' +
      '<body style="margin:0;"><!--[if mso]><table><tr><td><![endif]-->' +
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>' +
      '<td data-vx-content="true" align="center" style="padding:24px;">' +
      '<img src="{{store.logo_url}}" alt="{{store.name}}" width="160">' +
      '<a href="{{store.website}}" target="_blank">Ver</a> ' +
      '<a href="https://x.co/?a=1&amp;b=2">x</a> <a href="mailto:a@b.co">m</a>' +
      '<img src="organizations/demo-1/stores/t-2/a.png"><img src="data:image/png;base64,AAA=">' +
      '</td></tr></table></body></html>';
    expect(sanitizeEmailHtml(html)).toBe(html);
  });

  it('keeps variable URLs with a safe fallback or a path after them', () => {
    const html =
      '<a href="{{store.website|https://vendix.com}}">a</a>' +
      '<a href="{{store.website}}/promo?c={{promotion.code}}">b</a>' +
      '<img src="{{product.image_url|data:image/png;base64,AAA=}}">';
    expect(sanitizeEmailHtml(html)).toBe(html);
  });

  it('drops CSS that browsers once executed', () => {
    expect(
      sanitizeEmailHtml('<p style="width:expression(alert(1))">a</p>'),
    ).toBe('<p>a</p>');
  });
});
