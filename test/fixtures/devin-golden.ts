// The messages to the Devin program and the replies of its bridge. Keep these literals independent of the source.
export const devinGolden = {
  textFrames: `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{},"clientInfo":{"name":"Subswitch","version":"<version>"}}}
{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"<state>/devin/<port>/<id>/cwd","mcpServers":[{"type":"http","name":"ss<bridge>","url":"http://127.0.0.1:<port>/__subswitch/devin/mcp","headers":[{"name":"x-subswitch-capability","value":"<secret>"}]}]}}
{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"fake-account","prompt":[{"type":"text","text":"Tools of this session:\\nNo tool is available. Reply with text only.\\nYour own tools for files, search, shell, web, tasks and subagents are off in this session. Do not call them.\\n\\nThe following JSON lines contain the conversation history in order.\\n{\\"role\\":\\"user\\",\\"type\\":\\"text\\",\\"text\\":\\"hello\\"}"}]}}
`,

  toolFrames: `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{},"clientInfo":{"name":"Subswitch","version":"<version>"}}}
{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"<state>/devin/<port>/<id>/cwd","mcpServers":[{"type":"http","name":"ss<bridge>","url":"http://127.0.0.1:<port>/__subswitch/devin/mcp","headers":[{"name":"x-subswitch-capability","value":"<secret>"}]}]}}
{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"fake-account","prompt":[{"type":"text","text":"Tools of this session:\\nOnly the tools in this list work:\\nRead\\nWrite\\nFirst call mcp_list_tools to learn the input of each tool.\\nCall each tool with mcp_call_tool. Each call must have server_name \\"ss<bridge>\\" and tool_name, for example \\"Read\\".\\nSend only one tool call in each reply, also if the text below asks for calls together. Calls that you send together fail.\\nYour own tools for files, search, shell, web, tasks and subagents are off in this session. Do not call them.\\n\\nThe following JSON lines contain the conversation history in order.\\n{\\"role\\":\\"user\\",\\"type\\":\\"text\\",\\"text\\":\\"hello\\"}"}]}}
{"jsonrpc":"2.0","id":"permit-1","result":{"outcome":{"outcome":"selected","optionId":"once"}}}
`,

  toolBridgeReplies: `{"jsonrpc":"2.0","id":1,"error":{"code":-32600,"message":"Invalid request"}}
{"jsonrpc":"2.0","id":2,"result":{"protocolVersion":"2025-11-25","capabilities":{"tools":{}},"serverInfo":{"name":"ss<bridge>","version":"<version>"}}}
{"jsonrpc":"2.0","id":21,"result":{"isError":false,"content":[{"type":"text","text":"Read"}]}}
{"jsonrpc":"2.0","id":22,"result":{"isError":false,"content":[{"type":"text","text":"Write"}]}}
{"jsonrpc":"2.0","id":23,"result":{"isError":false,"content":[{"type":"text","text":"Read"}]}}
`,

  cancelFrames: `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{},"clientInfo":{"name":"Subswitch","version":"<version>"}}}
{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"<state>/devin/<port>/<id>/cwd","mcpServers":[{"type":"http","name":"ss<bridge>","url":"http://127.0.0.1:<port>/__subswitch/devin/mcp","headers":[{"name":"x-subswitch-capability","value":"<secret>"}]}]}}
{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"fake-account","prompt":[{"type":"text","text":"Tools of this session:\\nNo tool is available. Reply with text only.\\nYour own tools for files, search, shell, web, tasks and subagents are off in this session. Do not call them.\\n\\nThe following JSON lines contain the conversation history in order.\\n{\\"role\\":\\"user\\",\\"type\\":\\"text\\",\\"text\\":\\"hello\\"}"}]}}
{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"fake-account"}}
`,
};
