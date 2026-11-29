import { AccountSettingsScreen } from '@/features/settings/account-settings-screen';

// The Profile tab (spec §4.19, spec §2.5.9, D-140).
export default function ProfileTab() {
  return <AccountSettingsScreen mode="tab" basePath="/profile" />;
}
