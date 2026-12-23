#!/usr/bin/env node
/**
 * Puerta editorial de claims de la web comercial (SEO-TECH-15, sobre el registro de OPS-03).
 *
 * Compara el texto visible de la web comercial entre la rama base (git) y el árbol de trabajo.
 * Solo mira lo NUEVO: un fragmento que no existía en la base y tiene forma de claim (porcentaje,
 * «ilimitado», promesa sobre la DIAN, «uptime», «24/7», cifra con «+», duración, «gratis», «garantizado»).
 * Lo ya publicado lo revisó OPS-03 y no se vuelve a juzgar aquí.
 *
 * Cada fragmento nuevo con forma de claim, o que casa con una firma del registro:
 *   - pasa si su texto exacto está en «revisiones» de scripts/seo/claims-revisados.json, o si su
 *     archivo tiene una revisión de página vigente («archivo» + «vence» ≥ hoy);
 *   - si casa con una firma de un claim «prohibido» → FALLA (no puede volver);
 *   - si casa con un claim «revisar» → FALLA hasta registrar la revisión;
 *   - si casa solo con claims «permitido» → pasa, salvo que el resto del texto tenga otra forma de claim;
 *   - si no casa con ningún claim → FALLA: claim nuevo sin revisión.
 *
 * Uso:
 *   node scripts/seo/claims-gate.cjs [--base origin/develop] [--repo .] [--json]
 * Sale con 1 si hay fallos. Sin dependencias.
 */
'use strict';
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

// Web comercial de vendix.online (no las tiendas): landing, guías, precios, comparativas,
// implementación, sectores, herramientas, metadatos comerciales e index.html.
const SOURCE_PREFIXES = [
  'apps/frontend/src/app/public/landing/vendix-landing/',
  'apps/frontend/src/app/public/landing/guides/',
  'apps/frontend/src/app/public/pricing/',
  'apps/frontend/src/app/public/comparisons/',
  'apps/frontend/src/app/public/implementation/',
  'apps/frontend/src/app/public/sectors/',
  'apps/frontend/src/app/public/tools/',
];
const EXTRA_FILES = [
  'apps/frontend/src/app/public/marketing-page-metadata.ts',
  'apps/frontend/src/index.html',
];
const REGISTRY = 'scripts/seo/claims-revisados.json';

const CLAIM_SHAPES = [
  { name: 'porcentaje', re: /\d+(?:[.,]\d+)?\s?%/ },
  { name: 'ilimitado', re: /ilimitad[oa]s?/i },
  // «DIAN» a secas es nomenclatura («factura electrónica DIAN»); cuenta solo la promesa sobre la DIAN.
  { name: 'promesa DIAN', re: /\bDIAN\b[^.]{0,60}(habilitad|autorizad|aprobad|garantizad|certificad|validad|en menos de)|(habilitad|autorizad|aprobad|garantizad|certificad|validad)\w*[^.]{0,60}\bDIAN\b/i },
  { name: 'uptime', re: /uptime/i },
  { name: '24/7', re: /24\s*\/\s*7/ },
  { name: 'cifra con +', re: /\+\s?\d[\d.,]*/ },
  { name: 'duración', re: /\b\d+(?:[.,]\d+)?\s?(segundos?|minutos?|horas?|d[ií]as?)\b/i },
  { name: 'gratis', re: /\bgrat(is|uit[oa])\b/i },
  { name: 'garantizado', re: /garantizad[oa]/i },
];

const inScope = (f) =>
  (EXTRA_FILES.includes(f) || SOURCE_PREFIXES.some((p) => f.startsWith(p))) &&
  /\.(html|ts)$/.test(f) && !/\.spec\.ts$/.test(f);

/** Lista de clases CSS: la mitad o más de los tokens llevan guion, dos puntos, barra o corchete. */
function isCssClassList(v) {
  const tokens = v.split(/\s+/);
  return tokens.filter((t) => /[-:/[]/.test(t)).length / tokens.length >= 0.5;
}

/** Literales de cadena de un TS, saltando comentarios. */
function stringLiterals(src) {
  const out = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === '/' && n === '/') { i = src.indexOf('\n', i); if (i < 0) break; continue; }
    if (c === '/' && n === '*') { i = src.indexOf('*/', i + 2); if (i < 0) break; i += 2; continue; }
    if (c === "'" || c === '"' || c === '`') {
      const start = i; let v = ''; i++;
      while (i < src.length && src[i] !== c) {
        if (src[i] === '\\') { v += src[i + 1]; i += 2; continue; }
        if (c !== '`' && src[i] === '\n') break;
        v += src[i]; i++;
      }
      out.push({ index: start, value: v }); i++; continue;
    }
    i++;
  }
  return out;
}

