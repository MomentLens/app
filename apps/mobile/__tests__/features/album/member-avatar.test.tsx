import { describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import { createElement, type ReactElement } from 'react';

import { MemberAvatar } from '@/features/album/member-avatar';
import { AttendeeInitials } from '@/features/manage/attendee-sheet';

interface TestTree {
  root: {
    findAllByType(type: string): { props: Record<string, unknown> }[];
    findAll(match: (node: { props: Record<string, unknown> }) => boolean): {
      props: Record<string, unknown>;
    }[];
  };
  unmount(): void;
}

const renderer = jest.requireActual<{
  act(action: () => void): void;
  create(element: ReactElement): TestTree;
}>(createRequire(require.resolve('jest-expo/package.json')).resolve('react-test-renderer'));

jest.mock('expo-image', () => ({ Image: 'ExpoImage' }));
jest.mock('expo-router', () => ({ useRouter: () => ({}) }));
jest.mock('@/components/ui/anchored-menu', () => ({ AnchoredMenu: () => null }));
jest.mock('@/components/ui/button', () => ({ Button: () => null }));
jest.mock('@/components/ui/form-message', () => ({ FormMessage: () => null }));
jest.mock('@/components/ui/grouped', () => ({ Row: () => null, Section: () => null }));
jest.mock('@/components/ui/icon', () => ({ Icon: () => null }));
jest.mock('@/components/ui/sheet-toolbar', () => ({
  SheetHandle: () => null,
  SheetToolbar: () => null,
}));
jest.mock('@/features/event-shell/tabs', () => ({ eventHref: () => '/' }));
jest.mock('@/features/event-shell/use-event', () => ({ useEvent: () => ({}) }));
jest.mock('@/features/manage/use-attendees', () => ({
  attendeeInitials: (name: string) =>
    name
      .trim()
      .split(/\s+/)
      .map((part) => part[0]?.toUpperCase() ?? '')
      .join(''),
}));
jest.mock('@/features/schedule/schedule', () => ({ romanNumeral: () => 'I' }));
jest.mock('@/features/schedule/use-sub-events', () => ({ useSubEvents: () => ({}) }));
jest.mock('@/features/schedule/sheet-inset', () => ({ useSheetBottomPadding: () => 0 }));

describe('event-scoped avatars (D-183, root invariants 2, 3, 4)', () => {
  const presigned = {
    url: 'https://r2.example.test/users/u/avatar_1.jpg?sig=1',
    cacheKey: 'users/u/avatar_1.jpg',
  };

  it('MemberAvatar renders presigned image with cacheKey when non-null and initials when null', () => {
    let withAvatar!: TestTree;
    renderer.act(() => {
      withAvatar = renderer.create(
        createElement(MemberAvatar, { name: 'Sana Iqbal', avatar: presigned, size: 36 }),
      );
    });
    const images = withAvatar.root.findAllByType('ExpoImage');
    expect(images).toHaveLength(1);
    expect(images[0]!.props.source).toEqual({
      uri: presigned.url,
      cacheKey: presigned.cacheKey,
    });
    renderer.act(() => withAvatar.unmount());

    let hiddenAvatar!: TestTree;
    renderer.act(() => {
      hiddenAvatar = renderer.create(
        createElement(MemberAvatar, { name: 'Sana Iqbal', avatar: null, size: 36 }),
      );
    });
    expect(hiddenAvatar.root.findAllByType('ExpoImage')).toHaveLength(0);
    const texts = hiddenAvatar.root.findAll((node) => node.props.children === 'SI');
    expect(texts.length).toBeGreaterThan(0);
    renderer.act(() => hiddenAvatar.unmount());
  });

  it('AttendeeInitials renders presigned image with cacheKey when non-null and initials when null', () => {
    let withAvatar!: TestTree;
    renderer.act(() => {
      withAvatar = renderer.create(
        createElement(AttendeeInitials, { fullName: 'Bilal Khan', avatar: presigned, size: 48 }),
      );
    });
    const images = withAvatar.root.findAllByType('ExpoImage');
    expect(images).toHaveLength(1);
    expect(images[0]!.props.source).toEqual({
      uri: presigned.url,
      cacheKey: presigned.cacheKey,
    });
    renderer.act(() => withAvatar.unmount());

    let hiddenAvatar!: TestTree;
    renderer.act(() => {
      hiddenAvatar = renderer.create(
        createElement(AttendeeInitials, { fullName: 'Bilal Khan', avatar: null, size: 48 }),
      );
    });
    expect(hiddenAvatar.root.findAllByType('ExpoImage')).toHaveLength(0);
    const texts = hiddenAvatar.root.findAll((node) => node.props.children === 'BK');
    expect(texts.length).toBeGreaterThan(0);
    renderer.act(() => hiddenAvatar.unmount());
  });
});
