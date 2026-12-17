import {
  PROJECT_ICON_COLORS,
  PROJECT_ICON_GLYPHS,
  type ProjectIconColor,
  type ProjectIconGlyph,
  type ProjectId,
} from "@t3tools/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import type { Project } from "../../../types";
import { useSettingsRouteContext } from "../SettingsRouteContext";
import { projectCheckedInConfigQueryOptions } from "../../../lib/projectConfigReactQuery";
import {
  EMPTY_MEMORY_DRAFT,
  PROJECT_MEMORY_TYPES,
  useProjectMemoryEditor,
} from "../useProjectMemoryEditor";
import {
  ProjectOverridesResetCard,
  ProjectProviderControls,
  ProjectScopeGate,
} from "../ProjectSettingsScope";
import { ProjectActionsSettings } from "../ProjectActionsSettings";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Textarea } from "../../ui/textarea";
import { ProjectIcon } from "../../ProjectIcon";
import { DraftInput } from "../../ui/draft-input";
import { projectRepositoriesQueryOptions } from "../../RepositoryPicker";
import { ensureNativeApi } from "../../../nativeApi";

export { PROJECT_SETTINGS_DESCRIPTORS } from "./ProjectSettings.descriptors";

const PROJECT_ICON_GLYPH_LABELS: Readonly<Record<ProjectIconGlyph, string>> = {
  folder: "Folder",
  code: "Code",
  terminal: "Terminal",
  bot: "Bot",
  rocket: "Rocket",
  flask: "Flask",
  database: "Database",
  globe: "Globe",
  briefcase: "Briefcase",
  gamepad: "Gamepad",
};

function labelProjectIconColor(color: ProjectIconColor): string {
  return color.charAt(0).toUpperCase() + color.slice(1);
}

