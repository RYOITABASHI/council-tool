import { ERROR_CODES } from '../core/types.js';
import { record } from '../core/validation.js';
import { getSeatInput, runCli, runCliSeat } from '../drivers/index.js';
import { gateArgs, gateInstructions, synthesisArgs, synthesisInstructions } from './chair-output.js';
export const cliSeatKinds = { 'codex-cli': 'codex', 'claude-code-cli': 'claude' };
export const isCliSeatKind = (value) => typeof value === 'string' && Object.hasOwn(cliSeatKinds, value);
class RunnerError extends Error {
}
function cliSeat({ seat_id, connection, role }) {
    if (connection !== 'cli' || !isCliSeatKind(role))
        throw { code: 'seat_kind_unavailable' };
    return { seat_id, kind: cliSeatKinds[role] };
}
function stateConflict(meeting_state) {
    throw { code: 'invalid_state', detail: { meeting_state } };
}
const terminal = (state) => state === 'APPROVED' || state === 'REJECTED';
export class HostRunner {
    getCore;
    principal;
    execute;
    cliConfigs;
    active = new Set();
    states = new Map();
    constructor(getCore, principal, execute = runCli, cliConfigs = {}) {
        this.getCore = getCore;
        this.principal = principal;
        this.execute = execute;
        this.cliConfigs = cliConfigs;
    }
    cliConfig(kind) {
        return this.cliConfigs[kind] ?? { kind };
    }
    async status(meeting_id) {
        const { meeting_state } = await this.getCore().get_state(this.principal, { meeting_id });
        const current = this.states.get(meeting_id);
        if (this.active.has(meeting_id) && current?.phase === 'running')
            return current;
        if (terminal(meeting_state))
            return this.setPhase(meeting_id, 'done');
        if (current?.phase === 'error')
            return current;
        return this.setPhase(meeting_id, meeting_state === 'AWAITING_APPROVAL' ? 'awaiting_approval' : 'idle');
    }
    start(meeting_id) {
        return this.launch(meeting_id, async () => {
            const core = this.getCore();
            const state = await core.get_state(this.principal, { meeting_id });
            if (state.meeting_state !== 'CREATED')
                stateConflict(state.meeting_state);
            // Optional seats submit first so the final required submission can freeze the barrier.
            const seats = state.seats.sort((a, b) => Number(b.optional) - Number(a.optional)).map(cliSeat);
            await core.open_round(this.principal, { meeting_id, round: 'R0' });
            return () => this.initialRun(meeting_id, seats);
        });
    }
    mention(meeting_id, mention) {
        return this.launch(meeting_id, async () => {
            const core = this.getCore();
            const state = await core.get_state(this.principal, { meeting_id });
            if (state.meeting_state === 'OPEN' || terminal(state.meeting_state))
                stateConflict(state.meeting_state);
            const addressed = state.seats.find(seat => seat.seat_id === mention.seat_id);
            if (!addressed)
                throw { code: 'not_found' };
            const seat = cliSeat(addressed);
            const waived = state.seats.filter(other => other.seat_id !== seat.seat_id);
            const { round_state: { round } } = await core.open_round(this.principal, { meeting_id, mention });
            return async () => {
                for (const { seat_id } of waived) {
                    await core.waive_seat(this.principal, {
                        meeting_id, round, seat_id, reason_code: 'chair_judgment',
                        reason_note: `Human directed this round to ${seat.seat_id}.`,
                    });
                }
                await this.runRound(meeting_id, round, [seat], mention.text);
                await this.synthesize(meeting_id);
            };
        });
    }
    async launch(meeting_id, prepare) {
        if (this.active.has(meeting_id))
            throw { code: 'runner_active' };
        this.active.add(meeting_id);
        try {
            const run = await prepare();
            const started = this.setPhase(meeting_id, 'running');
            void run().then(() => this.finish(meeting_id, 'awaiting_approval'), error => this.finish(meeting_id, 'error', this.describeError(error)));
            return started;
        }
        catch (error) {
            this.active.delete(meeting_id);
            throw error;
        }
    }
    finish(meeting_id, phase, detail = null) {
        this.setPhase(meeting_id, phase, detail);
        this.active.delete(meeting_id);
    }
    setPhase(meeting_id, phase, detail = null) {
        const current = this.states.get(meeting_id);
        if (current?.phase === phase && current.detail === detail)
            return current;
        const state = { phase, detail, updated_at: new Date().toISOString() };
        this.states.set(meeting_id, state);
        return state;
    }
    describeError(error) {
        if (error instanceof RunnerError)
            return error.message;
        if (record(error) && ERROR_CODES.some(code => error.code === code))
            return `council.${error.code}`;
        return 'internal_error';
    }
    async initialRun(meeting_id, seats) {
        const core = this.getCore();
        await this.runRound(meeting_id, 'R0', seats);
        await core.open_round(this.principal, { meeting_id, round: 'R1' });
        await this.runRound(meeting_id, 'R1', seats);
        const gate = await this.chairStep(meeting_id, 'gate', gateInstructions, gateArgs, args => core.chair_gate(this.principal, args));
        if (gate.gate_decision_packet.body.result === 'fail')
            await this.runRound(meeting_id, 'R2', seats);
        await this.synthesize(meeting_id);
    }
    async runRound(meeting_id, round, seats, mentionText) {
        const core = this.getCore();
        const frozen = async () => (await core.get_state(this.principal, { meeting_id }))
            .round_states.find(candidate => candidate.round === round)?.phase === 'frozen';
        if (await frozen())
            return;
        const call = (operation, args) => {
            if (operation === 'council.get_packets' || operation === 'council.submit_answer') {
                return core.dispatch(operation, args, this.principal);
            }
            throw new RunnerError('internal_error: driver requested an unsupported council operation');
        };
        for (const { seat_id, kind } of seats) {
            const assignment = { meeting_id, round, seat_id };
            const input = await getSeatInput(assignment, call);
            const prompt = mentionText === undefined ? input.prompt :
                `Direct request from the human to @${seat_id}. Answer this request:\n${mentionText}\n\n${input.prompt}`;
            try {
                await runCliSeat({ ...assignment, prompt }, this.cliConfig(kind), call, this.execute);
            }
            catch (error) {
                if (error instanceof Error)
                    throw new RunnerError(`seat_driver_error: ${seat_id} failed in ${round}`);
                throw error;
            }
            await input.acknowledge();
        }
        // The core freezes the round synchronously when the final required seat is resolved.
        if (!(await frozen())) {
            throw new RunnerError(`barrier_not_reached: ${round} is still open`);
        }
    }
    synthesize(meeting_id) {
        return this.chairStep(meeting_id, 'synthesis', synthesisInstructions, synthesisArgs, args => this.getCore().synthesize(this.principal, args));
    }
    async chairStep(meeting_id, stage, instructions, parse, submit) {
        const { new_packets } = await this.getCore().get_packets(this.principal, {
            meeting_id, view: 'oversight', caller_seat_id: 'chair',
        });
        const packets = JSON.stringify(new_packets, null, 2);
        let reason = '';
        for (let attempt = 0; attempt < 2; attempt++) {
            const retry = reason ? `\nThe previous output was rejected. ${reason} Return corrected JSON only.` : '';
            let output;
            try {
                output = await this.execute(this.cliConfig('codex'), `${instructions}${retry}\n\n${packets}`);
            }
            catch {
                throw new RunnerError(`chair_driver_error: the ${stage} call failed`);
            }
            let args;
            try {
                args = parse(meeting_id, JSON.parse(output));
            }
            catch (error) {
                if (error instanceof SyntaxError)
                    reason = 'Expected a single JSON object.';
                else if (record(error) && error.code === 'invalid_argument')
                    reason = 'The JSON did not match the required fields.';
                else
                    throw error;
                continue;
            }
            try {
                return await submit(args);
            }
            catch (error) {
                if (stage !== 'synthesis' || !record(error) || (error.code !== 'not_found' &&
                    !(record(error.detail) && Object.hasOwn(error.detail, 'offending_materials'))))
                    throw error;
                reason = 'The synthesis cited unknown or disallowed material.';
            }
        }
        throw new RunnerError(`invalid_chair_${stage}: ${reason}`);
    }
}
