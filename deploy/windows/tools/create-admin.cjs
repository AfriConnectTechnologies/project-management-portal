// Creates the first administrator while the database has no users. Prints "created <password>" or "skipped".
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const { Client } = require("pg");
const { loadEnv } = require("./env.cjs");

async function main() {
  loadEnv();
  const email = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  if (!email) throw new Error("ADMIN_EMAIL is required");
  const password = crypto.randomBytes(15).toString("base64url");

  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try {
    const count = (await c.query("select count(*)::int as n from users")).rows[0].n;
    if (count > 0) {
      console.log("skipped");
      return;
    }
    const hash = await bcrypt.hash(password, 12);
    await c.query("begin");
    const user = await c.query(
      "insert into users (email, password_hash, first_name, last_name, role, must_change_password, first_login_at) values ($1, $2, $3, $4, 'admin', true, now()) returning id",
      [email, hash, process.env.ADMIN_FIRST || "System", process.env.ADMIN_LAST || "Administrator"]
    );
    await c.query("insert into profiles (user_id, role) values ($1, 'admin')", [user.rows[0].id]);
    await c.query("commit");
    console.log(`created ${password}`);
  } finally {
    await c.end();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
