import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFile, lstat, readFile, realpath, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

export interface Manifest {
  resourceId: string
  candidate: string
  head: string
  host: string
  port: number
  names: { admin: string; work: string; backup: string }
  markers: Record<string, string>
  created: string[]
  audit: string
  storage: string
  backupFiles: string
  baselineTestDatabases: string[]
}

export const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
export const identifier = pg.escapeIdentifier

export async function readManifest(): Promise<Manifest> {
  const audit = process.env.COMPANY_AUDIT_DIR
  assert.ok(audit && isAbsolute(audit), 'An absolute reviewed audit directory is required')
  const manifest: Manifest = JSON.parse(await readFile(join(audit, 'resource-manifest.json'), 'utf8'))
  assert.match(manifest.resourceId, /^[a-f0-9]{12}$/)
  assert.equal(resolve(manifest.audit), resolve(audit))
  assert.equal(await realpath(audit), resolve(audit), 'Audit path must not traverse a junction')
  assert.equal(manifest.host, '127.0.0.1'); assert.equal(manifest.port, 5433)
  const candidate = await realpath(resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..'))
  assert.equal(await realpath(manifest.candidate), candidate)
  assert.equal(await realpath(process.cwd()), candidate, 'Run only from the candidate worktree')
  assert.equal(relative(candidate, manifest.audit), join('..', 'task-qa', 'company-structure-tech'))
  assert.equal(resolve(manifest.storage), join(resolve(audit), 'work-files'))
  assert.equal(resolve(manifest.backupFiles), join(resolve(audit), 'backup-files'))
  for (const [kind, name] of Object.entries(manifest.names)) {
    assert.equal(name, `tasks_company_qa6_${manifest.resourceId}_${kind}`)
    assert.equal(manifest.markers[name], `task-manager-company-structure-stage6:${manifest.resourceId}:${name}`)
  }
  return manifest
}

export function guardUrl(raw: string, manifest: Manifest, name: string): string {
  assert.ok(Object.values(manifest.names).includes(name), 'Database is outside the exact manifest')
  const url = new URL(raw)
  assert.ok(['postgres:', 'postgresql:'].includes(url.protocol)); assert.equal(url.hostname, manifest.host)
  assert.equal(url.port, String(manifest.port)); assert.equal(url.pathname, `/${name}`)
  assert.equal(url.search, '', 'Connection options cannot override the reviewed target')
  return url.toString()
}

export async function event(manifest: Manifest, value: object): Promise<void> {
  await appendFile(join(manifest.audit, 'proof-lifecycle.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...value }) + '\n')
}

export async function save(manifest: Manifest, name: string, value: unknown): Promise<void> {
  assert.match(name, /^[a-z0-9-]+\.json$/)
  await writeFile(join(manifest.audit, name), JSON.stringify(value, null, 2) + '\n')
}

export class Databases {
  readonly client: pg.Client
  constructor(readonly manifest: Manifest, private readonly raw: string) {
    guardUrl(raw, manifest, manifest.names.admin)
    this.client = new pg.Client({ connectionString: raw, connectionTimeoutMillis: 5000, statement_timeout: 30_000 })
  }
  allowed(name: string): string {
    assert.ok(Object.values(this.manifest.names).includes(name), 'Refusing a database outside the exact manifest')
    return identifier(name)
  }
  url(name: string): string {
    this.allowed(name)
    const url = new URL(this.raw); url.pathname = `/${name}`
    return guardUrl(url.toString(), this.manifest, name)
  }
  async owns(name: string): Promise<boolean> {
    this.allowed(name)
    const rows = (await this.client.query("SELECT shobj_description(oid,'pg_database') marker FROM pg_database WHERE datname=$1", [name])).rows
    if (!rows.length) return false
    assert.equal(rows[0].marker, this.manifest.markers[name], 'Missing ownership marker; refusing to alter this database')
    return true
  }
  async idle(name: string): Promise<void> {
    this.allowed(name)
    const { rows } = await this.client.query('SELECT count(*)::int n FROM pg_stat_activity WHERE datname=$1', [name])
    assert.equal(rows[0].n, 0, 'Owned database is still in use; no sessions will be terminated')
  }
  async create(name: string, template?: string): Promise<void> {
    assert.notEqual(name, this.manifest.names.admin)
    assert.equal(await this.owns(name), false, 'Never overwrite an existing resource')
    if (template) { assert.ok(await this.owns(template)); await this.idle(template) }
    await this.client.query(`CREATE DATABASE ${this.allowed(name)}${template ? ` TEMPLATE ${this.allowed(template)}` : ''}`)
    await this.client.query(`COMMENT ON DATABASE ${this.allowed(name)} IS ${pg.escapeLiteral(this.manifest.markers[name]!)}`)
    this.manifest.created.push(name)
    await save(this.manifest, 'resource-manifest.json', this.manifest)
    await event(this.manifest, { state: 'created', database: name, template: template ?? null })
  }
  async drop(name: string): Promise<void> {
    assert.notEqual(name, this.manifest.names.admin, 'The caller closes the admin connection separately')
    if (!await this.owns(name)) return
    await this.idle(name)
    await this.client.query(`DROP DATABASE ${this.allowed(name)}`)
    assert.equal(await this.owns(name), false)
    await event(this.manifest, { state: 'dropped', database: name })
  }
  async seal(name: string): Promise<void> {
    assert.ok(await this.owns(name)); await this.idle(name)
    await this.client.query(`ALTER DATABASE ${this.allowed(name)} ALLOW_CONNECTIONS false`)
  }
}

/** No application writers are running while a fingerprint is taken. Every public/drizzle table is included. */
export async function fingerprint(raw: string, manifest: Manifest) {
  guardUrl(raw, manifest, manifest.names.work)
  const client = new pg.Client({ connectionString: raw, connectionTimeoutMillis: 5000, statement_timeout: 30_000 })
  await client.connect()
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const { rows: names } = await client.query<{ schema: string; name: string }>(`SELECT n.nspname schema,c.relname name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE c.relkind='r' AND n.nspname IN ('public','drizzle') ORDER BY n.nspname,c.relname`)
    const tables = []
    for (const name of names) {
      const { rows } = await client.query<{ hash: string }>(`SELECT md5(to_jsonb(t)::text) hash FROM ${identifier(name.schema)}.${identifier(name.name)} t ORDER BY hash`)
      tables.push({ table: `${name.schema}.${name.name}`, rows: rows.length, sha256: sha256(rows.map((row) => row.hash + '\n').join('')) })
    }
    const { rows: sequenceNames } = await client.query(`SELECT schemaname,sequencename,data_type,start_value,min_value,max_value,increment_by,cycle,cache_size
      FROM pg_sequences WHERE schemaname IN ('public','drizzle') ORDER BY schemaname,sequencename`)
    const sequences = []
    for (const name of sequenceNames) sequences.push({ ...name, ...(await client.query(`SELECT last_value::text,is_called FROM ${identifier(name.schemaname)}.${identifier(name.sequencename)}`)).rows[0] })
    const catalog: Record<string, unknown[]> = {}
    const queries = {
      columns: `SELECT table_schema,table_name,column_name,ordinal_position,column_default,is_nullable,data_type,udt_schema,udt_name,character_maximum_length,numeric_precision,numeric_scale,datetime_precision,is_identity,identity_generation
        FROM information_schema.columns WHERE table_schema IN ('public','drizzle') ORDER BY table_schema,table_name,ordinal_position`,
      constraints: `SELECT n.nspname schema,c.relname table_name,x.conname,x.contype,x.condeferrable,x.condeferred,x.convalidated,pg_get_constraintdef(x.oid,true) definition
        FROM pg_constraint x JOIN pg_class c ON c.oid=x.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('public','drizzle') ORDER BY n.nspname,c.relname,x.conname`,
      indexes: `SELECT schemaname,tablename,indexname,indexdef FROM pg_indexes WHERE schemaname IN ('public','drizzle') ORDER BY schemaname,tablename,indexname`,
      triggers: `SELECT n.nspname schema,c.relname table_name,t.tgname,t.tgenabled,pg_get_triggerdef(t.oid,true) definition FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
        JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('public','drizzle') AND NOT t.tgisinternal ORDER BY n.nspname,c.relname,t.tgname`,
      functions: `SELECT n.nspname schema,p.proname,pg_get_function_identity_arguments(p.oid) arguments,pg_get_functiondef(p.oid) definition FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
        WHERE n.nspname IN ('public','drizzle') AND p.prokind IN ('f','p') ORDER BY n.nspname,p.proname,arguments`,
      enums: `SELECT n.nspname schema,t.typname,e.enumsortorder,e.enumlabel FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace JOIN pg_enum e ON e.enumtypid=t.oid
        WHERE n.nspname IN ('public','drizzle') ORDER BY n.nspname,t.typname,e.enumsortorder`,
    }
    for (const [name, sql] of Object.entries(queries)) catalog[name] = (await client.query(sql)).rows
    await client.query('COMMIT')
    return { tables, sequences, catalog, sha256: sha256(JSON.stringify({ tables, sequences, catalog })) }
  } finally { await client.end() }
}

/** Refuse links and traversal before copying/deleting any exact synthetic file. Never recurse through a directory. */
export async function filePath(manifest: Manifest, root: string, key: string): Promise<string> {
  assert.ok([manifest.storage, manifest.backupFiles].includes(root))
  assert.match(key, /^tasks\/[a-f0-9-]{36}\/(original|sent|unsent)(-w320)?$/)
  const target = resolve(root, key), rel = relative(resolve(root), target)
  assert.ok(rel && !rel.startsWith('..') && !isAbsolute(rel))
  let cursor = resolve(root)
  for (const part of rel.split(/[\\/]/)) {
    const info = await lstat(cursor).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; return null })
    assert.ok(!info?.isSymbolicLink(), 'Refusing a symlink/junction in the synthetic files path')
    cursor = join(cursor, part)
  }
  const info = await lstat(target).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; return null })
  assert.ok(!info?.isSymbolicLink(), 'Refusing a linked synthetic file')
  return target
}
