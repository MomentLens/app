import type { PresignedImage } from '@momentlens/shared-types';
import { FlashList } from '@shopify/flash-list';
import { useRouter } from 'expo-router';
import { useState, type ReactElement } from 'react';
import { ActivityIndicator, Alert, Platform, Pressable, Text, View } from 'react-native';

import { Icon } from '@/components/ui/icon';
import { SearchField } from '@/components/ui/search-field';
import { Sheet } from '@/components/ui/sheet';
import { SheetHandle, SheetToolbar } from '@/components/ui/sheet-toolbar';
import { findMyPhotosAction } from '@/features/faces/find-my-photos';
import { useReferences } from '@/features/references/use-references';
import { byPlatform } from '@/lib/copy';
import type { PeopleFilter, UploaderFilter } from './filter-store';
import { MemberAvatar } from './member-avatar';
import { usePeople, useUploaders } from './use-album';

const IOS = Platform.OS === 'ios';

// Tailwind's shadow-sm (0 1px 2px, 5% black).
const SEGMENT_SHADOW = {
  shadowColor: '#000',
  shadowOffset: { width: 0, height: 1 },
  shadowOpacity: 0.05,
  shadowRadius: 2,
} as const;

type Tab = 'people' | 'uploaders';

interface UploaderSheetProps {
  eventId: string;
  eventName: string;
  isOpen: boolean;
  people?: PeopleFilter;
  selectedUploaderId?: string;
  onSelectPeople: (people: PeopleFilter | undefined) => void;
  onSelect: (uploader: UploaderFilter | undefined) => void;
  onClose: () => void;
}

// Filter sheet (spec §2.5.2, D-148, D-176): People, with Find My Photos pinned at the top, and
// Uploaders. Both lists are searched on the phone. Unknown clusters are not listed here; a face in
// a photo is the only way to one.
export function UploaderSheet({ isOpen, onClose, ...props }: UploaderSheetProps) {
  return (
    <Sheet target={isOpen ? true : null} onClose={onClose}>
      {() => <FilterSheetContent {...props} onClose={onClose} />}
    </Sheet>
  );
}

function FilterSheetContent({
  eventId,
  eventName,
  people,
  selectedUploaderId,
  onSelectPeople,
  onSelect,
  onClose,
}: Omit<UploaderSheetProps, 'isOpen'>) {
  const [activeTab, setActiveTab] = useState<Tab>('people');

  return (
    <View className="flex-1 bg-background">
      <SheetHandle />
      <SheetToolbar testID="uploader-sheet.filter" title="Filter" onClose={onClose} />

      <View className="px-4 pb-4">
        <View className={IOS ? 'flex-row rounded-xl bg-surfaceElevated p-1' : 'flex-row gap-2'}>
          <TabButton
            label="People"
            active={activeTab === 'people'}
            onPress={() => setActiveTab('people')}
          />
          <TabButton
            label="Uploaders"
            active={activeTab === 'uploaders'}
            onPress={() => setActiveTab('uploaders')}
          />
        </View>
      </View>

      {activeTab === 'people' ? (
        <PeopleTab
          eventId={eventId}
          eventName={eventName}
          people={people}
          onSelectPeople={onSelectPeople}
          onClose={onClose}
        />
      ) : (
        <UploadersTab
          eventId={eventId}
          selectedUploaderId={selectedUploaderId}
          onSelect={onSelect}
          onClose={onClose}
        />
      )}
    </View>
  );
}

function TabButton({
  label,
  active,
  onPress,
}: {
  label: string;
  active: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      testID={`uploader-sheet.tab.${label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`}
      accessibilityRole="tab"
      accessibilityState={{ selected: active }}
      accessibilityLabel={`${label} filter`}
      onPress={onPress}
      // The selected segment's shadow is a plain style, not `shadow-sm`. NativeWind's shadow
      // classes use CSS variables, so adding one on press makes css-interop upgrade the component,
      // and its dev warning stringifies the props into React Navigation's context and throws
      // "Couldn't find a navigation context".
      style={IOS && active ? SEGMENT_SHADOW : undefined}
      className={
        IOS
          ? `flex-1 items-center justify-center rounded-lg py-2 ${active ? 'bg-surface' : ''}`
          : `flex-1 items-center justify-center rounded-xl border py-2.5 ${
              active ? 'border-accent bg-accent/20' : 'border-border bg-surface'
            }`
      }>
      <Text
        className={
          active ? 'font-body font-semibold text-textPrimary' : 'font-body text-textSecondary'
        }>
        {label}
      </Text>
    </Pressable>
  );
}

function matches(name: string, search: string): boolean {
  return name.toLowerCase().includes(search.toLowerCase().trim());
}

