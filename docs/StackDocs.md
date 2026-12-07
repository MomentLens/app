# Stack docs

Every direct dependency in the repo, the version it is pinned at, and where its documentation for that version is (D-199). Agents were trained on older versions than this stack runs, so an agent that meets an error in a library reads that library's page here before it changes any code.

`node scripts/stackdocs.mjs` downloads every page below into `.stackdocs/`, which git ignores. `node scripts/stackdocs.mjs expo-camera zod` downloads only those rows. `node scripts/stackdocs.mjs --links` checks that every address still answers and downloads nothing.

`pnpm docs:check` fails when a direct dependency has no row, when a row names a dependency nothing pins any more, and when a row's major version differs from the pin (for a `0.x` version, its minor). It also fails when the Node version in CI's workflow differs from `devEngines.runtime`. So an upgrade changes its row in the same commit. Docs is the page for the pinned version where the project publishes one per version, and the project's current docs where it does not. A `-` means the project has none.

A dependency counts as direct when a `package.json` in the workspace names it, or when it sits above the `# Transitive dependencies` line in a worker requirements file.

## Runtimes

| Dependency | Pin | Docs | Migration guide | llms.txt |
|---|---|---|---|---|
| node | 26.13.1 | https://nodejs.org/docs/v26.13.1/api/ | - | - |
| pnpm | 12.23.0 | https://pnpm.io/motivation | - | - |
| python | 3.12 | https://docs.python.org/3.12/ | - | - |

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
| @expo/ui | ~57.0.18 | https://docs.expo.dev/versions/v57.0.0/sdk/ui/ | - | https://docs.expo.dev/llms.txt |
| @jest/globals | 29.7.0 | https://jestjs.io/docs/29.7/getting-started | - | - |
| @react-native/jest-preset | 0.86.3 | https://reactnative.dev/docs/testing-overview | - | - |
| @sentry/cli | 2.58.4 | https://docs.sentry.io/hosted/learn/cli/ | - | - |
| @sentry/react-native | ~7.11.0 | https://docs.sentry.io/platforms/react-native/ | - | - |
| @shopify/flash-list | 2.3.2 | https://shopify.github.io/flash-list/docs/ | https://shopify.github.io/flash-list/docs/v2-migration | - |
| @supabase/supabase-js | 2.116.0 | https://supabase.com/docs/reference/javascript/introduction | - | https://supabase.com/llms.txt |
| @tanstack/query-async-storage-persister | 5.102.8 | https://tanstack.com/query/latest/docs/framework/react/overview | - | - |
| @tanstack/react-query | 5.102.8 | https://tanstack.com/query/latest/docs/framework/react/overview | - | - |
| @tanstack/react-query-persist-client | 5.102.8 | https://tanstack.com/query/latest/docs/framework/react/overview | - | - |
| @types/react | ~19.2.2 | https://github.com/DefinitelyTyped/DefinitelyTyped/tree/master/types/react | - | - |
| babel-preset-expo | ~57.0.11 | https://docs.expo.dev/versions/v57.0.0/config/babel/ | - | https://docs.expo.dev/llms.txt |
| eslint-config-expo | ~57.0.2 | https://docs.expo.dev/guides/using-eslint/ | - | https://docs.expo.dev/llms.txt |
| expo | ~57.0.22 | https://docs.expo.dev/versions/v57.0.0/ | https://expo.dev/changelog | https://docs.expo.dev/llms.txt |
| expo-build-properties | ~57.0.21 | https://docs.expo.dev/versions/v57.0.0/sdk/build-properties/ | - | https://docs.expo.dev/llms.txt |
| expo-camera | ~57.0.5 | https://docs.expo.dev/versions/v57.0.0/sdk/camera/ | - | https://docs.expo.dev/llms.txt |
| expo-clipboard | ~57.0.2 | https://docs.expo.dev/versions/v57.0.0/sdk/clipboard/ | - | https://docs.expo.dev/llms.txt |
| expo-constants | ~57.0.18 | https://docs.expo.dev/versions/v57.0.0/sdk/constants/ | - | https://docs.expo.dev/llms.txt |
| expo-crypto | ~57.0.3 | https://docs.expo.dev/versions/v57.0.0/sdk/crypto/ | - | https://docs.expo.dev/llms.txt |
| expo-dev-client | ~57.0.19 | https://docs.expo.dev/versions/v57.0.0/sdk/dev-client/ | - | https://docs.expo.dev/llms.txt |
| expo-device | ~57.0.2 | https://docs.expo.dev/versions/v57.0.0/sdk/device/ | - | https://docs.expo.dev/llms.txt |
| expo-file-system | ~57.0.7 | https://docs.expo.dev/versions/v57.0.0/sdk/filesystem/ | - | https://docs.expo.dev/llms.txt |
| expo-font | ~57.0.4 | https://docs.expo.dev/versions/v57.0.0/sdk/font/ | - | https://docs.expo.dev/llms.txt |
| expo-glass-effect | ~57.0.3 | https://docs.expo.dev/versions/v57.0.0/sdk/glass-effect/ | - | https://docs.expo.dev/llms.txt |
| expo-haptics | ~57.0.3 | https://docs.expo.dev/versions/v57.0.0/sdk/haptics/ | - | https://docs.expo.dev/llms.txt |
| expo-image | ~57.0.5 | https://docs.expo.dev/versions/v57.0.0/sdk/image/ | - | https://docs.expo.dev/llms.txt |
| expo-image-manipulator | ~57.0.19 | https://docs.expo.dev/versions/v57.0.0/sdk/imagemanipulator/ | - | https://docs.expo.dev/llms.txt |
| expo-image-picker | ~57.0.19 | https://docs.expo.dev/versions/v57.0.0/sdk/imagepicker/ | - | https://docs.expo.dev/llms.txt |
| expo-linking | ~57.0.10 | https://docs.expo.dev/versions/v57.0.0/sdk/linking/ | - | https://docs.expo.dev/llms.txt |
| expo-location | ~57.0.19 | https://docs.expo.dev/versions/v57.0.0/sdk/location/ | - | https://docs.expo.dev/llms.txt |
| expo-media-library | ~57.0.5 | https://docs.expo.dev/versions/v57.0.0/sdk/media-library/ | - | https://docs.expo.dev/llms.txt |
| expo-network | ~57.0.2 | https://docs.expo.dev/versions/v57.0.0/sdk/network/ | - | https://docs.expo.dev/llms.txt |
| expo-notifications | ~57.0.20 | https://docs.expo.dev/versions/v57.0.0/sdk/notifications/ | - | https://docs.expo.dev/llms.txt |
| expo-router | ~57.0.21 | https://docs.expo.dev/versions/v57.0.0/sdk/router/ | - | https://docs.expo.dev/llms.txt |
| expo-sharing | ~57.0.21 | https://docs.expo.dev/versions/v57.0.0/sdk/sharing/ | - | https://docs.expo.dev/llms.txt |
| expo-splash-screen | ~57.0.9 | https://docs.expo.dev/versions/v57.0.0/sdk/splash-screen/ | - | https://docs.expo.dev/llms.txt |
| expo-sqlite | ~57.0.3 | https://docs.expo.dev/versions/v57.0.0/sdk/sqlite/ | - | https://docs.expo.dev/llms.txt |
| expo-status-bar | ~57.0.1 | https://docs.expo.dev/versions/v57.0.0/sdk/status-bar/ | - | https://docs.expo.dev/llms.txt |
| expo-symbols | ~57.0.3 | https://docs.expo.dev/versions/v57.0.0/sdk/symbols/ | - | https://docs.expo.dev/llms.txt |
| expo-system-ui | ~57.0.4 | https://docs.expo.dev/versions/v57.0.0/sdk/system-ui/ | - | https://docs.expo.dev/llms.txt |
| expo-web-browser | ~57.0.3 | https://docs.expo.dev/versions/v57.0.0/sdk/webbrowser/ | - | https://docs.expo.dev/llms.txt |
| jest | 29.7.0 | https://jestjs.io/docs/29.7/getting-started | - | - |
| jest-expo | 57.0.5 | https://docs.expo.dev/develop/unit-testing/ | - | https://docs.expo.dev/llms.txt |
| nativewind | 4.2.7 | https://www.nativewind.dev/docs | - | - |
| react | 19.2.3 | https://react.dev/reference/react | - | https://react.dev/llms.txt |
| react-dom | 19.2.3 | https://react.dev/reference/react | - | https://react.dev/llms.txt |
| react-native | 0.86.3 | https://reactnative.dev/docs/0.86/getting-started | https://reactnative.dev/blog | https://reactnative.dev/llms.txt |
| react-native-css-interop | 0.2.7 | https://www.nativewind.dev/docs | - | - |
| react-native-gesture-handler | ~2.32.0 | https://docs.swmansion.com/react-native-gesture-handler/docs/2.x/ | - | - |
| react-native-maps | 1.27.2 | https://github.com/react-native-maps/react-native-maps | - | - |
| react-native-mmkv | 4.3.2 | https://github.com/mrousavy/react-native-mmkv | - | - |
| react-native-nitro-modules | 0.37.1 | https://nitro.margelo.com | - | - |
| react-native-qrcode-svg | 6.3.26 | https://github.com/Expensify/react-native-qrcode-svg | - | - |
| react-native-reanimated | 4.5.1 | https://docs.swmansion.com/react-native-reanimated/docs/fundamentals/getting-started | https://docs.swmansion.com/react-native-reanimated/docs/guides/migration-from-3.x | - |
| react-native-safe-area-context | ~5.7.0 | https://github.com/AppAndFlow/react-native-safe-area-context | - | - |
| react-native-screens | ~4.26.0 | https://github.com/software-mansion/react-native-screens | - | - |
| react-native-svg | 15.15.4 | https://github.com/react-native-community/react-native-svg | - | - |
| react-native-web | ~0.21.0 | https://github.com/necolas/react-native-web | - | - |
| react-native-worklets | 0.10.1 | https://docs.swmansion.com/react-native-worklets/docs/ | - | - |
| tailwindcss | 3.4.19 | https://v3.tailwindcss.com/docs | - | - |
| typescript | ~6.0.3 | https://www.typescriptlang.org/docs/ | - | - |
| zustand | 5.0.15 | https://zustand.docs.pmnd.rs/ | - | - |

