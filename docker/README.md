# LiberShare Docker

This compose setup runs LiberShare as two containers:

- `libershare-backend`: Bun-compiled backend, WebSocket API, libp2p node
- `libershare-frontend`: static Svelte frontend served by a small Bun HTTPS server

Run commands from this `docker/` directory.

## Updating

A server built from the release attachment `LiberShare_X.Y.Z_source.tar.gz` checks GitHub for a new version. Images built from a Git clone or tag are development builds and never check. A notice in the web interface or the CLI does not change the containers. Back up your data and configuration before updating. Use the whole source tree from the attachment, including the shared code and the Compose files. Keep the project name, `.env`, `LISH_TOKEN`, UID/GID and all existing data mounts. With relative paths, `config`, `storage` and `certs` must still point to the same folders.

For an installation with local directories, run this in the `docker` folder of the existing project:

```sh
docker compose up -d --build
docker compose ps
```

If you use named volumes, keep both Compose files and the volume names in `.env`, and run:

```sh
docker compose -f docker-compose.yml -f docker-compose.named-volumes.yml up -d --build
docker compose -f docker-compose.yml -f docker-compose.named-volumes.yml ps
```

Check that the web interface is reachable, then check the server version and your data. Keep the backup in case you go back to the previous build. Do not use `down --volumes`.

## Defaults

- Compose project name: `libershare`
- Backend API/WebSocket: `127.0.0.1:${BACKEND_PORT:-1158}` (host-bound to loopback by default)
- libp2p TCP: `9091:9090` (LAN-bound — peers must reach it externally)
- Frontend HTTPS: `127.0.0.1:6003` (host-bound to loopback by default, see `FRONTEND_BIND`)
- Browser URL: `https://localhost:6003/`
- API token: required, `LISH_TOKEN` in `.env`
- Docker network: `libershare-net`, created automatically by compose

The frontend container reaches the backend over the internal Docker network
(`ws://backend:${BACKEND_PORT}`), so the API does not need to be published on
the host's public interface. Override with `BACKEND_BIND=0.0.0.0` only when a
non-Docker frontend or the CLI client running on another machine needs direct
access.

Default writable paths are local directories next to `docker-compose.yml`:

- `./config` -> `/app/config`
- `./storage` -> `/app/storage`
- `./certs` -> `/app/certs`

`./config` contains backend runtime state: `settings.json`, `libershare.db`,
`libershare.log`, and libp2p datastore. `./storage` is used by default for
finished downloads, temp files, LISH files, LISH network files, and backups.
`./certs` contains frontend TLS certificate files.

## First-run permissions

Both services run unprivileged, as `LISH_UID:LISH_GID` (default `1000:1000`),
with `cap_drop: ALL`, a read-only root filesystem and no extra capabilities.
Nothing inside the containers changes the owner of mounted data, and Docker
does not create a missing bind-mount directory. Create the directories first,
owned by the user the services run as. Run the following block as a non-root
host account that can write to this directory and use Docker. If you are
logged in as root, switch to that account first; do not copy root's UID into
`.env`. The block stops before creating or changing files when run as root.

```sh
(
set -eu
if [ "$(id -u)" -eq 0 ]; then
    echo "Run this setup as a non-root account with Docker access; LISH_UID must not be 0." >&2
    exit 1
fi
mkdir -p config storage certs
chmod 0700 config storage certs
echo "LISH_TOKEN=$(openssl rand -hex 32)" >> .env
echo "LISH_UID=$(id -u)" >> .env
echo "LISH_GID=$(id -g)" >> .env
chmod 600 .env
docker compose up -d --build
)
```

A service started as root refuses to run. When the directories are not
writable for the service user, the backend stops with a message such as:

```
[Storage] FATAL: cannot persist /app/config/settings.json (EACCES).
[Storage] The service user cannot write here. In Docker the service runs as LISH_UID/LISH_GID
```

Fix the owner or `LISH_UID`/`LISH_GID` on the host and start again.

### Upgrading from a root-run version

Older images ran as root and re-owned the mounted directories to `0:0`.

