import React from 'react';
import { StatusBar, StyleSheet } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { AppShell } from './src/app/AppShell';
import { APP_THEME } from './src/shared/theme';

export interface AppProps {
  readonly googleMapsApiKeyConfigured?: boolean;
}

export default function App({
  googleMapsApiKeyConfigured,
}: AppProps): React.JSX.Element {
  return (
    <SafeAreaProvider>
      <StatusBar barStyle="light-content" hidden={true} />
      <SafeAreaView style={styles.container} edges={['left', 'right']}>
        <AppShell googleMapsApiKeyConfigured={googleMapsApiKeyConfigured} />
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: APP_THEME.black,
  },
});
