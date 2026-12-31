# Stack docs

Every direct dependency in the repo, the version it is pinned at, and where its documentation for that version is (D-199). Agents were trained on older versions than this stack runs, so an agent that meets an error in a library reads that library's page here before it changes any code.

`node scripts/stackdocs.mjs` downloads every page below into `.stackdocs/`, which git ignores. `node scripts/stackdocs.mjs expo-camera zod` downloads only those rows. `node scripts/stackdocs.mjs --links` checks that every address still answers and downloads nothing.

`pnpm docs:check` fails when a direct dependency has no row, when a row names a dependency nothing pins any more, and when a row's major version differs from the pin (for a `0.x` version, its minor). It also fails when the Node version in CI's workflow differs from `devEngines.runtime`. So an upgrade changes its row in the same commit. Docs is the page for the pinned version where the project publishes one per version, and the project's current docs where it does not. A `-` means the project has none.

A dependency counts as direct when a `package.json` in the workspace names it, or when it sits above the `# Transitive dependencies` line in a worker requirements file.

## Runtimes

| Dependency | Pin | Docs | Migration guide | llms.txt |
|---|---|---|---|---|
| node | 26.13.1 | https://nodejs.org/docs/v26.13.1/api/ | - | - |
| bun | 1.5.0 | https://bun.com/docs | - | https://bun.com/llms.txt |
| pnpm | 12.23.0 | https://pnpm.io/motivation | - | - |
| python | 3.14 | https://docs.python.org/3.14/ | https://docs.python.org/3.14/whatsnew/3.14.html | - |

## Root

| Dependency | Pin | Docs | Migration guide | llms.txt |
|---|---|---|---|---|
| @eslint/js | 9.39.5 | https://eslint.org/docs/v9.x/ | https://eslint.org/docs/latest/use/migrate-to-9.0.0 | - |
| eslint | 9.39.5 | https://eslint.org/docs/v9.x/ | https://eslint.org/docs/latest/use/migrate-to-9.0.0 | - |
| eslint-config-prettier | 10.1.8 | https://github.com/prettier/eslint-config-prettier | - | - |
| globals | 17.14.0 | https://github.com/sindresorhus/globals | - | - |
| husky | 9.1.7 | https://github.com/typicode/husky | - | - |
| lint-staged | 17.6.2 | https://github.com/lint-staged/lint-staged | - | - |
| prettier | 3.10.1 | https://prettier.io/docs/ | - | - |
| supabase | 3.2.0 | https://supabase.com/docs/reference/cli/introduction | https://supabase.com/docs/guides/local-development/cli/migrating-to-v3 | https://supabase.com/llms.txt |
| typescript | 6.0.3 | https://www.typescriptlang.org/docs/ | - | - |
| typescript-eslint | 8.73.0 | https://typescript-eslint.io/ | - | - |
| typescript-native | npm:typescript@7.0.2 | https://www.typescriptlang.org/docs/ | - | - |

## apps/mobile

