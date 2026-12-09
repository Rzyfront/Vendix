import { Injectable, Logger } from '@nestjs/common';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import {
  DEFAULT_STORE_TIMEZONE,
  formatStoreDate,
} from '../../../../common/utils/store-timezone.util';

export interface CompilationResult {
  compiled: string;
  usedTokens: string[];
}

/** The tag forms one compilation reads (see `compile`). */
interface TagSyntax {
  each: RegExp;
  if: RegExp;
  raw: RegExp;
  helper: RegExp;
  token: RegExp;
  /** `{{addons}}` prints its names instead of `[object Object]` (QUI-1199). */
  listsAsText: boolean;
}

/**
 * QUI-1199: tags may carry spaces inside the braces (`{{ #if x }}`). No two
 * adjacent quantifiers may match the same spaces (`\s+` then `!?\s*` did):
 * the engine would retry every split and a tag of blank condition would cost
 * O(n^2) on every compile, preview included.
 */
const SPACED_TAGS: TagSyntax = {
  each: /\{\{\s*#each\s+([a-zA-Z0-9_.]+)\s*\}\}([\s\S]*?)\{\{\s*\/each\s*\}\}/g,
  if: /\{\{\s*#if\s+(!\s*[a-zA-Z0-9_.]+|[a-zA-Z0-9_.]+)\s*\}\}([\s\S]*?)(?:\{\{\s*else\s*\}\}([\s\S]*?))?\{\{\s*\/if\s*\}\}/g,
  raw: /\{\{\{\s*([@a-zA-Z0-9_.]+)\s*\}\}\}/g,
  helper: /\{\{\s*(money|date|upper|lower|raw)\s+([@a-zA-Z0-9_.]+)\s*\}\}/g,
  token: /\{\{\s*([@a-zA-Z0-9_.]+)\s*\}\}/g,
  listsAsText: true,
};

/**
 * The tags exactly as they were read before QUI-1199 (compact, no spaces), for
 * a saved template that only that rule accepts: it prints as it always did.
 */
const COMPACT_TAGS: TagSyntax = {
  each: /\{\{#each\s+([a-zA-Z0-9_.]+)\}\}([\s\S]*?)\{\{\/each\}\}/g,
  if: /\{\{#if\s+([!a-zA-Z0-9_.]+)\}\}([\s\S]*?)(?:\{\{else\}\}([\s\S]*?))?\{\{\/if\}\}/g,
  raw: /\{\{\{([@a-zA-Z0-9_.]+)\}\}\}/g,
  helper: /\{\{(money|date|upper|lower|raw)\s+([@a-zA-Z0-9_.]+)\}\}/g,
  token: /\{\{([@a-zA-Z0-9_.]+)\}\}/g,
  listsAsText: false,
};

@Injectable()
export class PrintTemplateCompilerService {
  private readonly logger = new Logger(PrintTemplateCompilerService.name);

  /**
   * Saneamiento HTML estricto para evitar XSS al renderizar variables
   */
  escapeHtml(value: any): string {
    if (value === null || value === undefined) return '';
    const str = String(value);
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  /**
   * Resuelve el valor anidado a partir de un string de path (ej: "customer.name" o "order.grand_total")
   */
  resolvePath(obj: any, path: string): any {
    if (!obj || !path) return undefined;
    const parts = path.trim().split('.');
    let current = obj;
    for (const part of parts) {
      if (current === null || current === undefined) return undefined;
      current = current[part];
    }
    return current;
  }

  /**
   * Valida la sintaxis de una plantilla custom y reporta tokens malformados o no cerrados
   */
  validateSyntax(template: string): { valid: boolean; errors: string[] } {
    const errors: string[] = [];
    if (!template) return { valid: true, errors: [] };

    // Verificar balance de llaves. Solo cuenta el `}}` que cierra un `{{`
    // abierto: un `}}` suelto es texto (p. ej. el CSS `@media print{body{margin:0}}`
    // de un `<style>`) y el compilador lo deja tal cual.
    if (this.hasUnclosedTag(template)) {
      errors.push('Etiqueta "{{" abierta no fue cerrada correctamente con "}}"');
    }

    // Verificar bloques if / each no cerrados
    const ifOpens = (template.match(/\{\{\s*#if\s[^}]+\}\}/g) || []).length;
    const ifCloses = (template.match(/\{\{\s*\/if\s*\}\}/g) || []).length;
    if (ifOpens !== ifCloses) {
      errors.push(`Bloques {{#if}} abiertos (${ifOpens}) no coinciden con cierres {{/if}} (${ifCloses})`);
    }

    const eachOpens = (template.match(/\{\{\s*#each\s[^}]+\}\}/g) || []).length;
    const eachCloses = (template.match(/\{\{\s*\/each\s*\}\}/g) || []).length;
    if (eachOpens !== eachCloses) {
      errors.push(`Bloques {{#each}} abiertos (${eachOpens}) no coinciden con cierres {{/each}} (${eachCloses})`);
    }

    return {
      valid: errors.length === 0,
      errors,
    };
  }

  /**
   * The block rule before QUI-1199: only the compact `{{#if x}}` / `{{/if}}`
   * (and `#each`) counted, and every `{{` had to be closed. A template that
   * passed it printed; `compile` keeps printing it (see there).
   */
  private passesLegacyBlockCount(template: string): boolean {
    if (this.hasUnclosedTag(template)) return false;
    const count = (pattern: RegExp) => (template.match(pattern) || []).length;
    return (
      count(/\{\{#if\s[^}]+\}\}/g) === count(/\{\{\/if\}\}/g) &&
      count(/\{\{#each\s[^}]+\}\}/g) === count(/\{\{\/each\}\}/g)
    );
  }

  /** An `{{` never closed by `}}` (a lone `}}` is text, see `validateSyntax`). */
  private hasUnclosedTag(template: string): boolean {
    let openCount = 0;
    for (let i = 0; i < template.length; i++) {
      if (template[i] === '{' && template[i + 1] === '{') {
        openCount++;
        i++;
      } else if (openCount > 0 && template[i] === '}' && template[i + 1] === '}') {
        openCount--;
        i++;
      }
    }
    return openCount > 0;
  }

  /**
   * Compila una plantilla con un modelo de datos seguro
   */
  compile(
    template: string,
    data: any,
    mode: 'dummy' | 'tokenized' = 'dummy',
    tz?: string,
  ): CompilationResult {
    if (!template) return { compiled: '', usedTokens: [] };

    const validation = this.validateSyntax(template);
    if (!validation.valid) {
      // `{{ #if x }}` with spaces counts as a block opener since QUI-1199. A
      // saved template that left one unclosed printed before (the opener was
      // not a block, so it came out as text): it must keep printing the same.
      // Saving already demands closed blocks (`template-variables.validator`).
      if (!this.passesLegacyBlockCount(template)) {
        throw new VendixHttpException(
          ErrorCodes.PRINT_TOKEN_SYNTAX_001,
          `Errores de sintaxis en plantilla: ${validation.errors.join('; ')}`,
        );
      }
      this.logger.warn(
        `Printing a template with unbalanced spaced block tags as before QUI-1199: ${validation.errors.join('; ')}`,
      );
    }
    // Such a template compiles with the compact tags it was written for, so it
    // prints byte for byte as before: a spaced `{{ #if }}` stays text instead
    // of swallowing up to the first `{{/if}}` (and an opener left unclosed
    // costs nothing instead of scanning the rest of the template).
    const syntax = validation.valid ? SPACED_TAGS : COMPACT_TAGS;

    const usedTokens: string[] = [];
    let result = template;

    // 1. Procesar bloques {{#each collection}}...{{/each}}
    result = result.replace(syntax.each, (_, collectionPath, innerTemplate) => {
      usedTokens.push(`each:${collectionPath}`);
      const collection = this.resolvePath(data, collectionPath);
      if (!Array.isArray(collection) || collection.length === 0) {
        if (mode === 'tokenized') {
          return `<div class="vendix-token-each" data-token="each:${collectionPath}"><span class="vendix-token-pill">#each ${collectionPath}</span>${this.compileInner(innerTemplate, { '@index': 0, '@number': 1 }, usedTokens, mode, tz, syntax)}</div>`;
        }
        return '';
      }

      return collection
        .map((item, index) => {
          const itemContext = {
            ...data,
            this: item,
            item,
            '@index': index,
            '@number': index + 1,
            ...item,
          };
          return this.compileInner(innerTemplate, itemContext, usedTokens, mode, tz, syntax);
        })
        .join('');
    });

    // 2. Procesar bloques {{#if condition}}...{{else}}...{{/if}}
    result = this.processConditionals(result, data, usedTokens, syntax);

    // 3. Procesar tokens simples y helpers
    result = this.processTokens(result, data, usedTokens, mode, tz, syntax);

    // 4. Sanitizar HTML contra inyecciones de scripts y handlers maliciosos
    result = this.sanitizeHtml(result);

    return {
      compiled: result,
      usedTokens: Array.from(new Set(usedTokens)),
    };
  }

  /**
   * QUI-1199 (D107) · The template text may come from a person or from
   * Vex, and it prints in the cashier's origin. Removes, before anything else:
   * script-capable and navigation elements (`script`, `iframe`, `object`,
   * `embed`, `applet`, `base`, `form`, frames, SVG animation (`animate`, `set`…),
 * `meta http-equiv`, any `link`
   * other than an https stylesheet), `srcdoc`,
   * inline event handlers and any URL attribute that resolves to
   * `javascript:`, `vbscript:` or `data:text/html`, also when the scheme is
   * written with entities or with tabs/newlines inside. A denylist is a last
   * line: the print iframe is sandboxed too (see D107).
   */
  private sanitizeHtml(html: string): string {
    if (!html) return '';
    let out = html;
    // Repeat until stable: `<scr<script>ipt>` must not rebuild a tag after one pass.
    for (let pass = 0; pass < 5; pass++) {
      const before = out;
      out = removeClosedElements(
        // Script-like elements go with their content (an unclosed one drops the rest).
        out.replace(/<(script|noembed|applet|frameset)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, ''),
      )
        // Stray opening or closing tags (void or unclosed elements, `form` keeps its
        // children): only the tag itself goes, never the rest of the document.
        .replace(/<\/?(?:script|iframe|object|embed|noembed|applet|frameset|frame|param|base|form)\b[^>]*>?/gi, '')
        // SVG animation can rewrite `href` to a `javascript:` URL after load
        // (`<animate attributeName="href" values="javascript:…">`): no print needs it.
        .replace(/<\/?(?:animate|animateMotion|animateTransform|set)\b[^>]*>?/gi, '')
        // `link` and `meta` are kept when they cannot navigate or load code.
        .replace(/<(link|meta)\b[^>]*>?/gi, (tag: string, name: string) =>
          this.isSafeHeadTag(name.toLowerCase(), tag) ? tag : '',
        );
      if (out === before) break;
    }
    // `(?<!\s)` and `\b`: a match starts only at the first space of a run and
    // at the start of a word. Without them every space (or every `on` of
    // `onon…`) retried the whole run: O(n^2) on any long blank stretch, which
    // any preview could send (QUI-1199). A handler is a whole attribute name,
    // so `\bon` still finds every one (`<img/onerror=`, `"onload=`).
    out = out
      .replace(/(?<!\s)\s*\bsrcdoc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
      .replace(/(?<!\s)\s*\bon\w+\s*=\s*(['"]).*?\1/gi, '')
      .replace(/(?<!\s)\s*\bon\w+\s*=\s*[^>\s]+/gi, '')
      .replace(
        /([\s/](?:href|src|action|formaction|xlink:href|data|poster|background|srcset)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
        (whole, _head: string, dq?: string, sq?: string, bare?: string) =>
          this.isDangerousUrl(dq ?? sq ?? bare ?? '') ? '' : whole,
      );
    return out.replace(/javascript:/gi, '');
  }

  /**
   * Golden rule: saved templates keep `<link rel="stylesheet" href="https://...">`
   * (fonts) and plain `<meta>`; `meta http-equiv` (refresh) and any other `link` go.
   */
  private isSafeHeadTag(name: string, tag: string): boolean {
    if (name === 'meta') return !/\bhttp-equiv\s*=/i.test(tag);
    const rel = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const relValue = (rel?.[1] ?? rel?.[2] ?? rel?.[3] ?? '').trim().toLowerCase();
    const hrefValue = this.decodeHtmlEntities(href?.[1] ?? href?.[2] ?? href?.[3] ?? '')
      .replace(/[\u0000-\u0020\u007f-\u009f]/g, '')
      .toLowerCase();
    // A stylesheet runs no code, so `//host/x.css` and `http://` stay
    // as they always printed (a store whose template loads its font that way
    // must not change); only the scheme-less relative forms are not kept.
    const isRemote = /^(?:https?:)?\/\//.test(hrefValue);
    return relValue === 'stylesheet' && isRemote && tag.trimEnd().endsWith('>');
  }

  /** True when the attribute value, as a browser would read it, is a script-capable URL. */
  private isDangerousUrl(rawValue: string): boolean {
    const decoded = this.decodeHtmlEntities(rawValue)
      // Browsers ignore tabs, newlines and other control chars/spaces inside the scheme.
      .replace(/[\u0000-\u0020\u007f-\u009f]/g, '')
      .toLowerCase();
    return (
      decoded.startsWith('javascript:') ||
      decoded.startsWith('vbscript:') ||
      decoded.startsWith('data:text/html') ||
      decoded.startsWith('data:application/xhtml')
    );
  }

  private decodeHtmlEntities(value: string): string {
    const named: Record<string, string> = {
      colon: ':',
      tab: '\t',
      newline: '\n',
      amp: '&',
      lt: '<',
      gt: '>',
      quot: '"',
      apos: "'",
      lpar: '(',
      rpar: ')',
      sol: '/',
    };
    return value.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));?/gi, (whole, dec?: string, hex?: string, name?: string) => {
      if (dec || hex) {
        const code = dec ? parseInt(dec, 10) : parseInt(hex as string, 16);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
      }
      return named[(name as string).toLowerCase()] ?? whole;
    });
  }

  private compileInner(
    template: string,
    data: any,
    usedTokens: string[],
    mode: 'dummy' | 'tokenized' = 'dummy',
    tz?: string,
    syntax: TagSyntax = SPACED_TAGS,
  ): string {
    let res = this.processConditionals(template, data, usedTokens, syntax);
    res = this.processTokens(res, data, usedTokens, mode, tz, syntax);
    return res;
  }

  private processConditionals(
    template: string,
    data: any,
    usedTokens: string[],
    syntax: TagSyntax = SPACED_TAGS,
  ): string {
    return template.replace(syntax.if, (_, conditionExpr, trueBranch, falseBranch = '') => {
      let isNegated = false;
      let path = conditionExpr.trim();
      if (path.startsWith('!')) {
        isNegated = true;
        path = path.slice(1).trim();
      }

      usedTokens.push(`if:${path}`);
      const val = this.resolvePath(data, path);

      let isTruthy = false;
      if (Array.isArray(val)) {
        isTruthy = val.length > 0;
      } else if (typeof val === 'number') {
        isTruthy = val > 0;
      } else if (typeof val === 'string') {
        isTruthy = val.trim().length > 0;
      } else {
        isTruthy = Boolean(val);
      }

      if (isNegated) {
        isTruthy = !isTruthy;
      }

      return isTruthy ? trueBranch : falseBranch;
    });
  }

  private processTokens(
    template: string,
    data: any,
    usedTokens: string[],
    mode: 'dummy' | 'tokenized' = 'dummy',
    tz?: string,
    syntax: TagSyntax = SPACED_TAGS,
  ): string {
    // Soportar {{#raw}}...{{/raw}} o triple llave {{{raw_html}}} para contenido HTML explícito (ej: QR svg o base64 image tag)
    let res = template.replace(syntax.raw, (_, tokenPath) => {
      usedTokens.push(tokenPath);
      if (mode === 'tokenized') {
        return `<span class="vendix-token-pill" data-token="${tokenPath}">&#123;&#123;{ ${tokenPath} }&#125;&#125;</span>`;
      }
      const val = this.resolvePath(data, tokenPath);
      return val !== undefined && val !== null ? String(val) : '';
    });

    // Helper tokens: {{helperName path}}
    res = res.replace(syntax.helper, (_, helperName, tokenPath) => {
      usedTokens.push(`${helperName}:${tokenPath}`);
      if (mode === 'tokenized') {
        return `<span class="vendix-token-pill" data-token="${tokenPath}">&#123;&#123; ${helperName} ${tokenPath} &#125;&#125;</span>`;
      }
      const rawVal = this.resolvePath(data, tokenPath);
      if (rawVal === undefined || rawVal === null) return '';

      switch (helperName) {
        case 'money':
          const num = Number(rawVal);
          if (isNaN(num)) return this.escapeHtml(rawVal);
          return `$${num.toLocaleString('es-CO', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
        case 'date':
          const d = new Date(rawVal);
          if (isNaN(d.getTime())) return this.escapeHtml(rawVal);
          // Step 8 — fecha en la zona de la tienda, no la del contenedor.
          return formatStoreDate(d, tz ?? DEFAULT_STORE_TIMEZONE);
        case 'upper':
          return this.escapeHtml(String(rawVal).toUpperCase());
        case 'lower':
          return this.escapeHtml(String(rawVal).toLowerCase());
        case 'raw':
          return String(rawVal);
        default:
          return this.escapeHtml(rawVal);
      }
    });

    // Standard tokens: {{path.to.val}}
    res = res.replace(syntax.token, (_, tokenPath) => {
      usedTokens.push(tokenPath);
      if (mode === 'tokenized') {
        return `<span class="vendix-token-pill" data-token="${tokenPath}">&#123;&#123; ${tokenPath} &#125;&#125;</span>`;
      }
      const val = this.resolvePath(data, tokenPath);
      return this.escapeHtml(syntax.listsAsText ? this.listOfNamedAsText(val) : val);
    });

    return res;
  }

  /**
   * A list of `{ name, note? }` (the `addons` of a ticket line) used
   * as a plain `{{variable}}` prints its names, with the note after a dash,
   * instead of `[object Object]`. Any other value is returned untouched, so
   * what stores print today (scalars, lists of strings) does not change.
   */
  private listOfNamedAsText(value: unknown): unknown {
    if (!Array.isArray(value) || value.length === 0) return value;
    const isNamed = (item: unknown): item is { name: unknown; note?: unknown } =>
      !!item && typeof item === 'object' && 'name' in item;
    if (!value.every(isNamed)) return value;
    return value
      .map((item) => (item.note ? `${String(item.name)} — ${String(item.note)}` : String(item.name)))
      .join(', ');
  }
}

/**
 * `iframe` and `object` go with their content only when they are really
 * closed: each one up to the first closing tag of its kind after it, as the
 * lazy `/<(iframe|object)\b[\s\S]*?<\/\1\s*>/gi` did. That regex rescanned
 * to the end of the text for every unclosed opener (quadratic: a large
 * template full of `<iframe` blocked the event loop). Here every opener and
 * closer is found once and the closers are walked with one pointer per kind,
 * so the work is linear. An unclosed opener stays; the stray-tag pass that
 * runs next removes the tag itself.
 */
export function removeClosedElements(html: string): string {
  const closers: Record<string, Array<{ start: number; end: number }>> = { iframe: [], object: [] };
  for (const match of html.matchAll(/<\/(iframe|object)\s*>/gi)) {
    closers[match[1].toLowerCase()].push({ start: match.index!, end: match.index! + match[0].length });
  }
  if (!closers.iframe.length && !closers.object.length) return html;

  const next: Record<string, number> = { iframe: 0, object: 0 };
  let out = '';
  let cursor = 0;
  for (const match of html.matchAll(/<(iframe|object)\b/gi)) {
    const start = match.index!;
    if (start < cursor) continue;
    const kind = match[1].toLowerCase();
    const list = closers[kind];
    while (next[kind] < list.length && list[next[kind]].start <= start) next[kind]++;
    if (next[kind] >= list.length) continue;
    out += html.slice(cursor, start);
    cursor = list[next[kind]].end;
    next[kind]++;
  }
  return out + html.slice(cursor);
}
