import { expect, it, jest } from '@jest/globals';

import { WizardFrame } from '@/features/events/wizard-frame';
import { renderer, type TestTree } from '../../../test-support/renderer';

jest.mock('@/components/ui/glyph', () => ({ GLYPH: {}, Glyph: () => null }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('@/components/ui/button', () => ({ Button: () => null }));

// While the event is being created, going back would open an earlier step of an event that exists.
it.each(['back', 'close'] as const)('turns %s off while the wizard asks for it', async (kind) => {
  let tree!: TestTree;
  await renderer.act(() => {
    tree = renderer.create(
      <WizardFrame
        step={1}
        leading={{ kind, label: 'Leave', onPress: jest.fn(), disabled: true }}
        primary={{ label: 'Next', onPress: jest.fn() }}>
        {null}
      </WizardFrame>,
    );
  });
  const button = tree.root.findAll(
    (node) => node.props.testID === `wizard.${kind}` && node.props.accessibilityRole === 'button',
  );
  expect(button.at(-1)!.props).toMatchObject({ accessibilityState: { disabled: true } });
  // Step 1 of 3 is a third of the way, not none of it.
  const [bar] = tree.root.findAll((node) => node.props.accessibilityRole === 'progressbar');
  expect(bar!.props.accessibilityValue).toEqual({ min: 0, max: 3, now: 1 });
  await renderer.act(() => tree.unmount());
});
