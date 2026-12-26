#!/usr/bin/env node
// Texts catalog: every app and server text in one searchable page, English first,
// every language side by side, with missing texts and translations older than
// their English text marked (by git dates of each line).
//
//   node scripts/texts-catalog.mjs <path to the app repo> <output.html>
//
// English is the source of every wording (Shahin, 2026-12-26). Run it after any
// text change; the copy lives in the project files (texts/catalog.html).
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';

const [appRoot, output] = process.argv.slice(2);
if (!appRoot || !output) {
  console.error(
    'Usage: node scripts/texts-catalog.mjs <app repo> <output.html>',
  );
  process.exit(2);
}
const serverRoot = join(dirname(new URL(import.meta.url).pathname), '..');

/** Commit time (unix seconds) of every line of a file, or [] when not in git. */
function lineTimes(file) {
  try {
    const out = execFileSync(
      'git',
      ['blame', '--line-porcelain', basename(file)],
      {
        cwd: dirname(file),
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    return [...out.matchAll(/^committer-time (\d+)$/gm)].map((m) =>
      Number(m[1]),
    );
  } catch {
    return [];
  }
}

const decode = (s) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\\'/g, "'")
    .replace(/\\"/g, '"');

/** key -> { text, time } from an Android/Compose strings.xml (plurals as key[form]). */
function readXml(file) {
  const lines = readFileSync(file, 'utf8').split('\n');
  const times = lineTimes(file);
  const out = new Map();
  let plural = null;
  lines.forEach((line, i) => {
    const time = times[i] ?? 0;
    let m = line.match(/<string name="([^"]+)"([^>]*)>(.*)<\/string>/);
    if (m) {
      if (!/translatable="false"/.test(m[2]))
        out.set(m[1], { text: decode(m[3]), time });
      return;
    }
    m = line.match(/<plurals name="([^"]+)"/);
    if (m) plural = m[1];
    m = line.match(/<item quantity="([^"]+)">(.*)<\/item>/);
    if (m && plural)
      out.set(`${plural}[${m[1]}]`, { text: decode(m[2]), time });
    if (/<\/plurals>/.test(line)) plural = null;
  });
  return out;
}

/** key -> { text, time } from a server i18n JSON (nested keys joined by dots). */
function readJson(file) {
  const raw = readFileSync(file, 'utf8');
  const lines = raw.split('\n');
  const times = lineTimes(file);
  const out = new Map();
  const walk = (value, prefix) => {
    if (typeof value === 'string') {
      const needle = `${JSON.stringify(prefix.split('.').pop())}: ${JSON.stringify(value)}`;
      const i = lines.findIndex((l) => l.includes(needle));
      out.set(prefix, { text: value, time: times[i] ?? 0 });
      return;
    }
    for (const [k, v] of Object.entries(value))
      walk(v, prefix ? `${prefix}.${k}` : k);
  };
  walk(JSON.parse(raw), '');
  return out;
}

const rows = [];
const languages = new Set(['en']);

function add(where, english, translations) {
  for (const [key, { text, time }] of english) {
    const row = { where, key, en: text, t: {} };
    for (const [lang, map] of translations) {
      // Plural forms differ by language: show the matching form or the language's other forms.
      const base = key.replace(/\[[a-z]+\]$/, '');
      const hit = map.get(key) ?? (key !== base ? undefined : undefined);
      if (hit)
        row.t[lang] = {
          text: hit.text,
          old: hit.time && time && hit.time < time,
        };
      else if (
        key !== base &&
        [...map.keys()].some((k) => k.startsWith(`${base}[`))
      )
        row.t[lang] = {
          text: '(other plural forms in this language)',
          old: false,
          info: true,
        };
    }
    rows.push(row);
  }
  for (const [lang, map] of translations) {
    for (const [key, { text }] of map) {
      const base = key.replace(/\[[a-z]+\]$/, '');
      if (
        !english.has(key) &&
        !(
          key !== base &&
          [...english.keys()].some((k) => k.startsWith(`${base}[`))
        )
      )
        rows.push({
          where,
          key,
          en: '(not in English)',
          t: { [lang]: { text, old: false } },
        });
      else if (!english.has(key))
        rows.push({
          where,
          key,
          en: '(plural form English doesn\u2019t use)',
          t: { [lang]: { text, old: false } },
        });
    }
  }
}

// App: every module's composeResources (or Android res) values*/strings.xml.
const appFiles = execFileSync('git', ['ls-files', '*/values/strings.xml'], {
  cwd: appRoot,
  encoding: 'utf8',
})
  .split('\n')
  .filter(Boolean);
for (const rel of appFiles) {
  const valuesDir = join(appRoot, dirname(rel));
  const resDir = dirname(valuesDir);
  const module = rel.split('/src/')[0];
  const translations = new Map();
  for (const dir of readdirSync(resDir)) {
    const m = dir.match(/^values-([a-z]{2,3})$/);
    if (!m) continue;
    languages.add(m[1]);
    translations.set(m[1], readXml(join(resDir, dir, 'strings.xml')));
  }
  add(`App · ${module}`, readXml(join(appRoot, rel)), translations);
}