| Dependency | Pin | Docs | Migration guide | llms.txt |
|---|---|---|---|---|
| @babel/plugin-transform-react-jsx | 7.29.7 | https://babel.dev/docs/en/next/babel-plugin-transform-react-jsx | - | - |
| @expo-google-fonts/fraunces | 0.4.1 | https://github.com/expo/google-fonts/tree/master/font-packages/fraunces | - | - |
| @expo/ui | ~58.0.29 | https://docs.expo.dev/versions/v58.0.0/sdk/ui/ | - | https://docs.expo.dev/llms.txt |
| @jest/globals | 30.5.2 | https://jestjs.io/docs/30.0/getting-started | - | - |
| @react-native/jest-preset | 0.88.1 | https://reactnative.dev/docs/testing-overview | - | - |
| @sentry/cli | 3.8.0 | https://docs.sentry.io/hosted/learn/cli/ | - | - |
| @sentry/react-native | ~8.28.1 | https://docs.sentry.io/platforms/react-native/ | https://docs.sentry.io/platforms/react-native/migration/v7-to-v8/ | - |
| @shopify/flash-list | 2.3.2 | https://shopify.github.io/flash-list/docs/ | https://shopify.github.io/flash-list/docs/v2-migration | - |
| @supabase/supabase-js | 2.119.2 | https://supabase.com/docs/reference/javascript/introduction | - | https://supabase.com/llms.txt |
| @tanstack/query-async-storage-persister | 5.108.4 | https://tanstack.com/query/latest/docs/framework/react/overview | - | - |
| @tanstack/react-query | 5.108.4 | https://tanstack.com/query/latest/docs/framework/react/overview | - | - |
| @tanstack/react-query-persist-client | 5.108.4 | https://tanstack.com/query/latest/docs/framework/react/overview | - | - |
| @types/node | 26.6.7 | https://github.com/DefinitelyTyped/DefinitelyTyped/tree/master/types/node | - | - |
| @types/react | 19.3.1 | https://github.com/DefinitelyTyped/DefinitelyTyped/tree/master/types/react | - | - |
| babel-preset-expo | ~58.0.26 | https://docs.expo.dev/versions/v58.0.0/config/babel/ | - | https://docs.expo.dev/llms.txt |
| eslint-config-expo | ~58.0.4 | https://docs.expo.dev/guides/using-eslint/ | - | https://docs.expo.dev/llms.txt |
| expo | ~58.0.26 | https://docs.expo.dev/versions/v58.0.0/ | https://expo.dev/changelog | https://docs.expo.dev/llms.txt |
| expo-build-properties | ~58.0.12 | https://docs.expo.dev/versions/v58.0.0/sdk/build-properties/ | - | https://docs.expo.dev/llms.txt |
| expo-camera | ~58.0.14 | https://docs.expo.dev/versions/v58.0.0/sdk/camera/ | - | https://docs.expo.dev/llms.txt |
| expo-clipboard | ~58.0.4 | https://docs.expo.dev/versions/v58.0.0/sdk/clipboard/ | - | https://docs.expo.dev/llms.txt |
| expo-constants | ~58.0.16 | https://docs.expo.dev/versions/v58.0.0/sdk/constants/ | - | https://docs.expo.dev/llms.txt |
| expo-crypto | ~58.0.8 | https://docs.expo.dev/versions/v58.0.0/sdk/crypto/ | - | https://docs.expo.dev/llms.txt |
| expo-dev-client | ~58.0.21 | https://docs.expo.dev/versions/v58.0.0/sdk/dev-client/ | - | https://docs.expo.dev/llms.txt |
| expo-device | ~58.0.5 | https://docs.expo.dev/versions/v58.0.0/sdk/device/ | - | https://docs.expo.dev/llms.txt |
| expo-file-system | ~58.0.14 | https://docs.expo.dev/versions/v58.0.0/sdk/filesystem/ | - | https://docs.expo.dev/llms.txt |
| expo-font | ~58.0.12 | https://docs.expo.dev/versions/v58.0.0/sdk/font/ | - | https://docs.expo.dev/llms.txt |
| expo-glass-effect | ~58.0.5 | https://docs.expo.dev/versions/v58.0.0/sdk/glass-effect/ | - | https://docs.expo.dev/llms.txt |
| expo-haptics | ~58.0.8 | https://docs.expo.dev/versions/v58.0.0/sdk/haptics/ | - | https://docs.expo.dev/llms.txt |
| expo-image | ~58.0.18 | https://docs.expo.dev/versions/v58.0.0/sdk/image/ | - | https://docs.expo.dev/llms.txt |
| expo-image-manipulator | ~58.0.16 | https://docs.expo.dev/versions/v58.0.0/sdk/imagemanipulator/ | - | https://docs.expo.dev/llms.txt |
| expo-image-picker | ~58.0.10 | https://docs.expo.dev/versions/v58.0.0/sdk/imagepicker/ | - | https://docs.expo.dev/llms.txt |
| expo-linking | ~58.0.17 | https://docs.expo.dev/versions/v58.0.0/sdk/linking/ | - | https://docs.expo.dev/llms.txt |
| expo-location | ~58.0.22 | https://docs.expo.dev/versions/v58.0.0/sdk/location/ | - | https://docs.expo.dev/llms.txt |
| expo-media-library | ~58.0.14 | https://docs.expo.dev/versions/v58.0.0/sdk/media-library/ | - | https://docs.expo.dev/llms.txt |
| expo-network | ~58.0.5 | https://docs.expo.dev/versions/v58.0.0/sdk/network/ | - | https://docs.expo.dev/llms.txt |
| expo-notifications | ~58.1.9 | https://docs.expo.dev/versions/v58.0.0/sdk/notifications/ | - | https://docs.expo.dev/llms.txt |
| expo-router | ~58.0.32 | https://docs.expo.dev/versions/v58.0.0/sdk/router/ | https://docs.expo.dev/router/migrate/sdk-57-to-58/ | https://docs.expo.dev/llms.txt |
| expo-secure-store | ~58.0.4 | https://docs.expo.dev/versions/v58.0.0/sdk/securestore/ | - | https://docs.expo.dev/llms.txt |
| expo-sharing | ~58.0.23 | https://docs.expo.dev/versions/v58.0.0/sdk/sharing/ | - | https://docs.expo.dev/llms.txt |
| expo-splash-screen | ~58.0.14 | https://docs.expo.dev/versions/v58.0.0/sdk/splash-screen/ | - | https://docs.expo.dev/llms.txt |
| expo-sqlite | ~58.0.18 | https://docs.expo.dev/versions/v58.0.0/sdk/sqlite/ | - | https://docs.expo.dev/llms.txt |
| expo-status-bar | ~58.0.5 | https://docs.expo.dev/versions/v58.0.0/sdk/status-bar/ | - | https://docs.expo.dev/llms.txt |
| expo-symbols | ~58.0.5 | https://docs.expo.dev/versions/v58.0.0/sdk/symbols/ | - | https://docs.expo.dev/llms.txt |
| expo-system-ui | ~58.0.7 | https://docs.expo.dev/versions/v58.0.0/sdk/system-ui/ | - | https://docs.expo.dev/llms.txt |
| jest | 30.5.2 | https://jestjs.io/docs/30.0/getting-started | - | - |
| jest-expo | 58.0.15 | https://docs.expo.dev/develop/unit-testing/ | - | https://docs.expo.dev/llms.txt |
| nativewind | 4.2.7 | https://www.nativewind.dev/docs | - | - |
| react | 19.3.0 | https://react.dev/reference/react | - | https://react.dev/llms.txt |
| react-native | 0.88.1 | https://reactnative.dev/docs/0.88/getting-started | https://reactnative.dev/blog | https://reactnative.dev/llms.txt |
| react-native-css-interop | 0.2.7 | https://www.nativewind.dev/docs | - | - |
| react-native-gesture-handler | ~3.3.0 | https://docs.swmansion.com/react-native-gesture-handler/docs/ | - | - |
| react-native-maps | 1.29.11 | https://github.com/react-native-maps/react-native-maps | - | - |
| react-native-mmkv | 4.3.2 | https://github.com/mrousavy/react-native-mmkv | - | - |
| react-native-nitro-modules | 0.37.2 | https://nitro.margelo.com | - | - |
| react-native-qrcode-svg | 6.3.54 | https://github.com/Expensify/react-native-qrcode-svg | - | - |
| react-native-reanimated | 4.7.1 | https://docs.swmansion.com/react-native-reanimated/docs/fundamentals/getting-started | https://docs.swmansion.com/react-native-reanimated/docs/guides/migration-from-3.x | - |
| react-native-safe-area-context | ~5.11.1 | https://github.com/AppAndFlow/react-native-safe-area-context | - | - |
| react-native-screens | ~4.30.1 | https://github.com/software-mansion/react-native-screens | - | - |
| react-native-svg | 15.16.0 | https://github.com/react-native-community/react-native-svg | - | - |
| react-native-worklets | 0.13.0 | https://docs.swmansion.com/react-native-worklets/docs/ | - | - |
| tailwindcss | 3.4.19 | https://v3.tailwindcss.com/docs | - | - |
| typescript | ~6.0.3 | https://www.typescriptlang.org/docs/ | - | - |
| zustand | 5.1.0 | https://zustand.docs.pmnd.rs/ | - | - |

