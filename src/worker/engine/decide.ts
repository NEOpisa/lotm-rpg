// Validação de permissões e regras de jogo no servidor.
// Recebe a intenção do cliente (Action) e devolve o evento de domínio a
// ser gravado, ou uma rejeição. Função pura: fácil de testar.
import type { Action, RejectCode } from '../../shared/protocol';
import type { DomainEvent, Role, SessionState } from '../../shared/state';

export interface Principal {
  userId: string;
  role: Role;
}

export type Decision =
  | { ok: true; event: DomainEvent; critical: boolean }
  | { ok: false; code: RejectCode; message: string };

export interface DecideContext {
  state: SessionState;
  principal: Principal;
  /** Para character.create com ownerId: o dono é participante ativo da campanha? */
  ownerIsMember?: boolean;
  newId: () => string;
}

const reject = (code: RejectCode, message: string): Decision => ({ ok: false, code, message });

function canControl(ctx: DecideContext, characterId: string): Decision | null {
  const c = ctx.state.characters[characterId];
  if (!c) return reject('not_found', 'personagem não encontrado');
  if (ctx.principal.role === 'master') return null;
  if (c.ownerId !== ctx.principal.userId) return reject('forbidden', 'você não controla este personagem');
  return null;
}

export function decide(ctx: DecideContext, action: Action): Decision {
  const { state, principal } = ctx;
  const isMaster = principal.role === 'master';

  switch (action.kind) {
    case 'character.create': {
      if (!isMaster) return reject('forbidden', 'apenas o mestre cria personagens');
      if (state.characters[action.characterId]) return reject('invalid_state', 'personagem já existe');
      if (action.ownerId !== null && ctx.ownerIsMember !== true) {
        return reject('invalid_state', 'o dono precisa participar da campanha');
      }
      return {
        ok: true,
        critical: false,
        event: {
          type: 'character.created',
          payload: {
            character: {
              id: action.characterId,
              ownerId: action.ownerId,
              name: action.name,
              pathway: action.pathway,
              sequence: action.sequence,
              attributes: action.attributes,
              hp: action.maxHp,
              maxHp: action.maxHp,
              sanity: action.maxSanity,
              maxSanity: action.maxSanity,
              publicNotes: '',
            },
          },
        },
      };
    }

    case 'character.update': {
      const denied = canControl(ctx, action.characterId);
      if (denied) return denied;
      const c = state.characters[action.characterId]!;
      if (action.expectedVersion !== undefined && action.expectedVersion !== c.version) {
        return reject('stale_version', `versão atual é ${c.version}`);
      }
      const ch = action.changes;
      const masterOnly = ['name', 'pathway', 'attributes', 'maxHp', 'maxSanity'] as const;
      if (!isMaster && masterOnly.some((k) => ch[k] !== undefined)) {
        return reject('forbidden', 'jogadores só alteram PV, sanidade e notas públicas');
      }
      const maxHp = ch.maxHp ?? c.maxHp;
      const maxSanity = ch.maxSanity ?? c.maxSanity;
      const hp = ch.hp ?? Math.min(c.hp, maxHp);
      const sanity = ch.sanity ?? Math.min(c.sanity, maxSanity);
      if (hp > maxHp) return reject('invalid_state', `PV não pode passar de ${maxHp}`);
      if (sanity > maxSanity) return reject('invalid_state', `sanidade não pode passar de ${maxSanity}`);
      const changes = { ...ch };
      if (ch.maxHp !== undefined) changes.hp = hp;
      if (ch.maxSanity !== undefined) changes.sanity = sanity;
      return { ok: true, critical: false, event: { type: 'character.updated', payload: { characterId: c.id, changes } } };
    }

    case 'character.set_sequence': {
      if (!isMaster) return reject('forbidden', 'apenas o mestre altera a Sequência');
      const c = state.characters[action.characterId];
      if (!c) return reject('not_found', 'personagem não encontrado');
      if (action.expectedVersion !== undefined && action.expectedVersion !== c.version) {
        return reject('stale_version', `versão atual é ${c.version}`);
      }
      if (c.sequence === action.sequence) return reject('invalid_state', 'a Sequência já é essa');
      return {
        ok: true,
        critical: true,
        event: { type: 'character.sequence_changed', payload: { characterId: c.id, from: c.sequence, to: action.sequence } },
      };
    }

    case 'item.add': {
      const denied = canControl(ctx, action.characterId);
      if (denied) return denied;
      if (!isMaster && action.rarity !== 'common') return reject('forbidden', 'apenas o mestre concede itens raros ou artefatos');
      if (state.items[action.itemId]) return reject('invalid_state', 'item já existe');
      return {
        ok: true,
        critical: false,
        event: {
          type: 'item.added',
          payload: {
            item: { id: action.itemId, characterId: action.characterId, name: action.name, quantity: action.quantity, rarity: action.rarity },
          },
        },
      };
    }

    case 'item.consume': {
      const it = state.items[action.itemId];
      if (!it) return reject('not_found', 'item não encontrado');
      const denied = canControl(ctx, it.characterId);
      if (denied) return denied;
      if (action.quantity > it.quantity) return reject('invalid_state', `quantidade disponível: ${it.quantity}`);
      return {
        ok: true,
        critical: it.rarity !== 'common',
        event: { type: 'item.consumed', payload: { itemId: it.id, characterId: it.characterId, quantity: action.quantity } },
      };
    }

    case 'item.transfer': {
      const it = state.items[action.itemId];
      if (!it) return reject('not_found', 'item não encontrado');
      const denied = canControl(ctx, it.characterId);
      if (denied) return denied;
      if (!state.characters[action.toCharacterId]) return reject('not_found', 'personagem de destino não encontrado');
      if (action.toCharacterId === it.characterId) return reject('invalid_state', 'origem e destino iguais');
      if (action.quantity > it.quantity) return reject('invalid_state', `quantidade disponível: ${it.quantity}`);
      const partial = action.quantity < it.quantity;
      return {
        ok: true,
        critical: it.rarity !== 'common',
        event: {
          type: 'item.transferred',
          payload: {
            itemId: it.id,
            fromCharacterId: it.characterId,
            toCharacterId: action.toCharacterId,
            quantity: action.quantity,
            newItemId: partial ? ctx.newId() : null,
          },
        },
      };
    }

    case 'log.add':
      return {
        ok: true,
        critical: false,
        event: { type: 'log.added', payload: { entry: { id: ctx.newId(), authorId: principal.userId, body: action.body } } },
      };

    case 'master.note': {
      if (!isMaster) return reject('forbidden', 'apenas o mestre');
      if (action.characterId && !state.characters[action.characterId]) return reject('not_found', 'personagem não encontrado');
      return {
        ok: true,
        critical: false,
        event: { type: 'master.note_added', payload: { note: { id: ctx.newId(), characterId: action.characterId, body: action.body } } },
      };
    }
  }
}
