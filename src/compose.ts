// Building outgoing mail (RFC 5322 and MIME). Everything is encoded to 7-bit ASCII.
import { toBase64 } from "./attachments";
import { idsIn } from "./threads";

export interface OutFile {
  filename: string;
  mime_type: string;
  bytes: Uint8Array;
  /** Set for a picture the HTML shows by cid:. */
  content_id?: string;
}

export interface Outgoing {
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text: string;
  html?: string;
  inReplyTo?: string;
  references?: string[];
  files: OutFile[];
}

/** iCloud Mail takes messages up to 20 MB, and files grow by a third when encoded. */
export const MAX_FILES_BYTES = 14 * 1024 * 1024;

const encoder = new TextEncoder();
const CRLF = "\r\n";

/**
 * An id as it may be written into a header. The sender of an answered message chose it, so
 * anything but printable ASCII that fits a header line (998 bytes at most) is left out.
 */
export const plainId = (id: string | undefined): id is string => !!id && /^<[\x21-\x3b\x3d\x3f-\x7e]{1,900}>$/.test(id);

export interface Address {
  name: string;
  address: string;
}

/** Reads "Name <a@b.c>" or "a@b.c", refusing anything that is not one plain address. */
export function parseAddress(value: string): Address {
  const m = /^\s*(?:"?([^"<>]*?)"?\s*<([^<>\s]+)>|([^<>\s]+))\s*$/.exec(value);
  const address = m?.[2] ?? m?.[3] ?? "";
  if (/[\r\n\0]/.test(value) || !/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/.test(address)) {
    throw new Error(`"${value.slice(0, 100)}" is not an email address.`);
  }
  return { name: (m?.[1] ?? "").trim(), address };
}

/** Drops repeats of the same address, keeping the first. */
export function uniqueAddresses(list: string[], except: string[] = []): string[] {
  const seen = new Set(except.map((a) => a.toLowerCase()));
  return list.filter((v) => {
    const a = parseAddress(v).address.toLowerCase();
    return !seen.has(a) && !!seen.add(a);
  });
}

/** An RFC 2047 encoded word per 45 bytes, never splitting a character. */
export function encodeWords(s: string): string {
  if (/^[\x20-\x7e]*$/.test(s) && s.length <= 200 && !s.includes("=?")) return s;
  const words: string[] = [];
  let chunk = "";
  for (const ch of s.replace(/[\r\n\0]+/g, " ")) {
    if (encoder.encode(chunk + ch).byteLength > 45) {
      words.push(chunk);
      chunk = "";
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${toBase64(encoder.encode(w))}?=`).join(`${CRLF} `);
}

function addressHeader(value: string): string {
  const { name, address } = parseAddress(value);
  if (!name) return address;
  const shown = /^[\x20-\x7e]*$/.test(name) ? `"${name.replace(/[\\"]/g, "\\$&")}"` : encodeWords(name);
  return `${shown} <${address}>`;
}

export function quotedPrintable(text: string): string {
  const out: string[] = [];
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    const bytes = encoder.encode(line);
    let row = "";
    bytes.forEach((b, i) => {
      const last = i === bytes.length - 1;
      const plain = (b >= 33 && b <= 126 && b !== 61) || ((b === 32 || b === 9) && !last);
      const piece = plain ? String.fromCharCode(b) : `=${b.toString(16).toUpperCase().padStart(2, "0")}`;
      if (row.length + piece.length > 75) {
        out.push(`${row}=`);
        row = "";
      }
      row += piece;
    });
    out.push(row);
  }
  return out.join(CRLF);
}

