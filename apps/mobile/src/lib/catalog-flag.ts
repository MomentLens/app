// True while the screen catalog shows a fixture (D-198). Only features/catalog sets it, and that
// code exists only in development and bench builds, so in a release build under the real id it
// stays false. It lives here, outside the catalog, so code that ships everywhere can read it
// without pulling the catalog in.
export const catalogFlag = { active: false };
