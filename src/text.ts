// Turning email HTML and text into clean, complete plain text.

/** HTML to text. Links keep their address, images keep their alt text. */
export function htmlToText(html: string): string {
  let s = html;
  s = s.replace(/<!--[\s\S]*?-->/g, "");
  s = s.replace(/<(style|script|head)\b[\s\S]*?<\/\1\s*>/gi, "");
  // The start of a long message can stop inside one of these, or inside a tag.
  s = s.replace(/<(style|script)\b[\s\S]*$/i, "").replace(/<!--[\s\S]*$/, "").replace(/<[a-z/][^<>]*$/i, "");
  s = s.replace(/<img\b[^>]*>/gi, (tag) => {
    const alt = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    const text = (alt?.[1] ?? alt?.[2] ?? "").trim();
    return text ? ` [image: ${text}] ` : "";
  });
  s = s.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, label) => {
    const text = String(label).replace(/<[^>]+>/g, "").trim();
    return text && text !== href ? `${text} (${href})` : String(href);
  });
  s = s.replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/table)\b[^>]*>/gi, "\n");
  s = s.replace(/<(td|th)\b[^>]*>/gi, " ");
  s = s.replace(/<li\b[^>]*>/gi, "- ");
  s = s.replace(/<[^>]+>/g, "");
  s = decodeEntities(s);
  return tidy(s);
}

/** Drops invisible padding characters and squeezes blank space. */
export function tidy(s: string): string {
  return s
    .replace(/[\u00ad\u034f\u200b\u200c\u2060\ufeff]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\u00a0\u2007]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const LONG_LINK = 100;

/** Replaces long tracking links with just their site, so they don't drown the message. */
export function shortenLinks(s: string): string {
  return s.replace(/https?:\/\/[^\s<>"')\]]+/g, (url) => {
    if (url.length <= LONG_LINK) return url;
    const host = /^https?:\/\/([^/?#]+)/.exec(url)?.[1] ?? "link";
    return `https://${host}/…`;
  });
}

/**
 * Machine-readable booking details that many travel senders embed for mail apps
 * (schema.org JSON-LD, or microdata). They never show in the visible text.
 */
export function structuredData(html: string): unknown[] {
  const out: unknown[] = [];
  for (const m of html.matchAll(/<script\b[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    try {
      out.push(JSON.parse(m[1].trim()));
    } catch {
      out.push(m[1].trim());
    }
  }
  const props: Record<string, string>[] = [];
  for (const m of html.matchAll(/<(?:meta|link)\b[^>]*\bitemprop\s*=[^>]*>/gi)) {
    const name = attr(m[0], "itemprop");
    const value = attr(m[0], "content") ?? attr(m[0], "href");
    if (name && value) props.push({ [name]: decodeEntities(value) });
  }
  if (props.length) out.push({ microdata: props });
  return out;
}

function attr(tag: string, name: string): string | null {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(tag);
  return m ? (m[1] ?? m[2]) : null;
}

export function decodeEntities(s: string): string {
  const named: Record<string, string> = {
    amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", zwnj: "", zwj: "", shy: "",
    ndash: "–", mdash: "—", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", hellip: "…", bull: "•",
    middot: "·", copy: "©", reg: "®", trade: "™", euro: "€", pound: "£", yen: "¥", times: "×", deg: "°",
    eacute: "é", egrave: "è", agrave: "à", ccedil: "ç", uuml: "ü", ouml: "ö", auml: "ä", ntilde: "ñ",
  };
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return named[e] ?? named[e.toLowerCase()] ?? m;
  });
}

/** One page of a long text. */
export function pageOf(text: string, offset: number, maxChars: number) {
  const part = text.slice(offset, offset + maxChars);
  const end = offset + part.length;
  return { part, total_chars: text.length, next_offset: end < text.length ? end : null };
}
