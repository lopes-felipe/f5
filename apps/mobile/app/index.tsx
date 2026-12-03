import { Redirect } from "expo-router";
import { useMobileModel } from "../src/core/model";
import { Screen } from "../src/design/primitives";

export { RouteErrorBoundary as ErrorBoundary } from "../src/features/shared/ErrorBoundary";

/** Opens the Inbox for a paired phone and the welcome screen otherwise. */
export default function Index() {
  const loaded = useMobileModel((state) => state.loaded);
  const paired = useMobileModel((state) => state.server !== null);
  if (!loaded) return <Screen />;
  return <Redirect href={paired ? "/inbox" : "/welcome"} />;
}