If any mount uses a named volume, use [Existing named volumes](#existing-named-volumes)
below. Do not replace it with an empty directory.

1. Stop the services: `docker compose down` (without `--volumes`).
2. Back up `config/` completely (settings, `libershare.db` with its `-wal` and
   `-shm` files, and the datastore). A new, empty config means a new peer
   identity.
3. Choose the UID/GID the services will run as and give exactly the three
   mounted directories to it, for example
   `sudo chown -R 1000:1000 config storage certs`.
4. Set `LISH_UID`/`LISH_GID` in `.env` if they differ from `1000:1000`, then
   start again.

On Docker Desktop for Windows or macOS, ownership of mounted folders is also
governed by the host's file sharing; check that the containers can write and
that the host keeps its access.

## Start

```sh
docker compose config
docker compose up -d --build
docker compose logs -f
```

The frontend `depends_on.backend.condition: service_healthy` waits until the
backend healthcheck reports `healthy` before the frontend container is
started, so the WebSocket proxy never races a backend that's still booting.

## Storage

For a fresh config, backend storage settings default to:

- `/app/storage/finished/`
- `/app/storage/temp/`
- `/app/storage/lish/`
- `/app/storage/lishnet/`
- `/app/storage/backup/`

To put config and storage on specific host disks:

```sh
mkdir -p /mnt/ssd/libershare-config /mnt/big/libershare-storage
chown 1000:1000 /mnt/ssd/libershare-config /mnt/big/libershare-storage   # LISH_UID:LISH_GID
CONFIG_SOURCE=/mnt/ssd/libershare-config \
STORAGE_SOURCE=/mnt/big/libershare-storage \
docker compose up -d
```

When migrating an existing node, keep its old config/datastore/database mounted
as `/app/config`; otherwise the backend generates a new peer identity and starts
as a different node.

### Existing named volumes

The default Compose file treats `CONFIG_SOURCE`, `STORAGE_SOURCE` and
`TLS_CERT_SOURCE` as host directories. A value such as `my-libershare-config`
does not select a Docker volume with that file alone. Keep existing named
volumes by adding `docker-compose.named-volumes.yml`; no data copy is needed.

Before stopping the old containers, record their actual mounts:

```sh
docker inspect --format '{{range .Mounts}}{{println .Destination .Type .Name .Source}}{{end}}' libershare-backend libershare-frontend
```

Use each volume's exact `Name`, including any Compose project prefix. Stop the
old services without `--volumes`. Keep the original volumes and do not create
empty replacements. In `.env`, set the names and the non-root UID/GID chosen
for the services, for example:

```dotenv
CONFIG_SOURCE=my-libershare-config
STORAGE_SOURCE=my-libershare-storage
TLS_CERT_SOURCE=my-libershare-certs
LISH_UID=1001
LISH_GID=1001
```

Keep or configure the required `LISH_TOKEN` as described under Authentication.
All three named volumes must already exist. The override marks them `external`
and disables copying image contents into them; a missing volume stops startup.
For a new named-volume installation, create the chosen volumes explicitly
with `docker volume create` before preparing their ownership.

With the old services stopped, back up the full volumes, then prepare their
ownership once. The following example uses `1001:1001`; replace it with the
same UID/GID set in `.env`. Backups include the database, datastore and private
keys, so keep the backup directory private.

```sh
(
set -eu
umask 077
dc() { docker compose -f docker-compose.yml -f docker-compose.named-volumes.yml "$@"; }
dc build
backup_dir="$PWD/volume-backup-$(date -u +%Y%m%dT%H%M%SZ)"
mkdir "$backup_dir"
dc run --rm --no-deps -T --user 0:0 --cap-add DAC_READ_SEARCH --entrypoint tar backend -cpf - -C /app config storage > "$backup_dir/backend.tar"
dc run --rm --no-deps -T --user 0:0 --cap-add DAC_READ_SEARCH --entrypoint tar frontend -cpf - -C /app certs > "$backup_dir/certs.tar"
dc run --rm --no-deps -T --user 0:0 --cap-add CHOWN --cap-add DAC_READ_SEARCH --entrypoint chown backend -R 1001:1001 /app/config /app/storage
dc run --rm --no-deps -T --user 0:0 --cap-add CHOWN --cap-add DAC_READ_SEARCH --entrypoint chown frontend -R 1001:1001 /app/certs
dc up -d
)
```

Only these one-off backup and ownership commands run as root; they override
the entrypoint and never start LiberShare. Normal services still run without
root or extra capabilities. If a backup command fails, stop here and keep the
old volumes; do not proceed with ownership changes or delete any data. After
startup, check the original peer ID, settings, file contents and certificate.
Keep the backups until that check is complete.

Use both `-f` options for subsequent Compose commands. For mixed storage, copy
the override and keep only the named mount entries and their matching top-level
volume declarations. Compose matches mounts by target: for example, keeping
only `/app/config` and `existing-config` leaves storage and certificates as
the base file's bind mounts. Leave their `*_SOURCE` values as host paths.

## Ports

Set `BACKEND_PORT` to run the backend API/WebSocket on a different port:

```sh
BACKEND_PORT=2158 docker compose up -d
```

The frontend never hardcodes the backend browser port. Browser WebSocket traffic
goes to same-origin `/ws`, and the frontend container proxies it to:

```sh
BACKEND_WS_URL=ws://backend:${BACKEND_PORT:-1158}
```

By default the host-side publication of the backend API/WebSocket port is
bound to `127.0.0.1`, so only the local machine (and the in-network frontend
container) can reach it. Set `BACKEND_BIND=0.0.0.0` to expose the API to the
LAN — for example when the CLI client or a non-Docker frontend runs on a
different host:

```sh
BACKEND_BIND=0.0.0.0 docker compose up -d
```

Combine `BACKEND_BIND=0.0.0.0` with `LISH_TOKEN=...` (see *Authentication*
below) so the exposed port still requires a shared secret.

## Authentication

The API token is required: `docker compose up` refuses to start without it.
The first-run commands above put a random `LISH_TOKEN` into `.env` next to
`docker-compose.yml`. To add one to an existing `.env` without touching its
other lines:

```sh
grep -q '^LISH_TOKEN=' .env || echo "LISH_TOKEN=$(openssl rand -hex 32)" >> .env
chmod 600 .env
```

Every WebSocket and `/status` request must carry the token as `?token=<value>`.
Only the liveness probe `/health` is public. `/status` without the token
answers `401` with `authRequired: true`, which is how the web UI knows to show
its login form.

Open `https://localhost:6003/`, paste the value of `LISH_TOKEN` into the login
form and clear the clipboard afterwards. After changing the token, restart the
backend (`docker compose up -d backend`) and enter the new value in the same
form — no page reload is needed. The frontend proxy checks the token with the
backend before it opens the WebSocket, forwards the query unchanged and never
logs it.

CLI / curl on the Docker host:

```sh
curl -fsS "http://localhost:${BACKEND_PORT:-1158}/status?token=$LISH_TOKEN"
```

### Access from other machines

The token travels in the URL, so anything beyond loopback must be encrypted:

- UI: set `FRONTEND_BIND=0.0.0.0` only together with a certificate the browser
  trusts (see *TLS*), and open `https://<host>:6003/`.
- API: set `BACKEND_BIND=0.0.0.0` only behind a TLS-terminating reverse proxy
  or another encrypted channel (VPN, SSH tunnel); the backend itself speaks
  plain `ws://`.

## TLS

The frontend serves HTTPS. On first start it generates a self-signed certificate
in `./certs` unless `TLS_CERT_FILE` and `TLS_KEY_FILE` point to existing files.

Default self-signed SAN:

```sh
DNS:localhost,IP:127.0.0.1
```

Set `TLS_CERT_SAN` before the first frontend start when the self-signed
certificate must be valid for a LAN IP or DNS name:

```sh
TLS_CERT_SAN=DNS:localhost,IP:127.0.0.1,IP:192.168.1.10 docker compose up -d
```

To use a real certificate for a hostname, mount a cert directory and point the
container paths at the cert/key:

```sh
TLS_CERT_SOURCE=/etc/libershare/certs \
TLS_CERT_FILE=/app/certs/fullchain.pem \
TLS_KEY_FILE=/app/certs/privkey.pem \
docker compose up -d
```

The browser hostname must match the certificate SAN, for example
`https://lish.example.net:6003/`. For Let's Encrypt live directories, mount or
copy real files; symlinks under `/etc/letsencrypt/live/...` also need their
`archive` target available inside the container.

## Logs

Backend application logs are written to:

```sh
./config/libershare.log
```

The app rotates `libershare.log` at 10 MB and keeps 3 rotated files.

Docker stdout/stderr logs are rotated by compose:

```sh
LOG_MAX_SIZE=10m
LOG_MAX_FILE=3
```

Backend memory tracing is disabled by default:

```sh
MEMTRACE=0
```

Set `MEMTRACE=1` only while collecting diagnostics. Memory trace
output is an application file, not a Docker log, so Docker log rotation does not
rotate `memory-trace.jsonl`.

## Hardening

Both services run with:

- `no-new-privileges`
- all Linux capabilities dropped
- read-only root filesystem
- writable state only through explicit mounts and `/tmp`

## Healthcheck

The backend exposes an unauthenticated `GET /health` endpoint that returns
`200 ok` once the API server has bound. The compose healthcheck reuses the
same binary as a self-probe:

```yaml
healthcheck:
  test: ["CMD", "/app/lish-backend", "--healthcheck"]
  interval: 10s
  timeout: 3s
  retries: 5
  start_period: 20s
```

`--healthcheck` does no logger setup, no DB open, no libp2p init — it just
performs one HTTP `GET http://127.0.0.1:$BACKEND_PORT/health` and exits 0 on
2xx, 1 on any other response, 2 on a misconfigured `BACKEND_PORT` env. Probe
the endpoint manually with:

```sh
curl -fsS http://localhost:${BACKEND_PORT:-1158}/health
```

## WebSocket proxy behaviour

The frontend container terminates the browser WebSocket and forwards it to
`ws://backend:$BACKEND_PORT`. Before the upgrade it asks the backend's
`/status` with the client's query; a wrong token is answered `401` and no
socket is opened. `/status` answers `503` when the backend is unreachable and
`504` when it does not answer within 2.5 s.

Each browser socket gets exactly one upstream connection. If that connection
cannot be opened within 2.5 s, is refused (for example because the backend
restarted with a new token), or drops later, the browser socket is closed with
code 1011. The web UI then checks `/status` again and either reconnects or
shows the login form. Messages sent before the upstream opens are buffered up
to 1 MiB; beyond that the client is closed with 1011 as well.

## Verification

Run project checks inside Docker/Bun instead of relying on host Node/Bun:

```sh
docker run --rm -v "$PWD/..:/src" -w /src/frontend oven/bun:1.4.5-debian \
  sh -lc "bun install --frozen-lockfile && bun test tests/api-url.test.ts && bun --bun run check && bun --bun run build"
```

Build both images:

```sh
docker compose build backend frontend
```
