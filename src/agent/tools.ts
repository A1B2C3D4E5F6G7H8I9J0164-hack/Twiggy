import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export interface ToolResult {
  ok: boolean;
  data: any;
  error?: { code: string; message: string };
}

export interface ToolSpec {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

/** Genie is an ordinary MCP client of the same /mcp endpoint external assistants use, with the user's own token. */
export async function connectMcp(url: string, token: string) {
  const client = new Client({ name: 'genie', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  return {
    list: async (): Promise<ToolSpec[]> => (await client.listTools()).tools as ToolSpec[],
    async call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
      const res: any = await client.callTool({ name, arguments: args });
      const text: string = res.content?.[0]?.text ?? '';
      if (res.isError) {
        let error = { code: 'TOOL_ERROR', message: text };
        try {
          error = JSON.parse(text).error ?? error;
        } catch { /* the SDK's own validation errors are plain text */ }
        return { ok: false, data: null, error };
      }
      return { ok: true, data: res.structuredContent };
    },
    close: () => client.close(),
  };
}