function PeopleTab({
  eventId,
  eventName,
  people,
  onSelectPeople,
  onClose,
}: {
  eventId: string;
  eventName: string;
  people?: PeopleFilter;
  onSelectPeople: (people: PeopleFilter | undefined) => void;
  onClose: () => void;
}) {
  const router = useRouter();
  const peopleQuery = usePeople(eventId);
  const referencesQuery = useReferences(eventId);
  const [search, setSearch] = useState('');

  const action = findMyPhotosAction(referencesQuery.data?.references);
  const listed = (peopleQuery.data?.people ?? []).filter((p) => matches(p.fullName, search));
  const selectedPersonId = people?.kind === 'person' ? people.userId : undefined;

  const findMyPhotos = () => {
    if (action === 'checking') return;
    if (action === 'add') {
      // A native alert on both platforms, as the designs draw it (17-filter-sheets/03).
      Alert.alert(
        byPlatform('Add a Photo of Yourself', 'Add a photo of yourself?'),
        `${byPlatform('Find My Photos', 'Find my photos')} searches ${eventName} for your face, using photos of you alone that you add to this event.`,
        [
          { text: byPlatform('Not Now', 'Not now'), style: 'cancel' },
          {
            text: byPlatform('Add Photo', 'Add photo'),
            onPress: () => {
              onClose();
              router.push({ pathname: '/references/[eventId]', params: { eventId } });
            },
          },
        ],
      );
      return;
    }
    onSelectPeople(people?.kind === 'me' ? undefined : { kind: 'me' });
    onClose();
  };

  return (
    <PersonList
      rows={listed}
      selectedId={selectedPersonId}
      onPress={(person, isSelected) => {
        onSelectPeople(
          isSelected ? undefined : { kind: 'person', userId: person.userId, name: person.fullName },
        );
        onClose();
      }}
      header={
        <>
          <FindMyPhotosRow
            checking={action === 'checking'}
            selected={people?.kind === 'me'}
            onPress={findMyPhotos}
          />
          <SearchField
            testID="uploader-sheet.search-people"
            placeholder={byPlatform('Search People', 'Search people')}
            value={search}
            onChangeText={setSearch}
          />
        </>
      }
      empty={
        peopleQuery.isPending ? (
          <ListLoading />
        ) : peopleQuery.isError && !peopleQuery.data ? (
          <ListLoadFailed what="people" onRetry={() => void peopleQuery.refetch()} />
        ) : (
          <ListEmpty text={search ? `No one matches "${search}"` : 'No one has been matched yet'} />
        )
      }
      footer="Only people matched in the photos show here. To find someone with no name, tap their face in a photo."
    />
  );
}

// Pinned above the People list (spec §2.5.2). iOS draws it as a plain row with a tinted icon,
// Android as a tonal card (17-filter-sheets/01).
function FindMyPhotosRow({
  checking,
  selected,
  onPress,
}: {
  checking: boolean;
  selected: boolean;
  onPress: () => void;
}) {
  const title = byPlatform('Find My Photos', 'Find my photos');
  const subtitle = checking
    ? 'Still checking your photo. Try again in a moment.'
    : 'Every photo of you at this event';
  return (
    <Pressable
      testID="uploader-sheet.find-my-photos"
      accessibilityRole="button"
      accessibilityLabel={`${title}. ${subtitle}`}
      accessibilityState={{ disabled: checking, selected }}
      onPress={onPress}
      className={`flex-row items-center gap-3 ${
        IOS ? 'px-2 py-2' : 'rounded-3xl bg-accent/20 px-4 py-4'
      }`}>
      <View
        className={`h-11 w-11 items-center justify-center rounded-full ${IOS ? 'bg-accent/20' : ''}`}>
        <Icon name="user" size={22} className="text-accentText" />
      </View>
      <View className="flex-1">
        <Text className="font-body font-semibold text-textPrimary">{title}</Text>
        <Text className="font-bodySecondary text-bodySecondary text-textSecondary">{subtitle}</Text>
      </View>
      {checking ? (
        <ActivityIndicator className="text-textSecondary" />
      ) : selected ? (
        <Icon name="check" size={20} className="text-accentText" />
      ) : (
        <Icon name="chevron-right" size={20} className="text-textSecondary" />
      )}
    </Pressable>
  );
}

// A list that has never loaded, offline most often. "No one yet" there would be a wrong answer.
function ListLoadFailed({ what, onRetry }: { what: string; onRetry: () => void }) {
  return (
    <View className="items-center justify-center gap-2 py-8">
      <Text className="font-body text-body text-textSecondary">{`Couldn't load ${what}`}</Text>
      <Pressable
        testID={`uploader-sheet.retry.${what.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`}
        accessibilityRole="button"
        onPress={onRetry}
        hitSlop={8}>
        <Text className="font-body font-semibold text-accentText">
          {byPlatform('Try Again', 'Try again')}
        </Text>
      </Pressable>
    </View>
  );
}

function ListLoading() {
  return (
    <View className="items-center justify-center py-8">
      <ActivityIndicator className="text-textSecondary" />
    </View>
  );
}

