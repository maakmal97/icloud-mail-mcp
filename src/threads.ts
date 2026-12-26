// Putting messages into conversations. IMAP has no threads of its own.

export interface Threadable {
  message_id: string | null;
  /** Message-IDs this one answers, oldest first. */
  refs: string[];
  subject: string;
  time: number;
  /** Sent by the owner. */
  mine: boolean;
  /** Everyone on the message but the owner, lower case. */
  others: string[];
}

const REPLY_WINDOW = 30 * 86_400_000;

/** Every <id> in a References or In-Reply-To header. */
export function idsIn(header: string | undefined | null): string[] {
  return [...new Set((header ?? "").match(/<[^<>\s]+>/g) ?? [])];
}

/** The subject without Re:, Fwd: and the like. */
export function baseSubject(subject: string): string {
  return subject.replace(/^(?:\s*(?:re|fwd?|aw|sv|bls)\s*(?:\[\d+\])?\s*:)+/i, "").replace(/\s+/g, " ").trim();
}

/**
 * Groups messages that belong together: by the ids they cite, or, since ticket systems often
 * cite nothing, by the same subject between the owner and the same person within 30 days.
 * Two messages from others are never joined by subject alone, so receipts stay apart.
 */
export function groupThreads<T extends Threadable>(items: T[]): T[][] {
  const parent = items.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  };
  const unite = (a: number, b: number) => void (parent[find(a)] = find(b));

  const byId = new Map<string, number>();
  items.forEach((m, i) => {
    for (const id of [m.message_id, ...m.refs]) {
      if (!id) continue;
      const seen = byId.get(id);
      if (seen === undefined) byId.set(id, i);
      else unite(i, seen);
    }
  });

  const bySubject = new Map<string, number[]>();
  items.forEach((m, i) => {
    const key = baseSubject(m.subject).toLowerCase();
    if (key) bySubject.set(key, [...(bySubject.get(key) ?? []), i]);
  });
  for (const same of bySubject.values()) {
    for (const a of same) {
      if (!items[a].mine) continue;
      for (const b of same) {
        if (a === b || Math.abs(items[a].time - items[b].time) > REPLY_WINDOW) continue;
        if (items[a].others.some((o) => items[b].others.includes(o))) unite(a, b);
      }
    }
  }

  const groups = new Map<number, T[]>();
  items.forEach((m, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), m]));
  return [...groups.values()].map((g) => g.sort((a, b) => a.time - b.time));
}

/** Cuts the earlier messages quoted under a reply, which the conversation already holds. */
export function withoutQuoted(text: string): string {
  const marks = [
    /^On .{5,200}(?:\n.{0,120})?wrote:\s*$/m,
    /^-{2,}\s*Original message\s*-{2,}/im,
    /^_{10,}\s*\nFrom:/m,
    /^From: .+\n(?:Sent|Date): .+\n/m,
  ];
  let cut = text.length;
  for (const m of marks) {
    const at = text.search(m);
    if (at > 0) cut = Math.min(cut, at);
  }
  const kept = text.slice(0, cut).replace(/(?:\n>.*)+\s*$/, "").trim();
  // A forward is nothing but its quoted part: keep it whole.
  return kept || text;
}