function CheckedInProjectConfigSummary({ projectId }: { readonly projectId: ProjectId }) {
  const configQuery = useQuery(projectCheckedInConfigQueryOptions(projectId));
  if (configQuery.isPending) {
    return <p className="text-xs text-muted-foreground">Checking f5.json…</p>;
  }
  if (configQuery.isError) {
    return (
      <p className="text-xs text-destructive">
        Could not inspect the checked-in project configuration.
      </p>
    );
  }

  const config = configQuery.data;
  const diagnostics = config.diagnostics ?? [];
  return (
    <div className="space-y-2 text-xs text-muted-foreground">
      <p>
        {config.sourceFile
          ? `Loaded non-executable defaults from ${config.sourceFile}.`
          : "No f5.json or compatible t3.json file was found."}
      </p>
      {config.defaultThreadEnvMode ? (
        <p>
          File workspace default: <span className="font-medium">{config.defaultThreadEnvMode}</span>
        </p>
      ) : null}
      {config.iconPath ? (
        <p>
          File icon: <span className="font-mono">{config.iconPath}</span>
        </p>
      ) : null}
      {diagnostics.length > 0 ? (
        <ul className="space-y-1 text-warning-foreground">
          {diagnostics.map((diagnostic, index) => (
            <li key={`${diagnostic.field}:${index}`}>
              <span className="font-medium">{diagnostic.field}:</span> {diagnostic.message}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function ProjectRepositoriesSummary({ projectId }: { readonly projectId: ProjectId }) {
  const repositories = useQuery(projectRepositoriesQueryOptions(projectId));
  const queryClient = useQueryClient();
  const [path, setPath] = useState("");
  const update = useMutation({
    mutationFn: ({ path, tracked }: { path: string; tracked: boolean }) =>
      ensureNativeApi().projects.setRepository({ projectId, path, tracked }),
    onSuccess: (_, { tracked }) => {
      if (tracked) setPath("");
      return queryClient.invalidateQueries({ queryKey: ["projects", projectId, "repositories"] });
    },
  });
  if (repositories.isPending)
    return <p className="text-xs text-muted-foreground">Looking for repositories…</p>;
  if (repositories.isError)
    return <p className="text-xs text-destructive">Could not list repositories.</p>;
  return (
    <div className="space-y-2">
      {repositories.data.length === 0 && (
        <p className="text-xs text-muted-foreground">No repositories found.</p>
      )}
      <ul className="space-y-1 text-xs text-muted-foreground">
        {repositories.data.map((repository) => (
          <li
            key={repository.path}
            title={repository.path}
            className="flex items-center justify-between gap-2"
          >
            <span className="truncate">
              {repository.externalSource ??
                (repository.relativePath === "." ? "Project root" : repository.relativePath)}
            </span>
            {repository.externalSource && (
              <Button
                size="xs"
                variant="outline"
                disabled={update.isPending}
                onClick={() => update.mutate({ path: repository.externalSource!, tracked: false })}
              >
                Remove
              </Button>
            )}
          </li>
        ))}
      </ul>
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (path.trim()) update.mutate({ path: path.trim(), tracked: true });
        }}
      >
        <Input
          aria-label="External repository folder"
          placeholder="Absolute repository path"
          value={path}
          onChange={(event) => setPath(event.target.value)}
        />
        <Button
          type="submit"
          size="sm"
          variant="outline"
          disabled={!path.trim() || update.isPending}
        >
          Add repository
        </Button>
      </form>
      {update.error && (
        <p role="alert" className="text-xs text-destructive">
          {update.error.message}
        </p>
      )}
    </div>
  );
}

const EMPTY_MEMORIES: ReadonlyArray<Project["memories"][number]> = [];

/** The project-scope "Project" page: actions, icon, memory, and checked-in defaults for one project. */
export function ProjectSettings() {
  const {
    selectedProject,
    selectedProjectUnavailable,
    projectMetadataPending,
    projectMetadataError,
    updateSelectedProjectMetadata,
  } = useSettingsRouteContext();
  const selectedProjectMemories = selectedProject?.memories ?? EMPTY_MEMORIES;
  const {
    memoryDraft,
    setMemoryDraft,
    createMemoryError,
    setCreateMemoryError,
    editingMemoryId,
    setEditingMemoryId,
    editingMemoryDraft,
    setEditingMemoryDraft,
    existingMemoryError,
    setExistingMemoryError,
    memoryActionPendingId,
    submitMemoryCreate,
    submitMemoryUpdate,
    deleteMemory,
  } = useProjectMemoryEditor(selectedProject);
  const [emojiDraft, setEmojiDraft] = useState("");
  const [monogramDraft, setMonogramDraft] = useState("");
  const [imagePathDraft, setImagePathDraft] = useState("");
  const [imageMode, setImageMode] = useState(false);

  useEffect(() => {
    setMonogramDraft(selectedProject?.icon?.type === "monogram" ? selectedProject.icon.text : "");
    setEmojiDraft(selectedProject?.icon?.type === "emoji" ? selectedProject.icon.emoji : "");
    setImagePathDraft(selectedProject?.icon?.type === "image" ? selectedProject.icon.path : "");
    setImageMode(selectedProject?.icon?.type === "image");
  }, [selectedProject?.icon, selectedProject?.id]);

  return (
    <>
      {selectedProject && (
        <section className="rounded-xl border border-border bg-card p-5">
          <label className="block space-y-2">
            <span className="text-sm font-medium">Project name</span>
            <DraftInput
              aria-label="Project name"
              value={selectedProject.name}
              disabled={projectMetadataPending}
              normalizeDraft={(value) => value.trim() || selectedProject.name}
              onCommit={(title) => updateSelectedProjectMetadata({ title })}
            />
          </label>
          <p className="mt-2 break-all font-mono text-xs text-muted-foreground">
            {selectedProject.cwd}
          </p>
        </section>
      )}
      <ProjectScopeGate>
        <ProjectOverridesResetCard />
        <ProjectProviderControls />
      </ProjectScopeGate>

      <ProjectActionsSettings />

      <section className="rounded-xl border border-border bg-card p-5">
        <div className="mb-4">
          <h2 className="text-sm font-medium text-foreground">Icon and checked-in defaults</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Your choices here take priority over the repository's checked-in defaults. Repository
            files may provide only non-executable workspace and icon settings.
          </p>
        </div>

        {selectedProject ? (
          <div className="space-y-4">
            <div className="space-y-3" data-settings-search-target="project.icon">
              <div className="flex items-center gap-3">
                <ProjectIcon
                  name={selectedProject.name}
                  projectId={selectedProject.id}
                  icon={selectedProject.icon}
                  className="size-8"
                />
                <label className="min-w-0 flex-1 space-y-1">
                  <span className="text-xs font-medium text-foreground">Project icon</span>
                  <Select
                    value={imageMode ? "image" : (selectedProject.icon?.type ?? "automatic")}
                    onValueChange={(value) => {
                      setImageMode(value === "image");
                      if (value === "image") return;
                      if (value === "automatic") {
                        void updateSelectedProjectMetadata({ icon: null });
                      } else if (value === "emoji") {
                        void updateSelectedProjectMetadata({
                          icon: { type: "emoji", emoji: emojiDraft.trim() || "📁" },
                        });
                      } else if (value === "monogram") {
                        void updateSelectedProjectMetadata({
                          icon: {
                            type: "monogram",
                            text:
                              monogramDraft.trim() ||
                              Array.from(selectedProject.name)
                                .slice(0, 2)
                                .join("")
                                .toLocaleUpperCase(),
                            color: "blue",
                          },
                        });
                      } else if (value === "lucide") {
                        void updateSelectedProjectMetadata({
                          icon: { type: "lucide", glyph: "folder", color: "gray" },
                        });
                      }
                    }}
                    disabled={projectMetadataPending}
                  >
                    <SelectTrigger aria-label="Project icon source">
                      <SelectValue>
                        {imageMode
                          ? "Image from project"
                          : selectedProject.icon?.type === "emoji"
                            ? "Emoji"
                            : selectedProject.icon?.type === "lucide"
                              ? "Symbol"
                              : selectedProject.icon?.type === "monogram"
                                ? "Monogram"
                                : selectedProject.icon?.type === "image"
                                  ? "Image from project"
                                  : "Automatic"}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="automatic">Automatic</SelectItem>
                      <SelectItem value="monogram">Monogram</SelectItem>
                      <SelectItem value="emoji">Emoji</SelectItem>
                      <SelectItem value="lucide">Symbol</SelectItem>
                      <SelectItem value="image">Image from project</SelectItem>
                    </SelectPopup>
                  </Select>
                </label>
              </div>

              {!imageMode && selectedProject.icon?.type === "monogram" && (
                <div className="flex gap-2">
                  <Input
                    aria-label="Project monogram"
                    value={monogramDraft}
                    maxLength={6}
                    onChange={(event) => setMonogramDraft(event.target.value)}
                  />
                  <Select
                    value={selectedProject.icon.color}
                    disabled={projectMetadataPending}
                    onValueChange={(value) => {
                      if (
                        selectedProject.icon?.type === "monogram" &&
                        PROJECT_ICON_COLORS.includes(value as ProjectIconColor)
                      )
                        void updateSelectedProjectMetadata({
                          icon: { ...selectedProject.icon, color: value as ProjectIconColor },
                        });
                    }}
                  >
                    <SelectTrigger aria-label="Project monogram color">
                      <SelectValue>{labelProjectIconColor(selectedProject.icon.color)}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {PROJECT_ICON_COLORS.map((color) => (
                        <SelectItem key={color} value={color}>
                          {labelProjectIconColor(color)}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={projectMetadataPending || !monogramDraft.trim()}
                    onClick={() => {
                      if (selectedProject.icon?.type === "monogram")
                        void updateSelectedProjectMetadata({
                          icon: { ...selectedProject.icon, text: monogramDraft.trim() },
                        });
                    }}
                  >
                    Save monogram
                  </Button>
                </div>
              )}

              {imageMode ? (
                <div className="flex gap-2">
                  <Input
                    aria-label="Project icon image path"
                    value={imagePathDraft}
                    onChange={(event) => setImagePathDraft(event.target.value)}
                    maxLength={512}
                    placeholder="assets/logo.png"
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={projectMetadataPending || !imagePathDraft.trim()}
                    onClick={() =>
                      void updateSelectedProjectMetadata({
                        icon: { type: "image", path: imagePathDraft.trim() },
                      })
                    }
                  >
                    Save image
                  </Button>
                </div>
              ) : null}
              {!imageMode && selectedProject.icon?.type === "emoji" ? (
                <div className="flex gap-2">
                  <Input
                    aria-label="Project icon emoji"
                    value={emojiDraft}
                    onChange={(event) => setEmojiDraft(event.target.value)}
                    maxLength={16}
                    placeholder="📁"
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={projectMetadataPending || emojiDraft.trim().length === 0}
                    onClick={() =>
                      void updateSelectedProjectMetadata({
                        icon: { type: "emoji", emoji: emojiDraft.trim() },
                      })
                    }
                  >
                    Save emoji
                  </Button>
                </div>
              ) : null}

              {!imageMode && selectedProject.icon?.type === "lucide" ? (
                <div className="grid gap-2 sm:grid-cols-2">
                  <Select
                    value={selectedProject.icon.glyph}
                    onValueChange={(value) => {
                      if (!PROJECT_ICON_GLYPHS.includes(value as ProjectIconGlyph)) return;
                      void updateSelectedProjectMetadata({
                        icon: {
                          type: "lucide",
                          glyph: value as ProjectIconGlyph,
                          color:
                            selectedProject.icon?.type === "lucide"
                              ? selectedProject.icon.color
                              : "gray",
                        },
                      });
                    }}
                    disabled={projectMetadataPending}
                  >
                    <SelectTrigger aria-label="Project icon symbol">
                      <SelectValue>
                        {PROJECT_ICON_GLYPH_LABELS[selectedProject.icon.glyph]}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {PROJECT_ICON_GLYPHS.map((glyph) => (
                        <SelectItem key={glyph} value={glyph}>
                          {PROJECT_ICON_GLYPH_LABELS[glyph]}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                  <Select
                    value={selectedProject.icon.color}
                    onValueChange={(value) => {
                      if (!PROJECT_ICON_COLORS.includes(value as ProjectIconColor)) return;
                      void updateSelectedProjectMetadata({
                        icon: {
                          type: "lucide",
                          glyph:
                            selectedProject.icon?.type === "lucide"
                              ? selectedProject.icon.glyph
                              : "folder",
                          color: value as ProjectIconColor,
                        },
                      });
                    }}
                    disabled={projectMetadataPending}
                  >
                    <SelectTrigger aria-label="Project icon color">
                      <SelectValue>{labelProjectIconColor(selectedProject.icon.color)}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {PROJECT_ICON_COLORS.map((color) => (
                        <SelectItem key={color} value={color}>
                          {labelProjectIconColor(color)}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              ) : null}
            </div>

            {projectMetadataError ? (
              <p className="text-xs text-destructive">{projectMetadataError}</p>
            ) : null}

            <div
              className="rounded-lg border border-border bg-background p-3"
              data-settings-search-target="project.checked-in"
            >
              <p className="mb-2 text-xs font-medium text-foreground">Checked-in configuration</p>
              <CheckedInProjectConfigSummary projectId={selectedProject.id} />
              <div className="space-y-1">
                <h4 className="text-sm font-medium">Repositories</h4>
                <ProjectRepositoriesSummary projectId={selectedProject.id} />
              </div>
            </div>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            {selectedProjectUnavailable
              ? "This project is unavailable or was deleted. Pick another project in the scope picker."
              : "Loading project…"}
          </p>
        )}
      </section>

      <section
        className="rounded-xl border border-border bg-card p-5"
        data-settings-search-target="project.memory"
      >
        <div className="mb-4">
          <h2 className="text-sm font-medium text-foreground">Project memory</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Persistent context injected into Claude sessions for this project.
          </p>
        </div>

        <div className="space-y-4">
          {selectedProject ? (
            <>
              <div className="rounded-lg border border-border bg-background px-3 py-2 text-xs text-muted-foreground">
                Project memory is injected when a provider session starts. Existing threads may
                continue using older memory until their session is restarted.
              </div>

              <div className="space-y-3 rounded-lg border border-border bg-background p-3">
                <div>
                  <p className="text-sm font-medium text-foreground">Add memory</p>
                  <p className="text-xs text-muted-foreground">
                    Save durable feedback, project context, or external references.
                  </p>
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="space-y-1">
                    <span className="text-xs font-medium text-foreground">Type</span>
                    <Select
                      value={memoryDraft.type}
                      onValueChange={(value) => {
                        if (
                          !PROJECT_MEMORY_TYPES.includes(
                            value as (typeof PROJECT_MEMORY_TYPES)[number],
                          )
                        ) {
                          return;
                        }
                        setMemoryDraft((current) => ({
                          ...current,
                          type: value as (typeof PROJECT_MEMORY_TYPES)[number],
                        }));
                        setCreateMemoryError(null);
                      }}
                    >
                      <SelectTrigger aria-label="New project memory type">
                        <SelectValue>{memoryDraft.type}</SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        {PROJECT_MEMORY_TYPES.map((type) => (
                          <SelectItem key={type} value={type}>
                            {type}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </label>

                  <label className="space-y-1">
                    <span className="text-xs font-medium text-foreground">Name</span>
                    <Input
                      value={memoryDraft.name}
                      onChange={(event) =>
                        setMemoryDraft((current) => ({
                          ...current,
                          name: event.target.value,
                        }))
                      }
                      onInput={() => setCreateMemoryError(null)}
                      placeholder="Avoid extra comments"
                    />
                  </label>
                </div>

                <label className="space-y-1">
                  <span className="text-xs font-medium text-foreground">Description</span>
                  <Input
                    value={memoryDraft.description}
                    onChange={(event) =>
                      setMemoryDraft((current) => ({
                        ...current,
                        description: event.target.value,
                      }))
                    }
                    onInput={() => setCreateMemoryError(null)}
                    placeholder="Short summary shown in the memory list"
                  />
                </label>

                <label className="space-y-1">
                  <span className="text-xs font-medium text-foreground">Body</span>
                  <Textarea
                    value={memoryDraft.body}
                    onChange={(event) =>
                      setMemoryDraft((current) => ({
                        ...current,
                        body: event.target.value,
                      }))
                    }
                    onInput={() => setCreateMemoryError(null)}
                    className="min-h-28"
                    placeholder="Explain the durable rule or context and why it matters."
                  />
                </label>

                <div className="flex items-center justify-between gap-3">
                  {createMemoryError ? (
                    <p className="text-xs text-destructive">{createMemoryError}</p>
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      User and feedback memories stay in user scope. Project and reference memories
                      stay in project scope.
                    </p>
                  )}
                  <Button
                    size="sm"
                    onClick={() => void submitMemoryCreate()}
                    disabled={memoryActionPendingId === "create"}
                  >
                    {memoryActionPendingId === "create" ? "Saving..." : "Save memory"}
                  </Button>
                </div>
              </div>

              <div className="space-y-3">
                {existingMemoryError ? (
                  <p className="text-xs text-destructive">{existingMemoryError}</p>
                ) : null}
                {PROJECT_MEMORY_TYPES.map((type) => {
                  const memories = selectedProjectMemories.filter((memory) => memory.type === type);
                  return (
                    <div key={type} className="space-y-2">
                      <div className="flex items-center justify-between">
                        <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                          {type}
                        </h3>
                        <span className="text-xs text-muted-foreground">{memories.length}</span>
                      </div>
                      {memories.length === 0 ? (
                        <p className="rounded-lg border border-dashed border-border bg-background px-3 py-2 text-xs text-muted-foreground">
                          No {type} memories saved.
                        </p>
                      ) : (
                        memories.map((memory) => {
                          const editing = editingMemoryId === memory.id;
                          return (
                            <div
                              key={memory.id}
                              className="rounded-lg border border-border bg-background p-3"
                            >
                              {editing ? (
                                <div className="space-y-3">
                                  <div className="grid gap-3 sm:grid-cols-2">
                                    <label className="space-y-1">
                                      <span className="text-xs font-medium text-foreground">
                                        Type
                                      </span>
                                      <Select
                                        value={editingMemoryDraft.type}
                                        onValueChange={(value) => {
                                          if (
                                            !PROJECT_MEMORY_TYPES.includes(
                                              value as (typeof PROJECT_MEMORY_TYPES)[number],
                                            )
                                          ) {
                                            return;
                                          }
                                          setEditingMemoryDraft((current) => ({
                                            ...current,
                                            type: value as (typeof PROJECT_MEMORY_TYPES)[number],
                                          }));
                                          setExistingMemoryError(null);
                                        }}
                                      >
                                        <SelectTrigger aria-label="Edit project memory type">
                                          <SelectValue>{editingMemoryDraft.type}</SelectValue>
                                        </SelectTrigger>
                                        <SelectPopup>
                                          {PROJECT_MEMORY_TYPES.map((candidate) => (
                                            <SelectItem key={candidate} value={candidate}>
                                              {candidate}
                                            </SelectItem>
                                          ))}
                                        </SelectPopup>
                                      </Select>
                                    </label>
                                    <label className="space-y-1">
                                      <span className="text-xs font-medium text-foreground">
                                        Name
                                      </span>
                                      <Input
                                        value={editingMemoryDraft.name}
                                        onChange={(event) =>
                                          setEditingMemoryDraft((current) => ({
                                            ...current,
                                            name: event.target.value,
                                          }))
                                        }
                                        onInput={() => setExistingMemoryError(null)}
                                      />
                                    </label>
                                  </div>
                                  <label className="space-y-1">
                                    <span className="text-xs font-medium text-foreground">
                                      Description
                                    </span>
                                    <Input
                                      value={editingMemoryDraft.description}
                                      onChange={(event) =>
                                        setEditingMemoryDraft((current) => ({
                                          ...current,
                                          description: event.target.value,
                                        }))
                                      }
                                      onInput={() => setExistingMemoryError(null)}
                                    />
                                  </label>
                                  <label className="space-y-1">
                                    <span className="text-xs font-medium text-foreground">
                                      Body
                                    </span>
                                    <Textarea
                                      value={editingMemoryDraft.body}
                                      onChange={(event) =>
                                        setEditingMemoryDraft((current) => ({
                                          ...current,
                                          body: event.target.value,
                                        }))
                                      }
                                      onInput={() => setExistingMemoryError(null)}
                                      className="min-h-28"
                                    />
                                  </label>
                                  <div className="flex items-center justify-end gap-2">
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      onClick={() => {
                                        setEditingMemoryId(null);
                                        setEditingMemoryDraft(EMPTY_MEMORY_DRAFT);
                                        setExistingMemoryError(null);
                                      }}
                                    >
                                      Cancel
                                    </Button>
                                    <Button
                                      size="sm"
                                      onClick={() => void submitMemoryUpdate()}
                                      disabled={memoryActionPendingId === memory.id}
                                    >
                                      {memoryActionPendingId === memory.id
                                        ? "Saving..."
                                        : "Save changes"}
                                    </Button>
                                  </div>
                                </div>
                              ) : (
                                <div className="space-y-3">
                                  <div className="flex items-start justify-between gap-3">
                                    <div className="space-y-1">
                                      <p className="text-sm font-medium text-foreground">
                                        {memory.name}
                                      </p>
                                      <p className="text-xs text-muted-foreground">
                                        {memory.description}
                                      </p>
                                    </div>
                                    <div className="flex items-center gap-2">
                                      <Button
                                        size="xs"
                                        variant="outline"
                                        onClick={() => {
                                          setEditingMemoryId(memory.id);
                                          setEditingMemoryDraft({
                                            type: memory.type,
                                            name: memory.name,
                                            description: memory.description,
                                            body: memory.body,
                                          });
                                          setExistingMemoryError(null);
                                        }}
                                      >
                                        Edit
                                      </Button>
                                      <Button
                                        size="xs"
                                        variant="outline"
                                        onClick={() => void deleteMemory(memory.id, memory.name)}
                                        disabled={memoryActionPendingId === memory.id}
                                      >
                                        {memoryActionPendingId === memory.id
                                          ? "Deleting..."
                                          : "Delete"}
                                      </Button>
                                    </div>
                                  </div>
                                  <pre className="whitespace-pre-wrap rounded-md border border-border/70 bg-card px-3 py-2 text-xs text-foreground">
                                    {memory.body}
                                  </pre>
                                </div>
                              )}
                            </div>
                          );
                        })
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          ) : (
            <p className="rounded-lg border border-dashed border-border bg-background px-3 py-2 text-xs text-muted-foreground">
              {selectedProjectUnavailable
                ? "This project is unavailable. Pick another project in the scope picker to edit memory."
                : "Loading project…"}
            </p>
          )}
        </div>
      </section>
    </>
  );
}
