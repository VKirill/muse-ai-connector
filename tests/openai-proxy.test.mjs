import assert from "node:assert/strict";
import test from "node:test";
import {
  extractTurnAssistantText,
  fingerprintMessage,
  formatCompactToolsContract,
  matchSessionByPrefix,
  parseModelToolCalls,
  renderMessagesSlice,
  resolveModelSpec,
} from "../bin/muse-openai-proxy.mjs";

const SAMPLE_TOOLS = [
  {
    type: "function",
    function: {
      name: "read",
      description: "Read a local file",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "bash",
      description: "Execute a shell command",
      parameters: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      },
    },
  },
];

test("resolveModelSpec parses provider prefix and optional account pin", () => {
  assert.deepEqual(resolveModelSpec("muse/muse-spark"), {
    id: "muse-spark",
    name: "Muse/Muse Spark · Web",
    explicitAccount: null,
  });
  assert.deepEqual(resolveModelSpec("muse/muse-spark@adam-osborne75-mail-com"), {
    id: "muse-spark",
    name: "Muse/Muse Spark · Web",
    explicitAccount: "adam-osborne75-mail-com",
  });
});

test("formatCompactToolsContract explicitly forbids Muse cloud VM tools", () => {
  const contract = formatCompactToolsContract(SAMPLE_TOOLS);
  assert.match(contract, /NEVER execute commands.*cloud VM/i);
  assert.match(contract, /custom\.bb_muse_commander/);
  assert.match(contract, /- read\(path\*:string\)/);
  assert.match(contract, /- bash\(command\*:string\)/);
});

test("parseModelToolCalls parses fenced tool_calls array and single-object fallback", () => {
  const fenced = 'Checking file now:\n```json\n{"tool_calls":[{"name":"read","arguments":{"path":"src/index.ts"}}]}\n```';
  const res1 = parseModelToolCalls(fenced, SAMPLE_TOOLS);
  assert.equal(res1.kind, "tool_calls");
  assert.equal(res1.toolCalls.length, 1);
  assert.equal(res1.toolCalls[0].function.name, "read");
  assert.equal(res1.toolCalls[0].function.arguments, '{"path":"src/index.ts"}');

  const single = '```json\n{"name":"bash","arguments":{"command":"ls -la"}}\n```';
  const res2 = parseModelToolCalls(single, SAMPLE_TOOLS);
  assert.equal(res2.kind, "tool_calls");
  assert.equal(res2.toolCalls[0].function.name, "bash");
});

test("extractTurnAssistantText joins all assistant messages after last user message", () => {
  const text = extractTurnAssistantText({
    text: "Trailing note",
    history: {
      result: {
        messages: [
          { role: "user", content: "old" },
          { role: "assistant", content: "old reply" },
          { role: "user", content: "new" },
          { role: "assistant", content: "Part 1" },
          { role: "assistant", content: '```json\n{"tool_calls":[{"name":"read","arguments":{"path":"a"}}]}\n```' },
        ],
      },
    },
  });
  assert.match(text, /Part 1/);
  assert.match(text, /"tool_calls"/);
  assert.doesNotMatch(text, /old reply/);
});

test("matchSessionByPrefix matches prior conversation turns and sends only delta", () => {
  const m0 = { role: "system", content: "sys" };
  const m1 = { role: "user", content: "hello" };
  const m2 = {
    role: "assistant",
    content: null,
    tool_calls: [{ function: { name: "read", arguments: '{"path":"a.txt"}' } }],
  };
  const m3 = { role: "tool", tool_call_id: "call_1", name: "read", content: "contents" };

  const sessions = [
    {
      chatId: "chat_123",
      account: "carriew270-mail-com",
      modelId: "muse-spark",
      fingerprints: [m0, m1, m2].map(fingerprintMessage),
      at: Date.now(),
    },
  ];
  const matched = matchSessionByPrefix(sessions, [m0, m1, m2, m3], "muse-spark");
  assert.ok(matched);
  assert.equal(matched.session.chatId, "chat_123");
  assert.equal(matched.startIdx, 3);

  const delta = renderMessagesSlice([m0, m1, m2, m3], matched.startIdx, SAMPLE_TOOLS, false);
  assert.match(delta, /\[TOOL RESULT: read/);
  assert.doesNotMatch(delta, /\[SYSTEM INSTRUCTIONS\]/);
});
