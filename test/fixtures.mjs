// Small real files for the fake mailbox: a text PDF, a blank (scan-like) PDF, a Word file and a workbook.
import { strToU8, zipSync } from "fflate";

export function pdf(pages) {
  const objs = ["<< /Type /Catalog /Pages 2 0 R >>", `<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(" ")}] /Count ${pages.length} >>`, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  pages.forEach((text, i) => {
    const stream = text ? `BT /F1 12 Tf 72 720 Td (${text}) Tj ET` : "";
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`);
    objs.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });
  let out = "%PDF-1.4\n";
  const at = objs.map((o, i) => {
    const pos = out.length;
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return pos;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((p) => `${String(p).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

export const docx = Buffer.from(zipSync({
  "word/document.xml": strToU8("<w:document><w:body><w:p><w:r><w:t>Deposit &amp; refund letter</w:t></w:r></w:p><w:p><w:r><w:t>MYR 200 returned</w:t></w:r></w:p></w:body></w:document>"),
}));

export const xlsx = Buffer.from(zipSync({
  "xl/sharedStrings.xml": strToU8("<sst><si><t>Room</t></si><si><t>Total</t></si></sst>"),
  "xl/worksheets/sheet1.xml": strToU8('<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2"><v>1201</v></c><c r="B2"><v>458.5</v></c></row></sheetData></worksheet>'),
}));

export const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

const wrap = (buf) => buf.toString("base64").replace(/(.{76})/g, "$1\n");
const part = (type, name, buf, disposition = "attachment") =>
  `--mix\nContent-Type: ${type}; name="${name}"\nContent-Disposition: ${disposition}; filename="${name}"\nContent-Transfer-Encoding: base64\n\n${wrap(buf)}\n`;

const tracker = `https://links.hotel.example/f/a/${"x".repeat(300)}`;
export const richMessage = `From: Trip Stays <noreply@trip.example>
To: test@example.com
Subject: Booking confirmation 1433
Date: Sat, 19 Dec 2026 08:00:00 +0800
MIME-Version: 1.0
Content-Type: multipart/mixed; boundary="mix"

--mix
Content-Type: multipart/alternative; boundary="alt"

--alt
Content-Type: text/plain; charset=utf-8

View this email in your browser.
--alt
Content-Type: text/html; charset=utf-8

<html><head><script type="application/ld+json">{"@type":"LodgingReservation","reservationNumber":"1433","checkinTime":"2026-12-20"}</script></head><body><!--[if mso]>office only<![endif]--><p>Booking No. 1&zwnj;433&zwnj;816</p><p><a href="${tracker}">Manage booking</a></p><img alt="Paid RM 920.67" src="x.png">${"<p>Policy line that makes the message long.</p>".repeat(40)}<p>THE END</p></body></html>
--alt--
${part("application/pdf", "receipt.pdf", pdf(["Receipt total RM 920.67", "Page two terms"]))}${part("application/octet-stream", "scan.pdf", pdf([""]))}${part("application/vnd.openxmlformats-officedocument.wordprocessingml.document", "letter.docx", docx)}${part("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "folio.xlsx", xlsx)}${part("image/png", "photo.png", png, "inline")}--mix--
`;
