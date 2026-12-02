import { useLocalSearchParams } from "expo-router";
import type { ComponentType } from "react";
import { useMobileModel } from "../../core/model";
import { EmptyState, Screen } from "../../design/primitives";

/**
 * Renders a thread route only while its `serverId` is the connected host. Thread ids are per host,
 * so a link to another host's thread must not read the connected host's state.
 */
export function onActiveHost<Props extends object>(Route: ComponentType<Props>) {
  return function HostRoute(props: Props) {
    const { serverId } = useLocalSearchParams<{ serverId: string }>();
    const active = useMobileModel((state) => !!serverId && state.server?.serverId === serverId);
    if (!active)
      return (
        <Screen>
          <EmptyState
            icon="iphone.slash"
            title="Not connected to this host"
            message="Switch to its host in Settings → Hosts to open this."
          />
        </Screen>
      );
    return <Route {...props} />;
  };
}
