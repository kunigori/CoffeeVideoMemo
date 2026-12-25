import { useEffect, useState } from 'react';
import { AccessibilityInfo, NativeModules, Platform } from 'react-native';

export function notifyResult(success: boolean) {
  if (Platform.OS === 'ios')
    NativeModules.BrewFeedback?.notification?.(success);
}

export function useReducedMotion() {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    let active = true;
    AccessibilityInfo.isReduceMotionEnabled()
      ?.then(value => {
        if (active) setReduced(value);
      })
      .catch(() => setReduced(true));
    const listener = AccessibilityInfo.addEventListener(
      'reduceMotionChanged',
      setReduced,
    );
    return () => {
      active = false;
      listener?.remove();
    };
  }, []);
  return reduced;
}

let cachedSymbols: Promise<Record<string, string>> | undefined;
export function navigationSymbols() {
  if (Platform.OS !== 'ios' || !NativeModules.BrewFeedback?.symbols)
    return undefined;
  cachedSymbols ??= NativeModules.BrewFeedback.symbols().catch(() => ({}));
  return cachedSymbols;
}
