# Security

## Report a problem

Use **Report a vulnerability** on this repository's Security tab. Do not open a public issue. Only the latest `main` gets fixes.

## What it protects

- Only the owner's passkey opens the UI or approves an agent. The server checks every signature, and each challenge works once.
- An agent reaches only its own inboxes.
- Email to a new outside address, with files, or with a likely secret waits for the owner.
- A booking page is public, and off until the owner turns it on. It never shows the call's place, the inbox or other bookings. The confirmation email repeats only the visitor's name, without anything that looks like a link. At most 20 bookings a day, and 2 upcoming ones for each email address.
- Agents' access tokens, browser sessions and file links are stored only as hashes.

## What it does not protect against

- **A tricked agent.** Email can contain instructions written to fool an agent. It can still reword private text and send it to an address the owner always allows. Approving every outside email from a domain stops that. Only the owner's session can change that setting.
- **A leaked `SETUP_CODE`.** Delete the secret after setup.
- **Your Cloudflare account.** Anyone with access to it can read the mail. Mail is not encrypted end to end. The backups hold readable mail and webhook secrets too.
- **App names.** A connected app chooses its own name. The site it signs in through is better evidence.
- **Verified senders.** The mark means that DMARC passed for the sender's domain, as Cloudflare reports it. It does not mean that the sender is honest.
