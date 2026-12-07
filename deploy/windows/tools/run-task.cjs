// node run-task.cjs notifications   daily deadline/approval reminders (scheduled task "PMP Notifications")
// node run-task.cjs backup          nightly pg_dump into <install>\backups, keeps 14 days ("PMP Backup")
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { installDir, loadEnv } = require("./env.cjs");

const KEEP_DAYS = 14;

async function notifications() {
  const port = process.env.PORT || "3000";
  const res = await fetch(`http://127.0.0.1:${port}/api/cron/notifications`, {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.CRON_SECRET}` },
    signal: AbortSignal.timeout(120_000),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`notifications returned ${res.status}: ${body.slice(0, 300)}`);
  console.log(body.slice(0, 300));
}

function backup() {
  const pgDump = process.env.PG_DUMP_PATH;
  if (!pgDump || !fs.existsSync(pgDump)) throw new Error("PG_DUMP_PATH in pmp.env does not point to pg_dump.exe");
  const dir = path.join(installDir, "backups");
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 13);
  const file = path.join(dir, `pmp-${stamp}.dump`);
  const result = spawnSync(pgDump, ["--no-owner", "-Fc", "-f", file, `--dbname=${process.env.DATABASE_URL}`], {
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.status !== 0) throw new Error(`pg_dump exited with ${result.status}`);
  const cutoff = Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000;
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (name.endsWith(".dump") && fs.statSync(full).mtimeMs < cutoff) fs.rmSync(full);
  }
  console.log(`backup written to ${file}`);
}

loadEnv();
const task = process.argv[2];
const jobs = { notifications, backup };
if (!jobs[task]) {
  console.error("usage: node run-task.cjs notifications|backup");
  process.exit(2);
}
Promise.resolve()
  .then(() => jobs[task]())
  .catch((error) => {
    console.error(`[${new Date().toISOString()}] ${task} failed: ${error.message}`);
    process.exit(1);
  });
