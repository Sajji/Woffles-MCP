# Running a Shared Server

By default the server runs on one person's machine over stdio and every call uses the Collibra account in its configuration. This guide covers the other model: one server inside your network that several people connect to over HTTP, each with their own Collibra account.

It does not use OAuth, so it works with Collibra Platform Self-Hosted and Collibra for Government.

## How it works

- The server speaks MCP over streamable HTTP. It is stateless: each request is handled on its own, and only `POST` is supported.
- With `"auth": "passthrough"`, every request must carry the caller's Collibra username and password as an HTTP Basic `Authorization` header. The server uses them for that request's Collibra calls and does not store them.
- Collibra enforces each caller's own permissions, and the audit log records the caller as the user.
- Instances then need no stored `username` or `password`.

## Rules the server enforces at startup

| Setting | Rule |
|---------|------|
| `http.host` other than localhost | Requires authentication: `"auth": "passthrough"` or `http.token` |
| `http.host` other than localhost | Requires encryption: `http.tls`, or `"tlsTerminatedByProxy": true` when a reverse proxy terminates TLS |
| `"auth": "passthrough"` with `http.token` | Refused: both use the `Authorization` header |
| An instance without `username` and `password` | Allowed only with `"auth": "passthrough"` |

## Configuration

[deploy/config.shared.example.json](../deploy/config.shared.example.json) is a starting point:

```json
{
  "instances": [
    { "name": "Production", "baseUrl": "https://collibra.agency.example", "readOnly": true }
  ],
  "http": {
    "enabled": true,
    "host": "0.0.0.0",
    "port": 3399,
    "auth": "passthrough",
    "tlsTerminatedByProxy": true,
    "allowedHosts": ["mcp.agency.example"]
  },
  "previewToken": { "secret": "${env:WOFFLES_PREVIEW_SECRET}" },
  "audit": { "enabled": true, "logReads": true, "path": "/var/lib/woffles-mcp/audit.jsonl" }
}
```

| Setting | Purpose |
|---------|---------|
| `http.host` | Interface to listen on. `127.0.0.1` (default) is reachable from this machine only. |
| `http.auth` | `server` (default): calls run as each instance's configured account. `passthrough`: calls run as the caller. |
| `http.tls` | `certFile`, `keyFile` and optional `keyPassphrase` (PEM) to serve HTTPS directly. TLS 1.2 is the minimum. |
| `http.tlsTerminatedByProxy` | Declares that a reverse proxy in front terminates TLS. |
| `http.allowedHosts` | `Host` header values to accept, such as the public name behind a proxy. When listening beyond localhost and this is unset, the `Host` header is not checked. |
| `http.allowedOrigins` | Browser origins to accept. A request with any other `Origin` header is refused. |
| `http.maxBodyBytes` | Largest request body accepted. Default 4 MiB. |
| `previewToken.secret` | Needed only when more than one server process runs behind a load balancer, so each accepts previews issued by the others. |

`GET /healthz` answers `200` without authentication and makes no Collibra request. Use it for liveness checks.

## Behind a reverse proxy

- Terminate TLS at the proxy and forward the `Authorization` header unchanged.
- Either preserve the original `Host` header and list it in `http.allowedHosts`, or leave `allowedHosts` unset.
- Publish the server's port to the proxy only.

## Container

The repository includes a [Dockerfile](../Dockerfile) and [deploy/docker-compose.yml](../deploy/docker-compose.yml). The image runs as a non-root user, expects the configuration at `/config/config.json`, and keeps its cache and audit log in `/var/lib/woffles-mcp`.

```bash
cd deploy
cp config.shared.example.json config.shared.json   # then edit it
export WOFFLES_PREVIEW_SECRET="$(openssl rand -hex 32)"
docker compose up -d --build
```

The image's health check uses plain HTTP on port 3399. Override it if the server serves HTTPS itself.

## Connecting a client

The client sends `Authorization: Basic <value>`, where `<value>` is the Base64 encoding of `username:password`:

```powershell
[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('jane.smith:her-password'))
```

```bash
printf '%s' 'jane.smith:her-password' | base64
```

How a client attaches a header differs; check its documentation. Two examples:

VS Code (`.vscode/mcp.json`), prompting for the value so it is not stored in the file:

```json
{
  "inputs": [
    { "type": "promptString", "id": "collibra-basic", "description": "Base64 of your Collibra username:password", "password": true }
  ],
  "servers": {
    "collibra": {
      "type": "http",
      "url": "https://mcp.agency.example/",
      "headers": { "Authorization": "Basic ${input:collibra-basic}" }
    }
  }
}
```

Claude Code:

```bash
claude mcp add --transport http collibra https://mcp.agency.example/ --header "Authorization: Basic <value>"
```

## What to know

- A wrong password is not detected when the request arrives. The first Collibra call fails with `401`, and the tool reports it.
- The same credentials are used for every instance a call names. Give each Collibra environment its own server if accounts differ between them.
- Passthrough needs HTTP. Over stdio every call runs as the configured account.
- A preview token is tied to the caller, so one person cannot apply a change another person previewed.
- Feature detection is remembered per caller, because permissions differ between users.
- Each server process needs its own audit file.
- Collibra's Agent Gateway (MCP governance) is documented as supporting MCP servers that use OAuth or no authentication, and not per-user API keys, so a passthrough server is unlikely to work behind it.
