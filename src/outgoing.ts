// Drafting and sending: turns what Claude asks for into one message, and puts it where it belongs.
import { type Email, addressParser } from "postal-mime";
import { type OutFile, type Outgoing, buildMessage, escapeHtml, headerValues, innerHtml, parseAddress, plainId, rewriteHeader, textToHtml, uniqueAddresses } from "./compose";
import { type MailConfig, type MailSession, addresses, refsOf, withMail } from "./mail";
import { DRAFT_ID, provider } from "./provider";
import { type SmtpConfig, sendMail } from "./smtp";
import { htmlToText } from "./text";
import { baseSubject, idsIn } from "./threads";

export interface MessageRef {
  mailbox: string;
  uid: number;
}

export interface ComposeInput {
  /** Another address of the owner's to send from, such as a Hide My Email address. */
  from?: string;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  body?: string;
  html_body?: string;
  reply_to?: MessageRef;
  reply_all?: boolean;
  forward?: MessageRef;
  attachments?: ({ filename: string; mime_type?: string; content_base64: string } | (MessageRef & { index: number }))[];
}

export interface SendConfig {
  mail: MailConfig;
  smtp: SmtpConfig;
  /** "Name <address>" or just the address. */
  from: string;
}

type Original = NonNullable<Awaited<ReturnType<MailSession["original"]>>>;

/** All that is kept of the header of a draft from another address: mail apps note the usual one in fields of their own. */
const PLAIN_FIELDS = ["To", "Cc", "Bcc", "Subject", "In-Reply-To", "References", "MIME-Version", "Content-*"];

const MAX_QUOTED_CHARS = 100_000;

function fromBase64(s: string, name: string): Uint8Array {
  try {
    return Uint8Array.from(atob(s.replace(/\s+/g, "")), (c) => c.charCodeAt(0));
  } catch {
    throw new Error(`The attachment "${name}" is not valid base64.`);
  }
}

