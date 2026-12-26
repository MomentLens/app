import { useRouter } from 'expo-router';
import { useRef, useState } from 'react';
import { Pressable, Text, View, type TextInputInstance } from 'react-native';

import { Button } from '@/components/ui/button';
import { FormMessage } from '@/components/ui/form-message';
import { FieldGroup } from '@/components/ui/field-group';
import { TextField } from '@/components/ui/text-field';
import { AuthScreen, Inset } from '@/features/auth/auth-screen';
import { authErrorMessage } from '@/features/auth/messages';
import { JoinBanner } from '@/features/join/join-banner';
import { byPlatform } from '@/lib/copy';
import { supabase } from '@/lib/supabase';

// Email and password (spec §4.1), under the brand lockup with its actions in thumb reach (D-124). A successful login sends
// SIGNED_IN, and the root layout swaps this group for the app, so nothing here navigates on success.
// With an invite waiting, the banner says which event, and the app opens Join Confirmation after
// the login ((app)/_layout.tsx).
export default function LoginScreen() {
  const router = useRouter();
  const passwordRef = useRef<TextInputInstance>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function logIn() {
    if (busy) {
      return;
    }
    const address = email.trim();
    if (address === '' || password === '') {
      setError('Enter your email and password.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const { error: authError } = await supabase.auth.signInWithPassword({
        email: address,
        password,
      });
      if (authError) {
        setError(authErrorMessage(authError, 'login'));
        setBusy(false);
      }
    } catch (thrown) {
      setError(authErrorMessage(thrown, 'login'));
      setBusy(false);
    }
  }

  return (
    <AuthScreen
      variant="brand"
      title="Log in to MomentLens"
      subtitle="Every guest's photos from the wedding, in one album."
      footer={
        <>
          <Button
            testID="login.log-in"
            label={byPlatform('Log In', 'Log in')}
            busy={busy}
            onPress={() => void logIn()}
          />
          {/* Spec §2.4 step 2: Manual Join Entry, for a code or a pasted link. */}
          <Button
            testID="login.join-with-invite-code"
            label={byPlatform('Join with Invite Code', 'Join with invite code')}
            icon="ticket"
            variant="secondary"
            disabled={busy}
            onPress={() => router.push('/join-code')}
          />
          <Pressable
            testID="login.create-account"
            accessibilityRole="link"
            accessibilityLabel={byPlatform('Create Account', 'Create account')}
            accessibilityState={{ disabled: busy }}
            disabled={busy}
            onPress={() => router.push('/signup')}
            className="items-center justify-center pt-1 android:min-h-[48px]">
            <Text className="text-center font-bodySecondary text-bodySecondary text-textSecondary">
              New here?{' '}
              <Text
                className={`font-fieldLabel text-bodySecondary text-accentText ${busy ? 'opacity-60' : ''}`}>
                {byPlatform('Create Account', 'Create account')}
              </Text>
            </Text>
          </Pressable>
        </>
      }>
      <JoinBanner />
      <View className="gap-2">
        <FieldGroup>
          <TextField
            testID="login.email"
            label="Email"
            placeholder="name@email.com"
            value={email}
            onChangeText={setEmail}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="email"
            textContentType="emailAddress"
            keyboardType="email-address"
            returnKeyType="next"
            submitBehavior="submit"
            onSubmitEditing={() => passwordRef.current?.focus()}
            editable={!busy}
          />
          <TextField
            testID="login.password"
            ref={passwordRef}
            label="Password"
            secure
            value={password}
            onChangeText={setPassword}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="current-password"
            textContentType="password"
            returnKeyType="go"
            onSubmitEditing={() => void logIn()}
            editable={!busy}
          />
        </FieldGroup>
        <View className="items-end ios:px-9 android:px-6">
          <Pressable
            testID="login.forgot-password"
            accessibilityRole="link"
            accessibilityLabel="Forgot password?"
            accessibilityState={{ disabled: busy }}
            disabled={busy}
            onPress={() => router.push('/forgot-password')}
            className="justify-center android:min-h-[48px]">
            <Text
              className={`font-fieldLabel text-bodySecondary text-accentText ${busy ? 'opacity-60' : ''}`}>
              Forgot password?
            </Text>
          </Pressable>
        </View>
      </View>

      {error ? (
        <Inset>
          <FormMessage message={error} />
        </Inset>
      ) : null}
    </AuthScreen>
  );
}
