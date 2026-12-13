/**
 * Структурный трейс решений ядра: что пришло, что решили, что ушло
 * наружу. В тестах ассертится как контракт поведения, в dev сыплется
 * в консоль — прозрачность «команда → решение → событие», ради
 * которой рефактор и затевался.
 */

export type TraceKind = 'command' | 'decision' | 'event' | 'effect';

export interface TraceEntry {
  /** Порядковый номер записи, монотонно растёт. */
  seq: number;
  kind: TraceKind;
  /** Человекочитаемое описание: тип команды/события и суть. */
  message: string;
}

export interface Trace {
  push: (kind: TraceKind, message: string) => void;
  entries: () => readonly TraceEntry[];
  clear: () => void;
}

/**
 * Кольцевой буфер последних записей (по умолчанию 200): диагностика
 * видит свежее, утечки памяти от бесконечного лога нет.
 */
export function createTrace(limit = 200): Trace {
  const buffer: TraceEntry[] = [];
  let seq = 0;
  return {
    push(kind, message) {
      seq += 1;
      buffer.push({ seq, kind, message });
      if (buffer.length > limit) buffer.splice(0, buffer.length - limit);
    },
    entries: () => buffer,
    clear() {
      buffer.length = 0;
    },
  };
}