// Server: i18n/<lang>/<topic>.json.
const i18n = join(serverRoot, 'i18n');
const serverLangs = readdirSync(i18n).filter((d) => d !== 'en');
for (const file of readdirSync(join(i18n, 'en')).filter((f) =>
  f.endsWith('.json'),
)) {
  const translations = new Map();
  for (const lang of serverLangs) {
    languages.add(lang);
    try {
      translations.set(lang, readJson(join(i18n, lang, file)));
    } catch {
      translations.set(lang, new Map());
    }
  }
  add(
    `Server · ${file.replace('.json', '')}`,
    readJson(join(i18n, 'en', file)),
    translations,
  );
}

const langs = [...languages].filter((l) => l !== 'en').sort();
const stats = langs.map((lang) => ({
  lang,
  missing: rows.filter((r) => !r.t[lang] && !r.en.startsWith('(')).length,
  old: rows.filter((r) => r.t[lang]?.old).length,
}));

const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Pindover texts catalog</title>
<style>
body{font:14px/1.45 system-ui,sans-serif;margin:0;color:#1d1f1e;background:#f1f2f0}
header{position:sticky;top:0;background:#fff;border-bottom:1px solid #ddd;padding:12px 16px;display:flex;flex-wrap:wrap;gap:10px;align-items:center;z-index:1}
h1{font-size:17px;margin:0 12px 0 0}
input,select{font:inherit;padding:6px 8px;border:1px solid #ccc;border-radius:8px}
input[type=search]{min-width:260px}
.meta{color:#666;font-size:12px}
table{border-collapse:collapse;width:100%}
th,td{text-align:left;vertical-align:top;padding:8px 10px;border-bottom:1px solid #e3e4e2}
th{background:#fafafa;position:sticky;top:57px}
td.where{white-space:nowrap;color:#555;font-size:12px}
td.key{font-family:ui-monospace,monospace;font-size:12px;color:#444;word-break:break-all;max-width:220px}
td.text{white-space:pre-wrap;max-width:520px}
.missing{background:#fde8e6}.old{background:#fff4d6}.info{color:#888;font-style:italic}
.tag{font-size:11px;border-radius:6px;padding:1px 6px;margin-left:6px}
.tag.m{background:#f6c9c4}.tag.o{background:#f6e2a8}
#stats{font-size:12px;color:#444}
</style></head><body>
<header>
<h1>Pindover texts</h1>
<input type="search" id="q" placeholder="Search key or text…">
<select id="lang">${langs.map((l) => `<option>${l}</option>`).join('')}</select>
<select id="where"><option value="">Everywhere</option>${[...new Set(rows.map((r) => r.where))].map((w) => `<option>${w}</option>`).join('')}</select>
<label><input type="checkbox" id="onlyIssues"> Only missing or outdated</label>
<span class="meta">${rows.length} texts · generated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC · English is the source</span>
<span id="stats"></span>
</header>
<table><thead><tr><th>Where</th><th>Key</th><th>English</th><th id="lh"></th></tr></thead><tbody id="b"></tbody></table>
<script>
const rows=${JSON.stringify(rows)};
const stats=${JSON.stringify(stats)};
const $=id=>document.getElementById(id);
const esc=s=>s.replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
function draw(){
  const lang=$('lang').value,q=$('q').value.toLowerCase(),w=$('where').value,only=$('onlyIssues').checked;
  const s=stats.find(x=>x.lang===lang);$('stats').textContent=s?lang+': '+s.missing+' missing, '+s.old+' older than English':'';
  $('lh').textContent=lang;
  $('b').innerHTML=rows.filter(r=>{
    const t=r.t[lang];
    if(w&&r.where!==w)return false;
    if(only&&t&&!t.old)return false;
    if(q&&!(r.key.toLowerCase().includes(q)||r.en.toLowerCase().includes(q)||(t&&t.text.toLowerCase().includes(q))))return false;
    return true;
  }).map(r=>{const t=r.t[lang];
    const cls=!t?'missing':t.old?'old':t.info?'info':'';
    const tag=!t?'<span class="tag m">missing</span>':t.old?'<span class="tag o">older than English</span>':'';
    return '<tr><td class="where">'+esc(r.where)+'</td><td class="key">'+esc(r.key)+'</td><td class="text">'+esc(r.en)+'</td><td class="text '+cls+'">'+(t?esc(t.text):'')+tag+'</td></tr>'}).join('');
}
['q','lang','where','onlyIssues'].forEach(id=>$(id).addEventListener('input',draw));draw();
</script></body></html>`;
writeFileSync(output, html);
console.log(`${rows.length} texts, languages: en ${langs.join(' ')}`);
for (const s of stats)
  console.log(`${s.lang}: ${s.missing} missing, ${s.old} older than English`);
console.log(`Written ${relative(process.cwd(), output) || output}`);
