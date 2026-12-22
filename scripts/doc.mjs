// Retrieval over docs/. One addressed lookup instead of grepping headings and reading files.
//
//   doc spec §4.11.4 D-57 arch §3   print those sections
//   doc slice S-21                  everything that slice cites, plus its warning paragraph
//   doc why D-57 [D-60...]          what breaks if this decision is reopened
//   doc why D-57 --refs             the same, with its amendment lines instead of its body
//   doc arch §5 --only reprocess    a section's opening, and its bullets and rows that mention a word
//   doc for apps/api/src/app.ts     which AGENTS.md files, sections and decisions govern a file
//   doc grep variant_version        which sections mention a term
//   doc toc idea|hb|dlog|arch|slices
//   doc check                       the gate: dangling citations, fences, duplicate ids, stack pins
//
// An answer longer than PAGE characters prints in parts, and each part ends with the command for the
// next one: an agent's shell tool cuts a longer answer, or moves it to a file, without saying
// what was lost. `--part <n>` prints one part and `--all` prints everything at once.
//
// Retrieval never throws and never exits non-zero. A miss prints a diagnostic, because the
// first time this crashes an agent falls back to grep and stays there. Only `check` exits 1.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, dirname, relative, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildIndex, FILES, tokens, AMENDED } from './docindex.mjs';
import { stackErrors } from './stackdocs.mjs';

// Anchored to this file, not the shell's directory, so `node ../../scripts/doc.mjs D-57`
// works from anywhere in the repo.
const root = dirname(dirname(fileURLToPath(import.meta.url)));
// Past this a parent prints its own preamble and a menu of children instead of the subtree.
const MENU_OVER = 800;
// Claude Code cuts a command's output at 30,000 characters. This leaves room for the last line.
const PAGE = 28_000;

