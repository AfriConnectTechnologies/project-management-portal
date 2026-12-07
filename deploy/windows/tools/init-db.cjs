// node init-db.cjs --create-database   creates the PMP role and database (needs PG_SUPER_URL, PMP_DB_*)
// node init-db.cjs                     builds the schema on an empty database, or applies pending migrations
const fs = require("fs");
const path = require("path");
const { Client } = require("pg");
const { appDir, loadEnv } = require("./env.cjs");

const dbDir = path.join(appDir, "db");

function splitStatements(sql) {
  return sql.split("--> statement-breakpoint").map((s) => s.trim()).filter(Boolean);
}

function quoteIdent(name) {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`Invalid identifier: ${name}`);
  return `"${name}"`;
}

async function createDatabase() {
  const name = process.env.PMP_DB_NAME || "pmp";
  const user = process.env.PMP_DB_USER || "pmp";
  const password = process.env.PMP_DB_PASSWORD;
  if (!process.env.PG_SUPER_URL || !password) throw new Error("PG_SUPER_URL and PMP_DB_PASSWORD are required");

  const c = new Client({ connectionString: process.env.PG_SUPER_URL });
  await c.connect();
  try {
    const role = await c.query("select 1 from pg_roles where rolname = $1", [user]);
    const literal = `'${password.replace(/'/g, "''")}'`;
    if (role.rowCount === 0) {
      await c.query(`create role ${quoteIdent(user)} login password ${literal}`);
    } else {
      await c.query(`alter role ${quoteIdent(user)} with login password ${literal}`);
    }
    const db = await c.query("select 1 from pg_database where datname = $1", [name]);
    if (db.rowCount === 0) {
      await c.query(`create database ${quoteIdent(name)} owner ${quoteIdent(user)} encoding 'UTF8' template template0`);
    }
    console.log(`database ${name} ready`);
  } finally {
    await c.end();
  }
}

async function migrate() {
  loadEnv();
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set in pmp.env");
  const journal = JSON.parse(fs.readFileSync(path.join(dbDir, "journal.json"), "utf8"));
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try {
    await c.query("begin");
    const hasSchema = (await c.query("select to_regclass('public.users') is not null as present")).rows[0].present;
    await c.query("create schema if not exists drizzle");
    await c.query(
      "create table if not exists drizzle.__drizzle_migrations (id serial primary key, hash text not null, created_at bigint)"
    );

    if (!hasSchema) {
      const statements = splitStatements(fs.readFileSync(path.join(dbDir, "schema.sql"), "utf8"));
      for (const statement of statements) await c.query(statement);
      for (const entry of journal.entries) {
        await c.query("insert into drizzle.__drizzle_migrations (hash, created_at) values ($1, $2)", [entry.hash, entry.when]);
      }
      await c.query("commit");
      console.log(`created schema (${statements.length} statements)`);
      return;
    }

    const last = (await c.query("select coalesce(max(created_at), 0)::bigint as last from drizzle.__drizzle_migrations")).rows[0].last;
    const pending = journal.entries.filter((entry) => entry.when > Number(last));
    for (const entry of pending) {
      const sql = fs.readFileSync(path.join(dbDir, "migrations", `${entry.tag}.sql`), "utf8");
      for (const statement of splitStatements(sql)) await c.query(statement);
      await c.query("insert into drizzle.__drizzle_migrations (hash, created_at) values ($1, $2)", [entry.hash, entry.when]);
      console.log(`applied ${entry.tag}`);
    }
    await c.query("commit");
    if (pending.length === 0) console.log("schema up to date");
  } catch (error) {
    await c.query("rollback").catch(() => {});
    throw error;
  } finally {
    await c.end();
  }
}

(process.argv.includes("--create-database") ? createDatabase() : migrate()).catch((error) => {
  console.error(error.message);
  process.exit(1);
});
