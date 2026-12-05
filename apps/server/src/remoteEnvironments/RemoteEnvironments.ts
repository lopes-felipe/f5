import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Schema } from "effect";
import {
  MAX_REMOTE_FORWARDS,
  RemoteEnvironmentOutcomeClass,
  RemoteEnvironmentRecords,
  RemoteEnvironmentView,
  type RemoteEnvironmentForward,
  type RemoteEnvironmentRecord,
  type RemoteEnvironmentTestResult,
} from "@t3tools/contracts";
import { atomicJson } from "../distribution/files";
import { testRemoteHost } from "./hostTest";
import { readRemoteIndex } from "./remoteIndex";
import { suggestSshHosts } from "./sshConfigHosts";
import {
  connectSshRoute,
  RemoteNothingInstalledError,
  RemoteRouteError,
  RemoteTransportError,
  type RemoteConnection,
  type RemoteOutcomeClass,
  type RemoteState,
  type RemoteUpdateEvent,
} from "./sshRoute";

type Settings = Omit<RemoteEnvironmentRecord, "id" | "pinnedEnvironmentId">;
type Action = "connect" | "update" | "stop" | "uninstall";

/** One status change. Carries no token, descriptor body, URL or host output. */
export interface RemoteEnvironmentTransition {
  readonly at: string;
  readonly id: string;
  readonly host: string;
  readonly action: Action;
  readonly attempt: number;
  readonly durationMs: number;
  readonly status: RemoteState["status"];
  readonly outcomeClass?: RemoteOutcomeClass;
  readonly reason?: string;
  readonly bytesUploaded?: number;
}
export type RemoteEnvironmentEvent =
  | ({ readonly kind: "transition" } & RemoteEnvironmentTransition)
  | { readonly kind: "retry"; readonly id: string; readonly attempt: number }
  | { readonly kind: "gateway"; readonly id: string; readonly streams: number }
  | { readonly kind: "wake"; readonly driftMs: number; readonly checked: number }
  | {
      readonly kind: "forward";
      readonly id: string;
      readonly remotePort: number;
      readonly open: number;
    }
  | ({ readonly kind: "stage"; readonly id: string } & RemoteUpdateEvent);

const TRANSITION_LIMIT = 100;
const forwardView = (remotePort: number, localPort: number): RemoteEnvironmentForward => ({
  remotePort,
  localPort,
  localUrl: `http://127.0.0.1:${localPort}`,
});
export const remoteTransitionHistoryPath = (stateDir: string) =>
  path.join(stateDir, "remote", "transitions.json");
export const remoteEnvironmentRecordsPath = (stateDir: string) =>
  path.join(stateDir, "remote-environments.json");
const WAKE_INTERVAL_MS = 5000;
const WAKE_DRIFT_MS = 30_000;
type Active = {
  connection: RemoteConnection;
  users: number;
  lastRelease?: number;
  idle?: ReturnType<typeof setTimeout>;
  indexTimer?: ReturnType<typeof setInterval>;
  clients: Set<() => void>;
  refreshing?: Promise<boolean>;
  /** remote port → local port. A forward keeps the remote from idling out. */
  forwards: Map<number, number>;
  /**
   * Sign-in callback forwards (port → expiry timer), bound to the same port on both sides. Kept
   * apart from preview forwards and not listed, so neither can replace or close the other.
   */
  callbacks: Map<number, ReturnType<typeof setTimeout>>;
};
/** A CLI login times out after 10 minutes; its callback forward outlives it by one at most. */
const CALLBACK_FORWARD_MS = 11 * 60_000;
const CALLBACK_RETRY_MS = 60_000;

const RETRY_MS = [1000, 4000, 10_000, 30_000, 45_000] as const;
const disconnected = { status: "disconnected" } as const;

const isOutcomeClass = Schema.is(RemoteEnvironmentOutcomeClass);
function outcomeClassOf(error: unknown): RemoteOutcomeClass {
  if (error && typeof error === "object" && "outcomeClass" in error) {
    const value = (error as { outcomeClass: unknown }).outcomeClass;
    if (isOutcomeClass(value)) return value;
  }
  return "runtime";
}

