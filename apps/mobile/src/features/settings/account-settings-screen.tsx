import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useRef, useState, type ReactNode } from 'react';
import {
  ActionSheetIOS,
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  Text,
  View,
  type ViewInstance,
} from 'react-native';

import { AnchoredMenu, type MenuAnchor } from '@/components/ui/anchored-menu';
import { Avatar } from '@/components/ui/avatar';
import { FormMessage } from '@/components/ui/form-message';
import { GLYPH } from '@/components/ui/glyph';
import { Row, Section, SectionGap } from '@/components/ui/grouped';
import { Icon } from '@/components/ui/icon';
import { LargeTitleScreen } from '@/components/ui/large-title-screen';
import { Toggle } from '@/components/ui/toggle';
import { logout } from '@/features/auth/logout';
import { useAccountEmail } from '@/features/auth/use-account-email';
import type { CaptureMode } from '@/features/capture/context';
import { profilePhotoProblem } from '@/features/profile/photo-problem';
import { prepareProfilePhoto, uploadProfilePhoto } from '@/features/profile/profile-photo';
import { useMyProfile } from '@/hooks/use-my-profile';
import { byPlatform } from '@/lib/copy';
import { choosePhotoSource, pickPhoto, type PhotoSource } from '@/lib/pick-photo';
import { useAuthStore } from '@/stores/auth';
import { useThemeStore, type ThemePreference } from '@/stores/theme';

import { appVersionLabel } from './about-screen';
import { useCameraStartsIn, useUploadOverMobileData } from './device-preferences';
import { notificationProblem, saveNotificationPreference } from './profile-notifications';
import { formatBytes, measureStorage } from './storage';
import { SubScreenFrame } from './sub-screen-frame';

const IOS = Platform.OS === 'ios';
const AVATAR_SIZE = 52;

const THEME_LABELS: Record<ThemePreference, string> = {
  system: IOS ? 'System' : 'System default',
  light: 'Light',
  dark: 'Dark',
};

const CAMERA_LABELS: Record<CaptureMode, string> = {
  public: 'Public',
  local_only: byPlatform('Local Only', 'Local only'),
};

interface AccountSettingsScreenProps {
  mode: 'tab' | 'sheet';
  // Prefix for sub-routes so Profile tab stays inside Profile and Event Preferences stays inside
  // its own sheet stack (e.g. '/profile' vs '/event-preferences/${eventId}').
  basePath: string;
}

