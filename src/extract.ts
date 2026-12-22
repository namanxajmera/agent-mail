// Helpers that turn a raw email into things an agent can act on directly:
// readable text, verification codes, and links.

const MAX_LINKS = 25;
const CODE_HINT = /(code|otp|pin|passcode|verif|confirm|one[- ]time|security|login|sign[- ]?in|2fa|token)/i;
const ACTION_LINK = /(verif|confirm|activat|magic|login|sign[-_]?in|signin|auth|token|reset|invite|accept|onboard)/i;
const NOISE_LINK = /(unsubscribe|preferences|privacy|terms|\.(png|jpe?g|gif|svg|css)(\?|$))/i;

/** Drops characters nobody can see. They can hide instructions from the owner that an agent still reads. */
export function visible(text: string): string {
  return text.replace(/[\u200b\u202a-\u202e\u2060-\u2069\ufeff\u{e0000}-\u{e007f}]/gu, "");
}

/** Links that sign someone in or confirm something, and hold a long random part. */
export function signInLinks(links: string[]): string[] {
  return links.filter((l) => ACTION_LINK.test(l) && /(?=[\w-]{0,40}\d)[\w-]{16}/.test(l));
}

const HIDDEN_TAG = /^(script|style|head)$/;
const LINE_TAG = /^(br|\/(p|div|tr|li|h[1-6]|table))$/;

/** Converts email HTML to plain text. Good enough for reading and code extraction. Any stranger can send any HTML, so it reads it once, front to back. */
export function htmlToText(html: string): string {
  const out: string[] = [];
  const unclosed = new Set<string>();
  let at = 0;
  while (at < html.length) {
    const start = html.indexOf("<", at);
    const end = start < 0 ? -1 : html.indexOf(">", start);
    if (end < 0) break;
    out.push(html.slice(at, start));
    at = end + 1;
    const tag = html.slice(start + 1, Math.min(end, start + 20)).toLowerCase().match(/^\/?[a-z][a-z0-9]*/)?.[0] ?? "";
    if (HIDDEN_TAG.test(tag) && !unclosed.has(tag)) {
      const close = new RegExp(`</${tag}\\s{0,20}>`, "gi");
      close.lastIndex = at;
      if (close.test(html)) at = close.lastIndex;
      else unclosed.add(tag);
    } else {
      out.push(LINE_TAG.test(tag) ? "\n" : " ");
    }
  }
  out.push(html.slice(at));
  return decodeEntities(out.join(""))
    .replace(/[ \t ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Finds likely verification codes, best first.
 * Only looks on lines that mention "code", "verify", "OTP" and similar, or on the line right after one.
 * A code is 4-10 digits (spaces or dashes between groups are removed), or 4-10 capitals mixed with digits.
 */
export function extractCodes(text: string): string[] {
  const lines = text.split("\n");
  const codes = new Set<string>();
  lines.forEach((line, i) => {
    if (!CODE_HINT.test(line) && !CODE_HINT.test(lines[i - 1] ?? "")) return;
    const edge = "(?<![\\w/.:#@$%-])";
    const end = "(?![\\w/@%-]|[.,]\\w)";
    for (const m of line.matchAll(new RegExp(`${edge}\\d(?:[ -]?\\d){3,9}${end}`, "g"))) addCode(codes, m[0].replace(/[ -]/g, ""));
    for (const m of line.matchAll(new RegExp(`${edge}[A-Z0-9]{2,5}-?[A-Z0-9]{2,5}${end}`, "g"))) {
      if (/\d/.test(m[0]) && /[A-Z]/.test(m[0])) addCode(codes, m[0]);
    }
  });
  return [...codes].slice(0, 5);
}

function addCode(codes: Set<string>, code: string): void {
  const length = code.replace(/-/g, "").length;
  if (length < 4 || length > 10) return;
  if (/^(19|20)\d{2}$/.test(code)) return; // years
  codes.add(code);
}

/** Returns http(s) links, action links (verify, confirm, magic login) first, without tracking noise. */
export function extractLinks(text: string, html: string): string[] {
  const found = new Set<string>();
  for (const m of html.matchAll(/href\s*=\s*["']([^"']+)["']/gi)) found.add(decodeEntities(m[1]).trim());
  for (const m of text.matchAll(/https?:\/\/[^\s<>"')\]]+/g)) found.add(withoutEndMarks(m[0]));
  const links = [...found].filter((l) => /^https?:\/\//i.test(l) && !NOISE_LINK.test(l));
  const action = links.filter((l) => ACTION_LINK.test(l));
  return [...action, ...links.filter((l) => !ACTION_LINK.test(l))].slice(0, MAX_LINKS);
}

/** Drops the punctuation after a link in a sentence. */
function withoutEndMarks(link: string): string {
  let end = link.length;
  while (end && ".,;".includes(link[end - 1])) end--;
  return link.slice(0, end);
}

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}