const people = (list: { name?: string; address?: string; group?: { name?: string; address?: string }[] }[] | undefined): string[] =>
  (list ?? [])
    .flatMap((a) => a.group ?? [a])
    .flatMap((a) => {
      try {
        const { address } = parseAddress(a.address ?? "");
        const name = (a.name ?? "").replace(/[\r\n\0"<>]+/g, " ").trim();
        return [name ? `${name} <${address}>` : address];
      } catch {
        return []; // An address nobody could write to.
      }
    });

/** Who a reply goes to: the sender, or the same people again when answering the owner's own message. */
export function replyRecipients(email: Email, mine: boolean, all: boolean, own: string): { to: string[]; cc: string[] } {
  const to = mine ? people(email.to) : people(email.replyTo?.length ? email.replyTo : email.from ? [email.from] : []);
  const rest = all ? [...(mine ? [] : people(email.to)), ...people(email.cc)] : [];
  const main = uniqueAddresses(to);
  return { to: main, cc: uniqueAddresses(rest, [own, ...main.map((a) => parseAddress(a).address)]) };
}

/** Another address goes out bare: beside a hidden address, a name would give the owner away. */
function senderOf(cfg: SendConfig, from: string | undefined): string {
  if (!from) return cfg.from;
  const { address } = parseAddress(from);
  return address.toLowerCase() === parseAddress(cfg.from).address.toLowerCase() ? cfg.from : address;
}

async function build(s: MailSession, cfg: SendConfig, input: ComposeInput): Promise<Outgoing> {
  if (input.reply_to && input.forward) throw new Error("A message can be a reply or a forward, not both.");
  const own = parseAddress(cfg.from).address;
  const from = senderOf(cfg, input.from);
  const ref = input.reply_to ?? input.forward;
  let original: Original | null = null;
  if (ref) {
    original = await s.original(ref.mailbox, ref.uid);
    if (!original) throw new Error(`No message with uid ${ref.uid} in ${ref.mailbox}.`);
  }

  const files: OutFile[] = [];
  if (input.forward && original) {
    files.push(
      ...original.files.map((f) => ({
        filename: f.filename ?? `attachment-${f.index + 1}`,
        mime_type: f.mime_type,
        bytes: f.bytes,
        ...(f.inline && f.content_id ? { content_id: f.content_id } : {}),
      })),
    );
  }
  for (const a of input.attachments ?? []) {
    if ("content_base64" in a) {
      files.push({ filename: a.filename, mime_type: a.mime_type ?? "application/octet-stream", bytes: fromBase64(a.content_base64, a.filename) });
    } else {
      const f = await s.attachment(a.mailbox, a.uid, a.index);
      if (!f) throw new Error(`No attachment ${a.index} on message ${a.uid} in ${a.mailbox}.`);
      files.push({ filename: f.filename ?? "attachment", mime_type: f.mime_type, bytes: f.bytes });
    }
  }

  const auto = input.reply_to && original ? replyRecipients(original.email, original.mine, !!input.reply_all, own) : { to: [], cc: [] };
  const to = uniqueAddresses(input.to?.length ? input.to : auto.to);
  const taken = to.map((a) => parseAddress(a).address);
  const cc = uniqueAddresses([...(input.cc ?? []), ...uniqueAddresses(auto.cc, [parseAddress(from).address])], taken);
  const bcc = uniqueAddresses(input.bcc ?? [], [...taken, ...cc.map((a) => parseAddress(a).address)]);

  let text = input.body ?? (input.html_body ? htmlToText(input.html_body) : "");
  let html = input.html_body;
  let subject = input.subject;
  if (original) {
    const { email } = original;
    const base = baseSubject(email.subject ?? "");
    subject ??= `${input.forward ? "Fwd" : "Re"}: ${base}`;
    const who = email.from ? (people([email.from])[0] ?? email.from.name ?? "someone") : "someone";
    const when = email.date ? new Date(email.date) : null;
    const date = when && !Number.isNaN(when.getTime()) ? `${when.toUTCString().slice(0, 22)} UTC` : "an earlier date";
    const quoted = original.text.slice(0, MAX_QUOTED_CHARS);
    const wantsHtml = !!html || (!!input.forward && !!email.html);
    const inner = email.html ? innerHtml(email.html) : textToHtml(quoted);
    if (input.forward) {
      const lines = [`From: ${who}`, `Date: ${date}`, `Subject: ${email.subject ?? ""}`, `To: ${people(email.to).join(", ")}`];
      const mark = "---------- Forwarded message ----------";
      if (wantsHtml) html = `${html ?? textToHtml(text)}<br><div>${mark}<br>${lines.map(escapeHtml).join("<br>")}</div><br>${inner}`;
      text = `${text}\n\n${mark}\n${lines.join("\n")}\n\n${quoted}`.trimStart();
    } else {
      const lead = `On ${date}, ${who} wrote:`;
      if (wantsHtml) html = `${html}<br><div>${escapeHtml(lead)}</div><blockquote type="cite">${inner}</blockquote>`;
      text = `${text}\n\n${lead}\n${quoted.split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n")}`;
    }
  }

  const answered = input.reply_to && original ? idsIn(original.email.messageId)[0] : undefined;
  return {
    from,
    to,
    cc,
    bcc,
    subject: (subject ?? "").replace(/[\r\n\0]+/g, " "),
    text,
    ...(html ? { html } : {}),
    ...(answered ? { inReplyTo: answered, references: [...refsOf(original!.email).filter((id) => id !== answered), answered] } : {}),
    files,
  };
}

const describe = (o: Outgoing) => ({
  from: o.from,
  to: o.to,
  ...(o.cc.length ? { cc: o.cc } : {}),
  ...(o.bcc.length ? { bcc: o.bcc } : {}),
  subject: o.subject,
  ...(o.files.length ? { attachments: o.files.map((f) => f.filename) } : {}),
});

/** Runs a follow-up step whose failure must not look like the whole thing failed. */
async function attempt(warnings: string[], what: string, step: () => Promise<unknown>): Promise<void> {
  try {
    await step();
  } catch (err) {
    warnings.push(`${what} (${err instanceof Error ? err.message : String(err)})`);
  }
}

async function onlyDraft(s: MailSession, ref: MessageRef): Promise<Original> {
  const draft = await s.original(ref.mailbox, ref.uid);
  if (!draft) throw new Error(`No draft with uid ${ref.uid} in ${ref.mailbox}. It may have been changed or sent: list the Drafts folder again.`);
  if (draft.role !== "Drafts") throw new Error(`Message ${ref.uid} in ${draft.mailbox} is not a draft.`);
  return draft;
}

export async function saveDraft(cfg: SendConfig, input: ComposeInput, replaces?: number) {
  return withMail(
    cfg.mail,
    async (s) => {
      const old = replaces === undefined ? null : await onlyDraft(s, { mailbox: "drafts", uid: replaces });
      // A new version of a draft keeps the address the old one was from.
      const message = await build(s, cfg, { ...input, from: input.from ?? (old?.email.from ? addresses([old.email.from])[0] : undefined) });
      // A new version of a draft stays in the conversation the old one answered.
      if (old && !message.inReplyTo) {
        const inReplyTo = idsIn(old.email.inReplyTo)[0];
        if (inReplyTo) Object.assign(message, { inReplyTo, references: refsOf(old.email) });
      }
      const { raw, messageId } = buildMessage(message);
      const id = provider.losesDraftMark ? messageId.replace("<", DRAFT_ID) : messageId;
      const saved = await s.file("Drafts", id === messageId ? raw : rewriteHeader(raw, ["Message-ID"], [`Message-ID: ${id}`]), id);
      const warnings: string[] = [];
      if (old) await attempt(warnings, "The earlier version could not be moved to Trash", () => s.trash(old.mailbox, [replaces!]));
      return { saved: true, ...saved, ...describe(message), ...(warnings.length ? { warnings } : {}) };
    },
    "write",
  );
}

/** Everything after the message has gone: these steps only tidy up, so they only ever warn. */
async function afterSending(cfg: SendConfig, raw: Uint8Array, messageId: string, more: (s: MailSession) => Promise<unknown>) {
  const warnings: string[] = [];
  let filed: object = {};
  await attempt(warnings, "The message was sent, but tidying up afterwards failed", () =>
    withMail(
      cfg.mail,
      async (s) => {
        await attempt(warnings, "The message was sent, but no copy could be saved in Sent", async () => {
          filed = { sent_copy: await s.file("Sent", raw, messageId) };
        });
        await more(s);
      },
      "write",
    ),
  );
  return { ...filed, ...(warnings.length ? { warnings } : {}) };
}

export async function sendNew(cfg: SendConfig, input: ComposeInput) {
  const message = await withMail(cfg.mail, (s) => build(s, cfg, input));
  const everyone = [...message.to, ...message.cc, ...message.bcc].map((a) => parseAddress(a).address);
  if (!everyone.length) throw new Error("Say who it goes to.");
  const { raw, messageId } = buildMessage(message);
  await sendMail(cfg.smtp, parseAddress(message.from).address, everyone, rewriteHeader(raw, ["Bcc"]));
  const ref = input.reply_to ?? input.forward;
  const after = await afterSending(cfg, raw, messageId, async (s) => {
    // Marking the original is a nicety: some folders don't take these flags.
    if (ref) await s.setFlags(ref.mailbox, [ref.uid], input.reply_to ? { replied: true } : { forwarded: true }).catch(() => {});
  });
  return { sent: true, ...describe(message), ...after };
}

const same = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

/** Sends a draft as it stands, if it still says what the caller believes it says. */
export async function sendDraft(cfg: SendConfig, uid: number, expected: { from?: string; to: string[]; cc: string[]; bcc: string[]; subject: string }) {
  const draft = await withMail(cfg.mail, (s) => onlyDraft(s, { mailbox: "drafts", uid }));
  const { email } = draft;
  const lists = { to: addresses(email.to ?? []), cc: addresses(email.cc ?? []), bcc: addresses(email.bcc ?? []) };
  for (const k of ["to", "cc", "bcc"] as const) {
    const want = expected[k].map((a) => parseAddress(a).address.toLowerCase());
    if (!same([...new Set(lists[k])], [...new Set(want)])) {
      throw new Error(`Not sent: the draft's ${k} is ${lists[k].join(", ") || "empty"}, which is not what was given. Read the draft again and confirm.`);
    }
  }
  if ((email.subject ?? "").trim() !== expected.subject.trim()) throw new Error(`Not sent: the draft's subject is "${email.subject ?? ""}". Read the draft again and confirm.`);
  const everyone = [...new Set([...lists.to, ...lists.cc, ...lists.bcc])].map((a) => parseAddress(a).address);
  if (!everyone.length) throw new Error("Not sent: the draft has no recipients.");

  const senders = new Set(addresses(headerValues(draft.raw, "From").flatMap((v) => addressParser(v))));
  if (senders.size > 1) throw new Error(`Not sent: the draft has more than one sender (${[...senders].join(", ")}).`);
  const [draftFrom] = senders;
  const own = parseAddress(senderOf(cfg, draftFrom)).address;
  const other = own !== parseAddress(cfg.from).address;
  if ((other || expected.from) && parseAddress(expected.from ?? cfg.from).address.toLowerCase() !== own.toLowerCase()) {
    throw new Error(`Not sent: the draft is from ${own}, which is not what was given. Read the draft again and confirm by giving that address as from.`);
  }
  const newFrom = other || !draftFrom;
  const domain = own.split("@")[1].toLowerCase();
  // An id on another domain would name the usual one.
  const messageId = idsIn(email.messageId).filter((id) => plainId(id) && (!other || id.toLowerCase().endsWith(`@${domain}>`)))[0]?.replace(DRAFT_ID, "<") ?? `<${crypto.randomUUID()}@${domain}>`;
  const raw = rewriteHeader(
    draft.raw,
    ["Date", "Message-ID", "X-Apple-*", "X-Uniform-Type-Identifier", "X-Universally-Unique-Identifier", ...(newFrom ? ["From"] : [])],
    [`Date: ${new Date().toUTCString().replace("GMT", "+0000")}`, `Message-ID: ${messageId}`, ...(newFrom ? [`From: ${own}`] : [])],
    other ? PLAIN_FIELDS : undefined,
  );
  await sendMail(cfg.smtp, own, everyone, rewriteHeader(raw, ["Bcc"]));
  const after = await afterSending(cfg, raw, messageId, async (s) => {
    await s.trash(draft.mailbox, [uid]);
    const answered = idsIn(email.inReplyTo)[0];
    if (answered) await s.markReplied(answered).catch(() => {});
  });
  return { sent: true, from: own, ...lists, subject: email.subject ?? "", ...after };
}
