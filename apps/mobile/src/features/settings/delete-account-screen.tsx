import * as Clipboard from 'expo-clipboard';
import { useState } from 'react';
import { Alert, Linking, Platform, Text, View } from 'react-native';

import { Button } from '@/components/ui/button';
import { Row, Section } from '@/components/ui/grouped';
import { Icon } from '@/components/ui/icon';
import { byPlatform } from '@/lib/copy';

import { SubScreenFrame } from './sub-screen-frame';

const SUPPORT_EMAIL = 'support@momentlens.me';
const IOS = Platform.OS === 'ios';

// Delete My Account (spec §4.19, D-183): manual deletion request via support@momentlens.me.
export function DeleteAccountScreen() {
  const [copied, setCopied] = useState(false);

  async function copyAddress() {
    await Clipboard.setStringAsync(SUPPORT_EMAIL);
    setCopied(true);
    setTimeout(() => setCopied(false), 2500);
  }

  async function emailSupport() {
    const url = `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent('MomentLens Account Deletion Request')}`;
    try {
      const supported = await Linking.canOpenURL(url);
      if (!supported) {
        Alert.alert(
          byPlatform('No Mail App Available', 'No mail app available'),
          `Send an email to ${SUPPORT_EMAIL} from your mail app.`,
        );
        return;
      }
      await Linking.openURL(url);
    } catch {
      Alert.alert(
        byPlatform('Could Not Open Mail', 'Could not open mail'),
        `Send an email to ${SUPPORT_EMAIL} from your mail app.`,
      );
    }
  }

  return (
    <SubScreenFrame title={byPlatform('Delete My Account', 'Delete my account')}>
      <View className="gap-3 ios:px-5 android:px-4">
        <Text className="font-h2 text-h2 text-textPrimary">
          {byPlatform('Request Account Deletion', 'Request account deletion')}
        </Text>
        <Text className="font-body text-body text-textSecondary">
          Account deletion is handled by the MomentLens team so events you administer and photos
          shared in them are closed out safely.
        </Text>
        <Text className="font-bodySecondary text-bodySecondary text-textSecondary">
          Deleting your account permanently removes your profile, sign-in credentials, and face
          references. If you are the Admin of an active event, we will check with you before closing
          it.
        </Text>
      </View>

      <Section
        header={byPlatform('Contact Support', 'Contact support')}
        footer="Email from the address on your MomentLens account so we can confirm it is yours.">
        <Row
          testID="delete-account.support-email"
          leading={<Icon name="mail" size={20} className="text-accentText" />}
          title={SUPPORT_EMAIL}
          value={copied ? 'Copied' : undefined}
          trailing={copied ? undefined : <Icon name="copy" size={18} className="text-textMuted" />}
          accessibilityLabel={`Copy ${SUPPORT_EMAIL}`}
          onPress={() => void copyAddress()}
        />
      </Section>

      {IOS ? (
        <Section>
          <Row
            testID="delete-account.email-support"
            title={byPlatform('Email Support', 'Email support')}
            action
            center
            onPress={() => void emailSupport()}
          />
        </Section>
      ) : (
        <View className="px-4">
          <Button
            testID="delete-account.email-support-2"
            label="Email support"
            icon="mail"
            variant="tonal"
            onPress={() => void emailSupport()}
          />
        </View>
      )}
    </SubScreenFrame>
  );
}