## apps/api

| Dependency | Pin | Docs | Migration guide | llms.txt |
|---|---|---|---|---|
| @aws-sdk/client-s3 | 3.1177.0 | https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/Package/-aws-sdk-client-s3/ | - | - |
| @aws-sdk/s3-request-presigner | 3.1177.0 | https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/Package/-aws-sdk-s3-request-presigner/ | - | - |
| @jest/globals | 30.5.2 | https://jestjs.io/docs/30.0/getting-started | - | - |
| @sentry/node | 11.17.0 | https://docs.sentry.io/platforms/javascript/guides/node/ | https://docs.sentry.io/platforms/javascript/guides/node/migration/v10-to-v11/ | - |
| @supabase/supabase-js | 2.119.2 | https://supabase.com/docs/reference/javascript/introduction | - | https://supabase.com/llms.txt |
| @swc/core | 1.16.22 | https://swc.rs | - | - |
| @swc/jest | 0.2.39 | https://github.com/swc-project/pkgs/tree/main/packages/jest | - | - |
| @types/express | 5.0.6 | https://expressjs.com/en/5x/api.html | - | - |
| @types/node | 26.6.7 | https://github.com/DefinitelyTyped/DefinitelyTyped/tree/master/types/node | - | - |
| @types/ws | 8.18.2 | https://github.com/DefinitelyTyped/DefinitelyTyped/tree/master/types/ws | - | - |
| esbuild | 0.28.2 | https://esbuild.github.io/api/ | - | - |
| express | 5.3.0 | https://expressjs.com/en/5x/api.html | https://expressjs.com/en/guide/migrating-5.html | - |
| helmet | 8.3.0 | https://helmetjs.github.io/ | - | - |
| jest | 30.5.2 | https://jestjs.io/docs/30.0/getting-started | - | - |
| pino | 10.4.0 | https://getpino.io/ | - | - |
| postgres | 4.1.1 | https://github.com/porsager/postgres/tree/v4.1.1 | https://github.com/porsager/postgres/tree/v4.1.1#upgrading-from-v3 | - |
| tsx | 4.23.15 | https://github.com/privatenumber/tsx | - | - |
| typescript | 6.0.3 | https://www.typescriptlang.org/docs/ | - | - |
| ws | 8.21.3 | https://github.com/websockets/ws/blob/8.21.3/doc/ws.md | - | - |
| zod | 4.6.7 | https://zod.dev/ | - | https://zod.dev/llms.txt |

