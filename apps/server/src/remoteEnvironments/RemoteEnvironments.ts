import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Schema } from "effect";
import {
  RemoteEnvironmentRecords,
  RemoteEnvironmentView,
  type RemoteEnvironmentRecord,
} from "@t3tools/contracts";
import { atomicJson } from "../distribution/files";
import { readRemoteIndex } from "./remoteIndex";
import {
  connectSshRoute,
  RemoteRouteError,
  type RemoteConnection,
  type RemoteState,
} from "./sshRoute";

type Settings = Omit<RemoteEnvironmentRecord, "id" | "pinnedEnvironmentId">;
type Action = "connect" | "update" | "stop" | "uninstall";
type Active = {
  connection: RemoteConnection;
  users: number;
  lastRelease?: number;
  idle?: ReturnType<typeof setTimeout>;
  indexTimer?: ReturnType<typeof setInterval>;
  clients: Set<() => void>;
  refreshing?: Promise<boolean>;
};

const RETRY_MS = [1000, 4000, 10_000, 30_000, 45_000] as const;
const disconnected = { status: "disconnected" } as const;

export class RemoteEnvironments {
  private records: RemoteEnvironmentRecord[] = [];
  private readonly runtime = new Map<string, RemoteState>();
  private readonly indexes = new Map<string, NonNullable<RemoteEnvironmentView["index"]>>();
  private readonly providers = new Map<string, string[]>();
  private readonly active = new Map<string, Active>();
  private readonly operations = new Map<string, Promise<unknown>>();
  private readonly connecting = new Map<string, AbortController>();
  private readonly retry = new Map<string, ReturnType<typeof setTimeout>>();
  private writeTail: Promise<unknown> = Promise.resolve();
  private closed = false;
  private readonly file: string;

  constructor(
    private readonly options: {
      stateDir: string;
      installationRoot: string;
      profileId: string;
      publish: (view: readonly RemoteEnvironmentView[]) => void;
      connector?: typeof connectSshRoute;
      idleMs?: number;
    },
  ) {
    this.file = path.join(options.stateDir, "remote-environments.json");
  }

  async load() {
    let raw: string;
    try {
      raw = await fs.readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    this.records = [...Schema.decodeUnknownSync(RemoteEnvironmentRecords)(JSON.parse(raw))];
    if (new Set(this.records.map(({ id }) => id)).size !== this.records.length)
      throw new Error("Remote environment records contain duplicate ids.");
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
      return {
        ...record,
        ...(this.runtime.get(record.id) ?? disconnected),
        ...(index ? { index } : {}),
        ...(providers ? { providers } : {}),
      };
    });

  private indexPath(id: string) {
    return path.join(this.options.stateDir, "remote", id, "index.json");
  }

