// Reading what is inside an attachment: PDF, Office files, text, forwarded mail, images.
import { strFromU8, unzipSync } from "fflate";
import PostalMime from "postal-mime";
import { extractText, getDocumentProxy } from "unpdf";
import { decodeEntities, htmlToText, tidy } from "./text";

export type AttachmentKind = "pdf" | "word" | "excel" | "powerpoint" | "zip" | "image" | "html" | "email" | "text" | "other";

/** Largest unpacked size read from one Office or zip file, so a crafted file can't exhaust memory. */
const MAX_UNPACKED = 40 * 1024 * 1024;

export function kindOf(filename: string | null, mimeType: string, bytes: Uint8Array): AttachmentKind {
  const mime = mimeType.toLowerCase();
  const ext = /\.([a-z0-9]+)$/i.exec(filename ?? "")?.[1].toLowerCase() ?? "";
  const magic = String.fromCharCode(...bytes.subarray(0, 5));
  if (magic === "%PDF-" || mime === "application/pdf" || ext === "pdf") return "pdf";
  if (/^image\/(png|jpe?g|gif|webp)$/.test(mime) || /^(png|jpe?g|gif|webp)$/.test(ext)) return "image";
  if (magic.startsWith("PK")) {
    if (ext === "docx" || mime.includes("wordprocessingml")) return "word";
    if (/^xls[xm]$/.test(ext) || mime.includes("spreadsheetml")) return "excel";
    if (ext === "pptx" || mime.includes("presentationml")) return "powerpoint";
    return "zip";
  }
  if (mime === "message/rfc822" || ext === "eml") return "email";
  if (mime === "text/html" || /^html?$/.test(ext)) return "html";
  if (mime.startsWith("text/") || /json|xml|calendar|csv/.test(mime) || /^(txt|csv|ics|json|xml|md|log)$/.test(ext)) return "text";
  return "other";
}

/** The text inside an attachment, or a note saying why there is none. */
export async function attachmentText(kind: AttachmentKind, bytes: Uint8Array): Promise<{ text: string; note?: string; pages?: number }> {
  switch (kind) {
    case "pdf":
      return pdfText(bytes);
    case "word":
    case "powerpoint":
    case "excel":
      return { text: officeText(kind, bytes) };
    case "zip":
      return { text: zipListing(bytes), note: "This is a zip file. These are the files in it; use as=file to get the zip itself." };
    case "html":
      return { text: htmlToText(decode(bytes)) };
    case "email": {
      const mail = await PostalMime.parse(bytes);
      const head = [
        `From: ${mail.from?.name ?? ""} <${mail.from?.address ?? ""}>`,
        `Date: ${mail.date ?? ""}`,
        `Subject: ${mail.subject ?? ""}`,
      ].join("\n");
      const files = mail.attachments.map((a) => a.filename ?? a.mimeType);
      const body = mail.text?.trim() ? tidy(mail.text) : htmlToText(mail.html ?? "");
      return { text: `${head}\n\n${body}${files.length ? `\n\nAttachments: ${files.join(", ")}` : ""}` };
    }
    case "text":
      return { text: decode(bytes) };
    default:
      return { text: "", note: "This file type has no text to extract. Use as=file to get the file itself." };
  }
}

