import { StorageSettings } from "./StorageSettings";

/**
 * The Data & backup page: worktree location, automatic cleanup and backups. Storage usage
 * and manual cleanup are on System status › Storage.
 */
export function DataSettings() {
  return <StorageSettings view="data" />;
}
