import { useEffect, useRef, useState } from 'react';

const soundPreference = 'zafiro-events-access-sound';

export function useAccessFeedback() {
  const [sound, setSound] = useState(() => {
    try { return localStorage.getItem(soundPreference) !== 'off'; }
    catch { return true; }
  });
  const audio = useRef<AudioContext | null>(null);
  const soundEnabled = useRef(sound);

  useEffect(() => () => {
    const context = audio.current;
    audio.current = null;
    if (context && context.state !== 'closed') void context.close().catch(() => {});
  },[]);

  function unlock(enabled = soundEnabled.current) {
    if (!enabled) return;
    try {
      const Audio = window.AudioContext ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Audio) return;
      const context = audio.current ??= new Audio();
      if (context.state !== 'running') void context.resume().catch(() => {});
    } catch { /* The visual result remains available on devices without audio. */ }
  }

  function toggle() {
    const enabled = !soundEnabled.current;
    soundEnabled.current = enabled;
    setSound(enabled);
    try { localStorage.setItem(soundPreference,enabled ? 'on' : 'off'); } catch { /* Session preference still applies. */ }
    unlock(enabled);
  }

  function notify(accepted: boolean) {
    if (document.visibilityState !== 'visible') return;
    try { navigator.vibrate?.(accepted ? 65 : [110,65,110]); } catch { /* Optional feedback. */ }
    const context = audio.current;
    if (!soundEnabled.current || !context) return;
    function play() {
      if (context?.state !== 'running' || document.visibilityState !== 'visible') return;
      const start = context.currentTime + .01;
      const frequencies = accepted ? [587,784] : [294,220];
      frequencies.forEach((frequency,index) => {
        const time = start + index * .12;
        const oscillator = context.createOscillator();
        const volume = context.createGain();
        oscillator.type = accepted ? 'sine' : 'triangle';
        oscillator.frequency.value = frequency;
        volume.gain.setValueAtTime(.001,time);
        volume.gain.exponentialRampToValueAtTime(.1,time + .025);
        volume.gain.exponentialRampToValueAtTime(.001,time + .12);
        oscillator.connect(volume).connect(context.destination);
        oscillator.onended = () => { oscillator.disconnect(); volume.disconnect(); };
        oscillator.start(time);
        oscillator.stop(time + .13);
      });
    }
    try { play(); } catch { /* A device can interrupt audio between state checks. */ }
  }

  return { sound, unlock, toggle, notify };
}
