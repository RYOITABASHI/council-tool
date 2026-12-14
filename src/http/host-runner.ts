import { continuation } from '../core/context-bundle.js';
import type { Core } from '../core/index.js';
import { ERROR_CODES } from '../core/types.js';
import type { MeetingState, Round } from '../core/types.js';
import { record } from '../core/validation.js';
import { CliExecutionError, formatSeatPrompt, runCli, runCliSeat } from '../drivers/index.js';
import type { CliSeatConfig, ToolCaller } from '../drivers/index.js';
import { runHttpSeat } from '../drivers/openai-compatible.js';
import type { HttpSeatConfig, HttpSeatKind } from '../drivers/openai-compatible.js';
import { gateArgs, gateInstructions, synthesisArgs, synthesisInstructions } from './chair-output.js';

export { continuation };

export const cliSeatKinds = { 'codex-cli': 'codex', 'claude-code-cli': 'claude' } as const;
export const isCliSeatKind = (value: unknown): value is keyof typeof cliSeatKinds =>
  typeof value === 'string' && Object.hasOwn(cliSeatKinds, value);

type Phase = 'idle' | 'running' | 'awaiting_approval' | 'interrupted' | 'error' | 'done';
type RunnerState = { phase: Phase; detail: string | null; updated_at: string };
type Snapshot = Awaited<ReturnType<Core['get_state']>>;
type MeetingSeat = Snapshot['seats'][number];
type RunnerSeat = { seat_id: string; kind: CliSeatConfig['kind'] | HttpSeatKind };
type Mention = { seat_id: string; text: string };
type RunnerOptions = {
  seatPromptPrefix?: (seat: MeetingSeat) => string;
  chairKind?: CliSeatConfig['kind'];
  httpConfigs?: Partial<Record<HttpSeatKind, HttpSeatConfig>>;
  httpExecute?: (config: HttpSeatConfig, prompt: string) => Promise<string>;
};

class RunnerError extends Error {}

function stateConflict(meeting_state: MeetingState): never {
  throw { code: 'invalid_state', detail: { meeting_state } };
}

const terminal = (state: MeetingState) => state === 'APPROVED' || state === 'REJECTED';

const inPipeline = (state: MeetingState) =>
  state === 'OPEN' || state === 'GATE' || state === 'SYNTHESIZING';

export class HostRunner {
  private readonly active = new Set<string>();
  private readonly deleting = new Set<string>();
  private readonly states = new Map<string, RunnerState>();
  private readonly lastErrors = new Map<string, string>();

  constructor(
    private readonly getCore: () => Core,
    private readonly principal: string,
    private readonly execute = runCli,
    private readonly cliConfigs: Partial<Record<CliSeatConfig['kind'], CliSeatConfig>> = {},
    private readonly options: RunnerOptions = {},
  ) {}

  private cliConfig(kind: CliSeatConfig['kind']): CliSeatConfig {
    return this.cliConfigs[kind] ?? { kind };
  }

  /**
   * Resolve a meeting seat to the driver that can execute it. The dispatch
   * key is the seat's connection method: "cli" seats map through their role
   * to a CLI kind, while "api" / "local" seats run through the
   * OpenAI-compatible HTTP driver when (and only when) that kind is
   * configured on this host. Anything else is seat_kind_unavailable.
   */
  private seatFor({ seat_id, connection, role }: MeetingSeat): RunnerSeat {
    if (connection === 'cli' && isCliSeatKind(role)) return { seat_id, kind: cliSeatKinds[role] };
    if ((connection === 'api' || connection === 'local') && this.options.httpConfigs?.[connection]) {
      return { seat_id, kind: connection };
    }
    throw { code: 'seat_kind_unavailable' };
  }

  hasStatus(meeting_id: string): boolean {
    return this.states.has(meeting_id);
  }

  async status(meeting_id: string, snapshot?: Snapshot) {
    const state = snapshot ?? await this.getCore().get_state(this.principal, { meeting_id });
    return this.classify(meeting_id, state);
  }

