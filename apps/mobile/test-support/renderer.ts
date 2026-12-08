// The test renderer for every component and hook test in apps/mobile.
//
// It runs on `test-renderer`, which jest-expo 58 depends on in place of the deprecated
// react-test-renderer. The app takes no direct dependency on it: it is resolved from jest-expo's
// own folder, as react-test-renderer was before SDK 58.
//
// The shape below is react-test-renderer's, so tests kept their calls. Two things differ.
// `root.findAll` and `findByType` walk React's fibers, so they find composite components such
// as Pressable as well as host elements, which is what react-test-renderer did and test-renderer
// does not do on its own. And there is no `createNodeMock`: a ref to a host element receives its
// test instance, so a test that needs a native method on a ref mocks the component with
// `useImperativeHandle` instead.
import { jest } from '@jest/globals';
import { createRequire } from 'node:module';
import { act, type ReactElement } from 'react';

interface Fiber {
  type: unknown;
  memoizedProps: unknown;
  child: Fiber | null;
  sibling: Fiber | null;
  return: Fiber | null;
}
interface HostInstance {
  type: string;
  props: Record<string, unknown>;
  children: (HostInstance | string)[];
  unstable_fiber: Fiber | null;
  toJSON(): unknown;
}
interface Root {
  render(element: ReactElement): void;
  unmount(): void;
  container: HostInstance;
}

const { createRoot } = jest.requireActual<{ createRoot(): Root }>(
  createRequire(require.resolve('jest-expo/package.json')).resolve('test-renderer'),
);

export interface TestNode {
  // A host element's type is its name, such as 'View' or a mocked 'Camera'; a composite's is the
  // component itself.
  type: unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- props of any component
  props: Record<string, any>;
}

export interface TestTree {
  root: {
    findAll(test: (node: TestNode) => boolean): TestNode[];
    findAllByType(type: unknown): TestNode[];
    findByType(type: unknown): TestNode;
  };
  update(element: ReactElement): void;
  unmount(): void;
  toJSON(): unknown;
}

// Every fiber under the root, composites and host elements alike, in render order. React keeps
// one root fiber above the first host element, so the walk starts there.
function nodes(container: HostInstance): TestNode[] {
  const first = container.children.find(
    (child): child is HostInstance => typeof child !== 'string',
  );
  let top = first?.unstable_fiber ?? null;
  while (top?.return) top = top.return;
  const found: TestNode[] = [];
  const visit = (fiber: Fiber | null) => {
    for (let at = fiber; at; at = at.sibling) {
      const props = at.memoizedProps;
      if (at.type && props && typeof props === 'object') {
        found.push({ type: at.type, props: props as Record<string, unknown> });
      }
      visit(at.child);
    }
  };
  visit(top?.child ?? null);
  return found;
}

// Call inside `act`, as react-test-renderer's `create` was.
export function create(element: ReactElement): TestTree {
  const root = createRoot();
  root.render(element);
  const findAll = (test: (node: TestNode) => boolean) => nodes(root.container).filter(test);
  const findAllByType = (type: unknown) => findAll((node) => node.type === type);
  return {
    root: {
      findAll,
      findAllByType,
      findByType(type) {
        const matches = findAllByType(type);
        if (matches.length !== 1) {
          throw new Error(`Expected 1 element of type ${String(type)}, found ${matches.length}`);
        }
        return matches[0]!;
      },
    },
    update: (next) => root.render(next),
    unmount: () => root.unmount(),
    // react-test-renderer's shape: null for nothing, the element for one, an array for several.
    toJSON() {
      const json = root.container.children.map((child) =>
        typeof child === 'string' ? child : child.toJSON(),
      );
      if (json.length === 0) return null;
      return json.length === 1 ? json[0] : json;
    },
  };
}

export { act };
export const renderer = { act, create };
