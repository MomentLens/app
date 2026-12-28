import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { createElement, type FunctionComponent } from 'react';
import { Text } from 'react-native';

import { BarIconButton } from '@/components/ui/bar-icon-button';
import { Button } from '@/components/ui/button';
import { Section } from '@/components/ui/grouped';
import { SearchField } from '@/components/ui/search-field';
import type { TextFieldProps } from '@/components/ui/text-field.types';
import { PasteButton } from '@/features/join/paste-button';
import { renderer, type TestTree } from '../../../test-support/renderer';

jest.mock('react-native-reanimated', () => {
  const { View } = jest.requireActual<typeof import('react-native')>('react-native');
  return {
    __esModule: true,
    default: { View },
    interpolate: () => 0,
    useAnimatedStyle: () => ({}),
    useSharedValue: (v: number) => ({ value: v }),
    withTiming: (v: number) => v,
  };
});
jest.mock('@/components/ui/glyph', () => ({
  GLYPH: { back: {}, close: {}, search: {}, chevron: {} },
  Glyph: () => null,
}));
jest.mock('expo-clipboard', () => ({ isPasteButtonAvailable: false }));
jest.mock('@/components/ui/icon', () => ({ Icon: () => null }));
jest.mock('@/hooks/use-token-color', () => ({ useTokenColor: () => '#000000' }));

const { TextField } = jest.requireActual<{ TextField: FunctionComponent<TextFieldProps> }>(
  '../../../src/components/ui/text-field.tsx',
);

let tree: TestTree | undefined;

async function mount(element: ReturnType<typeof createElement>) {
  await renderer.act(() => {
    tree = renderer.create(element);
  });
  return tree!;
}

function classNameOf(root: TestTree['root'], testID: string): string {
  const nodes = root.findAll((node) => node.props.testID === testID);
  const match = nodes.find((node) => typeof node.props.className === 'string');
  return String(match?.props.className ?? '');
}

afterEach(async () => {
  if (tree) {
    await renderer.act(() => tree!.unmount());
    tree = undefined;
  }
});

// NativeWind v4 uses 1rem = 14px on React Native, so h-12/min-h-11/min-h-10 resolve to
// 42dp/38.5dp/35dp on Android (#297). Controls needing Material 3's 48dp target must use explicit
// [48px] sizing so Android never shrinks them below 48dp.
describe('S-41 #297: Android 48dp tap targets', () => {
  it('sizes BarIconButton to 48x48dp explicitly', async () => {
    const t = await mount(
      createElement(BarIconButton, {
        glyph: { ios: 'chevron.left', android: 'arrow_back' },
        label: 'Back',
        testID: 'bar.back',
        onPress: jest.fn(),
      }),
    );
    const cls = classNameOf(t.root, 'bar.back');
    expect(cls).toContain('h-[48px]');
    expect(cls).toContain('w-[48px]');
  });

  it('sizes compact Button (size="small") to at least 48dp tall on Android', async () => {
    const t = await mount(
      createElement(Button, {
        label: 'Save',
        testID: 'btn.save',
        size: 'small',
        onPress: jest.fn(),
      }),
    );
    expect(classNameOf(t.root, 'btn.save')).toContain('android:min-h-[48px]');
  });

  it('sizes TextField password reveal and single-line input to 48dp on Android', async () => {
    const t = await mount(
      createElement(TextField, {
        testID: 'field.password',
        label: 'Password',
        secure: true,
        value: 'secret',
        onChangeText: jest.fn(),
      }),
    );
    expect(classNameOf(t.root, 'field.password')).toContain('android:min-h-[48px]');
    const reveal = classNameOf(t.root, 'field.password.reveal');
    expect(reveal).toContain('android:h-[48px]');
    expect(reveal).toContain('android:w-[48px]');
  });

  it('sizes SearchField input and clear button to 48dp on Android', async () => {
    const t = await mount(
      createElement(SearchField, {
        testID: 'search.names',
        placeholder: 'Search names',
        value: 'Ali',
        onChangeText: jest.fn(),
      }),
    );
    expect(classNameOf(t.root, 'search.names')).toContain('android:min-h-[48px]');
    const clear = classNameOf(t.root, 'search.names.clear');
    expect(clear).toContain('android:h-[48px]');
    expect(clear).toContain('android:w-[48px]');
  });

  it('sizes Section headerAction to at least 48x48dp on Android', async () => {
    const t = await mount(
      <Section
        header="Basic info"
        headerAction={{ label: 'Edit', testID: 'section.edit', onPress: jest.fn() }}>
        <Text>Row</Text>
      </Section>,
    );
    const action = classNameOf(t.root, 'section.edit');
    expect(action).toContain('android:min-h-[48px]');
    expect(action).toContain('android:min-w-[48px]');
  });

  it('sizes the Paste button to 48dp on Android', async () => {
    const t = await mount(createElement(PasteButton, { onPaste: jest.fn(), onEmpty: jest.fn() }));
    expect(classNameOf(t.root, 'join-code.paste')).toContain('android:h-[48px]');
  });
});
