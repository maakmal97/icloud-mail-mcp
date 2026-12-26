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

// Conversations: one waiting on the owner, one waiting on the other side, one that a ticket system
// broke by citing no ids, one already deleted, a newsletter, and
// notices that no one reads replies to.
const mail = (uid, flags, day, headers, body) => ({
  uid,
  flags,
  date: `${String(day).padStart(2, "0")}-Dec-2026 10:00:00 +0800`,
  raw: `${headers}\nDate: ${new Date(Date.UTC(2026, 11, day, 2)).toUTCString()}\n\n${body}\n`,
});
export const conversation = {
  inbox: [
    mail(201, "\\Seen", 14, "From: Mei Tan <mei@client.example>\nTo: test@example.com, Raj <raj@client.example>\nSubject: Re: Site visit\nMessage-ID: <visit-3@client.example>\nIn-Reply-To: <visit-2@example.com>\nReferences: <visit-1@client.example> <visit-2@example.com>", "Thursday at 3 works. Can you confirm the address?\n\nOn Sun, 13 Dec 2026, Owner wrote:\n> Would Thursday suit?"),
    mail(202, "", 15, "From: Daily News <news@paper.example>\nTo: test@example.com\nSubject: Today in brief\nMessage-ID: <news-1@paper.example>\nList-Unsubscribe: <https://paper.example/u>", "Headlines."),
    mail(203, "", 15, "From: Bank <info@alerts.bank.example>\nReply-To: no-reply@alerts.bank.example\nTo: test@example.com\nSubject: Card payment\nMessage-ID: <pay-1@bank.example>", "RM 17.90 was paid."),
    mail(204, "", 15, "From: Wallet <wallet@wallet.example>\nTo: test@example.com\nSubject: Your history\nMessage-ID: <hist-1@wallet.example>", "Your file is ready.\n\nPlease do not reply this e-mail as this is a system generated email."),
    mail(205, "", 15, "From: Front Desk <desk@hotel.example>\nTo: test@example.com\nSubject: Your room\nMessage-ID: <room-1@hotel.example>", "You did not reply yesterday. Shall we hold the room?"),
    mail(206, "", 15, "From: Agent <agent@tickets.example>\nTo: test@example.com\nSubject: Re: Router\nMessage-ID: <router-2@tickets.example>\nIn-Reply-To: <router-1@example.com>", "This is an automatically generated e-mail.\n\nWhich model is it?"),
  ],
  sent: [
    mail(301, "\\Seen", 13, "From: test@example.com\nTo: Mei Tan <mei@client.example>\nSubject: Re: Site visit\nMessage-ID: <visit-2@example.com>\nIn-Reply-To: <visit-1@client.example>\nReferences: <visit-1@client.example>", "Would Thursday suit?\n\nOn Sat, 12 Dec 2026, Mei Tan wrote:\n> Shall we meet?"),
    mail(302, "\\Seen", 11, "From: test@example.com\nTo: Ali <ali@builder.example>\nSubject: Quote for the roof\nMessage-ID: <roof-1@example.com>", "Could you send me a quote?"),
    mail(303, "\\Seen", 12, "From: test@example.com\nTo: Help Desk <support@tickets.example>\nSubject: Refund request\nMessage-ID: <refund-1@example.com>", "Please refund me."),
    mail(304, "\\Seen", 13, "From: test@example.com\nTo: Agent <agent@tickets.example>\nSubject: Router\nMessage-ID: <router-1@example.com>", "My router is broken."),
  ],
  trash: [
    mail(21, "\\Seen", 12, "From: Mei Tan <mei@client.example>\nTo: test@example.com\nSubject: Site visit\nMessage-ID: <visit-1@client.example>", "Shall we meet?"),
    mail(22, "\\Seen", 16, "From: Help Desk <support@tickets.example>\nTo: test@example.com\nSubject: Refund request\nMessage-ID: <t-99@tickets.example>", "Your refund is on its way."),
    mail(23, "\\Seen", 15, "From: test@example.com\nTo: Me <me@other.example>\nSubject: Trying it out\nMessage-ID: <try-1@example.com>", "Hello."),
  ],
};
