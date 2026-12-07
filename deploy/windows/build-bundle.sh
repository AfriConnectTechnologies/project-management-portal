#!/usr/bin/env bash
# Builds the offline Windows/IIS package (pmp-windows.zip) from this checkout on a Linux or macOS machine.
# The zip holds the prebuilt portal, portable Node.js for Windows, the IIS modules and install.ps1,
# so the Windows server needs no internet access or build tools.
#
#   deploy/windows/build-bundle.sh            # writes ~/.cache/pmp-windows-build/pmp-windows.zip
#   REUSE_BUILD=1 deploy/windows/build-bundle.sh   # repackage without reinstalling/rebuilding
set -Eeuo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
KIT="$REPO/deploy/windows"
WORK="${WORK:-$HOME/.cache/pmp-windows-build}"
NODE_VERSION="${NODE_VERSION:-v24.23.0}"
OUT="${OUT:-$WORK/pmp-windows.zip}"
REWRITE_URL="https://download.microsoft.com/download/1/2/8/128E2E22-C1B9-44A4-BE2A-5859ED1D4592/rewrite_amd64_en-US.msi"
ARR_URL="https://download.microsoft.com/download/E/9/8/E9849D6A-020E-47E4-9FD0-A023E99B54EB/requestRouter_amd64.msi"

SRC="$WORK/src"
PKG="$WORK/pkg/pmp-windows"
DL="$WORK/downloads"
log() { printf '==> %s\n' "$*"; }

mkdir -p "$WORK" "$DL"

if [[ "${REUSE_BUILD:-0}" != 1 ]]; then
  log "Staging the source"
  rm -rf "$SRC" && mkdir -p "$SRC"
  (cd "$REPO" && git ls-files -co --exclude-standard -z | xargs -0 cp --parents -t "$SRC")

  log "Installing dependencies (flat node_modules, no symlinks to carry over to Windows)"
  # A leftover isolated install (node_modules/.pnpm) makes the standalone trace pnpm's symlinks again.
  rm -rf "$SRC/node_modules" "$SRC/.next"
  # In the workspace file so later pnpm commands don't reinstall in the default (linked) layout.
  printf '\nnodeLinker: hoisted\nstrictDepBuilds: false\n' >> "$SRC/pnpm-workspace.yaml"
  (cd "$SRC" && pnpm install --frozen-lockfile)

  log "Building the standalone server"
  (cd "$SRC" && PMP_STANDALONE=1 NEXT_TELEMETRY_DISABLED=1 \
    DATABASE_URL=postgresql://build:build@127.0.0.1:5432/build SESSION_SECRET=build-only-secret-0123456789abcdef \
    R2_ACCOUNT_ID=build R2_ACCESS_KEY_ID=build R2_SECRET_ACCESS_KEY=build R2_BUCKET_NAME=build \
    node node_modules/next/dist/bin/next build)
fi
[[ -f "$SRC/.next/standalone/server.js" ]] || { echo "No standalone build in $SRC" >&2; exit 1; }

log "Assembling the package"
rm -rf "$WORK/pkg" && mkdir -p "$PKG/app" "$PKG/prereqs"
cp -r "$SRC/.next/standalone/." "$PKG/app/"
cp -r "$SRC/.next/static" "$PKG/app/.next/static"
cp -r "$SRC/public" "$PKG/app/public"
mkdir -p "$PKG/app/src/lib/reports"
cp -r "$SRC/src/lib/reports/fonts" "$PKG/app/src/lib/reports/fonts"
# create-admin.cjs needs bcryptjs as a package; the app bundles its own copy.
cp -r "$SRC/node_modules/bcryptjs" "$PKG/app/node_modules/bcryptjs"
cp -r "$KIT/tools" "$PKG/app/pmp-tools"
(cd "$PKG/app/pmp-tools" && node -e 'require("pg"); require("bcryptjs")') || { echo "pg or bcryptjs does not load from the package" >&2; exit 1; }

# Next lays out the traced node_modules pnpm-style with directory symlinks, and a package copied out of
# its link loses its sibling dependencies. Zip can't carry links to Windows, so they're listed in
# links.json and install.ps1 recreates them as junctions.
(cd "$PKG/app" && node -e '
  const fs = require("fs"), path = require("path");
  const links = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        const target = fs.readlinkSync(full);
        if (fs.existsSync(full) && fs.statSync(full).isDirectory()) {
          links.push({ path: full.split(path.sep).join("/"), target: target.split(path.sep).join("/") });
        }
        fs.unlinkSync(full);
      } else if (entry.isDirectory()) {
        walk(full);
      }
    }
  };
  walk(".");
  fs.writeFileSync("links.json", JSON.stringify(links));
  console.log(`${links.length} links recorded`);
