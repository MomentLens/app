import Constants from 'expo-constants';
import { useRouter } from 'expo-router';
import { Platform, Text, View } from 'react-native';

import { Glyph } from '@/components/ui/glyph';
import { Row, Section } from '@/components/ui/grouped';
import { CONSENT_FOOTNOTE, CONSENT_SECTIONS } from '@/features/consent/text';
import { byPlatform } from '@/lib/copy';

import { SubScreenFrame } from './sub-screen-frame';

const IOS = Platform.OS === 'ios';

export function appVersionLabel(): string {
  const version = Constants.expoConfig?.version ?? '1.0.0';
  const build = IOS
    ? Constants.expoConfig?.ios?.buildNumber
    : Constants.expoConfig?.android?.versionCode;
  return build !== undefined && build !== '' ? `${version} (${build})` : version;
}

// About & Legal (spec §4.19, D-183): reuses CONSENT_SECTIONS (Terms & Privacy Policy), shows the
// app version and build number, and links to Open Source Licenses.
export function AboutScreen({ licensesHref }: { licensesHref: string }) {
  const router = useRouter();
  const version = appVersionLabel();

  return (
    <SubScreenFrame title={byPlatform('About & Legal', 'About and legal')}>
      <Section header={byPlatform('Terms & Privacy Policy', 'Terms and privacy policy')}>
        {CONSENT_SECTIONS.map((section) => (
          <Row
            testID={`about.${section.key}`}
            key={section.key}
            leading={<Glyph name={section.glyph} size={22} tone="accentText" />}
            leadingWidth={28}>
            <View className="gap-1 py-1">
              <Text className="font-h2 text-body text-textPrimary">{section.title}</Text>
              <Text className="font-bodySecondary text-bodySecondary text-textSecondary">
                {section.body}
              </Text>
            </View>
          </Row>
        ))}
      </Section>

      <Text className="ios:px-9 android:px-8 font-caption text-caption text-textSecondary">
        {CONSENT_FOOTNOTE}
      </Text>

      <Section>
        <Row
          testID="about.open-source-licenses"
          title={byPlatform('Open Source Licenses', 'Open source licenses')}
          chevron
          onPress={() => router.push(licensesHref as never)}
        />
        <Row
          testID="about.app-version"
          title={byPlatform('App Version', 'App version')}
          value={version}
        />
      </Section>
    </SubScreenFrame>
  );
}
