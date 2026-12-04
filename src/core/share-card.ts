import type { SynthesisBody } from '../packet/index.js';
import { stateError, terminal } from './meeting.js';
import type { Meeting } from './model.js';
import { loadPersonaRegistry } from './personas.js';
import type { Persona } from './personas.js';
import { cliSeatKinds, isCliSeatKind, seatClass } from './types.js';
import { packetIntact } from './views.js';

export type PersonaNames = ReadonlyMap<string, Pick<Persona, 'name'>>;

export type ShareCard = {
  topic: string;
  meeting_state: 'APPROVED' | 'REJECTED';
  participants: {
    seat_id: string;
    model: string;
    persona_name?: string;
    contribution_label?: '視点提示';
  }[];
  conclusion: string;
  minority_opinion?: string;
  round_count: number;
};

function* summaryLines(texts: Iterable<string>) {
  for (const text of texts) {
    for (const raw of text.split(/[\r\n\u2028\u2029]+/u)) {
      const line = raw.trim();
      if (!line) continue;
      const characters = Array.from(line);
      yield characters.length > 120 ? characters.slice(0, 119).join('') + '…' : line;
    }
  }
}

function firstLines(texts: Iterable<string>, limit: number) {
  const lines: string[] = [];
  for (const line of summaryLines(texts)) {
    lines.push(line);
    if (lines.length === limit) break;
  }
  return lines.join('\n');
}

export function getShareCard(m: Meeting, personas?: PersonaNames): ShareCard {
  if (!terminal(m)) stateError(m);
  const synthesis = m.packets.find(p => p.version === 'current' && p.packet.header.kind === 'synthesis');
  if (!synthesis || !packetIntact(synthesis)) stateError(m);
  const { recommendation, agreements, minority_opinions } = synthesis.packet.body as SynthesisBody;

  const participatingIds = new Set(m.rounds.flatMap(round => round.rows
    .filter(row => row.state === 'received' || row.state === 'transcribed_pending_attest')
    .map(row => row.seat_id)));
  const seats = m.setup.seats.filter(seat => participatingIds.has(seat.seat_id));
  const names = personas ?? (seats.some(seat => seat.persona_id !== undefined) ? loadPersonaRegistry() : undefined);
  const participants: ShareCard['participants'] = seats.map(seat => ({
    seat_id: seat.seat_id,
    model: seat.connection === 'cli' && isCliSeatKind(seat.role) ? cliSeatKinds[seat.role] : seat.connection,
    ...(seat.persona_id === undefined ? {} : { persona_name: names?.get(seat.persona_id)?.name ?? seat.persona_id }),
    ...(seatClass(seat) === 'real' ? {} : { contribution_label: '視点提示' }),
  }));

  const conclusion = firstLines([recommendation ?? ''], 2) || firstLines(agreements, 2) ||
    '結論は記録されていません。';
  const minority_opinion = firstLines(minority_opinions.map(item => item.opinion), 1);
  return {
    topic: m.topic, meeting_state: m.state, participants, conclusion,
    ...(minority_opinion ? { minority_opinion } : {}),
    round_count: m.rounds.length,
  };
}
