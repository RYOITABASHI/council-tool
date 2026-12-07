export const seatClass = (seat) => seat.seat_class ?? (seat.persona_id === undefined ? 'real' : 'perspective');
// PROTOCOL.md §9, PRODUCT.md §3
const nonWebQuota = { default: 10, max: 20 };
export const QUOTA_LIMITS = {
    cli: nonWebQuota,
    api: nonWebQuota,
    web: { default: 4, max: 6 },
    local: nonWebQuota,
};
export const ROUNDS = ['R0', 'R1', 'R2'];
// PROTOCOL.md §1.2 (BARRIER is an internal transition marker)
export const MEETING_STATES = [
    'CREATED', 'OPEN', 'BARRIER', 'GATE', 'SYNTHESIZING',
    'AWAITING_APPROVAL', 'APPROVED', 'REJECTED',
];
// PROTOCOL.md §4
export const RECEPTION_STATES = [
    'pending', 'transcribed_pending_attest', 'received', 'absent', 'waived',
];
// PROTOCOL.md §4.3, PRODUCT.md §3
export const ERROR_CODES = [
    'invalid_argument', 'unauthorized', 'not_found', 'invalid_state',
];
// PROTOCOL.md §4.3
export const INSPECTION_STAGES = {
    format: 0,
    authorization: 1,
    argumentValidation: 2,
    referenceExistence: 3,
    state: 4,
};
