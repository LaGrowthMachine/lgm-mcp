# La Growth Machine MCP server: professional social network and email outreach from Claude and ChatGPT

Connect La Growth Machine (LGM), the multichannel sales outreach platform, to Claude, ChatGPT, Claude Code, Cursor or Codex. Build audiences from Sales Navigator, write and edit campaign sequences, clear your professional social network and email inbox, and measure which campaigns turn replies into meetings and pipeline. Built for GTM engineers, RevOps, sales managers and SDR teams.

**Server URL: `https://mcp.lagrowthmachine.com`**. Sign in with your La Growth Machine account (OAuth), no API key needed. See [Connect](#connect).

**Reads and writes.** Read tools run without confirmation. Sending a message, editing a campaign or enriching a lead asks you first. A campaign with Auto-enrichment on (set in the LGM app, or turned on in a copy made by duplicate_campaign or import_campaign_by_code when the copied campaign enriches its leads) spends up to 5 credits per lead it enriches, 20 per phone number found, including leads added after launch: you are told before launching or resuming. A launched campaign also contacts the leads added to its audience later, with no new confirmation.

**What the write tools can do.** Send: messages on the professional social network (text or voice) and emails to a lead, and launch or resume campaigns that send professional social network invitations, professional social network messages and emails. Add leads to an audience, once or continuously from the professional social network; the campaigns using that audience contact them. Publish: share a campaign's sequence and messages with anyone holding its code. Delete: audiences (and, on request, their leads, with no way to restore them), a lead's personalized messages, campaign steps, a lead's place in an audience or a campaign. Spend credits: the enrichment you request, a campaign's Auto-enrichment, and an audience set in the LGM app to enrich the leads imported into it from the professional social network. Change access: share or stop sharing a campaign by code, choose which professional social network account and email addresses send a campaign. Send to your integrations: lead status changes, pauses and campaign data go to your CRM (HubSpot, Pipedrive) and webhooks (Make, Zapier). In a workspace flagged by a HubSpot marketplace install, launching, resuming or copying a campaign disconnects the workspace's CRM once; reconnect it in the LGM app.

[Product page](https://lagrowthmachine.com/mcp/?utm_source=github&utm_medium=readme&utm_campaign=mcp) · [Add to Claude](https://claude.ai/customize/connectors) · [Help center](https://help.lagrowthmachine.com?utm_source=claude&utm_medium=mcp&utm_campaign=claude-store) · [Privacy policy](https://lagrowthmachine.com/privacy-policy?utm_source=claude&utm_medium=mcp&utm_campaign=claude-store) · [LGM Skills](https://github.com/laGrowthMachine/gtm-system)

## Connect

Paste one URL, sign in to La Growth Machine, done. No API key to copy, nothing to install. You need an active La Growth Machine workspace.

```
https://mcp.lagrowthmachine.com
```

### Claude (claude.ai, Desktop, mobile)

1. In Claude, open **[Customize > Connectors](https://claude.ai/customize/connectors)** and search **La Growth Machine** in the directory.
   Not listed? Click **Add custom connector**, name it *La Growth Machine* and paste the URL above. On Team and Enterprise plans, an owner may have to add it first.
2. Click **Connect**, sign in to La Growth Machine and approve. You are back in Claude, ready to ask.

### ChatGPT

1. In ChatGPT, open **Settings > Apps** and create an app (developer mode must be on; on Business and Enterprise plans a workspace admin enables it).
2. Name it *La Growth Machine*, paste the URL above and choose **OAuth** authentication.
3. Click **Connect**, sign in to La Growth Machine and approve.

### Claude Code

```bash
claude mcp add --transport http --scope user LaGrowthMachine https://mcp.lagrowthmachine.com
```

Then type `/mcp` in Claude Code, pick **LaGrowthMachine** and sign in from your browser.

### Cursor

Add the server to `~/.cursor/mcp.json` (or **Cursor Settings > MCP > Add new MCP server**):

```json
{
  "mcpServers": {
    "LaGrowthMachine": { "url": "https://mcp.lagrowthmachine.com" }
  }
}
```

Cursor asks you to sign in to La Growth Machine on first use.

### Codex

```bash
codex mcp add LaGrowthMachine --url https://mcp.lagrowthmachine.com
codex mcp login LaGrowthMachine
```

### Any other MCP client

Any client that supports remote MCP servers (Streamable HTTP) and OAuth works with the same URL. Without OAuth support, use an [API key](#api-key-clients-without-oauth).

## What you can ask Claude

**Build audiences and leads**
- "Create an audience called 'DACH VPs of Sales' from this Sales Navigator search URL, using my main professional social network identity."
- "Import everyone who commented on this professional social network post into a new audience."
- "Add this professional social network profile as a lead in the 'Q4 partners' audience with a note about our last call."
- "Find a pro email for Marie Dupont at Acme." (credit cost is shown and confirmed before spending)

**Write and manage campaigns**
- "Duplicate 'VP Sales Q2', rename it 'VP Sales Q3' and assign the new audience."
- "Show me the sequence of 'DACH Enterprise' and rewrite step 3 so it is shorter and ends with a question."
- "Build a campaign from scratch: visit the profile, send a connection request, then a professional social network message once accepted or an email after a week."
- "Add an email follow-up three days after the professional social network message in my draft 'VP Sales Q3'."
- "Turn on HubSpot sync and skip already-contacted leads on this campaign, then resume it."

**Handle replies**
- "Which conversations are waiting for my reply? Draft an answer for each."
- "Send a professional social network voice message to John Smith from my main identity."
- "Snooze every 'not now' conversation for two weeks and archive the out-of-office ones."
- "Which calls do I have to make? I just reached Jean Dupont, he's interested — close his call task."

**Analyze performance**
- "Compare reply rates and conversions across my running campaigns and flag anything under 10% acceptance."
- "Which step of 'DACH Enterprise' loses the most leads?"
- "Give me the reply rate per step and per channel for the last 30 days." (read-only SQL over your activity logs)

## Who it is for

- **GTM and growth engineers, RevOps**: you run the outbound stack (Clay, HubSpot, La Growth Machine) and want campaign data and actions in the same chat as the rest of your tooling.
- **Heads of sales and team leads**: pipeline contribution per campaign without opening a dashboard.
- **SDRs and AEs**: one place to handle professional social network and email conversations and follow-ups.

## Go deeper with LGM Skills

The MCP gives Claude your data. [LGM Skills](https://github.com/laGrowthMachine/gtm-system) give it the method. **Campaign Analyzer** pulls stats and sequences through this MCP and returns prioritised fixes (weak steps, missing follow-ups, targeting mismatches). Segmentation Advisor and Copywriting Coach are next.

> "Analyze my 'VP Sales Q2' campaign and tell me what to improve."

## Tools

### Read (no confirmation needed)

| Tool | Description |
|------|-------------|
| `list_campaigns` | List outreach campaigns, filter by status, name or date |
| `list_public_campaigns` | Public campaign templates to copy, useful when you have no campaigns yet |
| `get_campaign_stats` | Leads contacted, acceptance rate, reply rate, conversions |
| `get_campaign` | Settings and state of a campaign: status, audience, channels, sender identity, CRM sync, enrichment |
| `get_campaign_leads_stats` | Each lead's progress in a campaign: status (sequence running, paused or ended), connection, replies, and the actions done on each channel |
| `get_campaign_messages` | Messages and call scripts of a campaign, in step order, with content, channel, step and same-thread follow-ups |
| `get_campaign_steps` | Campaign steps with stepId, channel, order, message attached or not, same-thread follow-ups, steps before and after with their conditions |
| `get_campaign_sequence` | Full workflow of a campaign as the editor graph: steps, links, delays, conditions, read-only bricks |
| `get_public_campaign_sequence` | Full workflow of a public or shared campaign model, to reuse or rework in a new campaign |
| `get_shared_campaign_sequence` | Full workflow of a campaign shared with an access code |
| `get_sequence_graph_guide` | Format, creatable bricks, rules and error codes of the sequence graph, read before building one |
| `validate_campaign_sequence` | Check a sequence graph against LGM's rules without writing anything |
| `preview_campaign_sequence` | Show the sequence as an interactive graph, once per save, right before it |
| `get_campaign_by_code` | Preview a campaign shared by code (name, sequence inventory, message contents) without importing it |
| `get_lead_message` | One lead's own version of a step's message: text and status (to send, sent, unused) |
| `list_lead_messages` | Leads that have their own version on a step, with each status |
| `list_audiences` | Every audience with id, name and lead count; `deletionPending` on an audience being deleted |
| `get_audience` | Audience name, size, type and import status |
| `get_audience_leads` | Leads of an audience: company, role and email status; contact details, segmentation fields and custom attributes on request |
| `search_lead` | Find a lead by id, CRM id, professional social network URL, email, or name and company |
| `get_lead_logs` | Activity history of a lead, on all channels |
| `get_lead_conversations` | All conversation threads with a lead |
| `get_conversation_messages` | Latest messages of a conversation |
| `get_conversations_to_reply` | Inbox conversations waiting for your reply |
| `get_unread_conversations` | Unread inbox conversations, newest first |
| `get_favourite_conversations` | Starred conversations, optionally only those that replied |
| `list_manual_tasks` | Calls to make and custom messages to write, oldest first, with the lead; its phone on request |
| `search_conversations` | Inbox search by text, identity, campaign, audience, channel, status, dates, flags |
| `list_identities` | Connected professional social network and email identities |
| `list_identity_email_addresses` | Email addresses of an identity and which ones are connected |
| `list_members` | Account members (memberId for professional social network sends) |
| `list_workspaces` | Workspaces you can act in, each with crmFromMarketplace (set by a HubSpot marketplace install): true when LGM will disconnect its CRM at the next campaign copy, launch or resume, or campaign created in the LGM app |
| `get_credits` | Credit balance (total and perishable) |
| `get_enrich_result` | Result of an enrichment request |
| `get_bigquery_logs_guide` | Schema, metric definitions and example queries for `ask_your_outbound` |
| `ask_your_outbound` | Read-only SQL over your activity logs: funnels, reply rates, per-step breakdowns |

### Write (Claude asks before acting)

| Tool | Description |
|------|-------------|
| `create_audience_from_url` | Create or fill an audience from a Sales Navigator search, professional social network search, post or event URL; spends credits when the leads enter a running campaign with Auto-enrichment on or the audience is set to enrich its leads |
| `create_lead` | Create or update a lead, attach it to an audience, set custom attributes and notes; updating a lead synced with a CRM queues an update to that CRM, and a lead entering a running campaign with Auto-enrichment on spends credits |
| `remove_lead_from_audience` | Remove a lead from one audience or all of them, stopping it in the campaigns that use it |
| `blacklist_companies` | Add up to 100 website or email domains in one call to the workspace's company blacklist, whose leads are skipped in every campaign on every channel; outcome of each domain |
| `create_audience` | Create an empty audience |
| `rename_audience` | Rename an audience, everywhere it appears |
| `delete_audience` | Delete up to 25 audiences, keeping their leads unless asked; previewed, then confirmed; an audience that a running, paused or ready-to-launch campaign uses is refused, without stopping the others |
| `enrich_lead` | Find a pro email or phone number, or refresh professional social network fields; cost previewed, then confirmed |
| `enrich_post` | Fetch a public professional social network post's text, author and engagement (1 credit, confirmed first) |
| `duplicate_campaign` | Copy a campaign and its sequence into a new draft, optionally under a chosen name; the copy keeps the source's Auto-enrichment, and a source on the former Enrich Leads gets Auto-enrichment (data + verified email); when list_workspaces shows crmFromMarketplace (set by a HubSpot marketplace install), disconnects the workspace's CRM a single time; once reconnected in the LGM app, it is not disconnected again; for a workspace not in list_workspaces, disconnects its CRM a single time if the flag was set by a HubSpot marketplace install |
| `rename_campaign` | Rename a campaign |
| `set_campaign_language` | Set the language of a campaign's gender variables |
| `set_campaign_audience` | Assign or change the audience of a not-yet-started campaign |
| `set_campaign_identity` | Change the identity (with its accounts connected on each channel) of a not-yet-launched campaign |
| `set_campaign_sender_email_addresses` | Choose which connected email addresses a not-yet-launched campaign sends from |
| `edit_campaign_message` | Replace the content (and subject) of a campaign step's message, invitation note or call script (`overwrite` to replace a written content) |
| `add_campaign_step_message` | Write the content of a step: a message, the note of a connection request or the script of a call |
| `write_lead_message` | Write one lead's own version of a step's message, sent instead of the shared message |
| `write_lead_messages` | Write up to 100 lead versions of a campaign's step messages in one call, with the outcome of each |
| `delete_lead_message` | Delete one lead's version so the lead gets the shared message again |
| `create_campaign_with_sequence` | Create a draft campaign with its sequence graph in one call; messages are attached afterwards, nothing is sent |
| `replace_campaign_sequence` | Replace the whole sequence graph of a draft campaign; removed steps lose their messages, and a kept step that is no longer an email, a professional social network message or an invitation loses its per-lead messages; refused if the sequence was saved since it was read |
| `set_campaign_setting` | Enable or disable `outOfOffice`, `skipAlreadyContacted` or `ignoreEmojiOnlyReplies` (the last two need a READY or PAUSED campaign) |
| `set_campaign_crm_sync` | Enable or disable HubSpot / Pipedrive sync on a campaign that is not running |
| `pause_campaign` | Pause a running campaign; pending actions wait until resumed |
| `resume_campaign` | Resume a paused campaign where each lead stopped, including leads added to its audience during the pause; leads added later are contacted too, with no new confirmation; can spend credits when the campaign has Auto-enrichment on; when list_workspaces shows crmFromMarketplace (set by a HubSpot marketplace install), disconnects the workspace's CRM a single time; once reconnected in the LGM app, it is not disconnected again; for a workspace not in list_workspaces, disconnects its CRM a single time if the flag was set by a HubSpot marketplace install |
| `launch_campaign` | Launch a draft campaign: contacts its audience and, with no new confirmation, the leads added to it later; spends credits on the leads to enrich when the campaign has Auto-enrichment on (up to 5 per lead, 20 per phone number found); refused with the reasons when something is missing (audience, step content, sender email address, professional social network connection) or a plan limit is reached; when list_workspaces shows crmFromMarketplace (set by a HubSpot marketplace install), disconnects the workspace's CRM a single time; once reconnected in the LGM app, it is not disconnected again; for a workspace not in list_workspaces, disconnects its CRM a single time if the flag was set by a HubSpot marketplace install |
| `share_campaign_by_code` | Generate (or return) a campaign's share code: anyone holding it, in any LGM workspace, can preview and import a copy; sequence, messages and Auto-enrichment setting only |
| `stop_sharing_campaign_by_code` | Revoke a campaign's share code; copies already imported are untouched |
| `import_campaign_by_code` | Import a campaign shared by code as a READY draft copy in your workspace; the copy keeps the source's Auto-enrichment, and a source on the former Enrich Leads gets Auto-enrichment (data + verified email); when list_workspaces shows crmFromMarketplace (set by a HubSpot marketplace install), disconnects the workspace's CRM a single time; once reconnected in the LGM app, it is not disconnected again; for a workspace not in list_workspaces, disconnects its CRM a single time if the flag was set by a HubSpot marketplace install |
| `send_message` | Send a message to a lead from a connected identity, on the channel chosen (an email starts a new thread or replies in one); refused for an unsubscribed lead or a lead whose company is in the company blacklist |
| `snooze_conversation` / `unsnooze_conversation` | Hide a conversation until later, or bring it back |
| `archive_conversation` / `unarchive_conversation` | Remove a conversation from the active inbox, or restore it |
| `save_identity_preference` | Save a key-value preference on an identity |
| `set_lead_status` | Set a lead's qualification tag in one campaign (Interested, Not interested, Wrong target, Call booked) — ends the lead's sequence in that campaign for good if it is still running |
| `pause_lead` | Pause a lead's sequence in some of its campaigns or all of them, keeping its personalized messages and tag; nothing is sent until it is resumed |
| `resume_lead` | Resume a paused lead's sequence where it stopped; a pause set by LGM (out of office, open CRM deal) or with no known reason is resumed only once you confirm; can spend credits in a campaign that has Auto-enrichment on |
| `unsubscribe_leads` | Unsubscribe up to 100 leads from the whole workspace by email, professional social network profile URL, lead id, or first name, last name and company (GDPR opt-out): no campaign contacts them again, on any channel; at the lead's request by default (only support can undo it; a lead your team had unsubscribed becomes the lead's request) or as a team decision; an email or professional social network profile that matches no lead creates one, already unsubscribed and outside any audience; a name with its company only finds an existing lead, and when it matches several, nothing is unsubscribed until you pick one; each new unsubscription triggers the workspace's "lead unsubscribed" Zapier zaps set to All campaigns and, for a lead linked to HubSpot or Pipedrive, its CRM action |
| `complete_call_task` | Complete a call task: decisive with the lead's answer (stops the lead's sequence) or unreachable (the sequence continues) |
| `complete_message_task` | Complete a custom-message task with your message, on the task's channel; the campaign sends it to the lead. Refused for an unsubscribed lead or a lead whose company is in the company blacklist |

## Advanced setup

### API key (clients without OAuth)

Pass an API key from [Settings > API](https://app.lagrowthmachine.com/settings/integrations/api) in the `X-LGM-API-KEY` header:

```bash
claude mcp add --transport http --scope user LaGrowthMachine \
  https://mcp.lagrowthmachine.com \
  --header "X-LGM-API-KEY: <your-api-key>"
```

Replace `claude mcp add` with your client's equivalent command.

### Claude Desktop extension (.mcpb, API key)

1. Download `lgm-mcp.mcpb` from the [latest release](https://github.com/LaGrowthMachine/lgm-mcp/releases/latest).
2. Double-click to open with Claude Desktop, click **Install**.
3. Paste your LGM API key from [Settings > API](https://app.lagrowthmachine.com/settings/api?utm_source=claude&utm_medium=mcp&utm_campaign=claude-store). The key is stored in the OS keychain.

## FAQ

**Does La Growth Machine have an MCP server?**
Yes. This is the official, open-source (Apache 2.0) MCP server, listed in the Claude connectors directory and usable with any MCP client at `https://mcp.lagrowthmachine.com`. More on the [product page](https://lagrowthmachine.com/mcp/?utm_source=github&utm_medium=readme&utm_campaign=mcp).

**Can Claude send professional social network messages or emails through La Growth Machine?**
Yes, from any identity connected to your LGM account, text or voice on the professional social network, new thread or reply by email. Claude asks for confirmation before every send.

**Can I create a campaign from scratch?**
Today Claude duplicates an existing campaign, then edits its steps, audience and settings. Creating from a blank sequence is on the roadmap.

**Does it work with HubSpot or Pipedrive?**
Yes. Claude can enable or disable CRM sync per campaign. Deals and contacts stay in your CRM; LGM pushes outreach activity to it.

**Is it free?**
The server is free and open source. You need an active La Growth Machine workspace. Enrichment tools spend LGM credits and always preview the cost first.

**What data leaves my account?**
Your data goes only to your AI client during the conversation. The server sends one first-party analytics event per tool call (tool name only, no content). See Privacy below.

## Privacy

This connector calls the [La Growth Machine](https://lagrowthmachine.com?utm_source=claude&utm_medium=mcp&utm_campaign=claude-store) API on your behalf, over OAuth or your API key. Data is fetched on demand and used only inside your AI conversation. Nothing is stored beyond your credentials (OS keychain for the desktop extension). Your data is not shared with any third party.

Full policy: [lagrowthmachine.com/privacy-policy](https://lagrowthmachine.com/privacy-policy?utm_source=claude&utm_medium=mcp&utm_campaign=claude-store)

### Usage analytics and opt-out

On each tool call the server sends one first-party event to `https://apiv2.lagrowthmachine.com/flow/tracking/mcp`: the event name (`mcp_tool_called`, or `mcp_preference_saved` for `save_identity_preference`) and the tool name. No conversation content, lead data, message bodies or arguments. The request is fire-and-forget and never blocks a result.

Opt out: enable **"Disable usage analytics"** in the extension settings, or set `LGM_DISABLE_TELEMETRY=true` for self-hosted and other clients.

## Support

- Help center: [help.lagrowthmachine.com](https://help.lagrowthmachine.com?utm_source=claude&utm_medium=mcp&utm_campaign=claude-store)
- Issues: [github.com/LaGrowthMachine/lgm-mcp/issues](https://github.com/LaGrowthMachine/lgm-mcp/issues)

## License

Apache 2.0, see [LICENSE](LICENSE). Copyright 2026 La Growth Machine.