  async deleteMeeting(meeting_id: string) {
    // Reserve the ID before waiting on the core so no runner can launch during deletion.
    if (this.active.has(meeting_id)) throw { code: 'runner_active' };
    if (this.deleting.has(meeting_id)) throw { code: 'not_found' };
    this.deleting.add(meeting_id);
    try {
      const result = await this.getCore().deleteMeeting(this.principal, meeting_id);
      this.states.delete(meeting_id);
      this.lastErrors.delete(meeting_id);
      return result;
    } finally {
      this.deleting.delete(meeting_id);
    }
  }

  async reconcile(meetingIds: Iterable<string>) {
    for (const meeting_id of meetingIds) {
      if (this.active.has(meeting_id)) continue;
      try {
        const state = await this.getCore().snapshotState(this.principal, { meeting_id });
        if (!this.active.has(meeting_id)) this.classify(meeting_id, state);
      } catch (error) {
        if (!record(error) || error.code !== 'unauthorized') throw error;
      }
    }
  }

  private classify(meeting_id: string, { meeting_state, round_states }: Snapshot) {
    if (this.active.has(meeting_id)) return this.setPhase(meeting_id, 'running');
    if (terminal(meeting_state)) return this.setPhase(meeting_id, 'done');
    if (meeting_state === 'AWAITING_APPROVAL') return this.setPhase(meeting_id, 'awaiting_approval');
    if (inPipeline(meeting_state)) {
      const round = round_states.at(-1);
      const detail = round ? `${meeting_state} (${round.round} ${round.phase})` : meeting_state;
      const lastError = this.lastErrors.get(meeting_id);
      return this.setPhase(meeting_id, 'interrupted', lastError ? `${detail} | Last error: ${lastError}` : detail);
    }
    return this.setPhase(meeting_id, 'idle');
  }

  start(meeting_id: string) {
    return this.launch(meeting_id, async () => {
      const core = this.getCore();
      const state = await core.get_state(this.principal, { meeting_id });
      if (state.meeting_state !== 'CREATED') stateConflict(state.meeting_state);
      state.seats.forEach(seat => {
        this.seatFor(seat);
        this.options.seatPromptPrefix?.(seat);
      });
      await core.open_round(this.principal, { meeting_id, round: 'R0' });
      return () => this.continueRun(meeting_id);
    });
  }

  async mention(meeting_id: string, mention: Mention) {
    let notePacketId: string | undefined;
    const runner = await this.launch(meeting_id, async () => {
      const core = this.getCore();
      const state = await core.get_state(this.principal, { meeting_id });
      if (state.meeting_state === 'OPEN' || terminal(state.meeting_state)) stateConflict(state.meeting_state);
      const addressed = state.seats.find(seat => seat.seat_id === mention.seat_id);
      if (!addressed) throw { code: 'not_found' };
      this.seatFor(addressed);
      // The facade mention route records the note as the human's, addressed to the seat.
      // The committed note's packet_id rides back in the response so the app can anchor
      // on exactly this note instead of re-identifying it in refreshed packets.
      ({ packet_id: notePacketId } = await core.openHumanMention(this.principal, { meeting_id, mention }));
      return () => this.continueRun(meeting_id);
    });
    return { runner, packet_id: notePacketId! };
  }

  resume(meeting_id: string) {
    return this.launch(meeting_id, async () => {
      const core = this.getCore();
      const { meeting_state } = await core.snapshotState(this.principal, { meeting_id });
      if (!inPipeline(meeting_state)) stateConflict(meeting_state);
      const state = await core.getRunnerState(this.principal, { meeting_id });
      if (!inPipeline(state.meeting_state)) stateConflict(state.meeting_state);
      const plan = continuation(state);
      plan.seats.forEach(seat => this.seatFor(seat));
      // R1 is mandatory after an undirected R0, with fresh assignments for every seat.
      if (plan.step === 'round' && plan.round === 'R0' && !plan.directed) {
        state.seats.forEach(seat => this.seatFor(seat));
      }
      return () => this.continueRun(meeting_id);
    });
  }

