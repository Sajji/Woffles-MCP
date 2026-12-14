# Installation Guide

## Prerequisites

- **Node.js** 20.18.1 or higher (`node --version` to check)
- Access to one or more Collibra instances
- Valid Collibra credentials (username + password)

## Setup

### 1. Install Dependencies

```bash
npm install
```

### 2. Configure Collibra Instances

```bash
cp config.example.json config.json
```

Edit `config.json` with your Collibra instance details:

```json
{
  "readOnly": true,
  "instances": [
    {
      "name": "Production",
      "baseUrl": "https://your-instance.collibra.com",
      "username": "your-username",
      "password": "your-password"
    }
  ]
}
```

- **readOnly** — `true` (recommended) hides all write tools from the AI so it cannot make changes; set to `false` to enable write tools
- **enabledTools** — *(optional)* allowlist of tool names; when set to a non-empty array, ONLY those tools are exposed (takes precedence over `disabledTools`)
- **disabledTools** — *(optional)* denylist of tool names to hide; ignored when `enabledTools` is set. The `COLLIBRA_ENABLED_TOOLS` / `COLLIBRA_DISABLED_TOOLS` env vars (comma-separated) override these
- **name** — friendly name you'll use in tool calls
- **baseUrl** — your Collibra URL (no trailing slash)
- **username / password** — Collibra credentials
- **insecure** — *(optional, default `false`)* set to `true` to disable TLS certificate verification for this instance; use only for internal or dev instances with self-signed certificates — never use in production

You can add multiple instances to the `instances` array.

> **Safety tip:** Keep `"readOnly": true` as your default. Only set it to `false` when you explicitly need to update data, and switch it back immediately after.

### 3. Build

```bash
npm run build
```

### 4. Verify

```bash
npm start
```

You should see:

```
✓ Loaded configuration with 1 Collibra instance(s):
  - Production: https://your-instance.collibra.com
Collibra MCP Server running on stdio
```

Press `Ctrl+C` to stop.

## Connecting to an MCP Client

### Claude Desktop

See [docs/CLAUDE_DESKTOP_SETUP.md](docs/CLAUDE_DESKTOP_SETUP.md) for the full walkthrough.

**Quick version** — edit your Claude Desktop config file:

- **macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows:** `%APPDATA%\Claude\claude_desktop_config.json`

Add the following (replace paths with your actual absolute paths):

```json
{
  "mcpServers": {
    "collibra": {
      "command": "node",
      "args": ["/absolute/path/to/dist/index.js"],
      "env": {
        "COLLIBRA_CONFIG_PATH": "/absolute/path/to/config.json"
      }
    }
  }
}
```

Restart Claude Desktop. You should see the Collibra tools available — **59 tools** when `"readOnly": true`, or **84 tools** when `"readOnly": false` (plus 3 chip-compatible aliases in both cases).

### VS Code (GitHub Copilot)

In your VS Code MCP settings, add the server with the same `command`, `args`, and `env` as above.

### Other MCP Clients

Any client that supports the MCP stdio transport can use this server. Point it at `node dist/index.js` and set the `COLLIBRA_CONFIG_PATH` environment variable.

### Claude Desktop Extension (One Click)

Instead of editing the Claude Desktop config by hand, build an extension bundle:

```bash
npm run pack:mcpb
```

Open `build/woffles-collibra-<version>.mcpb` in Claude Desktop. It asks for your Collibra URL, username and password (kept in your operating system's secure storage) and whether to stay read-only. The extension connects to one instance; for several, use `config.json` as described above.

### Configure Without a File

For one instance, environment variables are enough: `COLLIBRA_MCP_API_URL`, `COLLIBRA_MCP_API_USR` and `COLLIBRA_MCP_API_PWD`. The server is read-only unless `COLLIBRA_MCP_READ_ONLY=false`. A configuration file, when one is found, always takes precedence. See the README for the full list.

### One Shared Server

To run a single server that several people use, each signing in with their own Collibra account, see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Troubleshooting

| Problem | Solution |
|---------|----------|
| "Configuration file not found" | Make sure `config.json` exists in the working directory or your user configuration directory, set `COLLIBRA_CONFIG_PATH`, or configure one instance with `COLLIBRA_MCP_API_URL`, `COLLIBRA_MCP_API_USR` and `COLLIBRA_MCP_API_PWD` |
| "was not applied: confirm=true requires a preview_token" | Call the tool with `confirm=false` first, then repeat the same call with `confirm=true` and `preview_token` set to the `previewToken` from that preview |
| "needs technical lineage, which is not available on instance …" | The instance lacks that feature. `get_instances` with `include_capabilities=true` shows what each instance supports. |
| "that instance is read-only" | The instance has `"readOnly": true`. Remove it, or use another instance, to write. |
| "Collibra did not respond within … ms" | Raise `timeoutMs` for the instance, or narrow the request |
| "401 Unauthorized" | Check credentials in `config.json`; verify they work in the Collibra web UI |
| "Instance not found" | `instance_name` in tool calls must exactly match a `name` in `config.json` (case-sensitive) |
| "Cannot find module" | Run `npm run build` — the `dist/` folder must exist |
| MCP server not appearing | Check JSON syntax, use absolute paths, ensure Node.js is on your PATH |
| Write tools not showing up | This is expected when `"readOnly": true` — set to `false` in `config.json` to enable them |

## Try It Out

Once connected to an MCP client, try these prompts:

- *"List all asset types from my Production Collibra instance"*
- *"Search for assets with 'customer' in the name"*
- *"Show me the communities and their hierarchy"*
- *"Get the full details of asset \<id\>"*
- *"What's the business meaning of table \<id\>?"*
- *"Show me upstream lineage for this column"*
- *"Update the description for asset \<id\>"*
- Completely quit and restart Claude Desktop
- Check Claude Desktop logs

### More Help
See `docs/CLAUDE_DESKTOP_SETUP.md` for comprehensive troubleshooting.

## Security Notes

- **Never commit** config.json to git (it's already in .gitignore)
- Use service accounts when possible
- Rotate credentials regularly
- Store config.json securely
- Use HTTPS for all Collibra URLs

## Support

For detailed documentation, see:
- README.md - Overview and features
- QUICKSTART.md - Quick reference
- docs/ folder - Comprehensive guides
- CHANGES.md - What's new

Happy data governance! 🚀
