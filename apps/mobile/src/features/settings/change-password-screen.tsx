import { useRouter } from 'expo-router';
import { useRef, useState } from 'react';
import { Alert, Platform, View, type TextInputInstance } from 'react-native';

import { FieldGroup } from '@/components/ui/field-group';
import { FormMessage } from '@/components/ui/form-message';
import { TextField } from '@/components/ui/text-field';
import { PASSWORD_MIN } from '@/features/auth/validation';
import { SettingsFrame } from '@/features/manage/settings-frame';
import { byPlatform } from '@/lib/copy';
import { useAuthStore } from '@/stores/auth';

import { submitPasswordChange, validatePasswordChange } from './change-password';

const IOS = Platform.OS === 'ios';

// Change Password (spec §4.19, D-109, D-183): verifies current password before calling updateUser.
export function ChangePasswordScreen() {
  const router = useRouter();
  const owner = useAuthStore((state) => state.userId);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showErrors, setShowErrors] = useState(false);
  const [currentServerError, setCurrentServerError] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const nextField = useRef<TextInputInstance>(null);
  const confirmField = useRef<TextInputInstance>(null);

  const validation = validatePasswordChange(currentPassword, newPassword, confirmPassword);
  const canSubmit =
    currentPassword.length > 0 && newPassword.length > 0 && confirmPassword.length > 0 && !saving;

  async function save() {
    if (saving || owner === null) return;
    setShowErrors(true);
    setCurrentServerError(null);
    setProblem(null);

    if (validation.current || validation.next || validation.confirm) {
      return;
    }

    setSaving(true);
    try {
      const result = await submitPasswordChange(owner, currentPassword, newPassword);
      if (result.ok) {
        Alert.alert(
          byPlatform('Password Updated', 'Password updated'),
          'Your password has been changed. Your other devices will log out within the hour.',
          [{ text: 'OK', onPress: () => router.back() }],
        );
        return;
      }
      if (result.field === 'current') {
        setCurrentServerError(result.message);
      } else {
        setProblem(result.message);
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <SettingsFrame
      title={byPlatform('Change Password', 'Change password')}
      save={{
        label: 'Save',
        onPress: () => void save(),
        disabled: !canSubmit,
        busy: saving,
      }}
      onBack={() => router.back()}>
      {problem ? (
        <View className="ios:px-5 android:px-4">
          <FormMessage message={problem} />
        </View>
      ) : null}

      <FieldGroup>
        <TextField
          testID="change-password.current-password"
          label={byPlatform('Current Password', 'Current password')}
          secure
          value={currentPassword}
          onChangeText={(text) => {
            setCurrentPassword(text);
            setCurrentServerError(null);
          }}
          error={currentServerError ?? (showErrors ? validation.current : null)}
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="current-password"
          textContentType="password"
          returnKeyType="next"
          onSubmitEditing={() => nextField.current?.focus()}
          editable={!saving}
        />
      </FieldGroup>

      <FieldGroup
        footer={
          IOS
            ? `At least ${PASSWORD_MIN} characters. Your other devices log out and need the new one.`
            : undefined
        }>
        <TextField
          testID="change-password.new-password"
          ref={nextField}
          label={byPlatform('New Password', 'New password')}
          secure
          value={newPassword}
          onChangeText={setNewPassword}
          error={showErrors ? validation.next : null}
          helper={
            !IOS
              ? `At least ${PASSWORD_MIN} characters. Your other devices log out and need the new one.`
              : undefined
          }
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="new-password"
          textContentType="newPassword"
          returnKeyType="next"
          onSubmitEditing={() => confirmField.current?.focus()}
          editable={!saving}
        />
        <TextField
          testID="change-password.confirm-new-password"
          ref={confirmField}
          label={byPlatform('Confirm New Password', 'Confirm new password')}
          secure
          value={confirmPassword}
          onChangeText={setConfirmPassword}
          error={showErrors ? validation.confirm : null}
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="new-password"
          textContentType="newPassword"
          returnKeyType="done"
          onSubmitEditing={() => void save()}
          editable={!saving}
        />
      </FieldGroup>
    </SettingsFrame>
  );
}