// Account Settings (spec §4.19, spec §2.5.9, D-140, D-183). Shared by the Profile tab and the
// account row inside Event Preferences.
export function AccountSettingsScreen({ mode, basePath }: AccountSettingsScreenProps) {
  const router = useRouter();
  const profile = useMyProfile();
  const email = useAccountEmail();
  const owner = useAuthStore((state) => state.userId);
  const theme = useThemeStore((state) => state.theme);
  const setTheme = useThemeStore((state) => state.setTheme);
  const [uploadOverMobileData, setUploadOverMobileData] = useUploadOverMobileData();
  const [cameraStartsIn, setCameraStartsIn] = useCameraStartsIn();

  const [loggingOut, setLoggingOut] = useState(false);
  const [settingPhoto, setSettingPhoto] = useState(false);
  const [savingNotifications, setSavingNotifications] = useState(false);
  // The value just tapped, shown until PATCH /profiles/me answers, so the switch does not snap back.
  const [pendingNotification, setPendingNotification] = useState<{
    field: 'notifyApproval' | 'notifyAlbum';
    value: boolean;
  } | null>(null);
  const [notificationError, setNotificationError] = useState<string | null>(null);
  const [storageLabel, setStorageLabel] = useState<string | undefined>(undefined);

  const cameraAnchorRef = useRef<ViewInstance>(null);
  const themeAnchorRef = useRef<ViewInstance>(null);
  const [menuKind, setMenuKind] = useState<'camera' | 'theme' | null>(null);
  const [menuAnchor, setMenuAnchor] = useState<MenuAnchor | null>(null);

  useFocusEffect(
    useCallback(() => {
      let active = true;
      void measureStorage(owner).then((measured) => {
        if (active) setStorageLabel(formatBytes(measured.totalBytes));
      });
      return () => {
        active = false;
      };
    }, [owner]),
  );

  async function setPhoto(source: PhotoSource) {
    if (owner === null) return;
    let uri: string | null;
    try {
      uri = await pickPhoto(source);
    } catch {
      Alert.alert('The camera or photo picker could not open. Try again.');
      return;
    }
    if (uri === null) return;
    setSettingPhoto(true);
    try {
      const jpeg = await prepareProfilePhoto(uri);
      await uploadProfilePhoto(owner, jpeg.uri);
    } catch (error) {
      Alert.alert(profilePhotoProblem(error));
    } finally {
      setSettingPhoto(false);
    }
  }

  function changePhoto() {
    choosePhotoSource(byPlatform('Profile Photo', 'Profile photo'), (source) => {
      void setPhoto(source);
    });
  }

  async function updateNotification(field: 'notifyApproval' | 'notifyAlbum', value: boolean) {
    if (owner === null || savingNotifications) return;
    setSavingNotifications(true);
    setPendingNotification({ field, value });
    setNotificationError(null);
    try {
      await saveNotificationPreference(
        owner,
        field === 'notifyApproval' ? { notifyApproval: value } : { notifyAlbum: value },
      );
    } catch (error) {
      setNotificationError(notificationProblem(error));
    } finally {
      setSavingNotifications(false);
      setPendingNotification(null);
    }
  }

  function pickCameraStartsIn() {
    if (IOS) {
      ActionSheetIOS.showActionSheetWithOptions(
        {
          title: 'Camera Starts In',
          options: ['Cancel', 'Public', 'Local Only'],
          cancelButtonIndex: 0,
        },
        (index) => {
          if (index === 1) setCameraStartsIn('public');
          else if (index === 2) setCameraStartsIn('local_only');
        },
      );
      return;
    }
    cameraAnchorRef.current?.measureInWindow((x, y, width, height) => {
      setMenuKind('camera');
      setMenuAnchor({ x, y, width, height });
    });
  }

  function pickTheme() {
    if (IOS) {
      ActionSheetIOS.showActionSheetWithOptions(
        {
          title: 'Appearance',
          options: ['Cancel', 'System Default', 'Light', 'Dark'],
          cancelButtonIndex: 0,
        },
        (index) => {
          if (index === 1) setTheme('system');
          else if (index === 2) setTheme('light');
          else if (index === 3) setTheme('dark');
        },
      );
      return;
    }
    themeAnchorRef.current?.measureInWindow((x, y, width, height) => {
      setMenuKind('theme');
      setMenuAnchor({ x, y, width, height });
    });
  }

  async function logOut() {
    setLoggingOut(true);
    try {
      await logout();
    } finally {
      setLoggingOut(false);
    }
  }

  function confirmLogOut() {
    Alert.alert(byPlatform('Log Out?', 'Log out?'), undefined, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: byPlatform('Log Out', 'Log out'),
        style: 'destructive',
        onPress: () => void logOut(),
      },
    ]);
  }

  const profileLoaded = profile.status === 'success';
  // In place of a notification switch while its setting is unknown: a switch would show a guess.
  const waiting = profile.isPending ? <ActivityIndicator /> : undefined;
  const unread =
    profile.data === undefined && !profile.isPending
      ? byPlatform('Not Loaded', 'Not loaded')
      : undefined;
  const versionLabel = appVersionLabel();

  const content: ReactNode = (
    <>
      <Section>
        {profile.status === 'error' ? (
          <Row
            testID="account-settings.your-profile-could-not"
            title="Your profile could not be loaded"
            subtitle={profile.isFetching ? 'Trying again' : 'Tap to try again'}
            onPress={() => void profile.refetch()}
          />
        ) : (
          <Row
            testID="account-settings.change-profile-photo"
            leading={
              <Pressable
                testID="account-settings.profile-photo"
                accessibilityRole="button"
                accessibilityLabel={byPlatform('Change Profile Photo', 'Change profile photo')}
                accessibilityState={{ busy: settingPhoto, disabled: settingPhoto }}
                disabled={settingPhoto || !profileLoaded}
                hitSlop={6}
                onPress={changePhoto}
                className="active:opacity-80">
                <Avatar size={AVATAR_SIZE} />
                {settingPhoto ? (
                  <View
                    style={{ borderRadius: AVATAR_SIZE / 2 }}
                    className="absolute inset-0 items-center justify-center bg-scrim/45">
                    <ActivityIndicator className="text-onPhoto" />
                  </View>
                ) : (
                  <View className="absolute -bottom-0.5 -right-0.5 h-5 w-5 items-center justify-center rounded-full border-2 border-surface bg-accent">
                    <Icon
                      name="camera"
                      size={11}
                      className="text-textPrimary dark:text-background"
                    />
                  </View>
                )}
              </Pressable>
            }
            leadingWidth={AVATAR_SIZE}
            accessibilityLabel={profile.data ? `Signed in as ${profile.data.fullName}` : undefined}
            trailing={profile.status === 'pending' ? <ActivityIndicator /> : undefined}>
            <Text className="font-h1 text-h2 text-textPrimary">
              {profile.data?.fullName ?? ' '}
            </Text>
            {email ? (
              <Text className="font-bodySecondary text-bodySecondary text-textSecondary">
                {email}
              </Text>
            ) : null}
          </Row>
        )}
      </Section>

      <SectionGap />

      <Section
        header="Notifications"
        footer="For every event you're in. MomentLens sends only these two.">
        <Row
          testID="account-settings.approval-alerts"
          leading={<Icon name="bell" size={20} className="text-accentText" />}
          title={byPlatform('Approval Alerts', 'Approval alerts')}
          value={unread}
          trailing={
            profile.data === undefined ? (
              waiting
            ) : (
              <Toggle
                testID="account-settings.approval-alerts-2"
                accessibilityLabel={byPlatform('Approval Alerts', 'Approval alerts')}
                value={
                  pendingNotification?.field === 'notifyApproval'
                    ? pendingNotification.value
                    : profile.data.notifyApproval
                }
                disabled={!profileLoaded || savingNotifications}
                onValueChange={(value) => void updateNotification('notifyApproval', value)}
              />
            )
          }
        />
        <Row
          testID="account-settings.album-opens-and-closes"
          leading={<Icon name="images" size={20} className="text-accentText" />}
          title={byPlatform('Album Opens and Closes', 'Album opens and closes')}
          value={unread}
          trailing={
            profile.data === undefined ? (
              waiting
            ) : (
              <Toggle
                testID="account-settings.album-opens-and-closes-2"
                accessibilityLabel={byPlatform('Album Opens and Closes', 'Album opens and closes')}
                value={
                  pendingNotification?.field === 'notifyAlbum'
                    ? pendingNotification.value
                    : profile.data.notifyAlbum
                }
                disabled={!profileLoaded || savingNotifications}
                onValueChange={(value) => void updateNotification('notifyAlbum', value)}
              />
            )
          }
        />
      </Section>

      {notificationError ? (
        <View className="pt-2 ios:px-5 android:px-4">
          <FormMessage message={notificationError} />
        </View>
      ) : null}

      <SectionGap />

      <Section
        header={byPlatform('On This Phone', 'On this phone')}
        footer="These stay on this phone and don't follow your account.">
        <Row
          testID="account-settings.upload-over-mobile-data"
          leading={<Icon name="arrow-up-circle" size={20} className="text-accentText" />}
          title={byPlatform('Upload over Mobile Data', 'Upload over mobile data')}
          trailing={
            <Toggle
              testID="account-settings.upload-over-mobile-data-2"
              accessibilityLabel={byPlatform('Upload over Mobile Data', 'Upload over mobile data')}
              value={uploadOverMobileData}
              onValueChange={setUploadOverMobileData}
            />
          }
        />
        <View ref={cameraAnchorRef} collapsable={false}>
          <Row
            testID="account-settings.camera-mode"
            leading={<Icon name="camera" size={20} className="text-accentText" />}
            title={byPlatform('Camera Starts In', 'Camera starts in')}
            {...(IOS
              ? {
                  value: CAMERA_LABELS[cameraStartsIn],
                  trailing: <Icon name="chevrons-up-down" size={16} className="text-textMuted" />,
                }
              : { subtitle: CAMERA_LABELS[cameraStartsIn] })}
            onPress={pickCameraStartsIn}
          />
        </View>
        <View ref={themeAnchorRef} collapsable={false}>
          <Row
            testID="account-settings.appearance"
            leading={<Icon name="moon" size={20} className="text-accentText" />}
            title="Appearance"
            {...(IOS
              ? {
                  value: THEME_LABELS[theme],
                  trailing: <Icon name="chevrons-up-down" size={16} className="text-textMuted" />,
                }
              : { subtitle: THEME_LABELS[theme] })}
            onPress={pickTheme}
          />
        </View>
        <Row
          testID="account-settings.storage"
          leading={<Icon name="hard-drive" size={20} className="text-accentText" />}
          title="Storage"
          {...(IOS ? { value: storageLabel } : { subtitle: storageLabel })}
          chevron
          onPress={() => router.push(`${basePath}/storage` as never)}
        />
      </Section>

      <SectionGap />

      <Section header="Account">
        <Row
          testID="account-settings.change-password"
          leading={<Icon name="key-round" size={20} className="text-accentText" />}
          title={byPlatform('Change Password', 'Change password')}
          chevron
          onPress={() => router.push(`${basePath}/change-password` as never)}
        />
        <Row
          testID="account-settings.about"
          leading={<Icon name="info" size={20} className="text-accentText" />}
          title={byPlatform('About & Legal', 'About and legal')}
          {...(IOS ? { value: versionLabel } : { subtitle: versionLabel })}
          chevron
          onPress={() => router.push(`${basePath}/about` as never)}
        />
        <Row
          testID="account-settings.delete-my-account"
          leading={<Icon name="trash-2" size={20} className="text-danger" />}
          title={byPlatform('Delete My Account', 'Delete my account')}
          destructive
          chevron
          onPress={() => router.push(`${basePath}/delete-account` as never)}
        />
      </Section>

      <SectionGap />

      <Section>
        <Row
          testID="account-settings.log-out"
          title={
            loggingOut ? byPlatform('Logging Out', 'Logging out') : byPlatform('Log Out', 'Log out')
          }
          destructive
          center
          disabled={loggingOut}
          onPress={confirmLogOut}
        />
      </Section>

      <AnchoredMenu
        testID="account-settings.public"
        anchor={menuAnchor}
        onClose={() => {
          setMenuAnchor(null);
          setMenuKind(null);
        }}
        items={
          menuKind === 'camera'
            ? [
                {
                  key: 'public',
                  label: 'Public',
                  glyph: cameraStartsIn === 'public' ? GLYPH.check : undefined,
                  onPress: () => setCameraStartsIn('public'),
                },
                {
                  key: 'local_only',
                  label: 'Local only',
                  glyph: cameraStartsIn === 'local_only' ? GLYPH.check : undefined,
                  onPress: () => setCameraStartsIn('local_only'),
                },
              ]
            : [
                {
                  key: 'system',
                  label: 'System default',
                  glyph: theme === 'system' ? GLYPH.check : undefined,
                  onPress: () => setTheme('system'),
                },
                {
                  key: 'light',
                  label: 'Light',
                  glyph: theme === 'light' ? GLYPH.check : undefined,
                  onPress: () => setTheme('light'),
                },
                {
                  key: 'dark',
                  label: 'Dark',
                  glyph: theme === 'dark' ? GLYPH.check : undefined,
                  onPress: () => setTheme('dark'),
                },
              ]
        }
      />
    </>
  );

  if (mode === 'tab') {
    return <LargeTitleScreen title="Profile">{content}</LargeTitleScreen>;
  }

  return (
    <SubScreenFrame title={byPlatform('Account', 'Account settings')}>{content}</SubScreenFrame>
  );
}
