import React from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { AppShell } from './src/app/AppShell';

export interface AppProps {
  readonly googleMapsApiKeyConfigured?: boolean;
}

export default function App({
  googleMapsApiKeyConfigured,
}: AppProps): React.JSX.Element {
  return (
    <SafeAreaProvider>
      <AppShell googleMapsApiKeyConfigured={googleMapsApiKeyConfigured} />
    </SafeAreaProvider>
  );
}
