// Where to tap, from the phone's accessibility tree (`uiautomator dump`). The harness reads each
// screen once before the measured rounds and taps by coordinate with `adb shell input`, which takes
// under 0.1 s on the Pixel 7 Pro, against about 7.5 s for each Maestro flow it replaced.

const ENTITIES = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' };
const decode = (s) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (whole, e) => {
    if (e[0] !== '#') return ENTITIES[e] ?? whole;
    return String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
  });

// Every <node> in a dump, with its label, testID (`resource-id`), clickable state and bounds.
// `uiautomator dump` writes one attribute set per node: text, content-desc (the accessibility
// label), resource-id, clickable, enabled, selected, bounds="[x1,y1][x2,y2]".
export function parseUiDump(xml) {
  const nodes = [];
  for (const [, body] of xml.matchAll(/<node\b([^>]*?)\/?>/g)) {
    const attrs = Object.fromEntries(
      [...body.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, k, v]) => [k, decode(v)]),
    );
    const b = attrs.bounds?.match(/^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/);
    if (!b) continue;
    const [x1, y1, x2, y2] = b.slice(1).map(Number);
    if (x2 <= x1 || y2 <= y1) continue;
    nodes.push({
      id: attrs['resource-id'] ?? '',
      text: attrs.text ?? '',
      desc: attrs['content-desc'] ?? '',
      clickable: attrs.clickable === 'true',
      enabled: attrs.enabled === 'true',
      selected: attrs.selected === 'true',
      bounds: [x1, y1, x2, y2],
    });
  }
  return nodes;
}

// The first node whose text or label is `label` exactly, or matches it when it is a RegExp. A
// string never matches part of a label: "Bench album 1" must not find "Bench album 10".
export function findNode(nodes, label) {
  const hit = (s) => (label instanceof RegExp ? label.test(s) : s === label);
  return nodes.find((n) => hit(n.text) || hit(n.desc));
}

// The first node whose resource-id (React Native's `testID` on Android) matches `testId` exactly
// or by RegExp. Native views may prefix `<package>:id/`, so an exact string also matches that
// suffix.
export function findByTestId(nodes, testId) {
  return nodes.find((n) => {
    if (!n.id) return false;
    if (testId instanceof RegExp) return testId.test(n.id);
    if (n.id === testId) return true;
    const slash = n.id.indexOf(':id/');
    return slash !== -1 && n.id.slice(slash + 4) === testId;
  });
}

export function center({ bounds: [x1, y1, x2, y2] }) {
  return [Math.round((x1 + x2) / 2), Math.round((y1 + y2) / 2)];
}