function filePart(f: OutFile): Uint8Array[] {
  const clean = f.filename.replace(/[\r\n\0"\\/]+/g, "_") || "attachment";
  const ascii = /^[\x20-\x7e]*$/.test(clean);
  const type = /^[\w.+-]+\/[\w.+-]+$/.test(f.mime_type) && !/^(message|multipart)\//i.test(f.mime_type) ? f.mime_type : "application/octet-stream";
  const name = ascii ? `filename="${clean}"` : `filename*=UTF-8''${encodeURIComponent(clean).replace(/['()*!]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
  const id = f.content_id && idsIn(`<${f.content_id.replace(/[<>]/g, "")}>`).filter(plainId)[0];
  const head = [
    `Content-Type: ${type}`,
    "Content-Transfer-Encoding: base64",
    `Content-Disposition: ${id ? "inline" : "attachment"}; ${name}`,
    ...(id ? [`Content-ID: ${id}`] : []),
  ].join(CRLF);
  const parts = [encoder.encode(head + CRLF + CRLF)];
  // In steps of whole 57-byte lines, so a large file is never held several times over.
  const step = 57 * 4096;
  for (let i = 0; i < f.bytes.byteLength; i += step) {
    parts.push(encoder.encode(toBase64(f.bytes.subarray(i, i + step)).replace(/.{1,76}/g, `$&${CRLF}`)));
  }
  return parts;
}

export function buildMessage(o: Outgoing, now = new Date()): { raw: Uint8Array; messageId: string } {
  const size = o.files.reduce((n, f) => n + f.bytes.byteLength, 0);
  if (size > MAX_FILES_BYTES) throw new Error(`The attachments come to ${Math.ceil(size / 1_048_576)} MB; the most is ${MAX_FILES_BYTES / 1_048_576} MB.`);
  const messageId = `<${crypto.randomUUID()}@${parseAddress(o.from).address.split("@")[1]}>`;
  const boundary = () => `=_${crypto.randomUUID()}`;
  const list = (name: string, values: string[]) => (values.length ? [`${name}: ${values.map(addressHeader).join(`,${CRLF} `)}`] : []);
  const inReplyTo = plainId(o.inReplyTo) ? o.inReplyTo : undefined;
  const refs = (o.references ?? []).filter(plainId);
  const keptRefs = refs.length > 20 ? [refs[0], ...refs.slice(-19)] : refs;
  const head = [
    `From: ${addressHeader(o.from)}`,
    ...list("To", o.to),
    ...list("Cc", o.cc),
    ...list("Bcc", o.bcc),
    `Subject: ${encodeWords(o.subject)}`,
    `Date: ${now.toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: ${messageId}`,
    ...(inReplyTo ? [`In-Reply-To: ${inReplyTo}`] : []),
    ...(keptRefs.length ? [`References: ${keptRefs.join(`${CRLF} `)}`] : []),
    "MIME-Version: 1.0",
  ];

  const textPart = (type: string, s: string) =>
    `Content-Type: text/${type}; charset=utf-8${CRLF}Content-Transfer-Encoding: quoted-printable${CRLF}${CRLF}${quotedPrintable(s)}${CRLF}`;
  let body = textPart("plain", o.text);
  if (o.html) {
    const b = boundary();
    body = `Content-Type: multipart/alternative; boundary="${b}"${CRLF}${CRLF}--${b}${CRLF}${body}--${b}${CRLF}${textPart("html", o.html)}--${b}--${CRLF}`;
  }
  const chunks: Uint8Array[] = [encoder.encode(head.join(CRLF) + CRLF)];
  if (o.files.length) {
    const b = boundary();
    chunks.push(encoder.encode(`Content-Type: multipart/mixed; boundary="${b}"${CRLF}${CRLF}--${b}${CRLF}${body}`));
    for (const f of o.files) chunks.push(encoder.encode(`--${b}${CRLF}`), ...filePart(f));
    chunks.push(encoder.encode(`--${b}--${CRLF}`));
  } else chunks.push(encoder.encode(body));
  return { raw: concat(chunks), messageId };
}

export function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** Splits a raw message into its header fields (each with its folded lines) and its body. */
function splitHeader(raw: Uint8Array): { fields: string[]; body: Uint8Array } {
  let end = raw.byteLength;
  let bodyAt = end;
  for (let i = 0; i + 1 < raw.byteLength; i++) {
    if (raw[i] !== 10) continue;
    const gap = raw[i + 1] === 10 ? 2 : raw[i + 1] === 13 && raw[i + 2] === 10 ? 3 : 0;
    if (gap) {
      end = i + 1;
      bodyAt = i + gap;
      break;
    }
  }
  const head = new TextDecoder("latin1").decode(raw.subarray(0, end)).replace(/\r?\n/g, CRLF).replace(/(\r\n)+$/, "");
  return { fields: head.split(/\r\n(?![ \t])/), body: raw.subarray(bodyAt) };
}

/** The values of a header field, one for each time it appears. */
export const headerValues = (raw: Uint8Array, name: string): string[] =>
  splitHeader(raw).fields.filter((f) => f.split(":")[0].trim().toLowerCase() === name.toLowerCase()).map((f) => f.slice(f.indexOf(":") + 1).trim());

/** Drops header fields by name (a trailing * matches a prefix), or all but those in `only`, and adds new ones on top. */
export function rewriteHeader(raw: Uint8Array, drop: string[], add: string[] = [], only?: string[]): Uint8Array {
  const { fields, body } = splitHeader(raw);
  const named = (f: string, list: string[]) => {
    const name = f.split(":")[0].trim().toLowerCase();
    return list.some((d) => (d.endsWith("*") ? name.startsWith(d.slice(0, -1).toLowerCase()) : name === d.toLowerCase()));
  };
  const head = [...add, ...fields.filter((f) => !named(f, drop) && (!only || named(f, only)))].join(CRLF) + CRLF + CRLF;
  return concat([Uint8Array.from(head, (c) => c.charCodeAt(0) & 0xff), body]);
}

export const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

export const textToHtml = (s: string) => `<div>${escapeHtml(s).replace(/\r?\n/g, "<br>\n")}</div>`;

/** The inside of an HTML message, so that it can be quoted in another. */
export function innerHtml(html: string): string {
  const body = /<body\b[^>]*>([\s\S]*?)(?:<\/body\s*>|$)/i.exec(html)?.[1] ?? html;
  return body.replace(/<(script|title)\b[\s\S]*?<\/\1\s*>/gi, "").replace(/<\/?(?:html|head|body)\b[^>]*>|<!doctype[^>]*>/gi, "");
}
