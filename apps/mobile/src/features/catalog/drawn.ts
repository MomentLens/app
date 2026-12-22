// Tells e2e/capture.mjs when a catalog screen has finished drawing (D-198, D-204). The app knows
// that sooner and better than a script that reads the screen from outside, so it says so itself
// with one line in the phone's log:
//
//   MLCATALOG {"screen":"events","state":"loaded","role":"admin","theme":"light","route":"..."}
//
// `route` is the route file in focus. A screen that redirected somewhere else names that place
// here, so the script never saves it under the first screen's name.
import type { CatalogNavState } from '@/features/catalog/navigation';

export const DRAWN_MARK = 'MLCATALOG';

// Frames in a row with nothing left to load. An answer that starts another request does so within
// a frame or two, so five frames is past that.
const QUIET_FRAMES = 5;
// When the route in focus is not the one the catalog asked for, a redirect or a nested navigator
// may still be on its way, so the wait is about a second and a half.
const ELSEWHERE_FRAMES = 90;
// A longer gap between two frames means the app is still busy drawing.
const SLOW_FRAME_MS = 100;
// A field that takes focus as its screen opens brings the keyboard up about half a second later. A
// simulator set to use the Mac's keyboard never shows one, so the wait for it ends.
const KEYBOARD_FRAMES = 60;

// The route file in focus, as entries.ts writes it: "(app)/(tabs)/(events)/index".
export function focusedRoute(state: CatalogNavState | undefined): string {
  const names: string[] = [];
  let current = state;
  while (current) {
    const focused = current.routes[current.index ?? current.routes.length - 1];
    if (!focused) break;
    if (focused.name !== '__root') names.push(focused.name);
    current = focused.state as CatalogNavState | undefined;
  }
  return names.join('/');
}

export interface DrawnTarget {
  screen: string;
  route: string;
  state: string;
  role: string;
  theme: string;
}

export interface DrawnProbe {
  route: () => string;
  fetching: () => number;
  // The theme the screens are drawn in. NativeWind follows the phone's own event, which comes late,
  // so for a moment a dark screen is still drawn light.
  theme: () => string;
  // A field has the focus and its keyboard is not up yet.
  keyboardComing: () => boolean;
}

// Call the returned function once a frame, with the frame's time. It answers true, once, on the
// frame the screen counts as drawn. In the loading state requests never finish, so there only the
// route and the theme decide.
export function drawnWatch(target: DrawnTarget, probe: DrawnProbe): (at: number) => boolean {
  let route = '';
  let quiet = 0;
  let last = 0;
  let keyboard = 0;
  return (at) => {
    const now = probe.route();
    const slow = at - last > SLOW_FRAME_MS;
    last = at;
    const waiting =
      now === '' ||
      now.startsWith('catalog') ||
      probe.theme() !== target.theme ||
      (target.state !== 'loading' && probe.fetching() > 0) ||
      (probe.keyboardComing() && ++keyboard <= KEYBOARD_FRAMES);
    quiet = waiting || slow || now !== route ? 0 : quiet + 1;
    route = now;
    return quiet === (now === target.route ? QUIET_FRAMES : ELSEWHERE_FRAMES);
  };
}

let latest = 0;

// Logs the mark for `target` when it has drawn. A later call replaces an earlier one, so a link
// that arrives before the last screen finished never gets that screen's mark.
export function markWhenDrawn(target: DrawnTarget, probe: DrawnProbe): void {
  const turn = ++latest;
  const drawn = drawnWatch(target, probe);
  const frame = (at: number) => {
    if (turn !== latest) return;
    if (!drawn(at)) {
      requestAnimationFrame(frame);
      return;
    }
    const { screen, state, role, theme } = target;
    console.info(
      `${DRAWN_MARK} ${JSON.stringify({ screen, state, role, theme, route: probe.route() })}`,
    );
  };
  requestAnimationFrame(frame);
}
