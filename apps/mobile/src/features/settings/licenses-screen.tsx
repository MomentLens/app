import { Row, Section } from '@/components/ui/grouped';
import { byPlatform } from '@/lib/copy';

import { SubScreenFrame } from './sub-screen-frame';

const LICENSES = [
  { name: 'React & React Native', license: 'MIT License' },
  { name: 'Expo SDK & Expo Router', license: 'MIT License' },
  { name: 'NativeWind & Tailwind CSS', license: 'MIT License' },
  { name: 'TanStack Query', license: 'MIT License' },
  { name: 'Zustand', license: 'MIT License' },
  { name: 'FlashList', license: 'MIT License' },
  { name: 'React Native Reanimated & Gesture Handler', license: 'MIT License' },
  { name: 'React Native MMKV', license: 'MIT License' },
  { name: 'Supabase JS Client', license: 'MIT License' },
  { name: 'Lucide Icons', license: 'ISC License' },
] as const;

export function LicensesScreen() {
  return (
    <SubScreenFrame title={byPlatform('Open Source Licenses', 'Open source licenses')}>
      <Section footer="MomentLens is built with these open source libraries.">
        {LICENSES.map((item) => (
          <Row
            testID={`licenses.${item.name}`}
            key={item.name}
            title={item.name}
            value={item.license}
          />
        ))}
      </Section>
    </SubScreenFrame>
  );
}
