import { FullName } from '@momentlens/shared-types';
import { useRouter } from 'expo-router';
import { useRef, useState } from 'react';
import { Pressable, Text, type TextInputInstance } from 'react-native';

import { Button } from '@/components/ui/button';
import { FormMessage } from '@/components/ui/form-message';
import { FieldGroup } from '@/components/ui/field-group';
import { TextField } from '@/components/ui/text-field';
import { AuthScreen, Inset } from '@/features/auth/auth-screen';
import { authErrorMessage } from '@/features/auth/messages';
import {
  SignupPhoto,
  uploadSignupPhoto,
  type SignupPhotoDraft,
} from '@/features/auth/signup-photo';
import { PASSWORD_MIN, signupFieldErrors } from '@/features/auth/validation';
import { JoinBanner } from '@/features/join/join-banner';
import { byPlatform } from '@/lib/copy';
import { supabase } from '@/lib/supabase';

// Create Account (spec §2.1.1): an optional profile photo, name, email, password, laid out as the
// Figma CreateAccount frame, with the photo S-20 adds above the fields. Consent is S-31's gate
// (D-109). The photo uploads once signUp returns the account's id (signup-photo.tsx). Email
// confirmation is off, so signUp returns a session straight away, and SIGNED_IN takes the app to
// Home. An invite link opened signed out lands here, and the banner names the event and role
// before the account exists (spec §2.3.1).
export default function SignupScreen() {
  const router = useRouter();
  const emailRef = useRef<TextInputInstance>(null);
  const passwordRef = useRef<TextInputInstance>(null);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [photo, setPhoto] = useState<SignupPhotoDraft | null>(null);
  const [attempted, setAttempted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Field errors appear after the first attempt and then follow the typing.
  const shown = attempted ? signupFieldErrors(name, email, password) : null;

  async function signUp() {
    if (busy) {
      return;
    }
    setAttempted(true);
    const errors = signupFieldErrors(name, email, password);
    const fullName = FullName.safeParse(name);
    if (errors.name || errors.email || errors.password || !fullName.success) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const { data, error: authError } = await supabase.auth.signUp({
        email: email.trim(),
        password,
        options: { data: { full_name: fullName.data } },
      });
      if (authError) {
        setError(authErrorMessage(authError, 'signup'));
        setBusy(false);
        return;
      }
      if (data.session !== null && photo !== null) {
        // Not awaited: SIGNED_IN replaces this screen at once, and the upload carries on.
        void uploadSignupPhoto(data.session.user.id, photo);
      }
      if (data.session === null) {
        // Only possible if a project turned email confirmation back on, against arch §7.
        setError(
          'The account was created, but the server wants the email confirmed first, which this app does not support. Tell the team.',
        );
        setBusy(false);
      }
    } catch (thrown) {
      setError(authErrorMessage(thrown, 'signup'));
      setBusy(false);
    }
  }

  function toLogin() {
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace('/login');
    }
  }

  return (
    <AuthScreen
      title={byPlatform('Create Account', 'Create account')}
      subtitle="Your name shows on the photos you share."
      onBack={toLogin}
      footer={
        <>
          <Button
            testID="signup.create-account"
            label={byPlatform('Create Account', 'Create account')}
            busy={busy}
            onPress={() => void signUp()}
          />
          <Pressable
            testID="signup.log-in"
            accessibilityRole="link"
            accessibilityLabel={byPlatform('Log In', 'Log in')}
            accessibilityState={{ disabled: busy }}
            disabled={busy}
            onPress={toLogin}
            className="items-center justify-center pt-1 android:min-h-[48px]">
            <Text className="text-center font-bodySecondary text-bodySecondary text-textSecondary">
              Already have an account?{' '}
              <Text
                className={`font-fieldLabel text-bodySecondary text-accentText ${busy ? 'opacity-60' : ''}`}>
                {byPlatform('Log In', 'Log in')}
              </Text>
            </Text>
          </Pressable>
        </>
      }>
      <JoinBanner />
      <SignupPhoto photo={photo} onChange={setPhoto} disabled={busy} />
      <FieldGroup footer={`At least ${PASSWORD_MIN} characters.`}>
        <TextField
          testID="signup.full-name"
          label="Full name"
          value={name}
          onChangeText={setName}
          error={shown?.name}
          autoCapitalize="words"
          autoComplete="name"
          textContentType="name"
          returnKeyType="next"
          submitBehavior="submit"
          onSubmitEditing={() => emailRef.current?.focus()}
          editable={!busy}
        />
        <TextField
          testID="signup.email"
          ref={emailRef}
          label="Email"
          placeholder="name@email.com"
          value={email}
          onChangeText={setEmail}
          error={shown?.email}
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
          testID="signup.password"
          ref={passwordRef}
          label="Password"
          secure
          value={password}
          onChangeText={setPassword}
          error={shown?.password}
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="new-password"
          textContentType="newPassword"
          returnKeyType="go"
          onSubmitEditing={() => void signUp()}
          editable={!busy}
        />
      </FieldGroup>

      {error ? (
        <Inset>
          <FormMessage message={error} />
        </Inset>
      ) : null}
    </AuthScreen>
  );
}