  private async launch(meeting_id: string, prepare: () => Promise<() => Promise<void>>) {
    if (this.active.has(meeting_id)) throw { code: 'runner_active' };
    if (this.deleting.has(meeting_id)) throw { code: 'not_found' };
    this.active.add(meeting_id);
    try {
      const run = await prepare();
      this.lastErrors.delete(meeting_id);
      const started = this.setPhase(meeting_id, 'running');
      void run().then(
        () => this.finish(meeting_id, 'awaiting_approval'),
        error => this.finish(meeting_id, 'error', this.describeError(error)),
      );
      return started;
    } catch (error) {
      this.active.delete(meeting_id);
      throw error;
    }
  }

  private finish(meeting_id: string, phase: 'awaiting_approval' | 'error', detail: string | null = null) {
    if (phase === 'error' && detail !== null) this.lastErrors.set(meeting_id, detail);
    this.setPhase(meeting_id, phase, detail);
    this.active.delete(meeting_id);
  }

  private setPhase(meeting_id: string, phase: Phase, detail: string | null = null): RunnerState {
    const current = this.states.get(meeting_id);
    if (current?.phase === phase && current.detail === detail) return current;
    const state = { phase, detail, updated_at: new Date().toISOString() };
    this.states.set(meeting_id, state);
    return state;
  }

  private describeError(error: unknown) {
    if (error instanceof RunnerError) return error.message;
    if (record(error) && ERROR_CODES.some(code => error.code === code)) return `council.${error.code}`;
    return 'internal_error';
  }

  private async continueRun(meeting_id: string) {
    const core = this.getCore();
    for (;;) {
      const plan = continuation(await core.getRunnerState(this.principal, { meeting_id }));
      switch (plan.step) {
        case 'complete':
          return;
        case 'open_p':
          await core.open_round(this.principal, { meeting_id, round: 'P' });
          break;
        case 'open_r1':
          await core.open_round(this.principal, { meeting_id, round: 'R1' });
          break;
        case 'gate':
          await this.chairStep(meeting_id, 'gate', gateInstructions, gateArgs,
            args => core.chair_gate(this.principal, args));
          break;
        case 'synthesis':
          await this.synthesize(meeting_id);
          break;
        case 'round': {
          const seats = plan.seats.map(seat => this.seatFor(seat));
          for (const { seat_id } of plan.waive) {
            await core.waive_seat(this.principal, {
              meeting_id, round: plan.round, seat_id, reason_code: 'chair_judgment',
              reason_note: `Human directed this round to ${plan.directed!.seat_id}.`,
            });
          }
          await this.runRound(meeting_id, plan.round, seats);
          break;
        }
      }
    }
  }

