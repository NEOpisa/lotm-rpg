// Modelo de estado da sessão e redutor determinístico de eventos.
// Compartilhado entre o Durable Object (autoridade) e o frontend (réplica).
// Regra: o estado só muda aplicando eventos em ordem de seq. Assim,
// checkpoint + eventos posteriores sempre reproduzem o mesmo estado.

export type Role = 'master' | 'player';
export type Rarity = 'common' | 'rare' | 'artifact';
export type Visibility = 'all' | 'master';

export interface Character {
  id: string;
  ownerId: string | null;
  name: string;
  pathway: string;
  sequence: number; // 9 (mais baixa) .. 0 (mais alta)
  attributes: Record<string, number>;
  hp: number;
  maxHp: number;
  sanity: number;
  maxSanity: number;
  publicNotes: string;
  version: number;
  updatedSeq: number;
}

export interface Item {
  id: string;
  characterId: string;
  name: string;
  quantity: number;
  rarity: Rarity;
  updatedSeq: number;
}

export interface LogEntry {
  id: string;
  authorId: string | null;
  body: string;
  seq: number;
}

export interface MasterNote {
  id: string;
  characterId: string | null;
  body: string;
  seq: number;
}

export interface SessionState {
  campaignId: string;
  seq: number;
  characters: Record<string, Character>;
  items: Record<string, Item>;
  log: LogEntry[];
  /** Somente no estado do servidor e na réplica do mestre. Jogadores recebem sempre []. */
  masterNotes: MasterNote[];
}

export const LOG_LIMIT_IN_STATE = 200;
export const MASTER_NOTES_LIMIT_IN_STATE = 500;

export function emptyState(campaignId: string): SessionState {
  return { campaignId, seq: 0, characters: {}, items: {}, log: [], masterNotes: [] };
}

// ------------------------- Eventos de domínio -------------------------

export type DomainEvent =
  | { type: 'character.created'; payload: { character: Omit<Character, 'version' | 'updatedSeq'> } }
  | {
      type: 'character.updated';
      payload: {
        characterId: string;
        changes: Partial<Pick<Character, 'hp' | 'sanity' | 'publicNotes' | 'name' | 'pathway' | 'attributes' | 'maxHp' | 'maxSanity'>>;
      };
    }
  | { type: 'character.sequence_changed'; payload: { characterId: string; from: number; to: number } }
  | { type: 'item.added'; payload: { item: Omit<Item, 'updatedSeq'> } }
  | { type: 'item.consumed'; payload: { itemId: string; characterId: string; quantity: number } }
  | {
      type: 'item.transferred';
      payload: { itemId: string; fromCharacterId: string; toCharacterId: string; quantity: number; newItemId: string | null };
    }
  | { type: 'log.added'; payload: { entry: Omit<LogEntry, 'seq'> } }
  | { type: 'master.note_added'; payload: { note: Omit<MasterNote, 'seq'> } };

export type EventType = DomainEvent['type'];

/** Envelope versionado e ordenado de um evento da campanha. */
export type CampaignEvent = DomainEvent & {
  v: 1;
  seq: number;
  eventId: string;
  actionId: string;
  campaignId: string;
  actorId: string | null;
  visibility: Visibility;
  ts: number;
};

export function visibilityOf(type: EventType): Visibility {
  return type === 'master.note_added' ? 'master' : 'all';
}

function bump(c: Character, seq: number): Character {
  return { ...c, version: c.version + 1, updatedSeq: seq };
}

/**
 * Aplica um evento (puro; não muta a entrada). Lança erro se o evento não
 * for o próximo da sequência — nunca se aplica evento fora de ordem.
 */
export function applyEvent(state: SessionState, ev: CampaignEvent): SessionState {
  if (ev.seq !== state.seq + 1) {
    throw new Error(`out_of_order: state.seq=${state.seq} event.seq=${ev.seq}`);
  }
  const s: SessionState = {
    ...state,
    seq: ev.seq,
    characters: { ...state.characters },
    items: { ...state.items },
  };
  switch (ev.type) {
    case 'character.created': {
      const c = ev.payload.character;
      s.characters[c.id] = { ...c, attributes: { ...c.attributes }, version: 1, updatedSeq: ev.seq };
      break;
    }
    case 'character.updated': {
      const c = s.characters[ev.payload.characterId];
      if (!c) throw new Error('unknown_character');
      s.characters[c.id] = bump({ ...c, ...ev.payload.changes }, ev.seq);
      break;
    }
    case 'character.sequence_changed': {
      const c = s.characters[ev.payload.characterId];
      if (!c) throw new Error('unknown_character');
      s.characters[c.id] = bump({ ...c, sequence: ev.payload.to }, ev.seq);
      break;
    }
    case 'item.added': {
      s.items[ev.payload.item.id] = { ...ev.payload.item, updatedSeq: ev.seq };
      break;
    }
    case 'item.consumed': {
      const it = s.items[ev.payload.itemId];
      if (!it) throw new Error('unknown_item');
      const remaining = it.quantity - ev.payload.quantity;
      if (remaining < 0) throw new Error('negative_quantity');
      if (remaining === 0) delete s.items[it.id];
      else s.items[it.id] = { ...it, quantity: remaining, updatedSeq: ev.seq };
      break;
    }
    case 'item.transferred': {
      const it = s.items[ev.payload.itemId];
      if (!it) throw new Error('unknown_item');
      const { quantity, toCharacterId, newItemId } = ev.payload;
      if (quantity === it.quantity || newItemId === null) {
        s.items[it.id] = { ...it, characterId: toCharacterId, updatedSeq: ev.seq };
      } else {
        s.items[it.id] = { ...it, quantity: it.quantity - quantity, updatedSeq: ev.seq };
        s.items[newItemId] = { ...it, id: newItemId, characterId: toCharacterId, quantity, updatedSeq: ev.seq };
      }
      break;
    }
    case 'log.added': {
      s.log = [...state.log, { ...ev.payload.entry, seq: ev.seq }].slice(-LOG_LIMIT_IN_STATE);
      break;
    }
    case 'master.note_added': {
      s.masterNotes = [...state.masterNotes, { ...ev.payload.note, seq: ev.seq }].slice(-MASTER_NOTES_LIMIT_IN_STATE);
      break;
    }
  }
  return s;
}

/** Avança apenas o número de sequência (evento invisível para este cliente). */
export function applyTick(state: SessionState, seq: number): SessionState {
  if (seq !== state.seq + 1) throw new Error(`out_of_order: state.seq=${state.seq} tick.seq=${seq}`);
  return { ...state, seq };
}

/** Visão filtrada do estado para um papel. Segredos nunca saem para jogadores. */
export function viewFor(state: SessionState, role: Role): SessionState {
  if (role === 'master') return state;
  return { ...state, masterNotes: [] };
}

export function replay(base: SessionState, events: CampaignEvent[]): SessionState {
  let s = base;
  for (const ev of [...events].sort((a, b) => a.seq - b.seq)) {
    if (ev.seq <= s.seq) continue;
    s = applyEvent(s, ev);
  }
  return s;
}
