/**
 * The meeting event log is authoritative: the store's ordered revisions, packets,
 * and manifest together supply the state and packet integrity evidence. Context
 * bundles, host runner status, and worker processes are derived from that log.
 */
import type { ClockSample } from './clock.js';
import { bound, findSeat } from './meeting.js';
import type { Meeting } from './model.js';
import type { Round } from './types.js';
import { fail } from './validation.js';
import { getPackets, getState, runnerEvidence, seatPacketHistory } from './views.js';

type RunnerSnapshot = ReturnType<typeof getState> & ReturnType<typeof runnerEvidence>;

type UnfinishedTask =
  | { kind: 'seat'; round: Round; seat_id: string }
  | { kind: 'open_p' | 'open_r1' | 'gate' | 'synthesis' };

function nextStep(state: RunnerSnapshot) {
  const round = state.round_states.at(-1);
  if (state.meeting_state === 'OPEN' && round?.phase === 'open') {
    const directed = state.directed?.round === round.round ? state.directed : null;
    const rows = state.reception_table.filter(row => row.round === round.round);
    const seats = state.seats.filter(seat => (!directed || directed.seat_id === seat.seat_id) &&
      rows.some(row => row.seat_id === seat.seat_id && row.state === 'pending'))
      .sort((a, b) => Number(b.optional) - Number(a.optional));
    const waive = directed ? rows.filter(row => row.seat_id !== directed.seat_id &&
      (row.state === 'pending' || row.state === 'transcribed_pending_attest')) : [];
    return { step: 'round', round: round.round, seats, directed, waive } as const;
  }
  if (state.meeting_state === 'GATE' && round?.phase === 'frozen') {
    if (round.round === 'R0') {
      const perspectives = state.seats.filter(seat => seat.seat_class !== 'real');
      if (perspectives.length) return { step: 'open_p', seats: perspectives } as const;
    }
    if (round.round === 'R0' || round.round === 'P') {
      return { step: 'open_r1', seats: state.seats.filter(seat => seat.seat_class === 'real') } as const;
    }
    if (round.round === 'R1' && state.r1Gate === null) return { step: 'gate', seats: [] } as const;
  }
  // A gate commit moves to OPEN (R2) or SYNTHESIZING in the same write.
  // A synthesis commit moves to AWAITING_APPROVAL in the same write, even after a mention.
  if (state.meeting_state === 'SYNTHESIZING') return { step: 'synthesis', seats: [] } as const;
  if (state.meeting_state === 'AWAITING_APPROVAL') return { step: 'complete', seats: [] } as const;
  return null;
}

export function continuation(state: RunnerSnapshot) {
  const step = nextStep(state);
  if (!step) fail('invalid_state', { meeting_state: state.meeting_state });
  if (step.step === 'round' && step.directed?.text === null && step.seats.length > 0) {
    fail('invalid_state', { meeting_state: state.meeting_state, round: step.round });
  }
  return step;
}

type SeatTarget = { meeting_id: string; round: Round; seat_id: string };

export function buildSeatContext(m: Meeting, principal: string, human: boolean, target: SeatTarget,
  now: ClockSample, position: number) {
  const { meeting_id, round, seat_id } = target;
  if (!bound(findSeat(m, seat_id), principal)) fail('unauthorized');

  const state = { ...getState(m, principal, human), ...runnerEvidence(m) };
  const step = nextStep(state);
  const unfinished: UnfinishedTask[] = [];
  // Without a committed resolution, an interrupted worker is the same pending
  // assignment as one that has yet to launch. Both start a fresh worker.
  if (step?.step === 'round') {
    for (const seat of step.seats) unfinished.push({ kind: 'seat', round: step.round, seat_id: seat.seat_id });
  } else if (step && step.step !== 'complete') {
    unfinished.push({ kind: step.step });
  }

  const history = seatPacketHistory(m, seat_id, round);
  const eligible = step?.step === 'round' && step.round === round && step.directed?.text !== null &&
    step.seats.some(seat => seat.seat_id === seat_id);
  // Delivery is a separate projection of this same state. Preserve the existing
  // cursor and record the receipt with the answer, as for other seat clients.
  const delivery = eligible
    ? getPackets(m, principal, human, { meeting_id, caller_seat_id: seat_id, view: 'input' }, now, position)
    : null;
  const input = delivery && 'delivery_epoch' in delivery && delivery.delivery_epoch !== undefined ? {
    packets: delivery.new_packets,
    receipt: {
      delivery_epoch: delivery.delivery_epoch,
      ack_packet_ids: delivery.new_packets.map(({ header }) => header.packet_id),
    },
    mentionText: step?.step === 'round' ? step.directed?.text ?? undefined : undefined,
  } : null;
  return { target, state, history, unfinished, input };
}
