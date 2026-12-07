// Runs the portal and restarts it if it exits. Started at boot by the "PMP" scheduled task.
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { appDir, installDir, readEnvFile } = require("./env.cjs");

const logDir = path.join(installDir, "logs");
const logFile = path.join(logDir, "app.log");
const MAX_LOG_BYTES = 20 * 1024 * 1024;
const RESTART_DELAY_MS = 5000;

fs.mkdirSync(logDir, { recursive: true });

function openLog() {
  try {
    if (fs.statSync(logFile).size > MAX_LOG_BYTES) {
      fs.rmSync(`${logFile}.1`, { force: true });
      fs.renameSync(logFile, `${logFile}.1`);
    }
  } catch {}
  return fs.openSync(logFile, "a");
}

let child = null;

function run() {
  const env = { ...process.env, ...readEnvFile(), HOSTNAME: "127.0.0.1" };
  const fd = openLog();
  fs.writeSync(fd, `\n[${new Date().toISOString()}] starting portal on 127.0.0.1:${env.PORT || 3000}\n`);
  child = spawn(process.execPath, [path.join(appDir, "server.js")], {
    cwd: appDir,
    env,
    stdio: ["ignore", fd, fd],
    windowsHide: true,
  });
  child.on("exit", (code, signal) => {
    fs.writeSync(fd, `[${new Date().toISOString()}] portal exited (code ${code}, signal ${signal}); restarting in 5 s\n`);
    fs.closeSync(fd);
    child = null;
    setTimeout(run, RESTART_DELAY_MS);
  });
}

for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"]) {
  process.on(signal, () => {
    if (child) child.kill();
    process.exit(0);
  });
}

run();
