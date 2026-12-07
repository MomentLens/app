import { Redirect } from 'expo-router';
import type { ComponentType } from 'react';

// The screen catalog (D-198), in development and bench builds only. Expo Router finds this file in
// every build, so it stays; the condition is written out here so that Metro folds it to `false` in
// a release build and leaves the catalog out of the bundle. There the route sends people home.
const Catalog: ComponentType | null =
  __DEV__ || process.env.EXPO_PUBLIC_BENCH === '1'
    ? // eslint-disable-next-line @typescript-eslint/no-require-imports -- an import cannot be left out of a release bundle
      require('@/features/catalog/catalog-screen').CatalogScreen
    : null;

export default function CatalogRoute() {
  return Catalog ? <Catalog /> : <Redirect href="/" />;
}
