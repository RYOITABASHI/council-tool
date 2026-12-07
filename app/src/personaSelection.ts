import type { CreateMeetingRequest, CreateMeetingSeat, CreateRealSeat } from './types';

export const MIN_PERSPECTIVE_SEATS = 2;
export const MAX_PERSPECTIVE_SEATS = 3;

export function togglePersona(selected: string[], personaId: string): string[] {
  if (selected.includes(personaId)) return selected.filter(id => id !== personaId);
  if (selected.length >= MAX_PERSPECTIVE_SEATS) return selected;
  return [...selected, personaId];
}

export function buildMeetingRequest(
  topic: string, realSeats: CreateRealSeat[], personaIds: string[], reason: string,
  runner: 'codex-cli' | 'claude-code-cli' | undefined,
): CreateMeetingRequest | undefined {
  if (!topic || realSeats.length === 0) return undefined;
  if (personaIds.length === 0) return { topic, seats: realSeats };
  if (!runner || personaIds.length < MIN_PERSPECTIVE_SEATS || personaIds.length > MAX_PERSPECTIVE_SEATS ||
      new Set(personaIds).size !== personaIds.length) return undefined;

  const perspectives: CreateMeetingSeat[] = personaIds.map(personaId => ({
    seat_id: `persona-${personaId}`,
    kind: runner,
    seat_class: 'perspective',
    persona_id: personaId,
  }));
  const trimmedReason = reason.trim();
  return {
    topic,
    seats: [...realSeats, ...perspectives],
    ...(trimmedReason ? { persona_selection_reason: trimmedReason } : {}),
  };
}
