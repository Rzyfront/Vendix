import {
  EMAIL_BLOCKS,
  appendBlock,
  buildStarterEmailHtml,
  insertAt,
  sanitizeEmailHtml,
  variableToken,
} from './email-template-blocks';

describe('email template blocks (QUI-1131)', () => {
  it('builds every block as script-free tables with inline styles', () => {
    for (const block of EMAIL_BLOCKS) {
      expect(block.html.startsWith('<table role="presentation"')).toBeTrue();
      expect(block.html).not.toContain('<script');
      expect(block.html).not.toMatch(/display:\s*(flex|grid)/);
    }
  });

  it('starts a new template with header, text, button and footer inside a 600 px container', () => {
    const html = buildStarterEmailHtml();
    expect(html).toContain('max-width:600px');
    expect(html).toContain('data-vx-content="true"');
    expect(html).toContain('{{store.logo_url}}');
    expect(html).toContain('{{customer.first_name}}');
    expect(html).toContain('{{extra.current_year}}');
  });

  it('inserts a variable at the caret, replacing the selection', () => {
    expect(insertAt('Hola !', variableToken('customer.first_name'), 5, 5)).toEqual({
      value: 'Hola {{customer.first_name}}!',
      caret: 28,
    });
    expect(insertAt('Hola XX', '{{a}}', 5, 7).value).toBe('Hola {{a}}');
    expect(insertAt('Hola', '{{a}}', null, null).value).toBe('Hola{{a}}');
  });

  it('appends a block inside the content container', () => {
    const html = appendBlock(buildStarterEmailHtml(), '<p id="nuevo">x</p>');
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const container = doc.querySelector('[data-vx-content]');
    expect(container?.lastElementChild?.id).toBe('nuevo');
    expect(html.startsWith('<!DOCTYPE html>')).toBeTrue();
  });

  it('appends a block to the body of a plain fragment', () => {
    const html = appendBlock('<p>hola</p>', '<p id="b">x</p>');
    const doc = new DOMParser().parseFromString(html, 'text/html');
    expect(doc.body.lastElementChild?.id).toBe('b');
  });

  it('strips scripts and inline handlers before the designer renders the HTML', () => {
    const body = (html: string) =>
      new DOMParser().parseFromString(sanitizeEmailHtml(html), 'text/html').body
        .innerHTML;
    expect(body('<p onclick="x()">a</p><script>alert(1)</script>')).toBe('<p>a</p>');
    expect(
      body('<iframe src="x"></iframe><a href="javascript:alert(1)">b</a><base href="y">'),
    ).toBe('<a href="#">b</a>');
  });

  it('neutralizes the regex-bypass payloads', () => {
    const body = (html: string) =>
      new DOMParser().parseFromString(sanitizeEmailHtml(html), 'text/html').body
        .innerHTML;
    expect(body('<svg/onload=alert(1)>')).toBe('');
    expect(body('<img src="x"/onerror=alert(1)>')).toBe('<img src="x">');
    expect(body('<a href=javascript:alert(1)>a</a>')).toBe('<a href="#">a</a>');
    expect(body('<a href="jav&#x61;script:alert(1)">a</a>')).toBe('<a href="#">a</a>');
    expect(body('<p>Compra online = ahorro</p>')).toBe('<p>Compra online = ahorro</p>');
  });

  it('drops a script URL hidden in a variable fallback or after a variable', () => {
    const body = (html: string) =>
      new DOMParser().parseFromString(sanitizeEmailHtml(html), 'text/html').body
        .innerHTML;
    expect(body('<a href="{{x.y|javascript:alert(1)}}">a</a>')).toBe('<a href="#">a</a>');
    expect(body('<a href="{{x.y}}javascript:alert(1)">a</a>')).toBe('<a href="#">a</a>');
    expect(body('<a href="{{store.website}}/promo">a</a>')).toBe(
      '<a href="{{store.website}}/promo">a</a>',
    );
  });

  it('keeps the starter template intact', () => {
    const starter = buildStarterEmailHtml();
    const clean = sanitizeEmailHtml(starter);
    expect(clean).toContain('data-vx-content="true"');
    expect(clean).toContain('src="{{store.logo_url}}"');
    expect(clean).toContain('href="{{store.website}}"');
  });
});
