// The doc.mjs commands that write: decide, amend and set (D-206). doc.mjs loads this file only for
// those, so a copy of the docs tool without it still reads and checks.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const LOG = 'docs/DecisionLog.md';
const OPEN = '## Open items that are not decisions yet';
// The rule itself lives in the section the Rule line names. This holds what was chosen, no more.
export const LONGEST_DECISION = 600;

export class Refused extends Error {}
const refuse = (why) => {
  throw new Refused(why);
};

const heading = (id) => new RegExp(`^### ${id}(?!\\d).*$`, 'm');
// Where an entry starts and ends: the next heading of its level or above, or the rule before one.
const entrySpan = (log, id) => {
  const at = log.match(heading(id));
  if (!at) refuse(`the log has no ${id}`);
  const rest = log.slice(at.index + at[0].length);
  const next = rest.search(/\n+(?:---\n+)?#{1,3} |\n+---\n/);
  return [at.index, next === -1 ? log.length : at.index + at[0].length + next];
};
const swap = (log, id, change) => {
  const [from, to] = entrySpan(log, id);
  return log.slice(0, from) + change(log.slice(from, to)) + log.slice(to);
};

export const nextId = (...logs) => {
  const all = logs.flatMap((l) => [...l.matchAll(/^### D-(\d+)/gm)].map((m) => Number(m[1])));
  return `D-${String(Math.max(0, ...all) + 1).padStart(2, '0')}`;
};

// The amendment goes above Reopen if, where the older entries have it.
export const amend = (log, id, by, text) =>
  swap(log, id, (entry) => {
    if (/~~\((SUPERSEDED|VOID)/.test(entry.split('\n')[0])) refuse(`${id} is retired already`);
    if (entry.includes(`**Amended (see ${by}).**`)) refuse(`${id} already says ${by} amended it`);
    const line = `**Amended (see ${by}).** ${text}`;
    const at = entry.search(/^\*\*Reopen if\.\*\*/m);
    return at === -1 ? `${entry}\n${line}` : `${entry.slice(0, at)}${line}\n${entry.slice(at)}`;
  });

// A retired entry keeps its heading and its Decision line, and names the commit that holds the rest.
export const retire = (log, id, by, verb, commit) =>
  swap(log, id, (entry) => {
    const [title, ...body] = entry.split('\n');
    if (/~~\((SUPERSEDED|VOID)/.test(title)) refuse(`${id} is retired already`);
    const decision = body.find((l) => l.startsWith('**Decision.**'));
    return [
      `${title} ~~(${verb === 'voids' ? `VOID, see ${by}` : `SUPERSEDED by ${by}`})~~`,
      ...(decision ? [decision] : []),
      `**Removed.** The rest of this entry is in git history: \`git show ${commit}:${LOG}\`.`,
    ].join('\n');
  });

const PART = /^\*\*([^*]+?)\.\*\* ?(.*)$/;
// The new entry from stdin: its own paragraphs, and an `**In D-nn.**` line for each entry it amends.
export const parseEntry = (text) => {
  const lines = text.trim().split(/\r?\n/);
  const notes = {};
  const own = lines.filter((l) => {
    const m = l.match(/^\*\*In (D-\d+)\.\*\* (.+)$/);
    if (m) notes[m[1]] = m[2].trim();
    return !m && l.trim();
  });
  const parts = Object.fromEntries(own.map((l) => l.match(PART)?.slice(1, 3)).filter(Boolean));
  const absent = ['Decision', 'Why', 'Rejected', 'Rule', 'Reopen if'].filter(
    (p) => !parts[p]?.trim(),
  );
  if (absent.length)
    refuse(`the entry needs a line for: ${absent.map((p) => `**${p}.**`).join(' ')}`);
  if (parts.Decision.length > LONGEST_DECISION)
    refuse(
      `the Decision line is ${parts.Decision.length} characters, over ${LONGEST_DECISION}. Say what was chosen, and put the rule's text in the section the Rule line names`,
    );
  if (!own[0].startsWith('**Decision.**')) refuse('the entry starts with its **Decision.** line');
  if (!/(§|arch:|none)/.test(parts.Rule))
    refuse('the Rule line names the section that holds the rule, such as hb §13.4, or says none');
  return { body: own.join('\n'), decision: parts.Decision, notes };
};

// What a Decision line does to older entries, read as the gate reads it.
export const effects = (decision, clause) => {
  const out = { amends: [], supersedes: [], voids: [] };
  for (const sentence of decision.split(/\.(?=\s|$)/))
    for (const m of sentence.matchAll(clause))
      out[m[1].toLowerCase()].push(...(m[2].match(/\bD-\d+\b/g) ?? []));
  return out;
};

export const decide = (log, title, text, { id, clause, commit }) => {
  const { body, decision, notes } = parseEntry(text);
  const does = effects(decision, clause);
  const silent = does.amends.filter((d) => !notes[d]);
  if (silent.length)
    refuse(
      `say what changed in ${silent.join(' and ')}: a line "**In ${silent[0]}.** <what changed>"`,
    );
  const unnamed = Object.keys(notes).filter((d) => !does.amends.includes(d));
  if (unnamed.length) refuse(`the Decision line does not say it amends ${unnamed.join(' or ')}`);
  if (!log.includes(`\n${OPEN}`)) refuse(`the log has no "${OPEN}" heading to add the entry above`);
  let next = log;
  for (const d of does.amends) next = amend(next, d, id, notes[d]);
  for (const verb of ['supersedes', 'voids'])
    for (const d of does[verb]) next = retire(next, d, id, verb, commit(d));
  return {
    log: next.replace(`\n${OPEN}`, () => `\n### ${id}: ${title}\n${body}\n\n${OPEN}`),
    touched: [...does.amends, ...does.supersedes, ...does.voids],
  };
};

// A section's own text, its heading and its subsections left alone, or one piece of it.
export const setText = (file, { start, end, row }, text, old) => {
  const lines = file.split('\n');
  const [from, to] = [row ? start - 1 : start, end];
  const now = lines.slice(from, to).join('\n');
  if (old) {
    const n = now.split(old).length - 1;
    if (n !== 1) refuse(`that text is there ${n} times, and it has to be there once`);
  }
  // A rule between two chapters belongs to neither, so it stays.
  const tail = now.match(/(\n+---)?\n*$/)[0] || '\n';
  const fresh = old ? now.replace(old, () => text) : row ? text : `\n${text}${tail}`;
  return [...lines.slice(0, from), ...fresh.split('\n'), ...lines.slice(to)].join('\n');
};

// ---- Run by doc.mjs ------------------------------------------------------------------------------------

const git = (root, ...args) => {
  try {
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return '';
  }
};
const input = () => {
  const text = process.stdin.isTTY ? '' : readFileSync(0, 'utf8').replace(/\r\n/g, '\n').trimEnd();
  return text || refuse('the text comes on stdin, such as a heredoc');
};

export const write = (verb, words, { root, resolve, index, build, clause, say }) => {
  const path = join(root, LOG);
  const before = new Set(index.errors.map((e) => `${e.code}${e.msg}`));
  // Kept only if the docs still pass, unless `keep`: a section can cite one that is written next.
  const save = (file, text, { keep = false } = {}) => {
    const was = readFileSync(file, 'utf8');
    writeFileSync(file, text);
    const after = build();
    const bad = after.errors.filter((e) => !before.has(`${e.code}${e.msg}`));
    if (bad.length && !keep) writeFileSync(file, was);
    for (const e of bad.slice(0, 8)) say(`  ${e.code}  ${e.file}:${e.line}  ${e.msg}`);
    if (bad.length > 8) say(`  and ${bad.length - 8} more: doc check`);
    if (bad.length && !keep) refuse('nothing was written, for the errors above');
    return after;
  };
  const citing = (after, ids, but) => {
    for (const id of ids) {
      const by = Object.values(after.chunks).find((c) => c.key === id)?.citedBy ?? [];
      const names = by.map((b) => after.chunks[b]?.display || b).filter((n) => n !== but);
      if (names.length) say(`cites ${id}, so read whether it still holds: ${names.join(' ')}`);
    }
  };

  if (verb === 'decide') {
    const title = words.join(' ').trim() || refuse('doc decide "<title>", with the entry on stdin');
    const log = readFileSync(path, 'utf8');
    const main = ['origin/main', 'main'].find((r) => git(root, 'show', `${r}:${LOG}`)) ?? 'HEAD';
    const last = (ref) => git(root, 'log', '-1', '--format=%h', ref, '--', LOG).trim();
    const id = nextId(log, git(root, 'show', `${main}:${LOG}`));
    const { log: next, touched } = decide(log, title, input(), {
      id,
      clause,
      // An entry this branch added is in no commit of main.
      commit: (d) => last(heading(d).test(git(root, 'show', `${main}:${LOG}`)) ? main : 'HEAD'),
    });
    const after = save(path, next);
    say(`${id} added.`);
    citing(after, touched, id);
  } else if (verb === 'amend') {
    const [old, by, ...text] = words;
    if (!/^D-\d+$/.test(old ?? '') || !/^D-\d+$/.test(by ?? ''))
      refuse('doc amend <old D-nn> <new D-nn> "<what changed>"');
    if (!text.length) refuse(`say what ${by} changed in ${old}`);
    const after = save(path, amend(readFileSync(path, 'utf8'), old, by, text.join(' ')));
    say(`${old} now says ${by} amended it.`);
    citing(after, [old], by);
  } else {
    const at = words.indexOf('--old');
    const old = at === -1 ? null : words[at + 1] || refuse('--old takes the text to replace');
    const id = words.filter((_, i) => at === -1 || (i !== at && i !== at + 1)).join(' ');
    const key = resolve(id);
    if (!key || key.ambiguous)
      refuse(`"${id}" is not one section. An id looks like hb §13.4, or S-21`);
    const c = index.chunks[key];
    const row = c.flags.includes('row');
    if (c.file === 'dlog' && !old) refuse('a decision is not rewritten: doc amend, or doc decide');
    const file = join(root, c.path);
    const span = { start: c.selfSpan.start, end: c.selfSpan.end, row };
    save(file, setText(readFileSync(file, 'utf8'), span, input(), old), { keep: true });
    say(`${c.display || key} written: ${c.path}:${c.selfSpan.start}`);
  }
};