  private async runRound(meeting_id: string, round: Round, seats: RunnerSeat[]) {
    const core = this.getCore();
    const state = () => core.get_state(this.principal, { meeting_id });
    const frozen = (snapshot: Snapshot) =>
      snapshot.round_states.find(candidate => candidate.round === round)?.phase === 'frozen';
    const pending = (snapshot: Snapshot, seatId: string) => snapshot.reception_table.some(row =>
      row.round === round && row.seat_id === seatId && row.state === 'pending');
    if (frozen(await state())) return;
    for (const { seat_id, kind } of seats) {
      const snapshot = await state();
      if (frozen(snapshot)) break;
      if (!pending(snapshot, seat_id)) continue;
      const assignment = { meeting_id, round, seat_id };
      const { input } = await core.getSeatContext(this.principal, assignment, 'deliver');
      if (!input) continue;
      const ready = await state();
      if (frozen(ready)) break;
      if (!pending(ready, seat_id)) continue;
      const submit: ToolCaller = (operation, args) => {
        if (operation === 'council.submit_answer') return core.submitAnswerWithInput(this.principal, args, input.receipt);
        throw new RunnerError('internal_error: driver requested an unsupported council operation');
      };
      const seatPrompt = formatSeatPrompt(assignment, input.packets);
      const body = input.mentionText === undefined ? seatPrompt :
        `Direct request from the human to @${seat_id}. Answer this request:\n${input.mentionText}\n\n${seatPrompt}`;
      const seat = ready.seats.find(candidate => candidate.seat_id === seat_id)!;
      const prefix = round === 'R1' && ready.round_states.some(roundState => roundState.round === 'P')
        ? 'R0 の初期見解から変更した点とその理由を明記してください。変更がない場合はその旨を明記してください。'
        : this.options.seatPromptPrefix?.(seat);
      const prompt = prefix ? `${prefix}\n\n${body}` : body;
      try {
        if (kind === 'api' || kind === 'local') {
          const httpConfig = this.options.httpConfigs?.[kind];
          if (!httpConfig) throw { code: 'seat_kind_unavailable' };
          await runHttpSeat({ ...assignment, prompt }, httpConfig, submit, this.options.httpExecute);
        } else {
          await runCliSeat({ ...assignment, prompt }, this.cliConfig(kind), submit, this.execute);
        }
      } catch (error) {
        if (error instanceof CliExecutionError) {
          const failed = await state();
          if (!frozen(failed) && pending(failed, seat_id)) {
            const waiver = {
              ...assignment, reason_code: error.disposition, reason_note: error.message.slice(0, 200),
            };
            try {
              await core.waive_seat(this.principal, waiver);
            } catch (waiveError) {
              if (!record(waiveError) || waiveError.code !== 'invalid_state') throw waiveError;
              if (frozen(await state())) break;
            }
          }
          continue;
        }
        if (error instanceof Error) throw new RunnerError(`seat_driver_error: ${seat_id} failed in ${round}`);
        throw error;
      }
    }
    // The core freezes the round synchronously when the final required seat is resolved.
    if (!frozen(await state())) {
      throw new RunnerError(`barrier_not_reached: ${round} is still open`);
    }
  }

  private synthesize(meeting_id: string) {
    return this.chairStep(meeting_id, 'synthesis', synthesisInstructions, synthesisArgs,
      args => this.getCore().synthesize(this.principal, args));
  }

  private async chairStep<Input, Result>(meeting_id: string, stage: 'gate' | 'synthesis', instructions: string,
    parse: (meeting_id: string, value: unknown) => Input, submit: (args: Input) => Promise<Result>) {
    const new_packets = await this.getCore().getSynthesisPackets(this.principal, { meeting_id });
    const packets = JSON.stringify(new_packets, null, 2);
    let reason = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      const retry = reason ? `\nThe previous output was rejected. ${reason} Return corrected JSON only.` : '';
      let output: string;
      try {
        output = await this.execute(this.cliConfig(this.options.chairKind ?? 'codex'), `${instructions}${retry}\n\n${packets}`);
      } catch (error) {
        if (error instanceof CliExecutionError) {
          throw new RunnerError(`chair_driver_error: the ${stage} call failed (${error.disposition}: ${error.message})`);
        }
        throw new RunnerError(`chair_driver_error: the ${stage} call failed`);
      }
      let args: Input;
      try {
        args = parse(meeting_id, JSON.parse(output));
      } catch (error) {
        if (error instanceof SyntaxError) reason = 'Expected a single JSON object.';
        else if (record(error) && error.code === 'invalid_argument') reason = 'The JSON did not match the required fields.';
        else throw error;
        continue;
      }
      try {
        return await submit(args);
      } catch (error) {
        if (stage !== 'synthesis' || !record(error) || (error.code !== 'not_found' &&
            !(record(error.detail) && Object.hasOwn(error.detail, 'offending_materials')))) throw error;
        reason = 'The synthesis cited unknown or disallowed material.';
      }
    }
    throw new RunnerError(`invalid_chair_${stage}: ${reason}`);
  }
}