// Only the `--` a package runner inserts is dropped. Dropping every word that starts with a
// dash also dropped the term in `doc grep --skip-worker` and reported that no term was given.
const typed = process.argv.slice(2).filter((a) => a !== '--');
// `--part <n>` and `--all` say how to print an answer, so no verb sees them. `doc grep --all` with
// no other word still searches for it.
const paging = { part: 1, all: false };
const argv = [];
for (let i = 0; i < typed.length; i++) {
  if (typed[i] === '--part' && /^\d+$/.test(typed[i + 1] ?? '')) paging.part = Number(typed[++i]);
  else if (typed[i] === '--all' && typed.length > 2) paging.all = true;
  else argv.push(typed[i]);
}
let index;
try {
  // Only `why` and `for` report what the code cites, so only they pay for the walk over it.
  index = buildIndex({ wide: argv[0] === 'why' || argv[0] === 'for' });
} catch (e) {
  // A missing or unreadable doc cannot be recovered from. Say which, never stack-trace.
  // Retrieval exits 0 so a broken doc never fails the caller; the gate exits 1, because
  // a gate that cannot read the docs has not passed.
  console.log(`doc: ${e.message}`);
  process.exit(process.argv.includes('check') ? 1 : 0);
}
const C = index.chunks;
const num = (s) => (s ?? '').toLowerCase().replace(/^[§#]/, '');

// "doc arch §3" arrives as two words. Rejoin a file label with the section that follows it,
// with or without the §: `doc hb 7` used to search for "hb", then refuse a bare 7 as
// ambiguous. Not for grep, where "spec 4" is a phrase to search for.
const LABEL = new Map();
for (const [k, f] of Object.entries(FILES))
  for (const n of [k, f.label, ...f.prefixes]) if (n) LABEL.set(n.toLowerCase(), k);
const fileKey = (s) => LABEL.get((s ?? '').toLowerCase().trim());
const args = [];
for (let i = 0; i < argv.length; i++) {
  const sec = (argv[i + 1] || '').match(/^§?(\d+(?:\.\d+)*)$/);
  if (argv[0] !== 'grep' && fileKey(argv[i]) && sec) (args.push(`${argv[i]} §${sec[1]}`), i++);
  else args.push(argv[i]);
}

const resolve = (token) => {
  const t = (token ?? '').trim();
  if (!t) return null;
  // A bare §n is a real section in three of the five docs. Guessing which is exactly the
  // failure that looks correct and throws nothing, so refuse and name the choices.
  if (/^§?\d+(\.\d+)*$/.test(t)) {
    const all = Object.values(C).filter((c) => c.number === num(t));
    if (all.length > 1) return { ambiguous: all.map((c) => c.display) };
    if (all.length === 1) return all[0].slug;
  }
  const scoped = t.match(/^([\w.]+):(.+)$/);
  const key = scoped && fileKey(scoped[1]);
  if (key) {
    const want = num(scoped[2]);
    const hit = Object.values(C).find(
      (c) => c.file === key && (c.number === want || c.slug === `${key}/${want}`),
    );
    if (hit) return hit.slug;
  }
  if (Object.hasOwn(C, t)) return t;
  if (Object.hasOwn(index.byAlias, t)) return index.byAlias[t];
  const low = t.toLowerCase();
  if (Object.hasOwn(index.byAlias, low)) return index.byAlias[low];
  // A structured id must match exactly. `D-8` is not a short form of `D-80`, it is a typo,
  // and resolving it silently is the failure this tool exists to remove. Free text like
  // `dnp` still matches on prefix, because there it is a search, not an id.
  if (/^(D|S|P0)-/i.test(t) || /^§?\d/.test(t)) return null;
  const hit = Object.keys(C).filter((s) => s.split('/')[1]?.startsWith(num(t)));
  return hit.length === 1 ? hit[0] : null;
};

// A mistyped id can be any length; echoing 300 characters of it back is noise.
const show = (t) => (t.length > 60 ? t.slice(0, 60) + '…' : t);

// A mistyped id gets the ids that start with it: `D-8` lists D-80 to D-89. Matching on slug
// text listed D-19, D-23, D-25, D-47 and D-52, all retired, whose slugs end "superseded-by-d-8x".
const near = (t) => {
  if (!t) return [];
  const pool = /^(D|S|P0)-\d+[a-z]?$/i.test(t)
    ? Object.values(C).filter((c) => c.key?.toLowerCase().startsWith(t.toLowerCase()))
    : Object.values(C).filter(
        (c) => c.slug.includes(num(t)) || c.title.toLowerCase().includes(num(t)),
      );
  return pool.slice(0, 5).map((c) => `  ${c.display || c.slug}  ${c.title}`);
};

const files = new Map();
const read = (path, a, b) => {
  if (!files.has(path))
    // Split the way docindex.mjs does, or a CRLF working copy puts a \r on every line.
    files.set(path, readFileSync(join(root, ...path.split('/')), 'utf8').split(/\r\n|\r|\n/));
  return files
    .get(path)
    .slice(a - 1, b)
    .join('\n')
    .replace(/\s+$/, '');
};

const body = (c, self = false) => {
  const span = self ? c.selfSpan : c.span;
  const main = read(c.path, span.start, span.end);
  if (!c.notes?.length) return main;
  return [main, ...c.notes.map((n) => read(c.path, n.start, n.end))].join('\n\n');
};

// A decision's amendment lines sit below the text they overrule, so a reader acting on the
// first bullet of D-110 met its single verification radius five paragraphs before D-111's
// line replaced it. Printed, they come first under one label. The file keeps its order,
// because the log is append-only.
const CHANGED = 'Changed since. These lines override the entry below:';
// Each decision in the printed text is reordered on its own, so a group heading printed whole
// keeps every amendment under the decision it belongs to.
const amendedFirst = (c, text) => {
  if (c.file !== 'dlog') return text;
  const blocks = [];
  for (const line of text.split('\n'))
    if (/^#{1,6}\s+D-\d+\b/.test(line) || !blocks.length) blocks.push([line]);
    else blocks.at(-1).push(line);
  return blocks
    .map(([head, ...rest]) => {
      const changes = rest.filter((l) => AMENDED.test(l));
      if (!changes.length || !/^#{1,6}\s+D-\d+\b/.test(head)) return [head, ...rest];
      return [head, CHANGED, ...changes, ...rest.filter((l) => !AMENDED.test(l))];
    })
    .flat()
    .join('\n');
};

const out = [];
const say = (l = '') => out.push(l);

// ARCHITECTURE.md's long sections are lists of bullets and table rows, each about one function,
// column or job, and a slice needs a few of them. This splits a section's text into those items
// and what stands between them.
const isItem = (l) => /^[-*+] /.test(l) || /^\|/.test(l);
const isTableHead = (lines, i) =>
  /^\|/.test(lines[i]) &&
  (/^\|[\s|:-]+$/.test(lines[i]) || /^\|[\s|:-]+$/.test(lines[i + 1] ?? ''));
// What an item is called in a list of the ones left out: its bold opening, its first cell, or its
// first words.
const itemName = (l) => {
  const cell = l.match(/^\|\s*(.+?)\s*\|/)?.[1];
  const bold = l.match(/^[-*+] \*\*(.+?)\*\*/)?.[1];
  const name = (cell ?? bold ?? l.replace(/^[-*+] /, '')).replace(/[`*]/g, '').trim();
  return name.length > 60 ? `${name.slice(0, 57).trimEnd()}...` : name.replace(/\.$/, '');
};
// The section's text with only the items `keep` accepts, and the names of the rest.
const trimmed = (text, keep) => {
  const lines = text.split('\n');
  const left = [];
  const kept = lines.filter((l, i) => {
    if (!isItem(l) || isTableHead(lines, i) || keep(l)) return true;
    left.push(itemName(l));
    return false;
  });
  return { text: kept.join('\n').replace(/\n{3,}/g, '\n\n'), left };
};

// Prints a chunk. A large parent gives its preamble and a menu, so nobody pays 3,600 tokens
// for an answer that lives in 300.
//
// `keep` prints only some of a section's bullets and rows, and names the others after them.
const emit = (c, put = say, keep = null) => {
  const id = c.display || c.slug;
  const flags = c.flags.includes('risk') ? ' · risk accepted' : '';
  put(`--- ${id} · ${c.path}:${c.span.start}-${c.span.end} · ~${c.tokens} tok${flags}`);
  if (c.flags.includes('superseded'))
    put(`!!! ${c.retiredAs} ${c.supersededBy}. Do not build from it.`);
  put('');
  if (menued(c)) {
    put(body(c, true));
    put('');
    put(`    ${c.children.length} sections under this one (~${c.tokens} tok in total).`);
    put(`    Read the one you need: doc ${C[c.children[0]].display || C[c.children[0]].slug}`);
    for (const ch of c.children) {
      const k = C[ch];
      put(
        `      ~${String(k.tokens).padStart(5)} tok  ${(k.display || k.slug).padEnd(14)} ${gist(k)}`,
      );
    }
    put('');
    return;
  }
  const whole = amendedFirst(c, body(c));
  const part = keep ? trimmed(whole, keep) : { text: whole, left: [] };
  put(part.text.trimEnd());
  put('');
  if (!part.left.length) return;
  put(`    ${part.left.length} more here, not printed: ${part.left.join(' · ')}`);
  put(`    To read them: doc ${id}   or some: doc ${id} --only <word>`);
  put('');
};

// A slice row sits under a phase heading but is not its child, since rows are found after
// the heading tree is built. Locate it by span.
const phaseOf = (slice) =>
  Object.values(C)
    .filter(
      (c) =>
        c.file === 'slices' &&
        !c.flags.includes('row') &&
        c.span.start < slice.span.start &&
        c.span.end >= slice.span.start,
    )
    .sort((a, b) => b.level - a.level || b.span.start - a.span.start)[0];

const phaseProse = (phase) =>
  !phase
    ? ''
    : phase.segments[0].text
        .split('\n')
        .filter((l) => l.trim() && !/^(#|\||---)/.test(l.trim()))
        .join('\n');

// A menu of one child is not a choice: the reader fetches that child every time. arch §1 has
// one child, the "who may see what" table, and sits just under the threshold; a menu there
// would hide the table from every slice that cites it.
const menued = (c) => c.children.length > 1 && c.tokens > MENU_OVER;

// What a chunk costs to read through this tool: a menued parent charges only its preamble.
const cost = (c) => (menued(c) ? c.selfTokens : c.tokens);
const gist = (c) =>
  c.flags.includes('superseded') ? `${c.retiredAs} ${c.supersededBy}. ${c.abstract}` : c.abstract;

// Everything a printed chunk cites, every descendant's citations included when it prints whole,
// since a whole parent prints its whole subtree. arch §1's child cites D-55 and D-130; reading
// only the parent's own body left both out of S-01's brief and its one-hop list.
const subtreeCites = (c) => [...c.cites, ...c.children.flatMap((k) => subtreeCites(C[k]))];
const citesIn = (c) => (menued(c) ? c.cites : subtreeCites(c));

// In a brief, a long architecture section prints the bullets and rows that name the slice or a
// decision its row or note cites. The section is written per function and per column, so most of
// it is other slices' work: S-77 needed the job table and was handed all of §5.
const trimFor = (slice, c) => {
  if (c.file !== 'arch' || menued(c) || c.tokens <= MENU_OVER) return null;
  const ids = [slice.key, ...slice.cites.map((id) => C[id].key).filter((k) => /^D-/.test(k ?? ''))];
  const re = new RegExp(`\\b(${ids.join('|')})\\b`);
  return (line) => re.test(line);
};

const plan = (slice) => {
  const expand = [slice.slug];
  const next = [];
  const seen = new Set([slice.slug]);
  const phase = phaseOf(slice);
  // The phase paragraph overrides the spec sections below it on purpose, so what it cites is
  // part of the slice. hb §14.3, D-122 and D-72 reached no Phase 3 brief before this. A slice
  // the phase paragraph names is another slice's business and stays out.
  const phaseCites = (phase?.cites ?? []).filter((id) => !C[id].flags.includes('row'));
  for (const id of [...slice.cites, ...phaseCites]) {
    if (seen.has(id)) continue;
    seen.add(id);
    // Never expand a retracted decision into a brief. D-45 reaches S-21 through D-57,
    // the slice holding the image-serving authorization check.
    if (C[id].flags.includes('superseded')) next.push(id);
    // A brief carries the rows of the slices it depends on. A slice a note only names goes
    // one hop out: S-25's note names S-03 as a place it touches, and printing S-03's row
    // and notes would spend tokens on another slice's warnings.
    else if (C[id].flags.includes('row') && !slice.deps.includes(C[id].key)) next.push(id);
    else expand.push(id);
  }
  for (const id of expand.slice(1))
    for (const n of citesIn(C[id])) if (!seen.has(n)) (seen.add(n), next.push(n));
  const prose = phaseProse(phase);
  return { expand, next, prose, menus: expand.filter((s) => menued(C[s])).length };
};

// One brief, as lines. `slice`, `toc` and `check` all go through this, so the cost `toc`
// prints is the size of the brief `slice` prints. Both used to add up section sizes only,
// leaving out every provenance line and the one-hop list, and ran about 10% low.
const render = (slice) => {
  const lines = [];
  const put = (l = '') => lines.push(l);
  const { expand, next, prose, menus } = plan(slice);
  if (prose) {
    put(`--- ${phaseOf(slice).title} · applies to every slice in this phase`);
    put('');
    put(prose);
    put('');
  }
  for (const s of expand) emit(C[s], put, trimFor(slice, C[s]));
  for (const s of next.filter((x) => C[x].flags.includes('superseded'))) {
    put(`--- ${C[s].display} NOT EXPANDED`);
    put(`    ${C[s].abstract}`);
    put(`    ${C[s].retiredAs} ${C[s].supersededBy}. Do not build from it.`);
    put('');
  }
  put(`one hop out: ${next.map((s) => C[s].display || s).join(' ')}`);
  // The checklist every slice is measured against is not in any brief and is too long to
  // put in every one. Name it, now that a chunk without a section number can be addressed.
  put('done means: doc slices:definition-of-done');
  // The header is part of what the reader pays for, and leaving it out put every brief 17
  // tokens over its own figure. `~N` is one word whatever N is, so counting with 0 is exact.
  const head = (n) => `=== slice ${slice.key} · ${expand.length} sections · ~${n} tok ===`;
  const cost = tokens([head(0), '', ...lines].join('\n'));
  return { lines: [head(cost), '', ...lines], cost, menus };
};

const verbs = {};

verbs.print = (words) => {
  // `--only a,b` or `--only a b`: every word after it is a word to look for.
  const at = words.indexOf('--only');
  const only = (at === -1 ? [] : words.slice(at + 1))
    .flatMap((w) => w.toLowerCase().split(','))
    .filter(Boolean);
  const list = at === -1 ? words : words.slice(0, at);
  const keep = only.length ? (l) => only.some((w) => l.toLowerCase().includes(w)) : null;
  for (const t of list) {
    const r = resolve(t);
    if (r?.ambiguous) {
      say(`"${t}" is a section in more than one document. Say which:`);
      for (const o of r.ambiguous) say(`  doc '${o}'`);
      say('');
    } else if (!r) {
      const n = near(t);
      say(`no chunk matches "${show(t)}".`);
      if (n.length) out.push(...n);
      else if (/^[a-z]+$/i.test(t) && list.length > 1)
        say(`  "${t}" is not a command either. Commands: slice, brief, why, for, grep, toc, check`);
      else say(`  ids look like: spec §4.11 · hb §7 · arch §3 · D-57 · S-21`);
      say('');
    } else emit(C[r], say, keep);
  }
};

// Which rules govern a file: the AGENTS.md files above it, the sections that name it, and the ids
// its own comments cite. One line each, so an agent picks what to read. A folder answers for
// everything under it.
verbs.for = (paths) => {
  if (!paths.length) return say('which file? e.g. doc for apps/api/src/app.ts');
  paths.forEach((given, i) => {
    if (i) say('');
    const rel = relative(root, resolvePath(process.cwd(), given)).split('\\').join('/');
    // A path typed from the repo root while standing in a package.
    const path = existsSync(join(root, rel)) ? rel : given.replace(/^\.\//, '');
    if (!path || path.startsWith('..') || !existsSync(join(root, path)))
      return say(`no file or folder at "${show(given)}".`);
    say(`=== for ${path} ===`);
    say('');
    const parts = path.split('/');
    const agents = parts
      .map((_, n) => [...parts.slice(0, n), 'AGENTS.md'].join('/'))
      .filter((f) => existsSync(join(root, f)));
    say(`instructions: ${agents.join(' ')}`);
    say('');
    // Docs name a file by its path, or by its end with the package left off. A bare name is enough
    // only when it is distinctive, or `index.ts` would match every package.
    const ends = parts.map((_, n) => parts.slice(n).join('/')).filter((e) => e.includes('/'));
    const base = parts.at(-1);
    if (/[-_].*\.|\d/.test(base) || parts.length === 1) ends.push(base);
    // Or by its name in one place and its folder in another: "`runner.ts` in `apps/mobile/...`".
    const folder = parts.slice(0, -1).join('/');
    const named = (c) => {
      const text = c.segments.map((s) => s.text).join('\n');
      if (ends.some((e) => text.includes(e))) return true;
      return parts.length > 2 && text.includes(folder) && text.includes(`\`${base}\``);
    };
    const inside = (by) => by === path || by.startsWith(`${path}/`);
    const all = Object.values(C).filter((c) => !c.flags.includes('superseded'));
    const line = (c) =>
      say(
        // A decision's first sentence is usually "Amends D-nn", so its title says more.
        `  ~${String(cost(c)).padStart(5)} tok  ${(c.display || c.slug).padEnd(16)} ${c.file === 'dlog' ? c.title : gist(c)}`,
      );
    const naming = all.filter(named);
    say(`sections that name it: ${naming.length || 'none'}`);
    naming.forEach(line);
    say('');
    const cited = all.filter((c) => !naming.includes(c) && c.citedBy.some(inside));
    say(`cited in its code: ${cited.length || 'none'}`);
    cited.forEach(line);
  });
};

// Every id given gets a brief. `doc slice S-01 S-02` used to build S-01 and drop S-02 in
// silence.
verbs.slice = (ids) => {
  if (!ids.length) return say('which slice? e.g. doc slice S-21. List them: doc toc slices');
  ids.forEach((id, i) => {
    if (i) say('');
    const r = resolve(id);
    if (!r || r.ambiguous) {
      const n = near(id);
      say(`no slice matches "${show(id)}".`);
      if (n.length) out.push(...n);
      else say('  slice ids look like S-01 … S-31 and P0-1 … P0-9. List them: doc toc slices');
      return;
    }
    const slice = C[r];
    if (!slice.flags.includes('row')) {
      const d = slice.display || r;
      return say(`${d} is not a slice. To read it: doc ${d}. To list the slices: doc toc slices`);
    }
    out.push(...render(slice).lines);
  });
};

// Every document calls the output a brief, so `doc brief S-21` is what someone types. It
// used to fall through to print, which returned the one-line row and none of the sections,
// looking like a successful retrieval.
verbs.brief = verbs.slice;

// Every id given gets an answer; `doc why D-57 D-60` used to answer D-57 and drop D-60.
// `--refs` leaves out the body, which a brief has usually printed already, and keeps what a
// reader checks it for: who cites it, and the lines that changed it since.
verbs.why = (list) => {
  const refs = list.includes('--refs');
  const ids = list.filter((a) => a !== '--refs');
  if (!ids.length) return say('which decision? e.g. doc why D-57');
  ids.forEach((id, i) => {
    if (i) say('');
    const r = resolve(id);
    if (!r || r.ambiguous) return verbs.print([id]);
    const c = C[r];
    say(`=== why ${c.display || r} · ${c.citedBy.length} inbound citations ===`);
    say(`${c.display || ''} ${c.title}`.trim());
    say(
      `${c.path}:${c.span.start}-${c.span.end} · ${c.tokens} tok${c.flags.includes('risk') ? ' · risk accepted' : ''}`,
    );
    if (c.flags.includes('superseded')) say(`${c.retiredAs} ${c.supersededBy}`);
    say('');
    say('REOPENING THIS BREAKS:');
    const groups = {};
    for (const b of c.citedBy) (groups[C[b] ? C[b].file : 'other'] ||= []).push(C[b]?.display || b);
    for (const [k, v] of Object.entries(groups)) say(`  ${k.padEnd(7)} ${v.join(' ')}`);
    say('');
    if (!refs) return say(body(c));
    const changes = body(c)
      .split('\n')
      .filter((l) => AMENDED.test(l));
    say(changes.length ? CHANGED : 'NOT AMENDED');
    for (const l of changes) say(l);
  });
};

verbs.grep = (list) => {
  const term = list.join(' ').trim();
  if (!term) return say('grep needs a term: doc grep variant_version');
  // A term longer than any heading is a mistake, and past ~40k it exceeds the regex limit.
  if (term.length > 200) return say(`that term is ${term.length} characters. Try a shorter one.`);
  const re = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  const hits = Object.values(C)
    .map((c) => ({
      c,
      n: (
        c.segments
          .map((s) => s.text)
          .join('\n')
          .match(re) || []
      ).length,
    }))
    .filter((h) => h.n)
    .sort((a, b) => b.n - a.n);
  say(`=== grep ${term} · ${hits.length} sections ===`);
  say('');
  for (const { c, n } of hits) {
    say(
      `${String(n).padStart(3)}x  ${(c.display || c.slug).padEnd(16)} ~${String(cost(c)).padStart(5)} tok  ${c.path}:${c.selfSpan.start}`,
    );
    say(`      ${c.abstract}`);
  }
  if (!hits.length) say(`nothing in docs/ mentions "${term}".`);
};

verbs.toc = ([key]) => {
  const fk = fileKey(key);
  if (!fk)
    return say(
      `${key ? `unknown file "${show(key)}". ` : ''}Which file? One of: spec hb dlog arch slices`,
    );
  const list = Object.values(C).filter((c) => c.file === fk && c.level < 9);
  const rows = Object.values(C).filter((c) => c.file === fk && c.flags.includes('row'));
  const n = rows.length
    ? `${list.length} sections, ${rows.length} slices`
    : `${list.length} sections`;
  say(`=== toc ${FILES[fk].label || fk} · ${n} · ${FILES[fk].path} ===`);
  say('');
  for (const c of list) {
    const pad = '  '.repeat(Math.max(0, Math.min(c.level, 5) - 1));
    const sum = c.abstract !== c.title || c.flags.includes('superseded') ? `  ${gist(c)}` : '';
    say(
      `${String(c.tokens).padStart(6)} tok  ${pad}${(c.display || '').padEnd(12)} ${c.title}${sum}`.slice(
        0,
        160,
      ),
    );
  }
  // The slices are the point of this file, and what matters about one before you start is
  // what its brief costs. Derived, so it cannot disagree with the brief.
  if (!rows.length) return;
  say('');
  say(`    what \`doc slice <id>\` costs. + means a cited section is too large to print,`);
  say(`    so the brief lists its parts and you read one more:`);
  let phase = null;
  for (const r of rows) {
    const p = phaseOf(r);
    if (p && p !== phase) (say(''), say(`    ${p.title}`), (phase = p));
    const { cost, menus } = render(r);
    say(
      `      ~${String(cost).padStart(5)} tok${menus ? ' +' : '  '} ${(r.key || '').padEnd(6)} ${r.title}`.slice(
        0,
        150,
      ),
    );
  }
};

// The parts of an agent file both tools read: name, description and the instructions. Neither
// format needs a parser for that much; these TOML basic strings unescape only \" and \\.
const mdAgent = (t) => {
  const m = t.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!m) return null;
  const field = (k) => m[1].match(new RegExp(`^${k}:[ \\t]*(.*)$`, 'm'))?.[1].trim();
  return { name: field('name'), description: field('description'), body: m[2].trim() };
};
const tomlAgent = (t) => {
  // Any other backslash is a TOML escape that would change the text, or one Codex refuses.
  const unescape = (s) => s?.replace(/\\(["\\])/g, '$1');
  const str = (k) =>
    t.match(new RegExp(`^${k}[ \\t]*=[ \\t]*"((?:[^"\\\\]|\\\\.)*)"[ \\t]*$`, 'm'))?.[1];
  const body = t.match(/^developer_instructions[ \t]*=[ \t]*"""\n?([\s\S]*?)"""/m)?.[1];
  return {
    name: unescape(str('name')),
    description: unescape(str('description')),
    body: unescape(body)?.trim(),
  };
};
const agentDrift = (mdText, tomlText) => {
  if (mdText === null)
    return { line: 1, msg: 'has no .claude/agents/ twin; write one, or delete this copy' };
  if (tomlText === null)
    return {
      line: 1,
      msg: 'has no .codex/agents/ twin; write one with the same name, description and instructions',
    };
  const lf = (t) => t.split(/\r\n|\r/).join('\n');
  const md = mdAgent(lf(mdText));
  const toml = tomlAgent(lf(tomlText));
  const escape = lf(tomlText)
    .split('\n')
    .findIndex((l) => /\\(?!["\\])/.test(l.replace(/\\\\/g, '')));
  if (escape !== -1)
    return {
      line: escape + 1,
      msg: 'holds a backslash TOML reads as an escape, which Codex either changes or refuses; write it as \\\\, or reword the line in both twins',
    };
  if (!md)
    return { line: 1, msg: 'its .claude/agents/ twin has no frontmatter to compare against' };
  for (const k of ['name', 'description'])
    if (md[k] !== toml[k])
      return { line: 1, msg: `its ${k} differs from its .claude/agents/ twin's; copy that over` };
  const want = md.body
    .split('.claude/skills/slice/SKILL.md')
    .join('.agents/skills/slice/SKILL.md')
    .split('\n');
  const have = (toml.body ?? '').split('\n');
  const at = want.findIndex((l, i) => l !== have[i]);
  if (at === -1 && have.length === want.length) return null;
  const i = at === -1 ? want.length : at;
  const start = lf(tomlText)
    .split('\n')
    .findIndex((l) => /^developer_instructions\b/.test(l));
  return {
    line: start + 2 + i,
    msg: `developer_instructions differs from its .claude/agents/ twin at line ${i + 1} of the instructions, which there reads "${(want[i] ?? '(the end)').slice(0, 80)}". Copy the body over, with .claude/skills/ swapped for .agents/skills/`,
  };
};

verbs.check = () => {
  const e = [...index.errors];
  // Parsing clean is not the same as working. Render every brief, file reads included,
  // because the gate runs on every markdown commit and a crash in the slice path is
  // invisible to a parse check.
  for (const c of Object.values(C)) {
    if (!c.flags.includes('row')) continue;
    try {
      render(c);
    } catch (err) {
      e.push({
        code: 'brief-fails',
        file: c.path,
        line: c.span.start,
        msg: `${c.key}: ${err.message}`,
      });
    }
  }
  // Claude Code reads AGENTS.md only where no CLAUDE.md exists, so one of these switches every
  // agent rule off without a warning (D-116). The pre-commit snapshot holds only tracked
  // files, so there this catches a committed one; a local run also catches an untracked one.
  for (const dir of [
    '',
    '.claude/',
    'apps/api/',
    'apps/mobile/',
    'worker/',
    'packages/shared-types/',
  ])
    for (const name of ['CLAUDE.md', 'CLAUDE.local.md'])
      if (existsSync(join(root, ...`${dir}${name}`.split('/'))))
        e.push({
          code: 'claude-md',
          file: `${dir}${name}`,
          line: 1,
          msg: 'delete it and put its content in the AGENTS.md beside it (D-116)',
        });
  // Codex reads the slice skill from .agents/, Claude Code from .claude/. A symlink breaks on
  // a Windows checkout without symlink support, so it is a copy that has to stay identical.
  const skill = (p) => {
    try {
      return readFileSync(join(root, ...p.split('/')), 'utf8');
    } catch {
      return null;
    }
  };
  const claudeSkill = skill('.claude/skills/slice/SKILL.md');
  if (claudeSkill !== null && skill('.agents/skills/slice/SKILL.md') !== claudeSkill)
    e.push({
      code: 'skill-drift',
      file: '.agents/skills/slice/SKILL.md',
      line: 1,
      msg: 'differs from .claude/skills/slice/SKILL.md; copy that file over it',
    });
  // The same holds for the two slice agents: Codex reads `.codex/agents/<name>.toml`, Claude
  // Code `.claude/agents/<name>.md`. The auditor's Codex copy lost a sentence with nothing
  // noticing. The instructions differ only in which copy of the skill they point at.
  const agents = (dir, ext) => {
    try {
      return readdirSync(join(root, ...dir.split('/')))
        .filter((f) => f.endsWith(ext))
        .map((f) => f.slice(0, -ext.length));
    } catch {
      return null;
    }
  };
  // The issue template's readiness rows are the Definition of done's labels, which
  // scripts/readiness.mjs reads from docs/WorkSlices.md. A row the template lacks is one the
  // done stage never fills, and cleanup refuses every merge until someone notices why.
  const template = skill('.github/ISSUE_TEMPLATE/slice.md');
  const dod = readFileSync(join(root, 'docs', 'WorkSlices.md'), 'utf8')
    .split(/^## Definition of done\s*$/m)[1]
    ?.split(/^## /m)[0];
  if (template !== null && dod) {
    const want = [...dod.matchAll(/^- \[ \] \*\*([^*]+?)\.\*\*/gm)].map((m) => m[1]);
    const have = [
      ...(template.split(/^## Readiness\s*$/m)[1] ?? '').matchAll(/^\|\s*([^|]+?)\s*\|/gm),
    ]
      .map((m) => m[1])
      .filter((c) => c !== 'Item' && !/^-+$/.test(c));
    if (want.join('\n') !== have.join('\n'))
      e.push({
        code: 'readiness-rows',
        file: '.github/ISSUE_TEMPLATE/slice.md',
        line: 1,
        msg: `its Readiness rows are "${have.join(', ')}" and the Definition of done's labels are "${want.join(', ')}"; make the rows match, in order`,
      });
  }
  const codexAgents = agents('.codex/agents', '.toml');
  if (codexAgents !== null)
    for (const name of new Set([...(agents('.claude/agents', '.md') ?? []), ...codexAgents])) {
      const toml = skill(`.codex/agents/${name}.toml`);
      const drift = agentDrift(skill(`.claude/agents/${name}.md`), toml);
      if (drift)
        e.push({
          code: 'agent-drift',
          file: toml === null ? `.claude/agents/${name}.md` : `.codex/agents/${name}.toml`,
          line: drift.line,
          msg: drift.msg,
        });
    }
  // Every direct dependency has a row in docs/StackDocs.md at its pinned major, and CI runs the
  // Node devEngines.runtime pins (D-199).
  e.push(...stackErrors(root));
  if (e.length) {
    console.log(`docs:check FAILED, ${e.length} error(s)`);
    for (const x of e) console.log(`  ${x.code}  ${x.file}:${x.line}  ${x.msg}`);
  } else {
    console.log(
      `docs:check ok  ${index.stats.chunks} sections, ${index.stats.citations} citations, 0 errors`,
    );
  }
  process.exit(e.length ? 1 : 0);
};

const [head, ...rest] = args;
if (!head || head === '--help' || head === '-h')
  console.log(
    'usage: doc <id|§n|D-nn>... [--only <word>...] | slice S-nn | why D-nn... [--refs] | for <file>... | grep <term> | toc <file> | check   [--part <n>] [--all]',
  );
else if (Object.hasOwn(verbs, head)) verbs[head](rest);
else verbs.print(args);

// Cuts an answer into parts of at most PAGE characters. A part ends where a section ends when one
// does in its second half, and at a line otherwise.
const pages = (lines) => {
  const parts = [];
  let from = 0;
  while (from < lines.length) {
    let to = from;
    let size = 0;
    while (to < lines.length && (to === from || size + lines[to].length + 1 <= PAGE))
      size += lines[to++].length + 1;
    if (to < lines.length)
      for (let cut = to, tail = 0; cut > from + 1 && tail < PAGE / 2; cut--) {
        if (lines[cut].startsWith('--- ')) {
          to = cut;
          break;
        }
        tail += lines[cut - 1].length + 1;
      }
    parts.push(lines.slice(from, to).join('\n').trimEnd());
    from = to;
  }
  return parts;
};
const text = out.join('\n');
if (paging.all || text.length <= PAGE) {
  if (out.length) console.log(text);
} else {
  const parts = pages(text.split('\n'));
  const n = Math.min(Math.max(paging.part, 1), parts.length);
  const words = argv.map((a) => (/[^\w./:=,-]/.test(a) ? `'${a}'` : a)).join(' ');
  console.log(parts[n - 1]);
  console.log(
    n < parts.length
      ? `\n=== part ${n} of ${parts.length}, ${text.length} characters in all. Next: node scripts/doc.mjs ${words} --part ${n + 1} ===`
      : `\n=== part ${n} of ${parts.length}, the last ===`,
  );
}
