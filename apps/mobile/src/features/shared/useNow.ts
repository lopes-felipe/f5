import { useEffect, useState } from "react";
import { AppState } from "react-native";

/** The current time, refreshed every `intervalMs` while the app is active. */
export function useNow(intervalMs: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const timer = setInterval(() => {
      if (AppState.currentState === "active") tick();
    }, intervalMs);
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") tick();
    });
    return () => {
      clearInterval(timer);
      subscription.remove();
    };
  }, [intervalMs]);
  return now;
}
