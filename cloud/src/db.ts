import { Client } from "pg";
import type { DbExecutor, DbProbeResult, Env, QueryResult, QueryResultRow } from "./types";

export interface ClosableDbClient extends DbExecutor {
  connect(): Promise<unknown>;
  end(): Promise<unknown>;
}

export interface ReleasableDbExecutor extends DbExecutor {
  /** Closes the underlying client early (e.g. before long external I/O). Reconnects lazily if queried again. */
  release(): Promise<void>;
}

const storeReleasers = new WeakMap<object, () => Promise<void>>();

export function registerStoreReleaser(store: object, release: () => Promise<void>): void {
  storeReleasers.set(store, release);
}

export async function releaseStoreDb(store: object | undefined): Promise<void> {
  if (!store) return;
  const release = storeReleasers.get(store);
  if (release) {
    await release();
  }
}

/**
 * Resolves the active PostgreSQL connection string from Hyperdrive (preferred in
 * Cloudflare Workers) or direct `DATABASE_URL` (local dev / CLI).
 */
export function resolveConnectionString(env: Env): string | null {
  const hyperdriveUrl = env.HYPERDRIVE?.connectionString?.trim();
  if (hyperdriveUrl) {
    return hyperdriveUrl;
  }
  const directUrl = env.DATABASE_URL?.trim();
  if (directUrl) {
    return directUrl;
  }
  return null;
}

/**
 * Creates a lazy PostgreSQL executor that defers `client.connect()` until the
 * first query, coalesces concurrent connects (`Promise.all`), and supports early
 * `release()` before long-running external I/O or Durable Object RPCs.
 */
export function createLazyDbExecutor(
  connectionString: string,
  createClient: (connStr: string) => ClosableDbClient = (connStr) =>
    new Client({ connectionString: connStr }),
): ReleasableDbExecutor {
  let activeClient: ClosableDbClient | null = null;
  let connectPromise: Promise<ClosableDbClient> | null = null;

  const ensureConnected = (): Promise<ClosableDbClient> => {
    if (activeClient) {
      return Promise.resolve(activeClient);
    }
    if (!connectPromise) {
      const nextClient = createClient(connectionString);
      connectPromise = nextClient.connect().then(
        () => {
          activeClient = nextClient;
          return nextClient;
        },
        (err) => {
          connectPromise = null;
          void nextClient.end().catch(() => {});
          throw err;
        },
      );
    }
    return connectPromise;
  };

  return {
    async query<T extends QueryResultRow = QueryResultRow>(
      text: string,
      values?: unknown[],
    ): Promise<QueryResult<T>> {
      const client = await ensureConnected();
      return client.query<T>(text, values);
    },
    async release(): Promise<void> {
      const pending = connectPromise;
      let toClose = activeClient;
      activeClient = null;
      connectPromise = null;
      if (!toClose && pending) {
        toClose = await pending.catch(() => null);
      }
      if (toClose) {
        await toClose.end().catch(() => {
          // Ignore socket close errors after response completion.
        });
      }
    },
  };
}

/**
 * Runs an operation with a lazy, short-lived PostgreSQL client (backed by
 * Hyperdrive's edge connection pool in production) and ensures any opened
 * client is always closed. Routes that execute zero queries never connect.
 */
export async function withDbClient<T>(
  env: Env,
  fn: (db: ReleasableDbExecutor) => Promise<T>,
  createClient?: (connStr: string) => ClosableDbClient,
): Promise<T> {
  const connectionString = resolveConnectionString(env);
  if (!connectionString) {
    throw new Error("Database is not configured (set HYPERDRIVE or DATABASE_URL)");
  }
  const lazyDb = createLazyDbExecutor(connectionString, createClient);
  try {
    return await fn(lazyDb);
  } finally {
    await lazyDb.release();
  }
}

export async function probeDatabase(
  env: Env,
  customExecutor?: DbExecutor | null,
): Promise<DbProbeResult> {
  if (customExecutor === null) {
    return { status: "unconfigured" };
  }
  if (customExecutor) {
    try {
      await customExecutor.query("SELECT 1 AS ok");
      return { status: "ok" };
    } catch (err) {
      return {
        status: "error",
        error: err instanceof Error ? err.message : "database probe failed",
      };
    }
  }

  const connectionString = resolveConnectionString(env);
  if (!connectionString) {
    return { status: "unconfigured" };
  }

  try {
    await withDbClient(env, async (db) => {
      await db.query("SELECT 1 AS ok");
    });
    return { status: "ok" };
  } catch (err) {
    return {
      status: "error",
      error: err instanceof Error ? err.message : "database probe failed",
    };
  }
}
