# Layaview security model

Layaview is a local tool with a deliberately small trust boundary. This page
states that boundary plainly, including what Layaview does **not** protect
against.

## Design

- **Loopback only.** The viewer (port 4777) and the Laya adapter (port 4778)
  bind to `127.0.0.1` by default. There is no supported configuration for
  binding a public interface.
- **No authentication, by design.** Layaview has no accounts, keys, or
  sessions. Anything that can reach the port can read every recorded call,
  send decision requests, and import history. The security model is that
  only programs on the same machine can reach the port.
- **The tailnet is the fence.** The only sanctioned remote route is
  Tailscale Serve on a private tailnet, which keeps access inside your own
  devices. Because Tailscale Serve preserves your node's `*.ts.net` `Host`
  header when proxying to `127.0.0.1:4777`, start Layaview with
  `--allow-host <node>.<tailnet>.ts.net` (or `LAYAVIEW_ALLOW_HOST`) so only
  that exact tailnet hostname is accepted alongside loopback. Never use
  Tailscale Funnel, a public reverse proxy, or a tunnel that exposes
  Layaview to the open internet.
- **Records are sensitive.** Every call is stored whole — request and
  response — in a local SQLite database. The data directory is mode `0700`
  and the database `0600`, but anyone or anything with local access to the
  port can read the records back through the API. Treat the database as
  private state, and do not record secrets you would not keep on disk.

## What the viewer enforces

- **Viewer-owned responses.** Callers are answered under Layaview's own
  headers. Only the adapter's content type, `Retry-After`, and request id
  cross the proxy; adapter cookies and other headers do not. An adapter
  redirect is refused as a recorded 502, never passed on for the caller to
  follow.
- **Browser guards.** Layaview checks Host and Origin so a web page on
  another site cannot drive it from a browser. These are browser guards,
  not authentication: a native program on the machine can set these headers.
- **Private API reads.** Records and search require an exact Origin (HTTP
  on loopback, HTTPS on the configured Tailscale Serve host) or browser
  `Sec-Fetch-Site: same-origin`. Every supplied signal must agree. Missing
  both is refused before storage work, including for older browsers; native
  readers must explicitly send the viewer's Origin. The page, scripts,
  styles and guide remain reachable without those headers. The page polls
  on load, so it refuses embedding by other origins.
- **Demo activation.** Both demo pages deny framing and require a top-level
  Start action. The event stream checks the page ticket and any supplied
  browser origin/site headers before adding a watcher. This is not a login.
- **History import bounds.** At most 256 questions, answers and warnings
  each; shared metadata budget of 1 MiB per side after expansion; 4 MiB
  maximum stored and expanded summary. Oversized imports are refused, not
  truncated. Existing records are not rewritten.
- **Provenance marking.** Imported history is caller-supplied and
  unverified. Every imported record carries `trust:
  "caller-supplied-unverified"` in its source, in the API and in the
  viewer. Imported provenance is a claim by its importer, never verified
  history, and must not be treated as authority by any person or agent
  reading the records.
- **Header hygiene.** Caller authorization, cookies, origins, and
  Layaview's own control headers are stripped before a request is
  forwarded to the adapter. The adapter's `/healthz` returns a truncated
  SHA-256 fingerprint of its instance token; the token itself never
  leaves the adapter.
- **Clearing history.** `POST /_/api/reset` needs a JSON body with
  `{ "confirm": "clear-history" }`, is refused for any Origin but the
  viewer's own (another port on this machine included) and any
  cross-site or same-site browser request, and backs the database up to
  `backups/` (`0700`, files `0600`) before it clears anything.
- **Launch guard.** The launchers refuse a non-loopback bind, a Tailscale
  Funnel in front of the ports, and a data folder others can read.
  `npm run doctor` checks every item below without loading the model.

## Safe deployment checklist

- [ ] Viewer and adapter bound to `127.0.0.1` (the default). Never bind
      `0.0.0.0`.
- [ ] No Tailscale Funnel, public reverse proxy, or public tunnel.
- [ ] If remote access is needed, Tailscale Serve on a private tailnet
      only.
- [ ] Python dependencies installed from the pinned
      `adapter/requirements.txt`, with the CPU torch wheel.
- [ ] Check the model and effective Hugging Face revision against the
      intended snapshot. The default pin is in `adapter/model-revision.txt`.
      Trusted local directories are separate and cannot certify as Hub loads.
- [ ] The records database treated as sensitive: private data directory,
      no sharing of live databases.
- [ ] Only one viewer instance per deployment; retire stale instances
      rather than leaving extra loopback listeners running.

## Honest limits

- If an attacker can run code or reach loopback on your machine, Layaview
  gives them your full decision history. It is not a boundary against
  local compromise.
- Records prove what Layaview received and what the adapter answered.
  They do not prove an imported item's claimed source, time, or text.
- Layaview does not encrypt records at rest beyond filesystem
  permissions, and does not redact secrets from request bodies. Do not
  send it secrets you are not willing to store.

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's private
vulnerability reporting on this repository (Security → Report a
vulnerability) rather than a public issue. Include the version or commit,
what you could reach, and the smallest reproduction you can share.
