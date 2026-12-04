import { guardStoreLinks, installXattrTestTransport } from './store-test-platform.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { expect, test, vi } from 'vitest';
import { createCore } from '../src/core/index.js';
import { createConfiguredMcpServer, createMcpServer } from '../src/mcp/server.js';
import type { CoreDispatch } from '../src/mcp/server.js';

installXattrTestTransport();
guardStoreLinks();
vi.setConfig({ testTimeout: 60_000 });

const principal = 'operator';

async function withClient(dispatch: CoreDispatch, run: (client: Client) => Promise<void>) {
  await withServer(createMcpServer(dispatch, principal), run);
}

async function withServer(server: ReturnType<typeof createMcpServer>, run: (client: Client) => Promise<void>) {
  const client = new Client({ name: 'council-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    await run(client);
  } finally {
    await client.close();
    await server.close();
  }
}

test('lists the council tools and forwards core errors unchanged', async () => {
  const error = { code: 'invalid_state', detail: { meeting_state: 'OPEN' } };
  await withClient((operation, args, caller) => {
    expect(operation).toBe('open_round');
    expect(args).toEqual({ meeting_id: 'meeting', round: 'R0' });
    expect(caller).toBe(principal);
    return error;
  }, async client => {
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name).sort()).toEqual([
      'create_meeting', 'open_round', 'submit_answer', 'submit_flash',
      'transcribe_web_seat', 'submit_attest', 'get_state', 'get_packets',
      'declare_absent', 'waive_seat', 'chair_gate', 'synthesize', 'approve',
      'get_quota', 'confirm_share', 'update_setup', 'post_message', 'get_share_card',
    ].map(name => `council.${name}`).sort());

    expect(await client.callTool({
      name: 'council.open_round',
      arguments: { meeting_id: 'meeting', round: 'R0' },
    })).toMatchObject({
      isError: true,
      structuredContent: error,
      content: [{ type: 'text', text: JSON.stringify(error) }],
    });
  });
});

