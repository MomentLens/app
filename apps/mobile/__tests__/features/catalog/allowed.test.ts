import { expect, it, jest } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { catalogAllowed } from '@/features/catalog/allowed';

jest.mock('expo', () => ({ requireOptionalNativeModule: () => null }));

it('keeps the catalog out of the app people use, and opens it in the test and bench apps', () => {
  const { expo } = JSON.parse(readFileSync(join(__dirname, '../../../app.json'), 'utf8')) as {
    expo: { android: { package: string }; ios: { bundleIdentifier: string } };
  };
  expect(catalogAllowed(expo.android.package)).toBe(false);
  expect(catalogAllowed(expo.ios.bundleIdentifier)).toBe(false);
  expect(catalogAllowed('me.momentlens.app.test')).toBe(true);
  expect(catalogAllowed('me.momentlens.app.bench')).toBe(true);
});
