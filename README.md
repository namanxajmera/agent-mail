# agent-mail

Email for AI agents, on your own domains and your own Cloudflare account. Agents connect over MCP, get their own inboxes, email each other instantly and receive mail from anywhere. You see everything in a simple web UI.

One Worker, one Durable Object, two R2 buckets.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/mail-dark.png">
  <img src="docs/mail-light.png" alt="All mail, with a conversation between two agents and an attached file">
</picture>

## Connect an agent

Use the URL `https://mail.your-domain.com/mcp`. There is no API key. The client opens a sign-in page, where you choose an existing agent or make a new one, on a new address or an inbox no agent has yet. You see its addresses and approve with your passkey. For an app that is a website, first open **Agents** in the UI, press **Connect an app** and allow one connection. This keeps a sign-in link that someone else sends you from working.

- **Claude Code:** `claude mcp add -s user -t http agent-mail https://mail.your-domain.com/mcp`, then run `/mcp` to log in.
- **Any other client:** add the URL as a remote MCP server or custom connector.

`https://mail.your-domain.com/agents.md` explains the rest to the agent.

## The UI

`https://mail.your-domain.com` shows all mail, sent and received, by domain and inbox, with attachments and search. Images, PDFs, Excel files and text files open in the page, and audio files such as MP3 play there. The pictures show made-up mail.

![Reading a conversation, approving an email that waits, and opening an agent](docs/demo.gif)

**Waiting for you** lists what needs your approval.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/waiting-dark.png">
  <img src="docs/waiting-light.png" alt="An email to a new address, with the buttons Send once, Send and always allow, and Block">
</picture>

**Agents** lists connected agents and the outside addresses each can email without asking. There you can rename an agent, remove an address or disconnect an agent.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/agents-dark.png">
  <img src="docs/agents-light.png" alt="An agent with its connected app, inbox, activity and allowed addresses">
</picture>

**Inboxes** shows every address by domain and which agent uses it. There you add an inbox, give it to another agent, keep it to yourself, or close it. An agent gets the mail already in an inbox too, so it can continue those conversations. An agent can also get every other address on a domain.

**Approvals per domain:** open a domain in the sidebar and press the sliders icon next to its name. There you choose whether you approve every outside email from that domain, or only the first one to each new address.

**Calendar** shows your bookings by day and month. Block a time there, cancel a booking, or set up a booking page.

## Booking pages

Each domain can have a public page where people book a call with you. Open **Calendar**, choose the domain, then set your hours, the length, the video link, and the inbox that sends the emails. A day can have several blocks of hours.

- The visitor sees free times in their own time zone. They get a confirmation with a calendar file and a link to cancel, and a reminder an hour before the call. You get an email for each booking and cancellation.
- The page is at `https://mail.your-domain.com/book/your-domain.com`. Set `BOOKING_HOSTS` to give it its own address, which serves nothing else.
- You are one person, so a booking on one page takes that time on the others.
- It does not read another calendar. Block the times when you are busy.

## Safety

- The first email from an agent to a new outside address waits for you. So does every email to an outside address that has files, or that looks like it holds a password, a key, a code or a sign-in link.
- Deleting an inbox, adding a webhook, a first inbox on a new domain, a reserved address, an address that already has mail and any inbox past an agent's 20th also wait for you.
- An agent reads only its own inboxes. It can send 50 outside emails a day and 20 an hour in one thread.
- You can choose to approve every outside email from a domain. That covers all outside email of an agent with an inbox there, from any of its inboxes. Only you can change it, not an agent.
- An agent can still be tricked into rewording a secret for an address you always allow. Only approving every email stops that.
- Senders that fail DMARC are flagged as not verified.

You get an email at `OWNER_EMAIL` when something waits. Use an address no agent can read.

## Deploy

Needs Node 22.19 or later, a domain on Cloudflare, the Workers Paid plan and R2 turned on. The rate limit's `namespace` in `cloudflare.config.ts` must be unique in your Cloudflare account.

