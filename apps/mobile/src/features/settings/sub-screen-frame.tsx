import { Stack, useRouter } from 'expo-router';
import type { ReactNode } from 'react';
import { Platform, ScrollView, Text, View } from 'react-native';
import Animated, {
  interpolateColor,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useSharedValue,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { BarIconButton } from '@/components/ui/bar-icon-button';
import { GLYPH } from '@/components/ui/glyph';
import { useTokenColor } from '@/hooks/use-token-color';

const IOS = Platform.OS === 'ios';

interface SubScreenFrameProps {
  title: string;
  children: ReactNode;
}

// A secondary settings screen inside a Stack (Storage, About & Legal, Delete Account, etc.):
// native translucent back header on iOS and Material 3 small top app bar on Android (D-125).
export function SubScreenFrame({ title, children }: SubScreenFrameProps) {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const text = useTokenColor('textPrimary');
  const background = useTokenColor('background') ?? 'transparent';
  const container = useTokenColor('surfaceContainer') ?? background;
  const scrollY = useSharedValue(0);

  const onScroll = useAnimatedScrollHandler((event) => {
    scrollY.value = event.contentOffset.y;
  });
  const barStyle = useAnimatedStyle(() => ({
    backgroundColor: interpolateColor(scrollY.value, [0, 8], [background, container]),
  }));

  if (IOS) {
    return (
      <>
        <Stack.Screen
          options={{
            headerShown: true,
            title,
            headerTransparent: true,
            headerShadowVisible: false,
            headerTitleStyle: { color: text },
            headerTintColor: text,
            headerBackButtonDisplayMode: 'minimal',
            contentStyle: { backgroundColor: background },
          }}
        />
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          className="flex-1 bg-background"
          contentContainerClassName="gap-6 pb-10 pt-3">
          {children}
        </ScrollView>
      </>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <Stack.Screen options={{ headerShown: false }} />
      <Animated.View style={[{ paddingTop: insets.top, zIndex: 1 }, barStyle]}>
        <View className="h-16 flex-row items-center gap-1 pl-1 pr-4">
          <BarIconButton
            testID="sub-screen-frame.back"
            glyph={GLYPH.back}
            label="Back"
            onPress={() => router.back()}
          />
          <Text
            accessibilityRole="header"
            numberOfLines={1}
            className="flex-1 px-1 font-h2 text-h2 text-textPrimary">
            {title}
          </Text>
        </View>
      </Animated.View>
      <Animated.ScrollView
        onScroll={onScroll}
        scrollEventThrottle={16}
        contentContainerStyle={{ paddingBottom: 40, paddingTop: 8 }}>
        <View className="gap-6">{children}</View>
      </Animated.ScrollView>
    </View>
  );
}
