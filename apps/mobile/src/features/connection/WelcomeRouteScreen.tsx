import { useAuth, useClerk, useSSO } from "@clerk/expo";
import { useAtomValue } from "@effect/atom-react";
import { useIsFocused, useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { Image } from "expo-image";
import * as Linking from "expo-linking";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Pressable, StatusBar, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { T3_CODE_BRAND_MARK_SOURCE } from "../../components/brandAssets";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { environmentCatalog } from "../../connection/catalog";
import { resetRootStack } from "../../lib/root-stack-reset";
import { AuthProviderIcon, type AuthOAuthProvider } from "../cloud/AuthProviderIcons";

// Backgrounds match the native splash and the edges of the welcome artwork.
const palettes = {
  dark: {
    background: "#000000",
    foreground: "#ffffff",
    muted: "#aaa9b2",
    underline: "#626168",
    buttonBg: "rgba(255, 255, 255, 0.06)",
    buttonPressedBg: "rgba(255, 255, 255, 0.12)",
    buttonBorder: "rgba(255, 255, 255, 0.15)",
    statusBar: "light-content",
  },
  light: {
    background: "#ffffff",
    foreground: "#000000",
    muted: "#6c6b74",
    underline: "#b4b3ba",
    buttonBg: "rgba(0, 0, 0, 0.035)",
    buttonPressedBg: "rgba(0, 0, 0, 0.08)",
    buttonBorder: "rgba(0, 0, 0, 0.12)",
    statusBar: "dark-content",
  },
} as const;

type WelcomeOAuthStrategy = "oauth_apple" | "oauth_github" | "oauth_google";

const OAUTH_PROVIDERS: ReadonlyArray<{
  readonly id: AuthOAuthProvider;
  readonly strategy: WelcomeOAuthStrategy;
  readonly label: string;
}> = [
  // oxlint-disable-next-line t3code/no-untranslated-copy -- provider brand name stays in English
  { id: "apple", strategy: "oauth_apple", label: "Apple" },
  { id: "github", strategy: "oauth_github", label: "GitHub" },
  // oxlint-disable-next-line t3code/no-untranslated-copy -- provider brand name stays in English
  { id: "google", strategy: "oauth_google", label: "Google" },
];

function enabledOAuthProviders(clerk: object): ReadonlyArray<(typeof OAUTH_PROVIDERS)[number]> {
  const env =
    "__internal_environment" in clerk
      ? (
          clerk as {
            __internal_environment?: {
              userSettings?: { authenticatableSocialStrategies?: readonly string[] };
            };
          }
        ).__internal_environment
      : undefined;
  const social = env?.userSettings?.authenticatableSocialStrategies;
  if (!social || social.length === 0) return OAUTH_PROVIDERS;
  const enabled = OAUTH_PROVIDERS.filter((provider) => social.includes(provider.strategy));
  return enabled.length > 0 ? enabled : OAUTH_PROVIDERS;
}

type WelcomeSsoResult = "signed_in" | "cancelled" | "fallback" | "error";

async function runWelcomeSso(
  startSSOFlow: ReturnType<typeof useSSO>["startSSOFlow"],
  strategy: WelcomeOAuthStrategy,
): Promise<WelcomeSsoResult> {
  try {
    const result = await startSSOFlow({
      strategy,
      redirectUrl: Linking.createURL("sso-callback"),
    });
    if (result.createdSessionId && result.setActive) {
      await result.setActive({ session: result.createdSessionId });
      return "signed_in";
    }
    const sessionType = String(result.authSessionResult?.type ?? "");
    if (sessionType === "cancel" || sessionType === "dismiss") {
      return "cancelled";
    }
    // Second factor, client trust, or missing sign-up fields fall back to Clerk's native AuthView.
    return "fallback";
  } catch {
    return "error";
  }
}

export function WelcomeRouteScreen() {
  const gt = useGT();
  const navigation = useNavigation<NativeStackNavigationProp<ReactNavigation.RootParamList>>();
  const insets = useSafeAreaInsets();
  const skip = gt`Skip for now`;
  const focused = useIsFocused();
  const colors = palettes[useControlTheme().colorScheme];
  const clerk = useClerk();
  const { isLoaded, isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  const { startSSOFlow } = useSSO();
  const attemptRef = useRef(0);
  const [busyProvider, setBusyProvider] = useState<AuthOAuthProvider | null>(null);
  const paired = useAtomValue(
    environmentCatalog.catalogValueAtom,
    (catalog) => catalog.entries.size > 0,
  );
  const providers = isLoaded ? enabledOAuthProviders(clerk) : OAUTH_PROVIDERS;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Clerk and pairing finish outside this screen. Leave any link or subsequent setup sheet in control.
  useEffect(() => {
    if (focused) {
      if (isSignedIn || paired) navigation.goBack();
      return;
    }
    const routes = navigation.getState()?.routes;
    if (
      isSignedIn &&
      routes?.at(-2)?.name === "Welcome" &&
      routes.at(-1)?.name === "SettingsAuth"
    ) {
      resetRootStack(navigation, (state) => ({
        ...state,
        index: state.index - 2,
        routes: state.routes.slice(0, -2),
      }));
    }
  }, [focused, isSignedIn, navigation, paired]);

  const handleOAuth = async (provider: (typeof OAUTH_PROVIDERS)[number]) => {
    if (busyProvider !== null || !isLoaded) return;
    const current = ++attemptRef.current;
    const isCurrent = () => current === attemptRef.current;
    setBusyProvider(provider.id);
    const outcome = await runWelcomeSso(startSSOFlow, provider.strategy);
    if (!isCurrent()) return;
    setBusyProvider(null);
    if (outcome === "fallback") {
      navigation.navigate("SettingsAuth");
    } else if (outcome === "error") {
      Dialog.alert(gt`Could not sign in`, gt`Try again, or skip for now.`);
    }
  };

  const openFallbackAuth = () => {
    attemptRef.current += 1;
    setBusyProvider(null);
    navigation.navigate("SettingsAuth");
  };

  const skipSignIn = () => {
    attemptRef.current += 1;
    setBusyProvider(null);
    navigation.goBack();
  };

  return (
    <View className="flex-1" style={{ backgroundColor: colors.background }}>
      {focused ? <StatusBar barStyle={colors.statusBar} /> : null}
      <ScreenScrollView
        contentInsetAdjustmentBehavior="never"
        showsVerticalScrollIndicator={false}
        alwaysBounceVertical={false}
        contentContainerStyle={{
          flexGrow: 1,
          justifyContent: "center",
          alignItems: "center",
          paddingTop: insets.top,
          paddingBottom: Math.max(insets.bottom, 20) + 24,
          paddingLeft: insets.left,
          paddingRight: insets.right,
        }}
      >
        <View className="w-full max-w-[432px] px-6">
          <Image
            source={T3_CODE_BRAND_MARK_SOURCE}
            accessibilityIgnoresInvertColors
            style={{ width: 56, height: 56, borderRadius: 14, marginBottom: 20 }}
          />
          <View className="w-full">
            <Text
              accessibilityRole="header"
              className="font-t3-semibold"
              style={{
                fontSize: 30,
                lineHeight: 36,
                letterSpacing: -0.9,
                color: colors.foreground,
              }}
            >
              {gt`Welcome to ${{ product: "T3 Code" }}`}
            </Text>
            <Text className="mt-2" style={{ fontSize: 15, lineHeight: 21, color: colors.muted }}>
              {gt`Sign in below for the best experience`}
            </Text>
            <View className="mt-6 w-full gap-2">
              {providers.map((provider) => {
                const label = gt`Sign in with ${{ provider: provider.label }}`;
                const loading = busyProvider === provider.id;
                return (
                  <SignInRow
                    key={provider.id}
                    label={label}
                    colors={colors}
                    loading={loading}
                    disabled={!isLoaded || busyProvider !== null}
                    onPress={() => void handleOAuth(provider)}
                    icon={
                      <AuthProviderIcon
                        provider={provider.id}
                        size={18}
                        color={colors.foreground}
                      />
                    }
                  />
                );
              })}
              <SignInRow
                label={gt`Sign in with email`}
                colors={colors}
                loading={false}
                disabled={busyProvider !== null}
                onPress={openFallbackAuth}
                icon={
                  <SymbolView
                    name="envelope"
                    size={17}
                    tintColor={colors.foreground}
                    type="monochrome"
                  />
                }
              />
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={skip}
              onPress={skipSignIn}
              className="mt-2 min-h-[44px] items-center justify-center self-center px-3 active:opacity-70"
            >
              <Text
                className="underline"
                style={{ fontSize: 15, color: colors.muted, textDecorationColor: colors.underline }}
              >
                {skip}
              </Text>
            </Pressable>
          </View>
        </View>
      </ScreenScrollView>
    </View>
  );
}

function SignInRow({
  label,
  icon,
  colors,
  loading,
  disabled,
  onPress,
}: {
  readonly label: string;
  readonly icon: ReactNode;
  readonly colors: (typeof palettes)[keyof typeof palettes];
  readonly loading: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled, busy: loading }}
      disabled={disabled}
      onPress={onPress}
      className="min-h-[50px] w-full flex-row items-center gap-3 rounded-[12px] border px-4 disabled:opacity-50"
      style={({ pressed }) => ({
        backgroundColor: pressed ? colors.buttonPressedBg : colors.buttonBg,
        borderColor: colors.buttonBorder,
      })}
    >
      <View className="w-5 items-center">
        {loading ? <AppActivityIndicator color={colors.foreground} size="small" /> : icon}
      </View>
      <Text
        className="flex-1 text-left font-t3-medium"
        numberOfLines={1}
        style={{ fontSize: 16, color: colors.foreground }}
      >
        {label}
      </Text>
    </Pressable>
  );
}
