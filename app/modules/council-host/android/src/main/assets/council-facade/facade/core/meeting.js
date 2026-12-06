import { randomUUID } from 'node:crypto';
import { packetSha } from '../packet/index.js';
import { compare, instant, iso, packetTimestamp, parseAbsolute, seconds } from './clock.js';
import { answer } from './model.js';
import { seatClass } from './types.js';
import { blank, fail, requireArgument } from './validation.js';
export const currentRound = (m) => m.rounds.at(-1);
export const findRound = (m, round) => m.rounds.find(r => r.state.round === round);
export const findPacket = (m, id) => m.packets.find(p => p.packet.header.packet_id === id);
export const findSeat = (m, id) => m.setup.seats.find(s => s.seat_id === id);
export const findRow = (r, id) => r?.rows.find(row => row.seat_id === id);
export const open = (m, r) => m.state === 'OPEN' && r !== undefined && r === currentRound(m);
export const pending = (row) => row?.state === 'pending' || row?.state === 'transcribed_pending_attest';
export const initialReceptionRows = (setup, round, directedSeatId) => setup.seats.filter(seat => seat.seat_id === directedSeatId || (seatClass(seat) !== 'real') === (round === 'P'))
    .map(({ seat_id }) => ({
    seat_id, round, state: 'pending', reason: null, current_packet_id: null, invalidated_packet_id: null,
}));
export const bound = (seat, id) => !!seat && (seat.principal === id || !!seat.driver_principals?.includes(id));
export function sameSeatBinding(before, after) {
    const oldDrivers = new Set(before.driver_principals);
    const newDrivers = new Set(after.driver_principals);
    return before.principal === after.principal && oldDrivers.size === newDrivers.size &&
        [...oldDrivers].every(driver => newDrivers.has(driver));
}
export const anySeat = (m, id) => m.setup.seats.some(s => bound(s, id));
export const policy = (s) => s.sharing_policy ?? 'share_with_confirmation';
export const ok = { status: 'ok' };
export function audit(m, when, operation, event, detail) {
    m.audit.push({ at: iso(when.wall), operation, event, ...(detail === undefined ? {} : { detail }) });
}
export function append(m, now, kind, location, body, metadata = {}) {
    // Attribution is only for notes and must be well formed; never drop it silently.
    if (Object.hasOwn(metadata, 'note') && (kind !== 'note' || !noteAttributionValid(m, metadata.note))) {
        fail('invalid_argument');
    }
    const header = { ...location, meeting_id: m.id, created_at: packetTimestamp(now.wall), kind };
    const packet_id = randomUUID();
    const packet_sha = packetSha({ header, body });
    const packet = { header: { ...header, packet_id, packet_sha }, body };
    const previous = findPacket(m, location.supersedes);
    if (previous) {
        previous.version = 'superseded';
        if (answer(previous) && previous.reception !== 'invalidated')
            previous.reception = 'superseded';
    }
    m.packets.push({
        packet: packet, seq: m.packets.length + 1, version: 'current', verification: 'not_applicable', reception: 'not_applicable',
        missing: [], ...metadata,
    });
    return packet;
}
const plain = (v) => v !== null && typeof v === 'object' &&
    (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const exactKeys = (v, keys) => Object.keys(v).length === keys.length && keys.every(key => Object.hasOwn(v, key));
/** Shape of a note's origin and addressee; the addressee must be a configured seat. */
export function noteAttributionValid(m, value) {
    if (!plain(value) || !exactKeys(value, ['origin', 'addressee']))
        return false;
    const { origin, addressee } = value;
    return plain(origin) && exactKeys(origin, ['kind', 'principal']) &&
        (origin.kind === 'human' || origin.kind === 'chair') &&
        typeof origin.principal === 'string' && origin.principal.length > 0 && !/[\uD800-\uDFFF]/u.test(origin.principal) &&
        (addressee === null || (typeof addressee === 'string' && findSeat(m, addressee) !== undefined));
}
export function stateError(m) {
    return fail('invalid_state', { meeting_state: m.state });
}
export function receptionDetail(r, row) {
    return { reception_state: row?.state ?? null, round_frozen: r?.state.phase === 'frozen' };
}
export function absence(row, fallback) {
    row.state = 'absent';
    row.reason = { code: row.invalidated_packet_id === null ? fallback : 'attest_mismatch', text: null };
}
export function missingFields(packet) {
    const claims = answer(packet)?.claims;
    if (!claims)
        return [];
    if (claims.length === 0)
        return ['claims'];
    return ['statement', 'reversal_condition'].filter(field => claims.some(claim => blank(claim[field])));
}
export function startTimeout(m, at) {
    const created = BigInt(m.created);
    m.timeoutAt = String((at > created ? at : created) + seconds(m.setup.meeting_timeout));
}
export function requiredReceptionSeats(setup) {
    return new Set(setup.seats.filter(seat => !seat.optional).map(seat => seat.seat_id));
}
export function receptionReadyToFreeze(rows, required) {
    return !rows.some(row => required.has(row.seat_id) && pending(row));
}
export function frozenReceptionSummary(m, r) {
    const required = requiredReceptionSeats(m.setup);
    // Keep the barrier open for the addressee and all explicit waivers, even for optional seats.
    if (r.directedSeatId === undefined ? !receptionReadyToFreeze(r.rows, required) : r.rows.some(pending))
        return null;
    return {
        total: r.rows.length,
        received: r.rows.filter(row => row.state === 'received').length,
        absent: r.rows.filter(row => row.state === 'absent' || row.state === 'pending').length,
        waived: r.rows.filter(row => row.state === 'waived').length,
        quorum_met: r.state.quorum === null ? null :
            r.rows.filter(row => required.has(row.seat_id) && row.state === 'received').length >= r.state.quorum,
    };
}
export function freeze(m, r, now, position) {
    const summary = frozenReceptionSummary(m, r);
    if (summary === null)
        return;
    r.state.phase = 'frozen';
    r.summary = summary;
    for (const row of r.rows) {
        const packet = findPacket(m, row.current_packet_id);
        if (row.state === 'received' && packet)
            packet.missing = missingFields(packet);
    }
    m.state = r.directedSeatId !== undefined || r.state.round === 'R2' ? 'SYNTHESIZING' : 'GATE';
    startTimeout(m, now.monotonic);
    m.timeoutOrder = position;
}
export function checkOverride(value, now) {
    if (value?.kind === 'absolute')
        requireArgument(compare(parseAbsolute(value.at), instant(now.wall)) >= 0);
}
export function startRound(m, round, override, now, position, directedSeatId) {
    const settings = m.setup.round_settings[round];
    let config = override ?? settings?.deadline;
    if (!override && config?.kind === 'absolute' && compare(parseAbsolute(config.at), instant(now.wall)) <= 0) {
        audit(m, now, 'open_round', 'skipped_saved_deadline', { round, deadline: config.at });
        config = null;
    }
    const previous = currentRound(m)?.relativeSeconds;
    if (!config && previous != null)
        config = { kind: 'relative', seconds: previous };
    let deadline = null;
    let deadline_at = null;
    if (config?.kind === 'relative') {
        deadline = instant(now.monotonic + seconds(config.seconds));
        deadline_at = iso(now.wall + seconds(config.seconds));
    }
    else if (config?.kind === 'absolute') {
        const wall = parseAbsolute(config.at);
        deadline = instant(BigInt(wall.ns) - now.wall + now.monotonic, wall.tail);
        deadline_at = config.at;
    }
    const r = {
        state: { round, phase: 'open', opened_at: iso(now.wall), deadline_at,
            quorum: round === 'P' ? null : settings?.quorum ?? m.setup.quorum ?? null },
        ...(directedSeatId === undefined ? {} : { directedSeatId }),
        deadline, relativeSeconds: config?.kind === 'relative' ? config.seconds : null, swept: false, sweepOrder: position,
        summary: null,
        rows: initialReceptionRows(m.setup, round, directedSeatId),
    };
    m.rounds.push(r);
    m.state = 'OPEN';
    startTimeout(m, now.monotonic);
    m.timeoutOrder = position;
    freeze(m, r, now, position);
    return r.state;
}
export function frozenAnswer(m, p) {
    if (!answer(p))
        return false;
    const r = findRound(m, p.packet.header.round);
    const row = findRow(r, p.packet.header.seat_id);
    return r?.state.phase === 'frozen' && row?.state === 'received' &&
        row.current_packet_id === p.packet.header.packet_id;
}