const lineOf = (src, idx) => src.slice(0, idx).split('\n').length;
const norm = (t) => t.replace(/\s+/g, ' ').trim();

/** Fragmentos de texto visible con su línea: nodos de texto (HTML) o literales de cadena (TS). */
function textFragments(file, src) {
  const out = [];
  if (file.endsWith('.html')) {
    const blank = (m) => m.replace(/[^\n]/g, ' ');
    const stripped = src.replace(/<!--[\s\S]*?-->/g, blank).replace(/<style[\s\S]*?<\/style>/gi, blank)
      .replace(/<script[\s\S]*?<\/script>/gi, blank).replace(/<[^>]*>/g, blank).replace(/\{\{[\s\S]*?\}\}/g, blank)
      .replace(/@(if|for|else|switch|case|defer)\b[^{\n]*\{|^\s*\}\s*$/gm, blank);
    stripped.split('\n').forEach((t, i) => { const v = norm(t); if (/[a-záéíóúñ]{3}/i.test(v)) out.push({ line: i + 1, text: v }); });
    for (const m of src.matchAll(/content="([^"]{12,})"/g)) out.push({ line: lineOf(src, m.index), text: norm(m[1]) });
  } else {
    for (const lit of stringLiterals(src)) {
      const v = norm(lit.value);
      if (v.length < 6 || !/\s/.test(v) || !/[a-záéíóúñ]{3}/i.test(v)) continue;
      if (/^(\.|\/|@|https?:)/.test(v) || isCssClassList(v)) continue;
      out.push({ line: lineOf(src, lit.index), text: v });
    }
  }
  return out;
}

function compileRegistry(doc) {
  const claims = (doc.claims || []).map((c) => ({
    ...c,
    res: (c.firmas || []).map((f) => new RegExp(f.re, f.flags || '')),
  }));
  const reviewed = new Set((doc.revisiones || []).filter((r) => r.texto).map((r) => norm(r.texto)));
  return { claims, reviewed };
}

/** Revisión de página vigente para un archivo: { archivo, revisor, fecha, vence (AAAA-MM-DD) }. */
function pageReview(doc, file, today) {
  return (doc.revisiones || []).find((r) => r.archivo === file && typeof r.vence === 'string' && r.vence >= today);
}

/**
 * baseFiles / headFiles: [{ file, src }]. Devuelve los fragmentos nuevos con forma de claim y su veredicto.
 */
function evaluate(baseFiles, headFiles, registryDoc, today = new Date().toISOString().slice(0, 10)) {
  const { claims, reviewed } = compileRegistry(registryDoc);
  const baseTexts = new Set();
  for (const { file, src } of baseFiles) for (const f of textFragments(file, src)) baseTexts.add(f.text);

  const findings = [];
  const seen = new Set();
  for (const { file, src } of headFiles) {
    for (const f of textFragments(file, src)) {
      if (baseTexts.has(f.text)) continue;
      const shapes = CLAIM_SHAPES.filter((s) => s.re.test(f.text)).map((s) => s.name);
      // Las firmas del registro se miran SIEMPRE: un claim retirado puede no tener «forma»
      // («Sigue facturando sin internet», «Control de acceso con huella»).
      const matched = claims.filter((c) => c.res.some((re) => re.test(f.text)));
      if (!shapes.length && !matched.length) continue;
      const key = file + '\u0000' + f.text;
      if (seen.has(key)) continue;
      seen.add(key);
      let verdict;
      let reason;
      const page = pageReview(registryDoc, file, today);
      if (reviewed.has(f.text)) {
        verdict = 'OK'; reason = 'texto con revisión registrada';
      } else if (page && !matched.some((c) => c.nuevo_uso === 'prohibido')) {
        verdict = 'OK'; reason = `página revisada por ${page.revisor} (${page.fecha}, vence ${page.vence})`;
      } else if (matched.some((c) => c.nuevo_uso === 'prohibido')) {
        verdict = 'FALLA';
        reason = 'usa un claim retirado: ' + matched.filter((c) => c.nuevo_uso === 'prohibido').map((c) => `${c.id} «${c.claim}»`).join(', ');
      } else if (matched.some((c) => c.nuevo_uso === 'revisar')) {
        verdict = 'FALLA';
        reason = 'claim sin prueba, necesita revisión: ' + matched.filter((c) => c.nuevo_uso === 'revisar').map((c) => `${c.id} «${c.claim}»`).join(', ');
      } else if (matched.length) {
        // Un claim permitido no tapa a otro: se quita lo que casa con sus firmas y, si en lo
        // que queda sigue habiendo forma de claim, ese resto necesita su propia revisión.
        const rest = matched.reduce(
          (t, c) => c.res.reduce((u, re) => u.replace(new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g'), ' '), t),
          f.text,
        );
        const restShapes = CLAIM_SHAPES.filter((s) => s.re.test(rest)).map((s) => s.name);
        if (restShapes.length) {
          verdict = 'FALLA';
          reason = `además de ${matched.map((c) => c.id).join(', ')} trae otro claim sin revisión [${restShapes.join(', ')}]`;
        } else {
          verdict = 'OK'; reason = 'claim revisado: ' + matched.map((c) => c.id).join(', ');
        }
      } else {
        verdict = 'FALLA'; reason = 'claim nuevo sin fila en el registro';
      }
      findings.push({ file, line: f.line, text: f.text, shapes, claims: matched.map((c) => c.id), verdict, reason });
    }
  }
  return { findings, failures: findings.filter((x) => x.verdict === 'FALLA').length };
}

function listHead(repo) {
  const out = [];
  const walk = (rel) => {
    const abs = path.join(repo, rel);
    if (!fs.existsSync(abs)) return;
    if (fs.statSync(abs).isDirectory()) {
      for (const name of fs.readdirSync(abs)) walk(path.posix.join(rel, name));
    } else if (inScope(rel)) {
      out.push({ file: rel, src: fs.readFileSync(abs, 'utf8') });
    }
  };
  for (const p of [...SOURCE_PREFIXES.map((x) => x.replace(/\/$/, '')), ...EXTRA_FILES]) walk(p);
  return out;
}

function listBase(repo, ref) {
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', maxBuffer: 1 << 27 });
  const names = git('ls-tree', '-r', '--name-only', ref, '--', ...SOURCE_PREFIXES, ...EXTRA_FILES)
    .split('\n').filter(inScope);
  return names.map((file) => ({ file, src: git('show', `${ref}:${file}`) }));
}

function report(res, base) {
  const L = [`Puerta editorial de claims · base ${base} · ${res.findings.length} fragmento(s) nuevo(s) con forma de claim · ${res.failures} fallo(s)`];
  for (const f of res.findings) {
    L.push(`${f.verdict === 'FALLA' ? 'FALLA' : 'OK   '}  ${f.file}:${f.line}  [${f.shapes.join(', ')}]  «${f.text.slice(0, 140)}»`);
    L.push(`       ${f.reason}`);
  }
  if (res.failures) {
    L.push('',
      'Cómo resolverlo: quita o modula el texto, o pide la revisión editorial (Adel) y regístrala en',
      `${REGISTRY} → «revisiones»: { "texto": <texto exacto>, "claim": "<id o nuevo>", "revisor", "fecha", "prueba" }`,
      'o, para una página entera revisada, { "archivo": <ruta>, "revisor", "fecha", "vence": "AAAA-MM-DD", "prueba" }.',
      'Un claim «prohibido» no pasa ni con revisión de página.');
  }
  return L.join('\n');
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
  const repo = path.resolve(opt('--repo', path.resolve(__dirname, '../..')));
  const base = opt('--base', 'origin/develop');
  const registry = JSON.parse(fs.readFileSync(path.join(repo, REGISTRY), 'utf8'));
  const res = evaluate(listBase(repo, base), listHead(repo), registry);
  console.log(args.includes('--json') ? JSON.stringify(res, null, 2) : report(res, base));
  process.exit(res.failures ? 1 : 0);
}

module.exports = { evaluate, textFragments, CLAIM_SHAPES, inScope, isCssClassList };
