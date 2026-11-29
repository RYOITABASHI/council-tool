export const answer = (record) => record.packet.header.kind === 'answer' || record.packet.header.kind === 'critique'
    ? record.packet.body : undefined;
