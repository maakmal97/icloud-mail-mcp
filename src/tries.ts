// How often the passphrase may be tried: 5 wrong tries per address per hour, 20 in all per day.
//
// A try is taken before the passphrase is compared, and a right one is given back. Counting only
// after comparing let any number of tries through at once, each reading the same low count.
// The counts live in one Durable Object (SignInTries in index.ts), which takes one try at a time.

const PER_ADDRESS = 5;
const IN_ALL = 20;

/** Tries taken in this clock hour, by address, and in this UTC day. */
export interface Tries {
  hour: number;
  day: number;
  byAddress: Map<string, number>;
  inAll: number;
}

/** When a try was taken, so that it is given back to the same hour and day. */
export type Taken = Pick<Tries, "hour" | "day">;

/** The counts with one more try from this address, or null if it may not go on. */
export function take(tries: Tries | undefined, address: string, now: number): Tries | null {
  const hour = Math.floor(now / 3_600_000);
  const day = Math.floor(now / 86_400_000);
  // Only a later hour or day starts afresh: a clock that slips back must not clear a count.
  const byAddress = new Map(tries && tries.hour >= hour ? tries.byAddress : []);
  const inAll = tries && tries.day >= day ? tries.inAll : 0;
  const mine = byAddress.get(address) ?? 0;
  if (mine >= PER_ADDRESS || inAll >= IN_ALL) return null;
  byAddress.set(address, mine + 1);
  return { hour: Math.max(hour, tries?.hour ?? 0), day: Math.max(day, tries?.day ?? 0), byAddress, inAll: inAll + 1 };
}

/** The counts without a try taken earlier. An hour or day that has ended since is left alone. */
export function giveBack(tries: Tries, address: string, taken: Taken): Tries {
  const byAddress = new Map(tries.byAddress);
  const mine = byAddress.get(address) ?? 0;
  if (tries.hour === taken.hour) {
    if (mine > 1) byAddress.set(address, mine - 1);
    else byAddress.delete(address);
  }
  return { ...tries, byAddress, inAll: tries.day === taken.day ? Math.max(0, tries.inAll - 1) : tries.inAll };
}

/** What the sign-in page asks of the object that counts. */
export interface Counter {
  take(address: string): Promise<Taken | null>;
  giveBack(address: string, taken: Taken): Promise<void>;
}

/** Compares the passphrase only once the try is counted. If it can't be counted, it is not compared. */
export async function judge(counter: () => Counter, address: string, matches: () => Promise<boolean>): Promise<"right" | "wrong" | "locked" | "uncounted"> {
  let taken: Taken | null;
  try {
    taken = await counter().take(address);
  } catch {
    return "uncounted";
  }
  if (!taken) return "locked";
  if (!(await matches())) return "wrong";
  // A right passphrase is right even if its try stays counted.
  await counter().giveBack(address, taken).catch(() => {});
  return "right";
}
