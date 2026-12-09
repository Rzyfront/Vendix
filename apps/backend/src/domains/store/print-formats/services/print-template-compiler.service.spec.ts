import { Test, TestingModule } from '@nestjs/testing';
import { PrintTemplateCompilerService, removeClosedElements } from './print-template-compiler.service';
import { VendixHttpException } from 'src/common/errors';
import { formatTicketLineAddOns } from '../providers/pos-sale-ticket.provider';

describe('PrintTemplateCompilerService', () => {
  let service: PrintTemplateCompilerService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [PrintTemplateCompilerService],
    }).compile();

    service = module.get<PrintTemplateCompilerService>(PrintTemplateCompilerService);
  });

  it('should compile simple variable tokens', () => {
    const template = '<h1>{{store.name}}</h1><p>Doc: #{{document.number}}</p>';
    const data = {
      store: { name: 'Mi Tienda' },
      document: { number: '1234' },
    };

    const res = service.compile(template, data);
    expect(res.compiled).toBe('<h1>Mi Tienda</h1><p>Doc: #1234</p>');
    expect(res.usedTokens).toContain('store.name');
    expect(res.usedTokens).toContain('document.number');
  });

  it('should escape HTML to prevent XSS attacks in standard tokens', () => {
    const template = '<div>{{customer.name}}</div>';
    const data = {
      customer: { name: '<script>alert("hack")</script>' },
    };

    const res = service.compile(template, data);
    expect(res.compiled).toBe('<div>&lt;script&gt;alert(&quot;hack&quot;)&lt;/script&gt;</div>');
  });

  it('should handle format helper {{money path}}', () => {
    const template = '<span>Total: {{money totals.grand_total}}</span>';
    const data = {
      totals: { grand_total: 50000 },
    };

    const res = service.compile(template, data);
    expect(res.compiled).toContain('$50.000');
  });

  /**
   * Step 8 (order-truth-and-invoice-tz-plan.md) — `{{date path}}` usaba
   * `toLocaleDateString('es-CO')` sin zona, que formatea con la del
   * CONTENEDOR (siempre UTC en producción), no con la de la tienda. Un
   * `compile()` sin `tz` explícita sigue viendo el default
   * (`DEFAULT_STORE_TIMEZONE` = America/Bogota); pasando una zona distinta
   * el resultado cambia, lo que prueba que el parámetro sí se usa.
   */
  it('should format {{date path}} in the store timezone, not the container UTC', () => {
    const template = '<span>{{date document.date}}</span>';
    // 02:30 UTC del 26-sep = 21:30 del 25-sep en Bogotá (UTC-5).
    const data = { document: { date: '2026-09-26T02:30:00.000Z' } };

    const default_tz_result = service.compile(template, data);
    expect(default_tz_result.compiled).toBe('<span>25/09/2026</span>');

    const explicit_bogota = service.compile(template, data, 'dummy', 'America/Bogota');
    expect(explicit_bogota.compiled).toBe('<span>25/09/2026</span>');

    // Misma fecha, otra zona (UTC+9): ya es 26-sep ahí.
    const tokyo_result = service.compile(template, data, 'dummy', 'Asia/Tokyo');
    expect(tokyo_result.compiled).toBe('<span>26/09/2026</span>');
  });

  it('should handle {{#if condition}} blocks correctly', () => {
    const template = '{{#if customer.tax_id}}NIT: {{customer.tax_id}}{{else}}Consumidor Final{{/if}}';
    const dataWithNit = { customer: { tax_id: '900123' } };
    const dataWithoutNit = { customer: { tax_id: '' } };

    expect(service.compile(template, dataWithNit).compiled).toBe('NIT: 900123');
    expect(service.compile(template, dataWithoutNit).compiled).toBe('Consumidor Final');
  });

  it('should handle {{#each items}} loop blocks', () => {
    const template = '<ul>{{#each items}}<li>{{@number}}. {{product_name}} - {{money total_price}}</li>{{/each}}</ul>';
    const data = {
      items: [
        { product_name: 'Item A', total_price: 10000 },
        { product_name: 'Item B', total_price: 20000 },
      ],
    };

    const res = service.compile(template, data);
    expect(res.compiled).toContain('1. Item A - $10.000');
    expect(res.compiled).toContain('2. Item B - $20.000');
  });

  it('should throw VendixHttpException on syntax errors', () => {
    const badTemplate = '<div>{{#if user.name}}Hola {{user.name}}</div>'; // unclosed if
    expect(() => service.compile(badTemplate, {})).toThrow(VendixHttpException);
  });
  // E-P1 (QUI-1199): el editor históricamente insertaba `{{ ruta }}` con
  // espacios y el compilador solo reconocía la forma compacta, así que el
  // ticket imprimía la variable literal. Toda forma acepta espacios.
  describe('tokens con espacios dentro de las llaves (E-P1)', () => {
    const data = {
      store: { name: 'Mi Tienda' },
      totals: { grand_total: 15000 },
      logo: '<img src="x.png">',
      items: [{ product_name: 'Item A' }, { product_name: 'Item B' }],
      show: true,
    };

    it('r8 H8 · una plantilla guardada con «{{ #if x }}» sin cerrar sigue imprimiendo como antes (el bloque sale como texto)', () => {
      const res = service.compile('<p>{{ #if show }}Hola {{store.name}}</p>', data);
      expect(res.compiled).toBe('<p>{{ #if show }}Hola Mi Tienda</p>');
    });

    it('r9 H1 · una plantilla heredada imprime byte a byte como develop: el «{{ #if }}» con espacios no se come el «{{/if}}» de otro bloque', () => {
      const tpl = '<p>{{ #if show }}Hola {{#if store.name}}{{store.name}}{{/if}} {{ store.name }}</p>';
      expect(service.compile(tpl, data).compiled).toBe('<p>{{ #if show }}Hola Mi Tienda {{ store.name }}</p>');
    });

    it('r9 H1 · miles de aperturas con espacios sin cerrar compilan en tiempo lineal', () => {
      const tpl = '{{ #if a }}x{{ #each a }}y'.repeat(4000);
      const started = Date.now();
      const res = service.compile(tpl, data);
      expect(Date.now() - started).toBeLessThan(500);
      expect(res.compiled).toBe(tpl);
    });

    it('r11 H1 · un «{{#if}}» de 100 000 espacios sin condición compila en menos de 200 ms y sale como texto', () => {
      const tpl = '{{#if ' + ' '.repeat(100_000) + '}}x{{/if}}';
      const started = Date.now();
      const res = service.compile(tpl, data);
      expect(Date.now() - started).toBeLessThan(200);
      expect(res.compiled).toBe(tpl);
    });

    it('r11 H1 · validateSyntax cuenta en tiempo lineal las aperturas de 100 000 espacios sin cerrar', () => {
      const started = Date.now();
      const result = service.validateSyntax('{{#if ' + ' '.repeat(100_000) + '{{#each ' + ' '.repeat(100_000));
      expect(Date.now() - started).toBeLessThan(200);
      expect(result.valid).toBe(false);
    });

    it('r11 H1 · la condición se lee igual que antes: «!x», «! x» y «x» con espacios', () => {
      expect(service.compile('{{#if ! show }}A{{else}}B{{/if}}|{{ #if  !show}}C{{/if}}|{{#if store.name }}D{{/if}}', data).compiled).toBe(
        'B||D',
      );
    });

    it('r8 H8 · lo que ya fallaba antes sigue fallando: «{{#if}}» compacto sin cerrar', () => {
      expect(() => service.compile('<p>{{#if show}}Hola</p>', data)).toThrow(VendixHttpException);
    });

    it('resuelve un token simple con espacios', () => {
      const res = service.compile('<b>{{ store.name }}</b>', data);
      expect(res.compiled).toBe('<b>Mi Tienda</b>');
      expect(res.usedTokens).toContain('store.name');
    });

    it('resuelve un helper con espacios', () => {
      const res = service.compile('{{ money totals.grand_total }}', data);
      expect(res.compiled).toBe('$15.000');
    });

    it('resuelve la triple llave con espacios', () => {
      const res = service.compile('{{{ logo }}}', data);
      expect(res.compiled).toBe('<img src="x.png">');
    });

    it('resuelve bloques #if/else con espacios', () => {
      const tpl = '{{ #if show }}SI{{ else }}NO{{ /if }}|{{#if !show}}A{{else}}B{{/if}}';
      expect(service.compile(tpl, data).compiled).toBe('SI|B');
    });

    it('resuelve bloques #each con espacios', () => {
      const tpl = '{{ #each items }}[{{ product_name }}]{{ /each }}';
      expect(service.compile(tpl, data).compiled).toBe('[Item A][Item B]');
    });

    it('D95 (r1 H11): cambio visible intencional — {{ ruta }} con espacios imprime el dato, ya no el texto literal', () => {
      // Before QUI-1199 these tags were left in the output as written. Templates
      // that carry them now print the value / pick the branch; declared in the PR.
      const out = service.compile('{{ document.number }}|{{#if document.number }}SI{{/if}}|{{ upper store.name }}', {
        document: { number: 'POS-1' },
        store: { name: 'tienda' },
      });
      expect(out.compiled).toBe('POS-1|SI|TIENDA');
      expect(out.compiled).not.toContain('{{');
    });

    it('la forma compacta sigue produciendo exactamente lo mismo', () => {
      const compact = service.compile('{{store.name}}-{{money totals.grand_total}}', data);
      const spaced = service.compile('{{ store.name }}-{{ money totals.grand_total }}', data);
      expect(spaced.compiled).toBe(compact.compiled);
    });
  });

  describe('r8 H15 · iframe/object removal is linear and removes the same as the lazy regex', () => {
    const lazy = (html: string) => html.replace(/<(iframe|object)\b[\s\S]*?<\/\1\s*>/gi, '');

    it.each([
      '<p>a</p><iframe src="x">inside</iframe><p>b</p>',
      '<IFRAME>x</iframe ><object>y</OBJECT>z',
      '<iframe>a<iframe>b</iframe>c</iframe>d',
      '<iframe>a<object>b</iframe>c</object>d',
      '<object>a<iframe>b</object>c</iframe>d',
      '<iframe>open only',
      '<iframe>x</iframe><iframe>never closed',
      '<iframes>not an iframe</iframe>',
      '</iframe><iframe>a</iframe>',
      'no tags at all',
    ])('%s', (html) => {
      expect(removeClosedElements(html)).toBe(lazy(html));
    });

    it('a large template full of unclosed <iframe does not block', () => {
      const html = `${'<iframe a>'.repeat(40_000)}</object>`;
      const started = Date.now();
      expect(removeClosedElements(html)).toBe(html);
      expect(Date.now() - started).toBeLessThan(1000);
    });
  });

  describe('sanitization of the compiled HTML (r2 H11, D107)', () => {
    const compile = (template: string) => service.compile(template, {}).compiled;

    it.each([
      ['iframe with srcdoc', '<p>a</p><iframe srcdoc="<script>alert(1)</script>"></iframe><p>b</p>', /iframe|srcdoc/i],
      ['iframe left open', '<p>a</p><iframe src="//evil.example/x">', /iframe/i],
      ['object', '<object data="//evil.example/x.swf"><param name="a"></object>', /<object|<param|evil/i],
      ['embed', '<embed src="//evil.example/x">', /<embed|evil/i],
      ['base', '<base href="//evil.example/"><a href="/x">x</a>', /<base|evil/i],
      ['form', '<form action="//evil.example/steal"><input name="a"></form>', /<form|evil/i],
      ['meta refresh', '<meta http-equiv="refresh" content="0;url=//evil.example">', /<meta|evil/i],
      ['link', '<link rel="import" href="//evil.example/x.html">', /<link|evil/i],
      ['tag split to survive one pass', '<scr<script>ipt>alert(1)</script>', /<script|<iframe/i],
      // r9 H13 · SVG animation rewriting href to an encoded javascript: URL.
      ['svg animate', '<svg><a><animate attributeName="href" values="&#106;avascript:alert(1)"/><text>x</text></a></svg>', /<animate|values=/i],
      ['svg set', '<svg><a><set attributeName="href" to="&#x6a;avascript:alert(1)"></set><text>x</text></a></svg>', /<set|to=/i],
      ['svg animateMotion', '<svg><animateMotion attributeName="href" values="javascript:alert(1)"/></svg>', /<animateMotion/i],
      ['uppercase and extra spaces', '<IFRAME  SRC="//evil.example" ></IFRAME >', /iframe|evil/i],
    ])('removes %s', (_name, template, forbidden) => {
      const out = compile(template);
      expect(out).not.toMatch(forbidden);
    });

    it.each([
      ['plain javascript:', '<a href="javascript:alert(1)">x</a>'],
      ['hex entity inside the scheme', '<a href="jav&#x61;script:alert(1)">x</a>'],
      ['decimal entity at the start', '<a href="&#106;avascript:alert(1)">x</a>'],
      ['entity without semicolon', '<a href="&#106avascript:alert(1)">x</a>'],
      ['named entities for colon', '<a href="javascript&colon;alert(1)">x</a>'],
      ['tab inside the scheme', '<a href="java\tscript:alert(1)">x</a>'],
      ['newline entity inside the scheme', '<a href="java&NewLine;script:alert(1)">x</a>'],
      ['uppercase', '<a href="JaVaScRiPt:alert(1)">x</a>'],
      ['vbscript', '<a href="vbscript:msgbox(1)">x</a>'],
      ['data text/html', '<a href="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==">x</a>'],
      ['data text/html entity-encoded', '<a href="&#x64;ata:text/html,<b>x</b>">x</a>'],
      ['unquoted value', '<a href=javascript:alert(1)>x</a>'],
      ['formaction', '<button formaction="javascript:alert(1)">x</button>'],
      ['single quotes', "<a href='jav&#x61;script:alert(1)'>x</a>"],
    ])('drops the dangerous URL: %s', (_name, template) => {
      const out = compile(template);
      expect(out).not.toMatch(/script:/i);
      expect(out).not.toMatch(/data:text\/html/i);
      expect(out).not.toMatch(/href\s*=|formaction\s*=/i);
      expect(out).toContain('x');
    });

    it.each([
      ['after a space', '<img src="a.png" onerror="alert(1)">', '<img src="a.png">'],
      ['after a slash', '<img/onerror=alert(1)>', '<img/>'],
      ['after a quote', '<svg"onload=\'alert(1)\'>', '<svg">'],
      ['srcdoc', '<p srcdoc="x">y</p>', '<p>y</p>'],
    ])('r11 H1 · strips an inline handler %s as before', (_name, template, expected) => {
      expect(compile(template)).toBe(expected);
    });

    it('r11 H1 · long blank stretches and «onon…» text sanitize in linear time', () => {
      const blank = '<p>' + ' '.repeat(100_000) + 'x</p>';
      const onon = '<p>' + 'on'.repeat(50_000) + '</p>';
      const started = Date.now();
      expect(compile(blank)).toBe(blank);
      expect(compile(onon)).toBe(onon);
      expect(Date.now() - started).toBeLessThan(200);
    });

    it('a template with an unclosed <embed> keeps the content that follows', () => {
      const out = compile('<p>a</p><embed src="//evil.example/x"><p>after</p>');
      expect(out).not.toMatch(/<embed|evil/i);
      expect(out).toContain('<p>after</p>');
    });

    it('an unclosed <iframe> or <object> drops only its own tag', () => {
      expect(compile('<p>a</p><iframe src="//evil.example/x"><p>after</p>')).toContain('<p>after</p>');
      expect(compile('<p>a</p><object data="//evil.example/x"><p>after</p>')).toContain('<p>after</p>');
    });

    it('a <form> loses its tags but keeps the printed text', () => {
      expect(compile('<form action="//x.example"><b>Total</b></form>')).toBe('<b>Total</b>');
    });

    it('keeps an https font <link> and a plain <meta>', () => {
      const template =
        '<meta charset="utf-8"><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Roboto"><p>x</p>';
      expect(compile(template)).toBe(template);
    });

    it('drops a <link> with another rel or a href that is not a remote stylesheet (r5 H21 keeps http and //)', () => {
      expect(compile('<link rel="import" href="https://a.example/x"><p>x</p>')).toBe('<p>x</p>');
      expect(compile('<link rel="stylesheet" href="ftp://a.example/x.css"><p>x</p>')).toBe('<p>x</p>');
    });

    it('keeps what legitimate templates use', () => {
      const template =
        '<div style="color:red"><a href="https://vendix.example/x?a=1&amp;b=2">link</a><img src="data:image/png;base64,iVBORw0KGgo=" alt="logo"><a href="mailto:a@b.co">m</a></div>';
      expect(compile(template)).toBe(template);
    });
  });

  describe('r5 H12 · adiciones con los datos reales del provider', () => {
    const addons = formatTicketLineAddOns([
      { option_name: 'Papas', note: 'sin sal' },
      { option_name: 'Queso', note: '' },
    ]);

    it('{{addons}} imprime los nombres con su nota, nunca [object Object]', () => {
      const out = service.compile('{{#each items}}<i>{{addons}}</i>{{/each}}', { items: [{ addons }] }).compiled;
      expect(out).toBe('<i>Papas — sin sal, Queso</i>');
      expect(out).not.toContain('[object Object]');
    });

    it('sin adiciones queda vacío y {{#if}} sigue sirviendo', () => {
      const none = formatTicketLineAddOns([]);
      expect(service.compile('{{#each items}}[{{addons}}]{{/each}}', { items: [{ addons: none }] }).compiled).toBe('[]');
      expect(service.compile('{{#if addons}}+{{/if}}', { addons }).compiled).toBe('+');
    });

    it('una lista de textos y un número se imprimen como antes', () => {
      expect(service.compile('{{m}} {{n}}', { m: ['a', 'b'], n: 3 }).compiled).toBe('a,b 3');
    });
  });

  describe('r5 H21 · hojas de estilo y separadores de atributo', () => {
    const compile = (template: string) => service.compile(template, {}).compiled;

    it('conserva <link rel=stylesheet> con https, http y // (no ejecutan código)', () => {
      for (const href of ['https://fonts.example/a.css', 'http://fonts.example/a.css', '//fonts.example/a.css']) {
        const link = `<link rel="stylesheet" href="${href}">`;
        expect(compile(link)).toBe(link);
      }
    });

    it('sigue quitando un link que no es hoja de estilo o que no es remoto', () => {
      expect(compile('<link rel="preload" href="https://x.example/a.js">')).toBe('');
      expect(compile('<link rel="stylesheet" href="javascript:alert(1)">')).toBe('');
      expect(compile('<link rel="stylesheet" href="/local.css">')).toBe('');
    });

    it('limpia una URL peligrosa aunque el atributo siga a una barra: <a/href=javascript:…>', () => {
      expect(compile('<a/href="javascript:alert(1)">x</a>')).not.toContain('javascript');
      expect(compile('<img/src=javascript:alert(1)>')).not.toContain('javascript');
    });
  });
});
