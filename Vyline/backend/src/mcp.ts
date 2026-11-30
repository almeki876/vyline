import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";

// Keep application logs on stderr; stdout belongs exclusively to MCP JSON-RPC.
process.env.VYLINE_MCP = "1";

// ツール定義・実行・セッション管理の正本は ./mcp/tools.js。
// 環境変数を設定してから読み込むため、ここだけ dynamic import にする。
const { VYLINE_TOOL_DEFINITIONS, executeVylineTool, closeMcpSessions } = await import(
  "./mcp/tools.js"
);

// stdio はローカルプロセス専用なので、全アカウントを許可範囲とする。
const ALL_ACCOUNTS = ["*"];

function createServer(): McpServer {
  const server = new McpServer({ name: "vyline", version: "0.6.0-beta" });

  for (const definition of VYLINE_TOOL_DEFINITIONS) {
    server.registerTool(
      definition.name,
      {
        description: definition.description,
        inputSchema: definition.schema,
        annotations: definition.annotations,
      },
      (args) => executeVylineTool(ALL_ACCOUNTS, definition.name, args),
    );
  }

  server.server.onclose = () => {
    void closeMcpSessions();
  };
  return server;
}

const handle = serveStdio(createServer, {
  onerror: (error) => console.error("Vyline MCP transport error:", error.message),
});

process.once("SIGINT", () => {
  void handle.close().then(closeMcpSessions);
});
process.once("SIGTERM", () => {
  void handle.close().then(closeMcpSessions);
});