')
cp "$KIT/install.ps1" "$KIT/restart.ps1" "$KIT/web.config.template" "$KIT/README.md" "$PKG/"

log "Exporting the database schema and migrations"
mkdir -p "$PKG/app/db/migrations"
cp "$SRC"/drizzle/*.sql "$PKG/app/db/migrations/"
(cd "$SRC" && DATABASE_URL=postgresql://build:build@127.0.0.1:5432/build node node_modules/drizzle-kit/bin.cjs export --sql) > "$WORK/schema-raw.sql"
SRC="$SRC" PKG="$PKG" RAW="$WORK/schema-raw.sql" node -e '
  const fs = require("fs"), crypto = require("crypto"), path = require("path");
  // drizzle-kit emits foreign keys before the unique indexes they reference, so order by statement kind.
  const text = fs.readFileSync(process.env.RAW, "utf8");
  const statements = text.split(/;\s*(?:\r?\n|$)/).map(s => s.replace(/--> statement-breakpoint/g, "").trim()).filter(Boolean);
  const rank = s => /^CREATE TYPE/i.test(s) ? 0 : /^CREATE TABLE/i.test(s) ? 1 : /^CREATE UNIQUE INDEX/i.test(s) ? 2
    : /^CREATE INDEX/i.test(s) ? 3 : /^ALTER TABLE/i.test(s) ? 4 : -1;
  const unknown = statements.filter(s => rank(s) < 0);
  if (statements.length < 10 || unknown.length) { console.error("unexpected schema export:", unknown.slice(0, 3)); process.exit(1); }
  const ordered = statements.map((s, i) => [rank(s), i, s]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(x => x[2] + ";");
  fs.writeFileSync(path.join(process.env.PKG, "app/db/schema.sql"), ordered.join("\n--> statement-breakpoint\n") + "\n");
  const journal = JSON.parse(fs.readFileSync(path.join(process.env.SRC, "drizzle/meta/_journal.json"), "utf8"));
  const entries = journal.entries.map(e => ({
    tag: e.tag, when: e.when,
    hash: crypto.createHash("sha256").update(fs.readFileSync(path.join(process.env.SRC, "drizzle", e.tag + ".sql"))).digest("hex"),
  }));
  fs.writeFileSync(path.join(process.env.PKG, "app/db/journal.json"), JSON.stringify({ entries }, null, 2));
  console.log(`schema: ${ordered.length} statements, ${entries.length} migrations`);
'

log "Fetching Node.js $NODE_VERSION for Windows"
node_zip="node-$NODE_VERSION-win-x64.zip"
if [[ ! -f "$DL/$node_zip" ]]; then
  curl -fsSL --max-time 600 "https://nodejs.org/dist/$NODE_VERSION/$node_zip" -o "$DL/$node_zip"
fi
curl -fsSL --max-time 60 "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt" | grep " $node_zip\$" | (cd "$DL" && sha256sum -c -)
unzip -q "$DL/$node_zip" -d "$PKG/node"

log "Fetching the IIS URL Rewrite and ARR installers"
[[ -f "$DL/rewrite_amd64_en-US.msi" ]] || curl -fsSL --max-time 600 "$REWRITE_URL" -o "$DL/rewrite_amd64_en-US.msi"
[[ -f "$DL/requestRouter_amd64.msi" ]] || curl -fsSL --max-time 600 "$ARR_URL" -o "$DL/requestRouter_amd64.msi"
for msi in rewrite_amd64_en-US.msi requestRouter_amd64.msi; do
  [[ "$(od -An -tx1 -N4 "$DL/$msi" | tr -d ' ')" == d0cf11e0 ]] || { echo "$msi is not an MSI" >&2; exit 1; }
  cp "$DL/$msi" "$PKG/prereqs/"
done

log "Writing $OUT"
rm -f "$OUT"
(cd "$WORK/pkg" && python3 -c '
import os, sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED, compresslevel=6) as z:
    for root, dirs, files in os.walk("pmp-windows"):
        dirs.sort()
        for name in sorted(files):
            full = os.path.join(root, name)
            z.write(full, full)
' "$OUT")
ls -lh "$OUT"
