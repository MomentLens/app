import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { createElement, type ComponentProps } from 'react';
import { Text } from 'react-native';

import { Row } from '@/components/ui/grouped';
import { renderer, type TestTree } from '../../../test-support/renderer';

jest.mock('@/components/ui/glyph', () => ({ GLYPH: { chevron: {} }, Glyph: () => null }));

let tree: TestTree;
async function row(props: Omit<ComponentProps<typeof Row>, 'testID'>) {
  await renderer.act(() => {
    tree = renderer.create(createElement(Row, { testID: 'row', ...props }));
  });
  // The innermost node with the id is the host view the platform's screen reader sees.
  return tree.root.findAll((node) => node.props.testID === 'row').at(-1)!.props;
}
afterEach(async () => {
  await renderer.act(() => tree.unmount());
});

describe('what a screen reader says for a row', () => {
  it('is every text on it, pressable or not', async () => {
    const texts = { title: 'Do Not Publish', subtitle: 'Nikah weekend', value: 'Off' };
    const said = 'Do Not Publish, Nikah weekend, Off';
    expect((await row({ ...texts, onPress: jest.fn() })).accessibilityLabel).toBe(said);
    expect(await row(texts)).toMatchObject({ accessible: true, accessibilityLabel: said });
  });

  it('is the label a screen wrote, when it wrote one', async () => {
    expect(
      (await row({ title: 'Dates', value: '3 Dec', accessibilityLabel: 'Dates, 3 December' }))
        .accessibilityLabel,
    ).toBe('Dates, 3 December');
  });

  it('leaves a trailing control and a row’s own content reachable', async () => {
    const control = createElement(Text, null, 'switch');
    expect((await row({ title: 'Alerts', trailing: control })).accessible).toBeUndefined();
    await renderer.act(() => tree.unmount());
    expect((await row({ children: control })).accessible).toBeUndefined();
  });
});
