#!/usr/bin/env python3
"""Bookkeeping for the MomentLens delta audit (S-39, D-203). Reads the repository; writes only
inside the run folder, which is this script's parent folder unless AUDIT_DIR names another.

  python3 tools/audit.py status          which units are missing, partial or complete
  python3 tools/audit.py s40 <unit>      the S-40-routed lines a skeptic unit checks
  python3 tools/audit.py index           build INDEX.md from every summary block
  python3 tools/audit.py check [file]    validate SYNTHESIS.md (or the file named) and issues/*.md

The baseline commit is read from STATE.md, the line that starts "Baseline:". Citations are
checked against the tree at that commit, so the check holds after main moves on.
"""
import glob
import os
import re
import subprocess
import sys

AUDIT = os.environ.get("AUDIT_DIR") or os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ROOT = subprocess.run(["git", "rev-parse", "--show-toplevel"], cwd=AUDIT,
                      capture_output=True, text=True).stdout.strip()
SENTINEL = "<!-- complete -->"
VERDICTS = ("confirmed", "partly", "wrong", "unverifiable")
STATUSES = ("fixed", "open", "owned", "overtaken", "unreproducible")

# Run order. Lanes 1 to 3 take code and re-check threads; screen threads run one at a time
# in lane 4 because they share the devices.
CODE = ["p5-render", "p5-serve", "p6-account", "rc-api-db", "p5-detect", "p5-regions",
        "p6-lifecycle", "rc-worker", "rc-ui", "rc-ux", "rc-infra-deps", "rc-ax-docs"]
SCREENS = ["sc-album", "sc-settings-system", "sc-entry", "sc-create-manage", "sc-capture"]
THREADS = CODE + SCREENS
# One skeptic per group of reports, over the S-40-routed lines only.
SKEPTICS = {
    "s40-code": [t for t in THREADS if t.startswith(("p5-", "p6-"))],
    "s40-rc": [t for t in THREADS if t.startswith("rc-")],
    "s40-sc": SCREENS,
}
BANNED = [
    "delve", "crucial", "pivotal", "showcase", "tapestry", "testament", "underscore", "leverage",
    "utilize", "robust", "seamless", "meticulous", "vibrant", "game-changer", "low-hanging",
    "deep dive", "it's worth noting", "at its core", "let's dive",
]
CODE_EXT = "ts|tsx|js|jsx|mjs|cjs|py|sql|sh|json|toml|yml|yaml|md|kt|swift|css|conf|txt"
CITE = re.compile(r"(?<![\w/.(\[-])((?:[\w.@()\[\]+-]+/)*[\w.@()\[\]+-]+\.(?:%s))(?::(\d+))?(?![\w/])" % CODE_EXT)
ID = re.compile(r"\b((?:rc|p5|p6|sc)-[a-z-]+?-\d{2})\b")


