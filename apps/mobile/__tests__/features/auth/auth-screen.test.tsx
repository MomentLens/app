import { expect, it, jest } from '@jest/globals';
import { createElement } from 'react';
import { Text } from 'react-native';

import { AuthScreen } from '@/features/auth/auth-screen';
import { renderer, type TestTree } from '../../../test-support/renderer';

jest.mock('@/components/ui/back-button', () => ({ BackButton: () => null }));
jest.mock('@/components/ui/icon', () => ({ Icon: () => null }));

interface Json {
  type: string;
  props: Record<string, unknown>;
  children: (Json | string)[] | null;
}
// What the screen draws inside its scroll view.
function scrolling(node: unknown): Json | undefined {
  if (!node || typeof node === 'string') return undefined;
  const { props, children } = node as Json;
  if (props.keyboardShouldPersistTaps === 'handled') return node as Json;
  for (const child of children ?? []) {
    const found = scrolling(child);
    if (found) return found;
  }
  return undefined;
}

// Pinned under the form, the buttons left a tall keyboard no room for the focused field (#300).
it.each(['brand', 'titled', 'status'] as const)(
  'scrolls the buttons of a %s screen with its form',
  async (variant) => {
    let tree!: TestTree;
    await renderer.act(() => {
      tree = renderer.create(
        createElement(
          AuthScreen,
          { title: 'Log in', variant, footer: createElement(Text, null, 'the action') },
          createElement(Text, null, 'the field'),
        ),
      );
    });
    const scrolls = JSON.stringify(scrolling(tree.toJSON()));
    expect(scrolls).toContain('the field');
    expect(scrolls).toContain('the action');
    await renderer.act(() => tree.unmount());
  },
);