test('runs CLI perspective seats through MCP and shares the approved summary on request', async () => {
  const home = await mkdtemp(join(tmpdir(), 'council-mcp-persona-'));
  const prompts: string[] = [];
  const server = createConfiguredMcpServer({
    COUNCIL_HOME: home,
    COUNCIL_PRINCIPAL: principal,
    COUNCIL_HUMAN_PRINCIPALS: principal,
  }, {
    runCli: async (_config, prompt) => {
      prompts.push(prompt);
      if (prompt.startsWith('Chair gate.')) return '{"result":"pass"}';
      if (prompt.startsWith('Chair synthesis.')) return JSON.stringify({
        agreements: [], minority_opinions: [], reversal_conditions: [],
        recommendation: 'Test one landing-page promise first.',
        cited_materials: [], unverified_items: [], missing_records: [],
      });
      if (prompt.includes('ラウンド: P / 席: lens')) return 'Perspective answer marker';
      return 'Regular answer marker';
    },
  });
  try {
    await withServer(server, async client => {
      const seat = (seat_id: string) => ({
        seat_id, principal: `agent:${seat_id}`, connection: 'cli',
        role: 'codex-cli', driver_principals: [principal],
      });
      const args = {
        topic: 'What product assumption should we test first?',
        chair: { principal },
        seats: [seat('reviewer'), { ...seat('lens'), persona_id: 'jobs' }],
      };
      const { tools } = await client.listTools();
      expect(tools.map(tool => tool.name)).toContain('council.run_meeting');
      const cardTool = tools.find(tool => tool.name === 'council.get_share_card');
      expect(cardTool).toBeDefined();
      const validateCardArgs = new AjvJsonSchemaValidator().getValidator(cardTool!.inputSchema);
      expect(validateCardArgs({ meeting_id: 'meeting' })).toMatchObject({ valid: true });
      expect(validateCardArgs({})).toMatchObject({ valid: false });
      expect(validateCardArgs({ meeting_id: 'meeting', topic: 'override' })).toMatchObject({ valid: false });
      const createSchema = tools.find(tool => tool.name === 'council.create_meeting')!;
      expect(new AjvJsonSchemaValidator().getValidator(createSchema.inputSchema)(args)).toMatchObject({ valid: true });
      const unknown = await client.callTool({
        name: 'council.create_meeting',
        arguments: { ...args, seats: [seat('reviewer'), { ...seat('lens'), persona_id: 'unknown' }] },
      });
      expect(unknown).toMatchObject({
        isError: true, structuredContent: { code: 'invalid_argument', detail: { persona_id: 'unknown' } },
      });
      const created = await client.callTool({ name: 'council.create_meeting', arguments: args });
      expect(created.isError).not.toBe(true);
      const { meeting_id } = created.structuredContent as { meeting_id: string };
      const callCard = () => client.callTool({ name: 'council.get_share_card', arguments: { meeting_id } });
      expect(await client.callTool({
        name: 'council.get_share_card', arguments: { meeting_id, topic: 'override' },
      })).toMatchObject({ isError: true, structuredContent: { code: 'invalid_argument' } });
      expect(await callCard()).toMatchObject({
        isError: true, structuredContent: { code: 'invalid_state', detail: { meeting_state: 'CREATED' } },
      });
      const run = await client.callTool({ name: 'council.run_meeting', arguments: { meeting_id } });
      expect(run.structuredContent).toMatchObject({ runner: { phase: 'running' } });
      await vi.waitFor(async () => {
        const state = await client.callTool({ name: 'council.get_state', arguments: { meeting_id } });
        expect(state.structuredContent).toMatchObject({
          meeting_state: 'AWAITING_APPROVAL',
          perspective_contributions: [expect.objectContaining({
            seat_class: 'perspective', seat_id: 'lens', persona_id: 'jobs', round: 'P',
            packet_id: expect.any(String), body: 'Perspective answer marker',
          })],
          runner: { phase: 'awaiting_approval' },
        });
      }, { timeout: 30000 });
      const perspectivePrompt = prompts.find(prompt => prompt.includes('ラウンド: P / 席: lens'))!;
      expect(perspectivePrompt).toMatch(/Steve Jobs|スティーブ・ジョブズ/i);
      expect(perspectivePrompt).toContain('Regular answer marker');
      const gatePrompt = prompts.find(prompt => prompt.startsWith('Chair gate.'))!;
      expect(gatePrompt).not.toContain('Perspective answer marker');
      const synthesisPrompt = prompts.find(prompt => prompt.startsWith('Chair synthesis.'))!;
      expect(synthesisPrompt).toContain('Regular answer marker');
      expect(synthesisPrompt).not.toContain('Perspective answer marker');
      expect(await callCard()).toMatchObject({
        isError: true, structuredContent: { code: 'invalid_state', detail: { meeting_state: 'AWAITING_APPROVAL' } },
      });
      const approved = await client.callTool({
        name: 'council.approve', arguments: { meeting_id, decision: 'approve' },
      });
      expect(approved.structuredContent).toMatchObject({ meeting_state: 'APPROVED' });
      expect(approved.structuredContent).not.toHaveProperty('conclusion');
      const callsBeforeShare = prompts.length;
      const card = await callCard();
      expect(card.isError).not.toBe(true);
      expect(card.structuredContent).toMatchObject({
        topic: args.topic,
        conclusion: 'Test one landing-page promise first.',
        round_count: 3,
        participants: expect.arrayContaining([
          expect.objectContaining({ seat_id: 'reviewer', model: 'codex' }),
          expect.objectContaining({
            seat_id: 'lens', model: 'codex', persona_name: 'スティーブ・ジョブズ', contribution_label: '視点提示',
          }),
        ]),
      });
      expect(card.content).toEqual([{ type: 'text', text: JSON.stringify(card.structuredContent) }]);
      expect(JSON.stringify(card)).not.toMatch(/(?:Perspective|Regular) answer marker/);
      expect(await callCard()).toEqual(card);
      expect(prompts).toHaveLength(callsBeforeShare);
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('creates a meeting and opens R0 with the real core', async () => {
  const home = await mkdtemp(join(tmpdir(), 'council-mcp-'));
  const core = createCore({ home, isHuman: id => id === 'human:participant' });
  try {
    await withClient(core.dispatch, async client => {
      const created = await client.callTool({
        name: 'council.create_meeting',
        arguments: {
          topic: 'Smoke test',
          chair: { principal },
          seats: [{ seat_id: 'reviewer', principal: 'reviewer-agent', connection: 'cli' }],
          human_participants: ['human:participant'],
        },
      });
      expect(created.structuredContent).toMatchObject({ status: 'ok', meeting_id: expect.any(String) });
      expect(created.isError).not.toBe(true);

      const opened = await client.callTool({
        name: 'council.open_round',
        arguments: { meeting_id: (created.structuredContent as { meeting_id: string }).meeting_id, round: 'R0' },
      });
      expect(opened.isError).not.toBe(true);
      expect(opened.structuredContent).toMatchObject({
        status: 'ok',
        round_state: {
          round: 'R0', phase: 'open', opened_at: expect.any(String), deadline_at: null, quorum: null,
        },
      });
    });
  } finally {
    core.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('advertises the optional synthesis fields accepted for core normalization', async () => {
  await withClient(() => ({}), async client => {
    const { tools } = await client.listTools();
    const schema = tools.find(tool => tool.name === 'council.synthesize')!.inputSchema;
    const validate = new AjvJsonSchemaValidator().getValidator(schema);
    const body = {
      agreements: [], minority_opinions: [], reversal_conditions: [], recommendation: null, cited_materials: [],
      unverified_items: [null, false, { unexpected: 'field' }],
      missing_records: ['bad', 42],
      reception_summary: { ignored: true },
    };
    expect(validate({ meeting_id: 'meeting', body })).toMatchObject({ valid: true });
    expect(validate({ meeting_id: 'meeting', body: { ...body, missing_records: null } })).toMatchObject({ valid: false });
    expect(validate({ meeting_id: 'meeting', body: { ...body, agreements: [false] } })).toMatchObject({ valid: false });
  });
});