/**
 * The reason shown and persisted for a failure. Route and transport errors carry fixed, written
 * messages. Anything else (fs, process or fetch errors) can carry home paths, arguments or
 * signed URLs, so it gets a fixed message per outcome class instead.
 */
function failureReason(error: unknown) {
  if (error instanceof RemoteRouteError || error instanceof RemoteTransportError)
    return error.message;
  return "The remote connection failed. The server log has details.";
}

export class RemoteEnvironments {
  private records: RemoteEnvironmentRecord[] = [];
  private readonly runtime = new Map<string, RemoteState>();
  private readonly indexes = new Map<string, NonNullable<RemoteEnvironmentView["index"]>>();
  private readonly providers = new Map<string, string[]>();
  private readonly active = new Map<string, Active>();
  private readonly operations = new Map<string, Promise<unknown>>();
  private readonly connecting = new Map<string, AbortController>();
  private readonly retry = new Map<string, ReturnType<typeof setTimeout>>();
  /** Forwards (remote port → local port) of a connection lost in use, restored on reconnect. */
  private readonly lostForwards = new Map<string, ReadonlyMap<number, number>>();
  private readonly generations = new Map<string, number>();
  private readonly attempts = new Map<
    string,
    { action: Action; attempt: number; startedAt: number; bytes: number }
  >();
  private readonly installed = new Map<string, boolean>();
  private readonly lastConnectedAt = new Map<string, string>();
  private readonly history: RemoteEnvironmentTransition[] = [];
  private wakeTimer: ReturnType<typeof setInterval> | undefined;
  private writeTail: Promise<unknown> = Promise.resolve();
  private closed = false;
  /** Ends connection checks on shutdown. */
  private readonly shutdown = new AbortController();
  /** One connection check per host and consent at a time; repeated clicks share it. */
  private readonly tests = new Map<string, Promise<RemoteEnvironmentTestResult>>();
  private readonly file: string;

  constructor(
    private readonly options: {
      stateDir: string;
      installationRoot: string;
      profileId: string;
      publish: (view: readonly RemoteEnvironmentView[]) => void;
      connector?: typeof connectSshRoute;
      idleMs?: number;
      callbackForwardMs?: number;
      callbackRetryMs?: number;
      observe?: (event: RemoteEnvironmentEvent) => void;
      readIndex?: typeof readRemoteIndex;
      retryDelaysMs?: readonly number[];
      now?: () => number;
      wakeIntervalMs?: number;
      wakeDriftMs?: number;
      suggestHosts?: () => Promise<string[]>;
    },
  ) {
    this.file = path.join(options.stateDir, "remote-environments.json");
  }

  private now() {
    return (this.options.now ?? Date.now)();
  }

  private observe(event: RemoteEnvironmentEvent) {
    try {
      this.options.observe?.(event);
    } catch {
      /* Observers never affect connection state. */
    }
  }

  /** The last transitions, newest last, for diagnostics exports. */
  transitions(): readonly RemoteEnvironmentTransition[] {
    return [...this.history];
  }

  /**
   * Starts the sleep detector. A suspended process wakes with a late timer tick; every live
   * master then proves its transport instead of waiting up to a minute for ServerAlive.
   */
  private startWakeDetector() {
    if (this.wakeTimer || this.closed) return;
    const interval = this.options.wakeIntervalMs ?? WAKE_INTERVAL_MS;
    let last = this.now();
    this.wakeTimer = setInterval(() => {
      const current = this.now();
      const drift = current - last - interval;
      last = current;
      if (drift > (this.options.wakeDriftMs ?? WAKE_DRIFT_MS)) void this.wake(drift);
    }, interval);
    this.wakeTimer.unref?.();
  }

  /** Checks every active transport now; a failed check settles `lost` and enters retry. */
  async wake(driftMs = 0) {
    const active = [...this.active.values()];
    this.observe({ kind: "wake", driftMs, checked: active.length });
    await Promise.all(active.map(({ connection }) => connection.check().catch(() => false)));
  }