  private refreshIndex(id: string, active: Active) {
    if (active.refreshing) return active.refreshing;
    const refresh = readRemoteIndex(active.connection)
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

  private publish() {
    if (!this.closed) this.options.publish(this.list());
  }
  private setState(id: string, state: RemoteState) {
    this.runtime.set(id, state);
    this.publish();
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

  async add(settings: Settings) {
    const id = randomBytes(16).toString("hex");
    await this.change((records) => [...records, { ...settings, id }]);
    return this.get(id);
  }

  update(id: string, settings: Settings, forgetIdentity = false) {
    this.cancel(id);
    return this.queue(id, async () => {
      const old = this.get(id);
      await this.closeConnection(id, true);
      this.setState(id, disconnected);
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
      return this.get(id);
    });
  }

  remove(id: string) {
    this.cancel(id);
    return this.queue(id, async () => {
      await this.closeConnection(id, true);
      await this.change((records) => records.filter((row) => row.id !== id));
      this.runtime.delete(id);
      this.indexes.delete(id);
      this.providers.delete(id);
      await fs.rm(path.dirname(this.indexPath(id)), { force: true, recursive: true });
    });
  }

  private cancel(id: string) {
    const timer = this.retry.get(id);
    if (timer) clearTimeout(timer);
    this.retry.delete(id);
    this.connecting.get(id)?.abort();
  }

  disconnect(id: string) {
    this.cancel(id);
    return this.queue(id, async () => {
      this.get(id);
      await this.closeConnection(id, true);
      this.setState(id, disconnected);
    });
  }

  connect(id: string, action: Action = "connect") {
    if (action !== "connect") this.cancel(id);
    else {
      clearTimeout(this.retry.get(id));
      this.retry.delete(id);
    }
    return this.queue(id, () => this.open(id, action, 0));
  }

  uninstall(id: string, confirmation: string) {
    this.cancel(id);
    return this.queue(id, async () => {
      if (confirmation !== this.get(id).name)
        throw new Error("Type the current remote environment name to confirm uninstall.");
      return this.open(id, "uninstall", 0);
    });
  }

  private async open(id: string, action: Action, attempt: number): Promise<void> {
    const record = this.get(id);
    if (this.closed || (action === "connect" && this.active.has(id))) return;
    await this.closeConnection(id, false);
    const controller = new AbortController();
    this.connecting.set(id, controller);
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
        onState: (state) => this.setState(id, state),
      });
      if (!connection) {
        if (action === "uninstall") {
          this.indexes.delete(id);
          this.providers.delete(id);
          await fs.rm(path.dirname(this.indexPath(id)), { force: true, recursive: true });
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
      const active: Active = { connection, users: 0, clients: new Set() };
      this.active.set(id, active);
      this.setState(id, { status: "connected", version, platform, activeTurns });
      void this.refreshIndex(id, active);
      this.armIdle(id, active);
      void connection.lost
        .then(() =>
          this.queue(id, async () => {
            if (this.active.get(id) !== active) return;
            // A forwarded socket can emit its close event before the SSH process exits.
            const inUse = active.users > 0 || Date.now() - (active.lastRelease ?? 0) < 1_000;
            await this.closeConnection(id, false);
            if (inUse) this.scheduleRetry(id, 0);
            else this.setState(id, { status: "disconnected", reason: "SSH connection closed." });
          }),
        )
        .catch(() => undefined);
    } catch (error) {
      if (controller.signal.aborted) this.setState(id, disconnected);
      else if (error instanceof RemoteRouteError) this.setState(id, error.state);
      else if (attempt > 0) this.scheduleRetry(id, attempt);
      else
        this.setState(id, {
          status: "error",
          reason: error instanceof Error ? error.message : "The remote connection failed.",
        });
    } finally {
      if (this.connecting.get(id) === controller) this.connecting.delete(id);
    }
  }

  private scheduleRetry(id: string, attempt: number) {
    if (this.closed || !this.records.some((row) => row.id === id)) return;
    const wait = RETRY_MS[attempt];
    if (wait === undefined) {
      this.setState(id, { status: "disconnected", reason: "SSH reconnect attempts exhausted." });
      return;
    }
    this.setState(id, { status: "connecting", reason: "Reconnecting to the remote host." });
    const timer = setTimeout(() => {
      this.retry.delete(id);
      void this.queue(id, () => this.open(id, "connect", attempt + 1)).catch(() => undefined);
    }, wait);
    this.retry.set(id, timer);
    timer.unref();
  }

  private armIdle(id: string, active: Active) {
    const record = this.get(id);
    if (record.stayConnected || active.users > 0) return;
    active.idle = setTimeout(() => {
      void this.queue(id, async () => {
        if (this.active.get(id) !== active || active.users > 0) return;
        if (record.keepRunning === false) {
          const current = await this.refreshIndex(id, active);
          if (!current || (this.runtime.get(id)?.activeTurns ?? 0) > 0) {
            this.armIdle(id, active);
            return;
          }
        }
        if (active.users > 0) return;
        await this.closeConnection(id, true);
        this.setState(id, disconnected);
      }).catch(() => undefined);
    }, this.options.idleMs ?? 600_000);
    active.idle.unref();
  }

  route(id: string, abort: () => void) {
    if (!this.records.some((row) => row.id === id)) return { status: 404 } as const;
    const active = this.active.get(id);
    if (!active) return { status: 503 } as const;
    clearTimeout(active.idle);
    if (active.users === 0) {
      active.indexTimer = setInterval(() => void this.refreshIndex(id, active), 60_000);
      active.indexTimer.unref();
    }
    active.users++;
    active.clients.add(abort);
    return {
      status: 200 as const,
      socket: active.connection.socket,
      token: active.connection.descriptor.token,
      release: () => {
        if (!active.clients.delete(abort)) return;
        active.users--;
        active.lastRelease = Date.now();
        if (this.active.get(id) === active && active.users === 0) {
          clearInterval(active.indexTimer);
          void this.refreshIndex(id, active);
          this.armIdle(id, active);
        }
      },
    };
  }

  private async closeConnection(id: string, stopSessionBound: boolean) {
    const active = this.active.get(id);
    if (!active) return;
    this.active.delete(id);
    clearTimeout(active.idle);
    clearInterval(active.indexTimer);
    for (const abort of active.clients) abort();
    try {
      if (stopSessionBound && this.get(id).keepRunning === false)
        await active.connection.stopServer().catch(() => undefined);
    } finally {
      await active.connection.close();
      await active.refreshing;
    }
  }

  async close() {
    this.closed = true;
    for (const { id } of this.records) this.cancel(id);
    await Promise.allSettled(this.operations.values());
    await Promise.allSettled([...this.active.keys()].map((id) => this.closeConnection(id, true)));
  }
}
