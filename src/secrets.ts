import { htmlToText, visible } from "./extract";
import type { Outgoing } from "./send";

// An email can trick an agent into sending private things out. This finds the obvious ones in a draft, so the owner sees it
// first, even when the address is allowed. It cannot find a secret the agent rewords or encodes: approval of every send can.

const PATTERNS: [string, RegExp][] = [
  ["a private key", /-----BEGIN [A-Z ]{0,30}PRIVATE KEY/],
  ["an API key or token", /\b(sk-[\w-]{16,}|[srp]k_(live|test)_\w{10,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|glpat-[\w-]{16,}|npm_\w{20,}|xox[abeoprs]-[\w-]{10,}|(AKIA|ASIA)[A-Z0-9]{16}|AIza[\w-]{30,}|whsec_[\w+/=]{16,}|SG\.[\w-]{16,}|eyJ[\w-]{8,}\.eyJ[\w-]{8,})/],
  ["a password or key", /\b(password|passcode|passphrase|api[ _-]?key|secret|token)["']?\s{0,3}(is|:|=)\s{0,3}(?=\S{0,60}\d)\S{6,}/i],
];

/** Says what in a draft looks private. `received` holds the codes and sign-in links the agent got lately. */
export function findSecrets(out: Outgoing, origin: string, received: { codes: string[]; links: string[] }): string[] {
  const text = visible([out.subject, out.text ?? "", out.html ?? "", htmlToText(out.html ?? "")].join("\n"));
  const isCode = (code: string) =>
    new RegExp(`(?<![a-z0-9])${code.replace(/[^a-z0-9]/gi, "").split("").join("[ -]?")}(?![a-z0-9])`, "i").test(text);
  return [
    ...PATTERNS.filter(([, pattern]) => pattern.test(text)).map(([name]) => name),
    ...(text.includes(`${origin}/files/`) ? ["a link that opens a stored file without sign-in"] : []),
    ...(received.codes.some(isCode) ? ["a code from an email it received"] : []),
    ...(received.links.some((link) => text.includes(link)) ? ["a sign-in link from an email it received"] : []),
  ];
}