async function pdfText(bytes: Uint8Array): Promise<{ text: string; note?: string; pages?: number }> {
  let pdf: Awaited<ReturnType<typeof getDocumentProxy>>;
  try {
    // PDF.js takes ownership of the bytes, so hand it a copy.
    pdf = await getDocumentProxy(bytes.slice(), { verbosity: 0 });
  } catch (err) {
    if (err instanceof Error && err.name === "PasswordException") {
      return { text: "", note: "This PDF is locked with a password, so its text can't be read. Use as=file to get the file itself." };
    }
    throw new Error(`This PDF could not be opened: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    const { totalPages, text } = await extractText(pdf, { mergePages: false });
    const joined = totalPages > 1 ? text.map((t, i) => `--- Page ${i + 1} ---\n${t}`).join("\n\n") : (text[0] ?? "");
    const letters = text.join("").replace(/\s/g, "").length;
    return {
      text: letters ? tidy(joined) : "",
      pages: totalPages,
      ...(letters < 20 * totalPages
        ? { note: "This PDF has little or no text and is probably a scan. Use as=file to get the file and look at its pages." }
        : {}),
    };
  } finally {
    await pdf.loadingTask.destroy();
  }
}

function unzip(bytes: Uint8Array, wanted: (name: string) => boolean): Record<string, Uint8Array> {
  let total = 0;
  return unzipSync(bytes, {
    filter: (f) => {
      if (!wanted(f.name)) return false;
      total += f.originalSize;
      if (total > MAX_UNPACKED) throw new Error("This file is too large to unpack. Use as=file to get the file itself.");
      return true;
    },
  });
}

function zipListing(bytes: Uint8Array): string {
  const names: string[] = [];
  unzipSync(bytes, {
    filter: (f) => {
      names.push(`${f.name} (${f.originalSize} bytes)`);
      return false;
    },
  });
  return names.join("\n");
}

const xmlText = (xml: string) => decodeEntities(xml.replace(/<[^>]+>/g, ""));
const byNumber = (a: string, b: string) => Number(/(\d+)\.xml$/.exec(a)?.[1] ?? 0) - Number(/(\d+)\.xml$/.exec(b)?.[1] ?? 0);

function officeText(kind: "word" | "excel" | "powerpoint", bytes: Uint8Array): string {
  if (kind === "word") {
    const files = unzip(bytes, (n) => /^word\/(document|header\d*|footer\d*|footnotes)\.xml$/.test(n));
    const order = Object.keys(files).sort((a, b) => Number(b === "word/document.xml") - Number(a === "word/document.xml"));
    return tidy(
      order
        .map((n) =>
          xmlText(
            strFromU8(files[n])
              .replace(/<w:tab\b[^>]*\/>/g, "\t")
              .replace(/<w:br\b[^>]*\/>|<\/w:p>/g, "\n")
              .replace(/<\/w:tc>/g, " | "),
          ),
        )
        .join("\n\n"),
    );
  }
  if (kind === "powerpoint") {
    const files = unzip(bytes, (n) => /^ppt\/slides\/slide\d+\.xml$/.test(n));
    return Object.keys(files)
      .sort(byNumber)
      .map((n, i) => `--- Slide ${i + 1} ---\n${tidy(xmlText(strFromU8(files[n]).replace(/<\/a:p>/g, "\n")))}`)
      .join("\n\n");
  }
  const files = unzip(bytes, (n) => /^xl\/(sharedStrings|worksheets\/sheet\d+)\.xml$/.test(n));
  const shared = [...strFromU8(files["xl/sharedStrings.xml"] ?? new Uint8Array()).matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map((m) =>
    xmlText(m[1]),
  );
  return Object.keys(files)
    .filter((n) => n.includes("worksheets"))
    .sort(byNumber)
    .map((n, i) => {
      const rows = [...strFromU8(files[n]).matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)].map((row) =>
        [...row[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)]
          .map(([, attrs, inner = ""]) => {
            const ref = /\br="([A-Z]+\d+)"/.exec(attrs)?.[1];
            const raw = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1];
            const value = /\bt="s"/.test(attrs) ? shared[Number(raw)] : raw !== undefined ? decodeEntities(raw) : xmlText(inner);
            return value ? `${ref ? `${ref}: ` : ""}${value}` : "";
          })
          .filter(Boolean)
          .join(" | "),
      );
      return `--- Sheet ${i + 1} ---\n${rows.filter(Boolean).join("\n")}`;
    })
    .join("\n\n");
}

function decode(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

export function toBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  // A multiple of 3, so the pieces join without padding in the middle.
  for (let i = 0; i < bytes.length; i += 24_576) parts.push(btoa(String.fromCharCode(...bytes.subarray(i, i + 24_576))));
  return parts.join("");
}
