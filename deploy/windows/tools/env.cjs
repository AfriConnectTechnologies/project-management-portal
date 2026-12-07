const fs = require("fs");
const path = require("path");

const appDir = path.resolve(__dirname, "..");
const installDir = path.resolve(appDir, "..");
const envFile = path.join(installDir, "pmp.env");

function readEnvFile(file = envFile) {
  const values = {};
  if (!fs.existsSync(file)) return values;
  for (const rawLine of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    values[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return values;
}

function loadEnv() {
  const values = readEnvFile();
  for (const [key, value] of Object.entries(values)) {
    if (process.env[key] === undefined) process.env[key] = value;
  }
  return values;
}

module.exports = { appDir, installDir, envFile, readEnvFile, loadEnv };
