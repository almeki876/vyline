# Vyline MCP Server

最終更新: 2026-12-18

Vyline provides the same read-only MCP tools in two ways: as a local Model Context Protocol server over stdio, and as a Streamable HTTP endpoint at `/mcp` served by the Vyline backend. Both share one tool definition set; only the transport and authentication differ. MCP clients launch the stdio process; the stdio server itself does not open a network listener. See [Public API](./public-api.md#mcp-over-http) for the HTTP endpoint.

## Start

From the repository root:

```powershell
bun run mcp
```

Example MCP client configuration:

```json
{
  "mcpServers": {
    "vyline": {
      "command": "bun",
      "args": ["run", "mcp"],
      "cwd": "E:/projects/Vyline"
    }
  }
}
```

The process reads saved accounts from Vyline's local token store. It does not print tokens, passwords, or message encryption metadata. Select an `accountId` explicitly for account-specific tools.

## HTTP endpoint

The backend serves the same tools at `/mcp` (Streamable HTTP) while it runs. Requests authenticate with the same `/v1` bearer token: the token needs the `read` scope, and tools can only reach the accounts bound to that token. Requests are rate limited per token, and browser `Origin` headers are restricted to the Vyline host itself (or `VYLINE_CORS_ORIGIN`). See [Public API](./public-api.md#mcp-over-http) for details.

## Tools

| Tool | Data source | Network |
| --- | --- | --- |
| `list_accounts` | Local saved account list | No |
| `get_profile` | Selected account profile | Yes, if not cached |
| `get_contact_profile` | Selected contact | Yes, if not cached |
| `list_chats` | Selected account chat list | Yes |
| `get_chat_history` | Local SQLite by default | Only with `refresh: true` |
| `get_read_receipts` | Latest cached outgoing messages and LINE receipt state | Yes |

History page sizes are capped at 100 messages and receipt lookups at 100. History responses omit raw `contentMetadata`, which can contain encryption material or private URLs.

## Security boundary

- stdio grants the connected MCP host the same local account access as the Vyline process. Connect only MCP clients you trust.
- LINE data tools do not send messages, revoke messages, mark chats read, or change settings. Online tools may establish a session and save a refreshed local session token when the MCP process exits.
- The stdio server does not bind to a network interface. The HTTP endpoint is served separately by the backend at `/mcp` and always requires the `/v1` bearer token described above (see [Public API](./public-api.md#mcp-over-http)); it never serves unauthenticated remote requests.
- MCP protocol output uses stdout; application logs go to stderr.
- Online tools use only the explicitly selected saved account and disable background session watchers.

For an offline history read, call `get_chat_history` without `refresh`. Call `list_chats`, profile tools, or `get_read_receipts` only when a live LINE lookup is needed.