## apps/api

| Dependency | Pin | Docs | Migration guide | llms.txt |
|---|---|---|---|---|
| @aws-sdk/client-s3 | 3.1138.0 | https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/Package/-aws-sdk-client-s3/ | - | - |
| @aws-sdk/s3-request-presigner | 3.1138.0 | https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/Package/-aws-sdk-s3-request-presigner/ | - | - |
| @jest/globals | 30.5.1 | https://jestjs.io/docs/30.0/getting-started | - | - |
| @sentry/node | 10.74.0 | https://docs.sentry.io/platforms/javascript/guides/node/ | - | - |
| @supabase/supabase-js | 2.116.0 | https://supabase.com/docs/reference/javascript/introduction | - | https://supabase.com/llms.txt |
| @swc/core | 1.16.2 | https://swc.rs | - | - |
| @swc/jest | 0.2.39 | https://github.com/swc-project/pkgs/tree/main/packages/jest | - | - |
| @types/express | 5.0.6 | https://expressjs.com/en/5x/api.html | - | - |
| @types/node | 24.13.4 | https://github.com/DefinitelyTyped/DefinitelyTyped/tree/master/types/node | - | - |
| esbuild | 0.28.2 | https://esbuild.github.io/api/ | - | - |
| express | 5.2.1 | https://expressjs.com/en/5x/api.html | https://expressjs.com/en/guide/migrating-5.html | - |
| helmet | 8.3.0 | https://helmetjs.github.io/ | - | - |
| jest | 30.5.1 | https://jestjs.io/docs/30.0/getting-started | - | - |
| pino | 10.3.1 | https://getpino.io/ | - | - |
| postgres | 3.4.9 | https://github.com/porsager/postgres/tree/v3.4.9 | - | - |
| tsx | 4.23.13 | https://github.com/privatenumber/tsx | - | - |
| typescript | 6.0.3 | https://www.typescriptlang.org/docs/ | - | - |
| zod | 4.6.5 | https://zod.dev/ | - | https://zod.dev/llms.txt |

