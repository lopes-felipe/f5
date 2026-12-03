import { AgentBridgeSettings } from "../AgentBridgeSettings";
import { useSettingsRouteContext } from "../SettingsRouteContext";
import { McpServersSettings } from "../McpServersSettings";
import { BrowserSettings } from "../BrowserSettings";

export { TOOLS_SETTINGS_DESCRIPTORS } from "./ToolsSettings.descriptors";

/**
 * Global Tools & access page: MCP servers, Agent Bridge, and browser and computer access.
 * Project MCP servers are edited from the project scope.
 */
export function ToolsSettings() {
  const { hasProjects, projects, focusedMcpServer } = useSettingsRouteContext();

  return (
    <>
      <AgentBridgeSettings />
      <McpServersSettings
        selectedProject={null}
        hasProjects={hasProjects}
        projects={projects}
        focusServer={focusedMcpServer}
      />
      <BrowserSettings />
    </>
  );
}