  async load() {
    this.startWakeDetector();
    try {
      const saved: unknown = JSON.parse(await fs.readFile(this.historyPath(), "utf8"));
      if (Array.isArray(saved))
        this.history.push(
          ...saved
            .filter(
              (entry): entry is RemoteEnvironmentTransition =>
                Boolean(entry) &&
                typeof entry === "object" &&
                typeof entry.id === "string" &&
                typeof entry.status === "string",
            )
            .slice(-TRANSITION_LIMIT),
        );
    } catch {
      /* History is diagnostic only; an absent or damaged file starts empty. */
    }
    for (const entry of this.history)
      if (entry.status === "connected" && typeof entry.at === "string")
        this.lastConnectedAt.set(entry.id, entry.at);
    let raw: string;
    try {
      raw = await fs.readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    try {
      const records = [...Schema.decodeUnknownSync(RemoteEnvironmentRecords)(JSON.parse(raw))];
      if (new Set(records.map(({ id }) => id)).size !== records.length)
        throw new Error("Remote environment records contain duplicate ids.");
      this.records = records;
    } catch {
      await fs.rename(this.file, this.file + ".corrupt-" + Date.now());
      console.warn("Invalid remote environment records were preserved in a recovery file.");
      return;
    }
    await fs.chmod(this.file, 0o600);
    await Promise.all(
      this.records.map(async ({ id }) => {
        try {
          const raw = JSON.parse(await fs.readFile(this.indexPath(id), "utf8"));
          const index = Schema.decodeUnknownSync(RemoteEnvironmentView.fields.index)(raw);
          if (index) this.indexes.set(id, index);
        } catch {
          /* An absent or corrupt cache is disposable. */
        }
      }),
    );
  }

  list = (): readonly RemoteEnvironmentView[] =>
    this.records.map((record) => {
      const index = this.indexes.get(record.id);
      const providers = this.providers.get(record.id);
      const installed = this.installed.get(record.id);
      const lastConnectedAt = this.lastConnectedAt.get(record.id);
      const forwards = [...(this.active.get(record.id)?.forwards ?? [])].map(([remote, local]) =>
        forwardView(remote, local),
      );
      return {
        ...record,
        ...(this.runtime.get(record.id) ?? disconnected),
        ...(installed === undefined ? {} : { installed }),
        ...(lastConnectedAt ? { lastConnectedAt } : {}),
        ...(index ? { index } : {}),
        ...(providers ? { providers } : {}),
        ...(forwards.length ? { forwards } : {}),
      };
    });

  private indexPath(id: string) {
    return path.join(this.options.stateDir, "remote", id, "index.json");
  }

  private historyPath() {
    return remoteTransitionHistoryPath(this.options.stateDir);
  }

  private historyTimer: ReturnType<typeof setTimeout> | undefined;
  private scheduleHistoryWrite() {
    if (this.historyTimer || this.closed) return;
    this.historyTimer = setTimeout(() => {
      this.historyTimer = undefined;
      void this.flushHistory();
    }, 1000);
    this.historyTimer.unref?.();
  }
  private historyTail: Promise<unknown> = Promise.resolve();
  /** Writes a snapshot of the history after any write already in flight. */
  private flushHistory() {
    const snapshot = [...this.history];
    this.historyTail = this.historyTail
      .then(() => atomicJson(this.historyPath(), snapshot))
      .catch(() => undefined);
    return this.historyTail;
  }

  private refreshIndex(id: string, active: Active) {
    if (active.refreshing) return active.refreshing;
    const refresh = (this.options.readIndex ?? readRemoteIndex)(active.connection)
      .then(async ({ index, providers }) => {
        if (this.active.get(id) !== active) return false;
        await atomicJson(this.indexPath(id), index);
        if (this.active.get(id) !== active) return false;
        this.indexes.set(id, index);
        this.providers.set(id, providers);
        const state = this.runtime.get(id);
        if (state)
          this.setState(id, {
            ...state,
            activeTurns: index.threads.filter((thread) => thread.active).length,
          });
        return true;
      })
      .catch(() => false)
      .finally(() => {
        delete active.refreshing;
      });
    active.refreshing = refresh;
    return refresh;
  }

  /** Stage this build's runtime on an older remote; a later idle connect applies it. */
  private async stageUpdate(id: string, active: Active) {
    try {
      const staged = await active.connection.stageUpdate();
      if (!staged || this.active.get(id) !== active) return;
      this.observe({ kind: "stage", id, outcome: "staged", version: staged });
      const current = this.runtime.get(id);
      if (current?.status === "connected" && current.updateStaged !== staged)
        this.setState(id, { ...current, updateStaged: staged });
    } catch (error) {
      // A disconnect or refusal ends staging; uploaded chunks resume on the next connect.
      if (this.active.get(id) === active)
        this.observe({ kind: "stage", id, outcome: "failed", reason: failureReason(error) });
    }
  }

  private publish() {
    if (!this.closed) this.options.publish(this.list());
  }
  private setState(id: string, state: RemoteState) {
    const previous = this.runtime.get(id)?.status ?? "disconnected";
    if (state.installed !== undefined) this.installed.set(id, state.installed);
    const { installed: _installed, ...visible } = state;
    if (visible.status === "connected" && previous !== "connected")
      this.lastConnectedAt.set(id, new Date(this.now()).toISOString());
    const attempt = this.attempts.get(id);
    if (attempt && visible.status === "installing" && visible.bytesReceived !== undefined)
      attempt.bytes = Math.max(attempt.bytes, visible.bytesReceived);
    this.runtime.set(id, visible);
    if (previous !== visible.status || visible.outcomeClass) this.recordTransition(id, visible);
    this.publish();
  }

  private recordTransition(id: string, state: RemoteState) {
    const record = this.records.find((row) => row.id === id);
    const attempt = this.attempts.get(id);
    const transition: RemoteEnvironmentTransition = {
      at: new Date(this.now()).toISOString(),
      id,
      host: record?.routes.find((route) => route.kind === "ssh")?.host ?? "",
      action: attempt?.action ?? "connect",
      attempt: attempt?.attempt ?? 0,
      durationMs: attempt ? Math.max(0, this.now() - attempt.startedAt) : 0,
      status: state.status,
      ...(state.outcomeClass ? { outcomeClass: state.outcomeClass } : {}),
      ...(state.reason ? { reason: state.reason } : {}),
      ...(state.status === "connected" && attempt?.bytes ? { bytesUploaded: attempt.bytes } : {}),
    };
    this.history.push(transition);
    if (this.history.length > TRANSITION_LIMIT) this.history.shift();
    this.scheduleHistoryWrite();
    this.observe({ kind: "transition", ...transition });
  }

  private change(transform: (records: RemoteEnvironmentRecord[]) => RemoteEnvironmentRecord[]) {
    const write = this.writeTail.then(async () => {
      const next = transform(this.records);
      await atomicJson(this.file, next);
      this.records = next;
      this.publish();
    });
    this.writeTail = write.catch(() => undefined);
    return write;
  }

  private get(id: string) {
    const record = this.records.find((row) => row.id === id);
    if (!record) throw new Error("Remote environment not found.");
    return record;
  }

  private queue<A>(id: string, run: () => Promise<A>): Promise<A> {
    const next = Promise.resolve(this.operations.get(id))
      .catch(() => undefined)
      .then(run);
    this.operations.set(id, next);
    const cleanup = () => {
      if (this.operations.get(id) === next) this.operations.delete(id);
    };
    void next.then(cleanup, cleanup);
    return next;
  }

  /** Check an alias before it is saved. Never installs a runtime or starts a server. */
  test(input: { readonly host: string; readonly allowUnverifiedHostKey?: boolean }) {
    if (this.closed) return Promise.reject(new Error("Remote environments are shutting down."));
    const key = `${input.host}\n${input.allowUnverifiedHostKey === true}`;
    const running = this.tests.get(key);
    if (running) return running;
    const started = testRemoteHost({
      ...input,
      installationRoot: this.options.installationRoot,
      cacheRoot: path.join(this.options.stateDir, "remote", "runtimes"),
      profileId: this.options.profileId,
      signal: this.shutdown.signal,
      ...(this.options.connector ? { connector: this.options.connector } : {}),
    }).finally(() => this.tests.delete(key));
    this.tests.set(key, started);
    return started;
  }

  async suggestHosts() {
    return { hosts: await (this.options.suggestHosts ?? suggestSshHosts)() };
  }

  async add(settings: Settings) {
    const id = randomBytes(16).toString("hex");
    await this.change((records) => [...records, { ...settings, id }]);
    return this.get(id);
  }

  update(id: string, settings: Settings, forgetIdentity = false) {
    const needsReconnect = (old: RemoteEnvironmentRecord) =>
      forgetIdentity ||
      old.keepRunning !== settings.keepRunning ||
      old.installSource !== settings.installSource ||
      JSON.stringify(old.routes) !== JSON.stringify(settings.routes);
    if (needsReconnect(this.get(id))) this.cancel(id);
    return this.queue(id, async () => {
      const old = this.get(id);
      if (needsReconnect(old)) {
        await this.closeConnection(id);
        this.setState(id, disconnected);
      }
      if (forgetIdentity) await this.clearIndex(id);
      if (forgetIdentity || JSON.stringify(old.routes) !== JSON.stringify(settings.routes)) {
        // A different host or identity: what we knew about the old one no longer applies.
        this.installed.delete(id);
        this.lastConnectedAt.delete(id);
      }
      const pin = old.pinnedEnvironmentId;
      await this.change((records) =>
        records.map((record) =>
          record.id !== id
            ? record
            : {
                ...settings,
                id,
                ...(!forgetIdentity && pin ? { pinnedEnvironmentId: pin } : {}),
              },
        ),
      );
      const active = this.active.get(id);
      if (active) this.armIdle(id, active);
      return this.get(id);
    });
  }

  remove(id: string) {
    this.cancel(id);
    return this.queue(id, async () => {
      await this.closeConnection(id);
      await this.change((records) => records.filter((row) => row.id !== id));
      this.runtime.delete(id);
      this.installed.delete(id);
      this.lastConnectedAt.delete(id);
      this.attempts.delete(id);
      await this.clearIndex(id);
    });
  }

  private cancel(id: string) {
    this.lostForwards.delete(id);
    this.generations.set(id, this.generation(id) + 1);
    const timer = this.retry.get(id);
    if (timer) clearTimeout(timer);
    this.retry.delete(id);
    this.connecting.get(id)?.abort();
  }

  private generation(id: string) {
    return this.generations.get(id) ?? 0;
  }

  private async clearIndex(id: string) {
    this.indexes.delete(id);
    this.providers.delete(id);
    await fs.rm(path.dirname(this.indexPath(id)), { force: true, recursive: true });
  }

  disconnect(id: string) {
    this.cancel(id);
    return this.queue(id, async () => {
      this.get(id);
      await this.closeConnection(id);
      this.setState(id, disconnected);
    });
  }

  connect(id: string, action: Action = "connect") {
    // An update replaces a live connection: the restart ends its streams anyway, and the user
    // already confirmed any active turns.
    if (action !== "connect") this.cancel(id);
    else {
      clearTimeout(this.retry.get(id));
      this.retry.delete(id);
    }
    const generation = this.generation(id);
    return this.queue(id, () => this.open(id, action, 0, generation));
  }

  uninstall(id: string, confirmation: string) {
    if (confirmation !== this.get(id).name)
      return Promise.reject(
        new Error("Type the current remote environment name to confirm uninstall."),
      );
    this.cancel(id);
    const generation = this.generation(id);
    return this.queue(id, async () => {
      if (confirmation !== this.get(id).name)
        throw new Error("Type the current remote environment name to confirm uninstall.");
      return this.open(id, "uninstall", 0, generation);
    });
  }

  private async open(
    id: string,
    action: Action,
    attempt: number,
    generation: number,
  ): Promise<void> {
    if (this.closed || generation !== this.generation(id)) return;
    const record = this.get(id);
    if (action === "connect" && this.active.has(id)) return;
    await this.closeConnection(id);
    if (this.closed || generation !== this.generation(id)) return;
    const controller = new AbortController();
    this.connecting.set(id, controller);
    this.attempts.set(id, { action, attempt, startedAt: this.now(), bytes: 0 });
    this.setState(id, { status: "connecting" });
    try {
      const connection = await (this.options.connector ?? connectSshRoute)({
        record,
        installationRoot: this.options.installationRoot,
        profileId: this.options.profileId,
        cacheRoot: path.join(this.options.stateDir, "remote", "runtimes"),
        cacheLeaseDirectory: path.dirname(this.indexPath(id)),
        signal: controller.signal,
        ...(action === "connect" ? {} : { action }),
        // A retry after transport loss never restarts the remote for a staged update.
        ...(attempt > 0 ? { reconnect: true } : {}),
        onUpdate: (event) => this.observe({ kind: "stage", id, ...event }),
        onState: (state) => this.setState(id, state),
      });
      if (!connection) {
        if (action === "uninstall") {
          this.installed.set(id, false);
          await this.clearIndex(id);
          await this.change((rows) =>
            rows.map((row) => {
              if (row.id !== id) return row;
              const { pinnedEnvironmentId: _pin, ...settings } = row;
              return settings;
            }),
          );
        }
        this.setState(id, disconnected);
        return;
      }
      if (controller.signal.aborted || this.closed) {
        await connection.close();
        return;
      }
      const { environmentId, version, platform, activeTurns } = connection.descriptor;
      if (!record.pinnedEnvironmentId) {
        try {
          await this.change((rows) =>
            rows.map((row) =>
              row.id === id ? { ...row, pinnedEnvironmentId: environmentId } : row,
            ),
          );
        } catch (error) {
          await connection.close();
          throw error;
        }
      }
      const active: Active = {
        connection,
        users: 0,
        clients: new Set(),
        forwards: new Map(),
        callbacks: new Map(),
      };
      this.active.set(id, active);
      // Open preview tabs point at these local ports, so a reconnect brings them back as they were.
      const restore = this.lostForwards.get(id);
      this.lostForwards.delete(id);
      if (restore) await this.restoreForwards(id, active, restore);
      // A connection means a runtime answered, including right after a first install.
      this.setState(id, {
        status: "connected",
        version,
        platform,
        activeTurns,
        installed: true,
        ...(connection.updateStaged ? { updateStaged: connection.updateStaged } : {}),
      });
      void this.refreshIndex(id, active);
      void this.stageUpdate(id, active);
      this.armIdle(id, active);
      void connection.lost
        .then(() =>
          this.queue(id, async () => {
            if (this.active.get(id) !== active) return;
            // A forwarded socket can emit its close event before the SSH process exits.
            const inUse =
              this.get(id).stayConnected ||
              active.users > 0 ||
              active.forwards.size > 0 ||
              active.callbacks.size > 0 ||
              Date.now() - (active.lastRelease ?? 0) < 1_000;
            if (inUse && active.forwards.size) this.lostForwards.set(id, new Map(active.forwards));
            await this.closeConnection(id);
            if (generation !== this.generation(id)) return;
            if (inUse) this.scheduleRetry(id, 0, generation);
            // An idle remote that loses its transport (often a laptop sleeping) is not a
            // failure worth an outcome class; it simply reconnects on next use.
            else this.setState(id, { status: "disconnected", reason: "SSH connection closed." });
          }),
        )
        .catch(() => undefined);
    } catch (error) {
      if (controller.signal.aborted) this.setState(id, disconnected);
      else if (error instanceof RemoteNothingInstalledError) {
        this.setState(id, {
          status: "disconnected",
          reason: error.message,
          outcomeClass: error.outcomeClass,
          installed: false,
        });
        // Stop has nothing to act on; the caller learns that instead of a silent success.
        throw error;
      } else if (error instanceof RemoteRouteError) this.setState(id, error.state);
      // Transport loss while in use keeps its bounded retry. A user's first attempt reports
      // the failure once and leaves Retry to the user.
      else if (attempt > 0) {
        this.recordTransition(id, {
          status: "connecting",
          reason: failureReason(error),
          outcomeClass: outcomeClassOf(error),
        });
        this.scheduleRetry(id, attempt, generation);
      } else
        this.setState(id, {
          status: "error",
          reason: failureReason(error),
          outcomeClass: outcomeClassOf(error),
        });
    } finally {
      if (this.connecting.get(id) === controller) {
        this.connecting.delete(id);
        // Later transitions (a disconnect hours later) are not part of this attempt.
        this.attempts.delete(id);
      }
    }
  }

  private scheduleRetry(id: string, attempt: number, generation: number) {
    if (
      this.closed ||
      generation !== this.generation(id) ||
      !this.records.some((row) => row.id === id)
    )
      return;
    const wait = (this.options.retryDelaysMs ?? RETRY_MS)[attempt];
    if (wait === undefined) {
      this.lostForwards.delete(id);
      this.setState(id, {
        status: "disconnected",
        reason: "SSH reconnect attempts exhausted.",
        outcomeClass: "transport",
      });
      return;
    }
    this.observe({ kind: "retry", id, attempt: attempt + 1 });
    this.setState(id, { status: "connecting", reason: "Reconnecting to the remote host." });
    const timer = setTimeout(() => {
      if (this.retry.get(id) !== timer) return;
      this.retry.delete(id);
      void this.queue(id, () => this.open(id, "connect", attempt + 1, generation)).catch(
        () => undefined,
      );
    }, wait);
    this.retry.set(id, timer);
    timer.unref();
  }

  private armIdle(id: string, active: Active) {
    clearTimeout(active.idle);
    delete active.idle;
    const record = this.get(id);
    const inUse = () => active.users > 0 || active.forwards.size > 0 || active.callbacks.size > 0;
    if (record.stayConnected || inUse()) return;
    const timer = setTimeout(() => {
      void this.queue(id, async () => {
        if (this.active.get(id) !== active || active.idle !== timer || inUse()) return;
        if (record.keepRunning === false) {
          const current = await this.refreshIndex(id, active);
          if (current && (this.runtime.get(id)?.activeTurns ?? 0) > 0) {
            this.armIdle(id, active);
            return;
          }
        }
        if (active.idle !== timer || inUse()) return;
        await this.closeConnection(id);
        this.setState(id, disconnected);
      }).catch(() => undefined);
    }, this.options.idleMs ?? 600_000);
    active.idle = timer;
    timer.unref();
  }

  route(id: string, abort: () => void) {
    if (!this.records.some((row) => row.id === id)) return { status: 404 } as const;
    const active = this.active.get(id);
    if (!active) return { status: 503 } as const;
    clearTimeout(active.idle);
    delete active.idle;
    if (active.users === 0) {
      active.indexTimer = setInterval(() => void this.refreshIndex(id, active), 300_000);
      active.indexTimer.unref();
    }
    active.users++;
    active.clients.add(abort);
    this.observe({ kind: "gateway", id, streams: this.openStreams() });
    return {
      status: 200 as const,
      socket: active.connection.socket,
      token: active.connection.descriptor.token,
      release: () => {
        if (!active.clients.delete(abort)) return;
        active.users--;
        active.lastRelease = Date.now();
        // A stream of a replaced connection finishing late must not reset the live gauge.
        if (this.active.get(id) !== active) return;
        this.observe({ kind: "gateway", id, streams: this.openStreams() });
        if (active.users === 0) {
          clearInterval(active.indexTimer);
          void this.refreshIndex(id, active);
          this.armIdle(id, active);
        }
      },
    };
  }

  /** Open gateway streams across every remote, for the aggregate gauge. */
  private openStreams() {
    let total = 0;
    for (const active of this.active.values()) total += active.users;
    return total;
  }

  /**
   * Forwards loopback traffic from this computer to `remotePort` on a connected remote, reusing
   * an open forward for the same port. Forwards end when the connection does.
   */
  forwardPort(id: string, remotePort: number): Promise<RemoteEnvironmentForward> {
    return this.queue(id, async () => {
      const active = this.active.get(id);
      if (!active) throw new Error(`Connect to ${this.get(id).name} before opening its servers.`);
      const existing = active.forwards.get(remotePort);
      if (existing !== undefined) return forwardView(remotePort, existing);
      if (active.forwards.size >= MAX_REMOTE_FORWARDS)
        throw new Error(
          `At most ${MAX_REMOTE_FORWARDS} ports can be forwarded from ${this.get(id).name}. Close one under "Forwarded to this computer" in the preview panel first.`,
        );
      const localPort = await active.connection.forwardPort(remotePort);
      if (this.active.get(id) !== active) throw new Error("The remote disconnected.");
      active.forwards.set(remotePort, localPort);
      clearTimeout(active.idle);
      delete active.idle;
      this.observe({ kind: "forward", id, remotePort, open: active.forwards.size });
      this.publish();
      return forwardView(remotePort, localPort);
    });
  }

  /** Reopens lost forwards on their old local ports; a port taken meanwhile is dropped. */
  private async restoreForwards(id: string, active: Active, forwards: ReadonlyMap<number, number>) {
    for (const [remotePort, localPort] of forwards) {
      try {
        active.forwards.set(remotePort, await active.connection.forwardPort(remotePort, localPort));
      } catch {
        // The preview forwards it again, on a new local port, the next time it navigates there.
      }
    }
  }

  closeForward(id: string, remotePort: number): Promise<void> {
    return this.queue(id, async () => {
      const active = this.active.get(id);
      const localPort = active?.forwards.get(remotePort);
      if (!active || localPort === undefined) return;
      // Kept until SSH confirms, so a failed cancel stays listed and counted and can be retried.
      await active.connection.cancelForward(localPort, remotePort);
      active.forwards.delete(remotePort);
      this.observe({ kind: "forward", id, remotePort, open: active.forwards.size });
      this.publish();
      if (this.active.get(id) === active) this.armIdle(id, active);
    });
  }

  /**
   * Forwards `port` on this computer's loopback to the same port on the remote, for a CLI login
   * whose browser redirect goes to `localhost:<port>`. It closes itself shortly after the
   * login's own timeout, even when the client that opened it is gone, and a reconnect does not
   * restore it. Preview forwards of the same remote port are left alone.
   */
  openCallbackForward(id: string, port: number): Promise<RemoteEnvironmentForward> {
    return this.queue(id, async () => {
      const active = this.active.get(id);
      if (!active) throw new Error(`Connect to ${this.get(id).name} before signing in on it.`);
      if (!active.callbacks.has(port)) {
        await active.connection.forwardPort(port, port);
        if (this.active.get(id) !== active) throw new Error("The remote disconnected.");
      }
      this.expireCallback(id, active, port, this.options.callbackForwardMs ?? CALLBACK_FORWARD_MS);
      clearTimeout(active.idle);
      delete active.idle;
      return forwardView(port, port);
    });
  }

  /**
   * `expired` is the expiry timer that asked for this close. A reopen queued ahead of it arms
   * a new timer, so the close then belongs to a login that ended and is skipped.
   */
  closeCallbackForward(
    id: string,
    port: number,
    expired?: ReturnType<typeof setTimeout>,
  ): Promise<void> {
    return this.queue(id, async () => {
      const active = this.active.get(id);
      if (!active?.callbacks.has(port)) return;
      if (expired !== undefined && active.callbacks.get(port) !== expired) return;
      clearTimeout(active.callbacks.get(port));
      try {
        await active.connection.cancelForward(port, port);
      } catch (error) {
        // SSH still holds the port; try again shortly rather than leave it bound for good.
        if (this.active.get(id) === active)
          this.expireCallback(id, active, port, this.options.callbackRetryMs ?? CALLBACK_RETRY_MS);
        throw error;
      }
      active.callbacks.delete(port);
      if (this.active.get(id) === active) this.armIdle(id, active);
    });
  }

  private expireCallback(id: string, active: Active, port: number, ms: number) {
    clearTimeout(active.callbacks.get(port));
    const timer = setTimeout(() => {
      if (active.callbacks.get(port) === timer)
        void this.closeCallbackForward(id, port, timer).catch(() => undefined);
    }, ms);
    timer.unref();
    active.callbacks.set(port, timer);
  }

  private async closeConnection(id: string) {
    const active = this.active.get(id);
    if (!active) return;
    this.active.delete(id);
    if (active.users > 0) this.observe({ kind: "gateway", id, streams: this.openStreams() });
    for (const timer of active.callbacks.values()) clearTimeout(timer);
    active.callbacks.clear();
    clearTimeout(active.idle);
    clearInterval(active.indexTimer);
    for (const abort of active.clients) abort();
    try {
      await active.connection.close();
    } finally {
      await active.refreshing;
    }
  }

  async close() {
    this.closed = true;
    this.shutdown.abort();
    await Promise.allSettled(this.tests.values());
    clearInterval(this.wakeTimer);
    this.wakeTimer = undefined;
    for (const { id } of this.records) this.cancel(id);
    await Promise.allSettled(this.operations.values());
    await Promise.allSettled([...this.active.keys()].map((id) => this.closeConnection(id)));
    // Flush last, so transitions from cancelling and closing are written too.
    if (this.historyTimer) clearTimeout(this.historyTimer);
    this.historyTimer = undefined;
    await this.flushHistory();
  }
}