## packages/shared-types

| Dependency | Pin | Docs | Migration guide | llms.txt |
|---|---|---|---|---|
| typescript | 6.0.3 | https://www.typescriptlang.org/docs/ | - | - |
| zod | 4.6.5 | https://zod.dev/ | - | https://zod.dev/llms.txt |

## worker

| Dependency | Pin | Docs | Migration guide | llms.txt |
|---|---|---|---|---|
| fastapi | ==0.141.1 | https://fastapi.tiangolo.com/ | - | - |
| uvicorn | ==0.53.0 | https://uvicorn.dev/ | - | - |
| psycopg | ==3.3.6 | https://psycopg.org/psycopg3/docs/ | - | - |
| psycopg-binary | ==3.3.6 | https://psycopg.org/psycopg3/docs/ | - | - |
| boto3 | ==1.43.107 | https://docs.aws.amazon.com/boto3/latest/ | - | - |
| opencv-python-headless | ==4.14.0.94 | https://github.com/opencv/opencv-python | - | - |
| numpy | ==2.5.3 | https://numpy.org/doc/ | - | - |
| pydantic | ==2.13.5 | https://docs.pydantic.dev | - | - |
| sentry-sdk | ==2.71.0 | https://docs.sentry.io/platforms/python/ | - | - |
| insightface | ==2.1 | https://github.com/deepinsight/insightface | - | - |
| onnxruntime | ==1.32.0 | https://onnxruntime.ai | - | - |
| ruff | ==0.16.10 | https://docs.astral.sh/ruff/ | - | - |
| pytest | ==9.1.1 | https://docs.pytest.org/en/latest/ | - | - |
| iniconfig | ==2.3.1 | https://github.com/pytest-dev/iniconfig | - | - |
| pluggy | ==1.7.0 | https://pluggy.readthedocs.io/ | - | - |
| pygments | ==2.21.0 | https://pygments.org/docs | - | - |

## Held back

Newer versions that were checked and not taken, with the reason, so the next upgrade starts from it.

- ESLint 10 (2026-12-07): eslint-plugin-react 7.37.5, which `eslint-config-expo` 57 and 58 load, calls `context.getFilename()`, which ESLint 10 removed, and mobile lint crashed on the first file. Take ESLint 10 when `eslint-config-expo` ships a plugin that supports it.
- TypeScript 7 for ESLint, Jest and Expo (2026-12-07): typescript-eslint 8.73.0 accepts TypeScript below 6.1 only. TypeScript 7 runs the `typecheck` scripts alone, as `typescript-native`.
- NativeWind 5 with Tailwind 4, the self-hosted Supabase images with Postgres 18, and Expo SDK 59 (D-199).
