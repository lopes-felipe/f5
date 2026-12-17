import { Link } from "@tanstack/react-router";

import { DiagnosticsSettings } from "../DiagnosticsSettings";
import { SettingsCard } from "../SettingsCard";
import { Button } from "../../ui/button";
import { AboutSettings } from "./AboutSettings";

/**
 * The About page: version, updates and onboarding, a link to System status (resource use,
 * storage and server health), and diagnostics export.
 */
export function AboutPage() {
  return (
    <>
      <AboutSettings />
      <SettingsCard
        title="System status"
        description="Resource use, storage usage and server health have their own page."
        actions={
          <Button size="xs" variant="outline" render={<Link to="/system" />}>
            Open System status
          </Button>
        }
      />
      <DiagnosticsSettings />
    </>
  );
}