function ListEmpty({ text }: { text: string }) {
  return (
    <View className="items-center justify-center py-8">
      <Text className="text-center font-body text-body text-textSecondary">{text}</Text>
    </View>
  );
}

interface Person {
  userId: string;
  fullName: string;
  photoCount: number;
  avatar: PresignedImage | null;
  // Only an uploader has one.
  role?: string;
}

// Both halves' list. A full event has up to 2,000 rows, and a Pixel 7 Pro took 8 s to draw 1,500 of
// them at once, so only the rows near the screen are drawn (D-226).
function PersonList<T extends Person>({
  rows,
  selectedId,
  onPress,
  header,
  empty,
  footer,
}: {
  rows: readonly T[];
  selectedId?: string;
  onPress: (person: T, isSelected: boolean) => void;
  header: ReactElement;
  empty: ReactElement;
  footer?: string;
}) {
  return (
    <FlashList
      data={rows}
      extraData={selectedId}
      keyExtractor={(person) => person.userId}
      maintainVisibleContentPosition={{ disabled: true }}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 32 }}
      ListHeaderComponent={
        <View className="gap-4 pb-2">
          {header}
          <Text className="font-bodySecondary text-bodySecondary text-accentText">
            {byPlatform("In This Event's Photos", "In this event's photos")}
          </Text>
        </View>
      }
      ListEmptyComponent={empty}
      ListFooterComponent={
        footer ? (
          <Text className="pt-4 font-caption text-caption text-textSecondary">{footer}</Text>
        ) : null
      }
      renderItem={({ item, index }) => {
        const isSelected = selectedId === item.userId;
        return (
          <ListRow
            userId={item.userId}
            name={item.fullName}
            avatar={item.avatar}
            caption={item.role === 'photographer' ? 'Photographer' : undefined}
            count={item.photoCount}
            selected={isSelected}
            first={index === 0}
            last={index === rows.length - 1}
            onPress={() => onPress(item, isSelected)}
          />
        );
      }}
    />
  );
}

// The rows draw the card's border between them, because the list has no view around them all.
function ListRow({
  userId,
  name,
  avatar,
  caption,
  count,
  selected,
  first,
  last,
  onPress,
}: {
  userId: string;
  name: string;
  avatar?: PresignedImage | null;
  caption?: string;
  count: number;
  selected: boolean;
  first: boolean;
  last: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      testID={`uploader-sheet.row.${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`}
      accessibilityRole="button"
      accessibilityLabel={`${name}, ${count} photos`}
      accessibilityState={{ selected }}
      onPress={onPress}
      className={`flex-row items-center justify-between overflow-hidden border-x border-b border-border p-3.5 ${
        first ? 'rounded-t-2xl border-t' : ''
      } ${last ? 'rounded-b-2xl' : ''} ${selected ? 'bg-surfaceElevated' : 'bg-surface'}`}>
      <View className="flex-1 flex-row items-center gap-3">
        {/* A row scrolled away is handed to another person. The key drops the last one's picture. */}
        <MemberAvatar key={userId} name={name} avatar={avatar} size={36} />
        <View className="flex-1">
          <Text className="font-body font-semibold text-textPrimary" numberOfLines={1}>
            {name}
          </Text>
          {caption ? (
            <Text className="font-caption text-caption text-textSecondary">{caption}</Text>
          ) : null}
        </View>
      </View>
      <View className="flex-row items-center gap-2">
        <Text className="font-body text-body text-textSecondary">{count}</Text>
        {selected ? <Icon name="check" size={18} className="text-accentText" /> : null}
      </View>
    </Pressable>
  );
}

function UploadersTab({
  eventId,
  selectedUploaderId,
  onSelect,
  onClose,
}: {
  eventId: string;
  selectedUploaderId?: string;
  onSelect: (uploader: UploaderFilter | undefined) => void;
  onClose: () => void;
}) {
  const uploadersQuery = useUploaders(eventId);
  const [search, setSearch] = useState('');
  const listed = (uploadersQuery.data?.uploaders ?? []).filter((u) => matches(u.fullName, search));

  return (
    <PersonList
      rows={listed}
      selectedId={selectedUploaderId}
      onPress={(uploader, isSelected) => {
        onSelect(isSelected ? undefined : { id: uploader.userId, name: uploader.fullName });
        onClose();
      }}
      header={
        <SearchField
          testID="uploader-sheet.search-uploaders"
          placeholder="Search uploaders"
          value={search}
          onChangeText={setSearch}
        />
      }
      empty={
        uploadersQuery.isPending ? (
          <ListLoading />
        ) : uploadersQuery.isError && !uploadersQuery.data ? (
          <ListLoadFailed what="uploaders" onRetry={() => void uploadersQuery.refetch()} />
        ) : (
          <ListEmpty text={search ? `No uploaders match "${search}"` : 'No uploaders yet'} />
        )
      }
    />
  );
}
