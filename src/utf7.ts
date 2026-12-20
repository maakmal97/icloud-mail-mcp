// IMAP modified UTF-7 (RFC 3501 section 5.1.3) for mailbox names.

function toB64(units: number[]): string {
  const bytes: number[] = [];
  for (const u of units) bytes.push(u >> 8, u & 0xff);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/=+$/, "").replace(/\//g, ",");
}

export function encodeMailbox(name: string): string {
  let out = "";
  let pending: number[] = [];
  const flush = () => {
    if (pending.length) out += `&${toB64(pending)}-`;
    pending = [];
  };
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    if (code >= 0x20 && code <= 0x7e) {
      flush();
      out += code === 0x26 ? "&-" : name[i];
    } else pending.push(code);
  }
  flush();
  return out;
}

export function decodeMailbox(name: string): string {
  return name.replace(/&([^-]*)-/g, (_m, b64: string) => {
    if (b64 === "") return "&";
    try {
      const padded = b64.replace(/,/g, "/") + "===".slice((b64.length + 3) % 4);
      const bin = atob(padded);
      let s = "";
      for (let i = 0; i + 1 < bin.length; i += 2) {
        s += String.fromCharCode((bin.charCodeAt(i) << 8) | bin.charCodeAt(i + 1));
      }
      return s;
    } catch {
      return `&${b64}-`;
    }
  });
}