## packages/shared-types

| Dependency | Pin | Docs | Migration guide | llms.txt |
|---|---|---|---|---|
| typescript | 6.0.3 | https://www.typescriptlang.org/docs/ | - | - |
| zod | 4.6.7 | https://zod.dev/ | - | https://zod.dev/llms.txt |

## worker

| Dependency | Pin | Docs | Migration guide | llms.txt |
|---|---|---|---|---|
| psycopg | ==3.3.9 | https://psycopg.org/psycopg3/docs/ | - | - |
| psycopg-binary | ==3.3.9 | https://psycopg.org/psycopg3/docs/ | - | - |
| boto3 | ==1.44.12 | https://docs.aws.amazon.com/boto3/latest/ | - | - |
| opencv-python-headless | ==5.1.0.95 | https://github.com/opencv/opencv-python | https://github.com/opencv/opencv/wiki/OpenCV-5 | - |
| numpy | ==2.5.5 | https://numpy.org/doc/ | - | - |
| pydantic | ==2.14.4 | https://docs.pydantic.dev | - | https://docs.pydantic.dev/llms.txt |
| sentry-sdk | ==3.0.1 | https://docs.sentry.io/platforms/python/ | https://docs.sentry.io/platforms/python/migration/2.x-to-3.x/ | - |
| insightface | ==2.1 | https://github.com/deepinsight/insightface | - | - |
| onnxruntime | ==1.32.0 | https://onnxruntime.ai | - | - |
| ruff | ==0.17.6 | https://docs.astral.sh/ruff/ | - | https://docs.astral.sh/ruff/llms.txt |
| pytest | ==9.2.0 | https://docs.pytest.org/en/latest/ | - | - |
| iniconfig | ==2.3.1 | https://github.com/pytest-dev/iniconfig | - | - |
| pluggy | ==1.7.0 | https://pluggy.readthedocs.io/ | - | - |
| pygments | ==2.21.0 | https://pygments.org/docs | - | - |

## Tools and images

No package file names these, so `docs:check` does not read this table. Change a row in the pull request that changes the version where it is set.

| Tool | Version | Set in | Docs |
|---|---|---|---|
| JDK | 25 | `scripts/doctor.mjs`, and `patches/@react-native__gradle-plugin@0.88.1.patch` | https://docs.oracle.com/en/java/javase/25/ |
| Xcode | 27 | `scripts/doctor.mjs` | https://developer.apple.com/documentation/xcode-release-notes |
| uv | 0.13.9 on the server | `scripts/provision.sh` | https://docs.astral.sh/uv/ |
| supabase/postgres | 17.6.1.136 | the commit in `infra/supabase/setup.sh`, and `scripts/localdb.mjs` | https://github.com/supabase/postgres |
| supabase/gotrue (Auth) | v2.197.0 | the commit in `infra/supabase/setup.sh` | https://github.com/supabase/auth/tree/v2.197.0 |
| supabase/realtime | v2.143.3 | the commit in `infra/supabase/setup.sh` | https://github.com/supabase/realtime/tree/v2.143.3 |

## Held back

Newer versions that were checked and not taken, with the reason, so the next upgrade starts from it.

- ESLint 10 (2026-12-07): eslint-plugin-react 7.37.5, which `eslint-config-expo` 57 and 58 load, calls `context.getFilename()`, which ESLint 10 removed, and mobile lint crashed on the first file. Take ESLint 10 when `eslint-config-expo` ships a plugin that supports it.
- TypeScript 7 for ESLint, Jest and Expo (2026-12-07): typescript-eslint 8.73.0 accepts TypeScript below 6.1 only. TypeScript 7 runs the `typecheck` scripts alone, as `typescript-native`.
- NativeWind 5 with Tailwind 4, the self-hosted Supabase images with Postgres 18, and Expo SDK 59 (D-199).