def read(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.read()
    except FileNotFoundError:
        return None


def state(path):
    text = read(path)
    if text is None:
        return "missing"
    return "complete" if SENTINEL in text[-400:] else "partial"


def baseline():
    m = re.search(r"^Baseline:\s*`?([0-9a-f]{7,40})`?", read(f"{AUDIT}/STATE.md") or "", re.M)
    if not m:
        sys.exit("STATE.md has no 'Baseline:' line")
    return m.group(1)


def git(*args):
    return subprocess.run(["git", *args], cwd=ROOT, capture_output=True, text=True).stdout


def lines(text, tag):
    return [[p.strip() for p in l.split("|")][1:] for l in (text or "").splitlines()
            if l.startswith(tag + " |")]


def skeptic_needed(unit):
    return any(len(r) > 2 and r[2] == "S-40" for t in SKEPTICS[unit]
               for r in lines(read(f"{AUDIT}/reports/{t}.md"), "FINDING")) or \
        any(len(r) > 2 and r[2] == "S-40" for t in SKEPTICS[unit]
            for r in lines(read(f"{AUDIT}/reports/{t}.md"), "RECHECK"))


def cmd_status():
    todo = 0
    print("unit                 state")
    for t in THREADS:
        s = state(f"{AUDIT}/reports/{t}.md")
        todo += s != "complete"
        print(f"read   {t:<16} {s}")
    for u, ts in SKEPTICS.items():
        if not all(state(f"{AUDIT}/reports/{t}.md") == "complete" for t in ts):
            s = "waiting"
        elif not skeptic_needed(u):
            s = "not needed"
        else:
            s = state(f"{AUDIT}/verify/{u}.md")
        todo += s not in ("complete", "not needed")
        print(f"verify {u:<16} {s}")
    s = state(f"{AUDIT}/SYNTHESIS.md")
    todo += s != "complete"
    print(f"write  {'syn':<16} {s}")
    print(f"units still to finish: {todo}")


def cmd_s40():
    unit = sys.argv[2] if len(sys.argv) > 2 else ""
    if unit not in SKEPTICS:
        sys.exit(f"unit must be one of {', '.join(SKEPTICS)}")
    n = 0
    for t in SKEPTICS[unit]:
        text = read(f"{AUDIT}/reports/{t}.md")
        for tag in ("FINDING", "RECHECK"):
            for r in lines(text, tag):
                if len(r) > 2 and r[2] == "S-40":
                    n += 1
                    print(f"{tag} | " + " | ".join(r) + f"   [reports/{t}.md]")
    print(f"{n} lines routed to S-40")


def cmd_index():
    out = ["# Index of the delta audit", "", "Built by `tools/audit.py index`. Do not edit by hand.", "",
           f"Baseline `{baseline()}`.", ""]
    verdicts = {}
    for u in SKEPTICS:
        for r in lines(read(f"{AUDIT}/verify/{u}.md"), "VERDICT"):
            if len(r) >= 3:
                verdicts[r[0]] = (r[1], r[2], r[3] if len(r) > 3 else "")
    tally = {}
    for t in THREADS:
        text = read(f"{AUDIT}/reports/{t}.md")
        out += [f"## {t}", "", f"Report: `reports/{t}.md` ({state(f'{AUDIT}/reports/{t}.md')}).", ""]
        for h in lines(text, "HEADLINE"):
            out += ["Headline: " + h[0], ""]
        fs = lines(text, "FINDING")
        if fs:
            out += ["| id | severity | route | skeptic | title | claim |", "|---|---|---|---|---|---|"]
            for f in fs:
                f += [""] * (6 - len(f))
                v = verdicts.get(f[0])
                route = v[1] if v and v[1] else f[2]
                out.append(f"| {f[0]} | {f[1]} | {route} | {v[0] if v else ''} | {f[3]} | {f[4]} |")
                tally[route.split(":")[0] if route else "?"] = tally.get(route.split(":")[0] if route else "?", 0) + 1
            out.append("")
        rs = lines(text, "RECHECK")
        if rs:
            by = {}
            for r in rs:
                by[r[1] if len(r) > 1 else "?"] = by.get(r[1] if len(r) > 1 else "?", 0) + 1
            out += ["Re-checks: " + ", ".join(f"{k} {v}" for k, v in sorted(by.items())), "",
                    "| november id | status | route | evidence |", "|---|---|---|---|"]
            for r in rs:
                r += [""] * (4 - len(r))
                v = verdicts.get(r[0])
                out.append(f"| {r[0]} | {r[1]} | {v[1] if v and v[1] else r[2]} | {r[3]} |")
            out.append("")
        for tag in ("INVARIANT", "SURFACE", "RULE", "QUESTION"):
            rows = lines(text, tag)
            if rows:
                out += [f"{tag.title()} lines:", ""] + ["- " + " | ".join(r) for r in rows] + [""]
    for u in SKEPTICS:
        for r in lines(read(f"{AUDIT}/verify/{u}.md"), "MISSED"):
            out.append(f"- MISSED ({u}): " + " | ".join(r))
    out.insert(5, "New findings by route: " + ", ".join(f"{k} {v}" for k, v in sorted(tally.items())))
    with open(f"{AUDIT}/INDEX.md", "w") as f:
        f.write("\n".join(out) + "\n")
    print(f"wrote INDEX.md: {sum(tally.values())} findings, {len(verdicts)} skeptic verdicts")


def cmd_check():
    base = baseline()
    files = git("ls-tree", "-r", "--name-only", base).split("\n")
    targets = [sys.argv[2]] if len(sys.argv) > 2 else \
        [f"{AUDIT}/SYNTHESIS.md"] + sorted(glob.glob(f"{AUDIT}/issues/*.md"))
    known, wrong = set(), set()
    for t in THREADS:
        for r in lines(read(f"{AUDIT}/reports/{t}.md"), "FINDING"):
            known.add(r[0])
    for u in SKEPTICS:
        for r in lines(read(f"{AUDIT}/verify/{u}.md"), "VERDICT"):
            if len(r) > 1 and r[1] == "wrong":
                wrong.add(r[0])
    lengths, total = {}, 0
    for path in targets:
        text = read(path)
        if text is None:
            print(f"{path}: missing")
            total += 1
            continue
        problems, in_code = [], False
        for n, line in enumerate(text.splitlines(), 1):
            if line.strip().startswith("```"):
                in_code = not in_code
                continue
            if in_code:
                continue
            bare = re.sub(r"`[^`]*`", "", line)
            if "—" in bare or "–" in bare:
                problems.append(f"line {n}: em or en dash")
            for w in BANNED:
                if re.search(r"\b" + re.escape(w), line.lower()):
                    problems.append(f"line {n}: banned word '{w}'")
            for m in CITE.finditer(line):
                cite, ln = m.group(1).removeprefix("./"), m.group(2)
                if "/" not in cite or cite.startswith((".slices/", "audits/", "~", "reports/", "verify/")):
                    continue
                hits = [f for f in files if f == cite or f.endswith("/" + cite)]
                if not hits:
                    problems.append(f"line {n}: {cite} is not in the tree at {base}")
                elif ln and len(hits) == 1:
                    if hits[0] not in lengths:
                        lengths[hits[0]] = git("show", f"{base}:{hits[0]}").count("\n") + 1
                    if int(ln) > lengths[hits[0]]:
                        problems.append(f"line {n}: {cite}:{ln} is past the end ({lengths[hits[0]]} lines at {base})")
            for i in ID.findall(line):
                if i not in known:
                    problems.append(f"line {n}: finding id {i} is in no report")
                elif i in wrong and "refuted" not in line.lower():
                    problems.append(f"line {n}: {i} was refuted by the skeptic")
        print(f"{os.path.relpath(path, AUDIT)}: {len(problems)} problems")
        for p in problems[:100]:
            print("  " + p)
        total += len(problems)
    sys.exit(1 if total else 0)


COMMANDS = {"status": cmd_status, "s40": cmd_s40, "index": cmd_index, "check": cmd_check}

if __name__ == "__main__":
    if len(sys.argv) < 2 or sys.argv[1] not in COMMANDS:
        sys.exit(__doc__)
    COMMANDS[sys.argv[1]]()
