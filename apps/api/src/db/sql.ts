import type postgres from 'postgres';

// How long one query may run. The phone gives up after 10 s, so a stalled query fails here first.
export const DATABASE_TIMEOUT_MS = 3000;

// How long opening a connection may take, in seconds, as postgres.js counts it.
const CONNECT_TIMEOUT_S = 3;

// S-62's version on Bun's own Postgres client (D-219). It never merges.
//
// Bun turns a timestamp into a Date, which keeps milliseconds. The six measured calls read their
// paging times out of JSON, which Bun leaves alone, so none loses anything. The Admin's review lists
// (services/review-queue.ts) page by a timestamp column and would skip photos without an error:
// S-65 has to cast those columns to text before it uses this client.
function asText(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  for (const row of rows)
    for (const key in row) {
      const value = row[key];
      if (value instanceof Date) row[key] = value.toISOString();
    }
  return rows;
}

// Bun's client throws errors with no stack, so Sentry takes two different failed queries for one and
// names neither. postgres.js keeps one stack for each query in the source; this does the same.
const places = new WeakMap<TemplateStringsArray, string>();
function placeOf(query: TemplateStringsArray): string {
  let place = places.get(query);
  if (place === undefined) {
    // The first two frames are this function and the wrapper that called it.
    place = (new Error().stack ?? '').split('\n').slice(3).join('\n');
    places.set(query, place);
  }
  return place;
}

function createBunSql(url: string, { timeoutMs }: { timeoutMs?: number } = {}) {
  const pool = new Bun.SQL(url, {
    max: 10,
    connectionTimeout: CONNECT_TIMEOUT_S,
    idleTimeout: 60,
    connection: {
      application_name: 'momentlens-api',
      timezone: 'UTC',
      datestyle: 'ISO',
      ...(timeoutMs === undefined ? {} : { statement_timeout: String(timeoutMs) }),
    },
  });
  const wrap = (client: typeof pool) =>
    Object.assign(
      (first: TemplateStringsArray, ...values: unknown[]) => {
        const query = client(first, ...values);
        if (!('raw' in first)) return query;
        const place = placeOf(first);
        return query.then(asText, (error: unknown) => {
          if (error instanceof Error) error.stack = `${error.name}: ${error.message}\n${place}`;
          throw error;
        });
      },
      {
        json: (value: unknown) => value,
        begin: (work: (tx: unknown) => Promise<unknown>) =>
          client.begin((tx: typeof pool) => work(wrap(tx))),
        end: () => client.end(),
      },
    );
  return wrap(pool);
}

export function createSql(url: string, options: { timeoutMs?: number } = {}) {
  return createBunSql(url, options) as unknown as postgres.Sql<{ bigint: number }>;
}

export type Sql = ReturnType<typeof createSql>;

// The API's one pool, with the deadline. The tests build theirs without it, because a CI runner
// can take longer than the API's deadline for one statement.
export function createDatabase(url: string): Sql {
  return createSql(url, { timeoutMs: DATABASE_TIMEOUT_MS });
}

// True when Postgres refused a write because a foreign key named `constraint` points at a row
// that is gone, such as an account deleted within its token's hour.
export function isForeignKeyViolation(error: unknown, constraint: string): boolean {
  const { errno, constraint: name } = error as { errno?: string; constraint?: string };
  return errno === '23503' && name === constraint;
}
