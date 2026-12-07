# MoTRI PMP on Windows Server (IIS)

This package runs the portal on a Windows server with IIS in front of it. It works offline: the portal is prebuilt and the package includes Node.js and the two IIS modules it needs. The server doesn't need internet access, git or build tools.

How it fits together:

- The portal runs as a Node.js process on `127.0.0.1:3000`. A scheduled task named **PMP** starts it at boot as SYSTEM and restarts it if it stops.
- An IIS site named **PMP** serves HTTP and HTTPS. It redirects HTTP to HTTPS and passes every request to the portal through URL Rewrite and Application Request Routing (ARR).
- Two more scheduled tasks run every day: **PMP Notifications** sends reminders at 07:00 and **PMP Backup** dumps the database at 02:30, keeping 14 days of backups.

Everything lives in `C:\pmp`:

| Path | What it is |
| --- | --- |
| `pmp.env` | Settings and secrets (readable only by Administrators and SYSTEM) |
| `app\` | The portal |
| `node\` | Node.js |
| `iis\web.config` | IIS proxy rules |
| `logs\` | `app.log`, `notifications.log`, `backup.log` |
| `backups\` | Nightly database dumps |
| `restart.ps1` | Restarts the portal after you edit `pmp.env` |

## Before you start

You need:

- **Windows Server 2016 or later**, 64-bit, and an account with administrator rights.
- **PostgreSQL 14 or later.** It can run on the same server, where the EDB Windows installer from postgresql.org/download/windows works, or elsewhere on the network. You need either the `postgres` superuser password, so the installer can create the `pmp` database itself, or an existing empty database and its connection URL.
- **A DNS name** for the portal, such as `pmp.motri.gov.et`, pointing at this server. Without one, the portal is served on the server's IP address.
- **A TLS certificate** for that name in the machine certificate store, `Cert:\LocalMachine\My`, with its thumbprint. If you don't have one yet, the installer creates a self-signed certificate. Browsers will then show a warning until you bind a real certificate.
- **HTTPS is required.** Session cookies are marked Secure, so sign-in doesn't work over plain HTTP.
- **Optional:** SMTP or Resend details for e-mail, and Cloudflare R2 details for document uploads. You can also fill these in later.

### Windows Server 2012 R2

The installer works on Server 2012 R2 too, with two differences:

- **PostgreSQL:** version 16 and later need Windows Server 2016, so install **PostgreSQL 15** instead.
- **Unzipping:** PowerShell 4 has no `Expand-Archive`, so unzip with File Explorer (right-click → **Extract All**) or with .NET:

  ```powershell
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [IO.Compression.ZipFile]::ExtractToDirectory("C:\Install\pmp-windows.zip", "C:\Install")
  ```

Node.js 24 isn't officially supported on 2012 R2. The installer sets `NODE_SKIP_PLATFORM_CHECK=1` so it runs anyway.

## Install

1. Copy `pmp-windows.zip` to the server, right-click it, choose **Properties**, tick **Unblock** and click OK. Then extract it, for example to `C:\Install\pmp-windows`.
2. Open **PowerShell as Administrator** in that folder and run:

   ```powershell
   Set-ExecutionPolicy -Scope Process Bypass -Force
   .\install.ps1 -HostName pmp.motri.gov.et -AdminEmail admin@motri.gov.et
   ```

   - The installer asks for the PostgreSQL `postgres` password, creates the `pmp` role and database, and builds the schema.
   - It prints the first administrator's password **once**. Write it down. A new password is required at first sign-in.
   - To set up e-mail and storage in the same run, set these as environment variables before running `install.ps1`, for example `$env:SMTP_HOST = "smtp.example.gov.et"`: `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `FROM_EMAIL` (or `RESEND_API_KEY`), and `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME`, `R2_PUBLIC_URL`.

3. Open `https://pmp.motri.gov.et` and sign in.

### Options

| Option | Default | Meaning |
| --- | --- | --- |
| `-HostName` | none | DNS name of the portal. Used for the IIS binding, the certificate and links in e-mails. |
| `-CertThumbprint` | self-signed | Thumbprint of the certificate in `Cert:\LocalMachine\My` to bind on port 443. |
| `-AdminEmail` | none | Creates the first administrator, but only while the database has no users. |
| `-DatabaseUrl` | none | Use an existing database instead of creating one, e.g. `postgresql://pmp:secret@dbhost:5432/pmp`. |
| `-PgHost`, `-PgPort`, `-PgSuperUser` | `localhost`, `5432`, `postgres` | Where to create the `pmp` database when `-DatabaseUrl` isn't given. |
| `-InstallDir` | `C:\pmp` | Install folder. Avoid paths with spaces. |
| `-Port` | `3000` | Local port of the portal behind IIS. |
| `-SiteName` | `PMP` | IIS site and app pool name. |
| `-SkipIis` | off | Don't touch IIS. Use this if another proxy fronts the portal; see below. |
| `-ConfigOnly` | off | Only write `pmp.env`, so you can edit it before the real install. |

If the server already has a site on port 80 or 443 with no host name, usually **Default Web Site**, you must pass `-HostName`, or stop that site yourself. The installer won't stop other sites.

## After installing

- **Change settings:** edit `C:\pmp\pmp.env`, then run `C:\pmp\restart.ps1` as Administrator. If you change the address users reach, set `NEXT_PUBLIC_APP_URL=https://new-name`.
- **Use a real certificate later:** import it into `Cert:\LocalMachine\My`, then in IIS Manager open **PMP → Bindings → https → Edit** and pick it. You can also re-run `install.ps1 -CertThumbprint <thumbprint>`.
- **Logs:** `C:\pmp\logs\app.log`. It rolls over at 20 MB.
- **Exchange rates:** the portal fetches the day's USD and EUR rates itself. `EXCHANGE_RATE_USD_ETB` and `EXCHANGE_RATE_EUR_ETB` are only a fallback for a server with no internet. Leave them empty to make users enter ETB in that case.
- **Restore a backup:** `pg_restore --clean --no-owner -d "<DATABASE_URL>" C:\pmp\backups\pmp-YYYYMMDD-HHMM.dump`.

## Updating

Extract the newer `pmp-windows.zip` to a new folder and run `.\install.ps1` from it, with no options. It stops the portal, replaces `app\` and `node\`, applies any new database migrations, and starts the portal again. `pmp.env`, the logs and the backups are kept.

## Using another proxy instead of IIS

Run `install.ps1 -SkipIis`. Your proxy must:

- serve HTTPS;
- forward to `http://127.0.0.1:3000`;
- keep the original `Host` header;
- set `X-Forwarded-For`;
- allow request bodies up to 30 MB.

## Troubleshooting

- **The installer says the portal did not start:** read `C:\pmp\logs\app.log`. The usual cause is a wrong `DATABASE_URL` or PostgreSQL not running.
- **The browser shows IIS error 502.3:** the portal isn't running. Run `restart.ps1` and check `app.log`.
- **Error 404.13 on uploads:** the IIS upload limit is set in `C:\pmp\iis\web.config` (`maxAllowedContentLength`, 30 MB).
- **Sign-in goes back to the login page:** you're on `http://`. Use the `https://` address.
- **No e-mails arrive:** fill in the SMTP or Resend settings in `pmp.env` and restart. First-time sign-in codes are sent by e-mail.

## Rebuilding this package

On a Linux or macOS machine with Node.js 24 and pnpm, run from the repository:

```bash
deploy/windows/build-bundle.sh
```

It writes `~/.cache/pmp-windows-build/pmp-windows.zip`.
