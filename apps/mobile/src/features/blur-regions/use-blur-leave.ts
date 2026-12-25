import { usePreventRemove } from 'expo-router/react-navigation';
import { useEffect, useRef, useState } from 'react';
import { Alert } from 'react-native';

import type { PendingRegion } from './use-blur-regions';

// What to ask somebody who leaves with blurs that did not reach the server, or null for nothing.
export function leaveQuestion(
  pending: readonly Pick<PendingRegion, 'failed'>[],
): { title: string; message: string } | null {
  if (pending.length === 0) return null;
  const failed = pending.filter((region) => region.failed).length;
  const what = pending.length === 1 ? 'One blur' : `${pending.length} blurs`;
  const areas = pending.length === 1 ? 'this area' : 'these areas';
  if (failed === pending.length)
    return {
      title: `${what} ${pending.length === 1 ? 'was' : 'were'} not saved`,
      message: `If you leave now, ${areas} ${pending.length === 1 ? 'stays' : 'stay'} visible to everyone.`,
    };
  return {
    title: `${what} ${pending.length === 1 ? 'is' : 'are'} not saved yet`,
    message: `If you leave now, ${areas} may stay visible to everyone.`,
  };
}

// The one check on the way out of Blur an Area, for Done, Close and Android's Back alike. Leaving
// waits for a blur that is still saving, then goes. A blur that failed asks first, and so does a
// second press while one is still saving. `stopped` is true once the photo or the access to it is
// gone, when the screen says so instead of closing.
export function useBlurLeave(
  pending: readonly PendingRegion[],
  stopped: boolean,
  close: () => void,
): { leave: () => void; waiting: boolean } {
  const [asked, setAsked] = useState(false);
  const [left, setLeft] = useState(false);
  const saving = pending.some((region) => !region.failed);
  const question = leaveQuestion(pending);

  const closeNow = useRef(close);
  const ask = useRef(() => undefined as void);
  useEffect(() => {
    closeNow.current = close;
    ask.current = () => {
      if (!question) return;
      Alert.alert(question.title, question.message, [
        { text: 'Stay', style: 'cancel', onPress: () => setAsked(false) },
        { text: 'Leave', style: 'destructive', onPress: () => setLeft(true) },
      ]);
    };
  });

  function leave() {
    if (pending.length === 0) closeNow.current();
    else if (saving && !asked) setAsked(true);
    else ask.current();
  }
  // Leave turns the block off, and the effect below then closes the screen.
  usePreventRemove(!left && pending.length > 0, leave);

  const empty = pending.length === 0;
  useEffect(() => {
    if (left) closeNow.current();
    else if (asked && !saving && !stopped) {
      if (empty) closeNow.current();
      else ask.current();
    }
  }, [left, asked, saving, stopped, empty]);

  return { leave, waiting: asked && saving };
}