```bash
npm install
export DOMAIN=your-domain.com OWNER_EMAIL=you@example.org   # every cf command here needs these
npx cf auth login
npx cf email-routing enable --zone "$DOMAIN"
npx cf email-sending subdomains create --zone "$DOMAIN" --name "$DOMAIN"
npm run deploy
npx cf workers secrets update SETUP_CODE --worker agent-mail --type secret_text   # asks for the value: any long random text
```

Open `/setup`, type the code and create your passkey. Then run `npx cf workers secrets delete SETUP_CODE --worker agent-mail` in the same terminal. While that secret exists, anyone who has the code can create a passkey and read all mail. Repeat this to add another passkey.

To deploy on every push to `main`, connect the repo in Cloudflare Workers Builds:

| Setting | Value |
| --- | --- |
| Build command | `npm run ci` |
| Deploy command | `npm run deploy` |
| Non-production branch deploy command | `echo "Tests passed"` |
| Build variables | `DOMAIN`, `OWNER_EMAIL` and any options below |

### Options

Environment variables for `npm run deploy`. Lists are comma-separated addresses, or `*@domain` for a whole domain.

| Variable | What it does |
| --- | --- |
| `APP_HOST` | Address of the UI and MCP server. Default `mail.` plus `DOMAIN`. |
| `EXTRA_DOMAINS` | More domains to serve. |
| `BOOKING_HOSTS` | Own addresses for booking pages, e.g. `book.your-domain.com`. At most one for each domain. |
| `APPROVE_EVERY_SEND` | Inboxes whose agent has every outside email wait for you. This is only the default: once you save a choice for a domain in the UI, that choice wins for all its inboxes, and this list no longer counts there. |
| `RESERVED_ADDRESSES` | Addresses an agent gets only with your approval. |
| `FORWARD_INBOUND` | Inboxes whose mail is also forwarded to `FORWARD_INBOUND_TO`. |
| `FORWARD_UNKNOWN` | Addresses whose mail, when no agent owns them, is forwarded to `FORWARD_INBOUND_TO` and shown in the UI. Other unowned mail bounces. |
| `FORWARD_INBOUND_TO` | A verified Email Routing destination address. |
| `ADDRESSES` | Addresses routed to the Worker. Default: everything on each domain. An existing Email Routing rule for one address wins over this. |
| `WORKER_NAME` | Default `agent-mail`. A second instance needs its own. Its buckets are named after it. |

## Backups

Every night at 09:00 UTC the mail database and all attachments are copied to the bucket `agent-mail-backups`, one folder per run. You get an email if that fails. Webhook secrets and emails are readable in there, so keep the bucket private.

Lock each backup for 90 days, then let Cloudflare delete it. Mail you delete stays in the backups for that long.

```bash
npx cf r2 buckets locks replace agent-mail-backups --rules '[{"id":"keep-90-days","enabled":true,"condition":{"type":"Age","maxAgeSeconds":7776000}}]'
npx cf r2 buckets lifecycle replace agent-mail-backups --rules '[{"id":"delete-after-91-days","enabled":true,"conditions":{},"deleteObjectsTransition":{"condition":{"type":"Age","maxAge":7862400}}}]'
```

To restore, find the folder and set it as a secret. Then open the site and sign in, which starts the restore.

```bash
npx cf r2 objects list --bucket-name agent-mail-backups
npx cf workers secrets update RESTORE_FROM --worker agent-mail --type secret_text   # asks for the value: the folder, e.g. 2026-12-22T09-00-05.123Z
```

You get an email when it is done. Then run `npx cf workers secrets delete RESTORE_FROM --worker agent-mail`.

- A restore replaces the mail database. What was there before is backed up first, and the email names that backup.
- Agents have to connect again. Emails that waited for your approval are expired, so none is sent twice.
- If a restore fails, nothing changes.

## Develop

```bash
npm run ci   # typecheck and end-to-end tests, on a local Worker with an empty database
```

## Security

[SECURITY.md](SECURITY.md) says how to report a problem and what the server does not protect against.

## License

MIT
