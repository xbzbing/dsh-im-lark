# dsh-im-lark

[简体中文](README.md) · **English**

![dsh-im-lark: Feishu / Lark sessions and cloud-document tools](assets/hero.en.png)

A Feishu / Lark session and cloud-document tool plugin for DeepSeek Harness: drive sessions from Feishu, or let agents in Web or IM sessions read authorized documents, turn reports into Feishu / Lark cloud documents and send results to the owner's DM.

| Use case | Available capabilities |
| --- | --- |
| **Chat from anywhere** | DM the bot or @mention it in a group, exchange text, images and files, and receive question and task reminders |
| **Keep results in documents** | Read authorized new-generation online documents (including document content in a knowledge base), create documents, append Markdown, replace text blocks and delete plugin-created documents in its registry |
| **Get results in your DM** | Have an agent send Markdown cards, local images or files to the owner's DM |

Session access has two independent modes; cloud-document and send tools are available in Web / IM sessions in either mode, registered according to the app permissions:

| Mode | Switch | Needs the core | Behaviour |
| --- | --- | --- | --- |
| **Standalone** (default) | Connect Feishu, turn off "Use my super agent" | No | The plugin creates its own session and you chat in Feishu directly; text commands, question and approval reminders are handled by the plugin |
| **Core** | Connect Feishu + Use my super agent | Yes | Feishu becomes another entry point to the Web UI: messages, commands and reminders all go to the core |

The two modes are mutually exclusive: the core is used only when "Use my super agent" is on and the core service is running; otherwise everything stays standalone, so a message is never handled twice. The core switch on the panel is disabled when the core is not installed.

## Features

- **Feishu / Lark cloud documents**: read titles, content and blocks of authorized new-generation online documents (including documents in a knowledge base); create documents with Markdown, append at the end, replace one text block and delete plugin-created documents in its registry. App identity only; adding the owner as a collaborator after creation is best-effort. No sheets, bitable or wiki space and node management (see "Model tools" below for link formats, permissions and boundaries)
- **Inbound**: text, rich text, images and files; images and files are saved to the plugin workspace (the session working directory in standalone mode) and their local paths are included in the message; voice, video and stickers get an explicit notice instead of being dropped silently
- **Outbound**: Markdown cards (local images can be embedded in the body), images and files; long answers are split by both character count and card size limits. Ordinary core deliveries can be a single card with inline images too: once the bridge declares `outbound.inlineImages`, the core sends image positions as anchors and the bridge replaces them with `image_key`; with an older core that sends no anchors, behaviour is unchanged (this needs a core release carrying the protocol, and the path has not been verified against a real tenant yet)
- **Quoted replies**: answers quote the message that triggered them, in DMs and groups alike
- **Processing feedback**: an incoming message gets a `Get` reaction first; `DONE` is added to the original message only after the answer is actually delivered, and the two stay side by side. Being queued is not completion (the core queues the message and runs the task asynchronously). In core mode the plugin follows the core's `completes` markers (stall notices, dispatch receipts and transfer confirmations never carry them; cancelled, failed, approval-rejected or token-limit-truncated rounds do not carry them either, because they have no normal answer; older cores do not send them at all). Standalone mode aligns reactions per turn, and reminder answers are marked at settlement time (when only some questions are answered the reminder is still waiting, so no `DONE`). On failure only `Get` remains — never a false "done". Each message is marked once. Feishu has no official "typing" API
- **Card updates**: streaming answers update the same card in place; after platform limits (14 days, 5 QPS per card) a new card is sent
- **Interactive cards**: in core mode, single- and multi-select questions are answered in Feishu and the result is returned to the core. **Several questions at once still use one card**: every question lives in the same form and one submit button answers them all (the core requires all answers in one submission); controls are namespaced by question index, questions without options take free text through an input, and a missing answer or a multi-ticked single-select points at the offending question and redraws the card. Standalone mode sends single questions as cards too. **Approvals** are never answered in IM — the card points at the Web UI; when questions exceed the card component or size limit the bridge sends a plain-text card with the questions, options and reply format, so the user can just reply in words. Both modes support an "other" input
- **Groups**: only messages that @mention the bot are handled (only the @-scoped group permissions are requested); the whole group is never read
- **Group @ mentions (core mode)**: when the core declares `group-mentions`, the owner's own group @ mentions still go to the front session and reply to the original group; other people's group @ mentions go to the core as `im.mention` signals, with images attached to the signal and file messages reduced to placeholder text. Group replies support only one-shot text/Markdown and images and are sent only to groups that have mentioned the bot before; a reply whose text contains a hand-written `<at>` tag is rejected outright (it would bypass member validation, the same rule as the group-send tool). Older cores without this capability and standalone mode keep the previous behaviour; nothing is enabled until the core implements the protocol. Group reply rendering, images-before-text ordering and rate limiting have not been verified on a real tenant yet
- **Task reminders**: in standalone mode, a long turn (30 minutes by default) sends a reminder with elapsed time and conclusion when it ends; a failed or externally aborted turn is reported immediately with the original error. A stop pressed by the owner is not a failure
- **Panel**: create an app with one scan on the Web plugin page, or enter App ID / App Secret manually; see connection state, toggle send/receive and core mode, change message behaviour; in standalone mode, adjust in-turn steering, session workspace, question/approval reminders and long-task reminders
- **Permission awareness**: after binding, the plugin reads the app's enabled permissions and registers model tools accordingly; a collapsed "Bot permissions" card shows the chat/doc permission count in its title once bound, and expands to the enabled tools plus the matching chat/document scopes

> Question cards have been verified in a real Feishu tenant in both standalone and core mode, in **both shapes — one question and several questions inside one form**: single and multi select are distinguished by card copy, several questions are laid out as ①②③ with bold headings, and a submission returns the checked options plus the "other" input per question. Rejected answers give visible feedback in both modes: a card that can still be answered is **re-rendered whole** with the reason (Feishu form submissions are one-shot; a text-only hint would leave the card unclickable), previously checked and typed content is restored, and you can adjust and submit again; a card that can no longer be answered becomes invalid and loses its checkboxes. `Get` / `DONE` reactions and card layout vary slightly with tenant settings; what you see is what the platform does.

## Install

Stable releases go to `latest`, prereleases to channel tags (`stage` / `rc`); they never overwrite each other:

```bash
# stable
dsh plugin --profile web add dsh-im-lark

# prerelease
dsh plugin --profile web add dsh-im-lark@stage
```

From source (development):

```bash
npm install
npm run build
dsh plugin --profile web add file:/absolute/path/dsh-im-lark
```

A `file:` dependency is an **injected copy**: once installed into the profile's `node_modules` it is decoupled from the repo. After changing code run `npm run build`, then remove and re-add to sync the running host.

```bash
dsh plugin --profile web remove dsh-im-lark
dsh plugin --profile web add file:/absolute/path/dsh-im-lark
```

No need to restart `dsh web` after reinstalling: the host half is hot-reloaded, so just refresh the browser. Open **Settings → Lark Bot** (or **Plugins → dsh-im-lark**) to enter credentials.

### Create an app by QR code

On the panel, under "App credentials", click "Create app by QR code", scan the QR code with Feishu and confirm on your phone. Credentials are saved and the connection starts automatically; the QR code is valid for 1 hour and can be used by one user only.

The created app still needs its permissions and event subscriptions confirmed (next section). If the long connection never receives messages, first check that "Event subscriptions" uses the **long connection** mode and that `im.message.receive_v1` is subscribed.

## Feishu setup

1. Create an **enterprise self-built app** on the [Feishu Open Platform](https://open.feishu.cn/app) and copy its App ID and App Secret.
2. **Add app capability → Bot**.
3. Under **Permissions**, enable:
   - `im:message.p2p_msg:readonly` (receive DM messages)
   - `im:message.group_at_msg:readonly` (receive group messages that @mention the bot)
   - `im:message.group_at_msg.include_bot:readonly` (optional: receive group @ mentions from other bots; `group_at_msg:readonly` alone does not receive bot mentions)
   - Sender and group name lookup for group @ mentions (optional): requires group info or member-read permissions (for example `im:chat.members:read` or `im:chat:readonly`, the same scope set as `lark_chat_members`); without them the signal is still reported, with the name left blank
   - `im:message:send_as_bot` (send messages as the bot)
   - `im:resource` (upload/download images and files)
   - Reaction permissions (optional): the reaction-related scopes in the console. Missing them does not break the main flow; the "processing" hint degrades to not being sent
   - Cloud docs (optional, for the model tools): `docx:document:readonly`, `docx:document:write_only`,
     `docx:document.block:convert`, `wiki:node:read`; add `docx:document` to create documents,
     `drive:drive` to delete them, `docs:permission.member:create` to share a document with the owner,
     and `docs:document.media:download` to download images embedded in cloud documents (`docs:doc`,
     `docs:doc:readonly`, `drive:drive` or `drive:drive:readonly` also work). After adding scopes, **create and publish a version**, otherwise they do not take effect
   - Read the permission list (for the panel): `application:application:self_manage`. Without it the
     permission card shows a read failure and tools fall back to the full set; existing send/receive
     behaviour is unaffected
4. **Events & callbacks**:
   - "Event subscriptions": choose the **long connection** mode and subscribe to `im.message.receive_v1`;
   - "Callback configuration": add `card.action.trigger` (needed for card interactions), also over the long connection
5. **Publish a version** and wait for admin approval; before publishing only the developer can use it.

> Long-connection mode needs no public URL and no request URL. Each app allows up to 50 long connections; with multiple instances **only one** connection receives events, so do not scale horizontally by running several processes.

## Configuration

Static config lives in the profile patch; restart to apply:

```yaml
- id: dsh-im-lark
  name: dsh-im-lark
  config:
    domain: feishu          # feishu (default) or lark (international)
    maxText: 2000           # max characters per message; longer text is split automatically
    typingIndicator: true   # Get on receipt; DONE on the original message after delivery (Get is never removed)
    replyStatus: false      # append model, elapsed time and tokens to the answer
    directBusyMode: steer   # all standalone sends while the target turn is running: steer / queue (legacy interrupt migrates to steer; /queue always queues)
    directWorkspaceId: ''   # workspace id for standalone sessions; empty uses the auto-created default
    questionReminders: true # standalone: send a Feishu reminder when a question or approval is waiting
    questionDelayMinutes: 5 # how long to wait before reminding (0–120): answering in the Web UI within this window avoids it
    longTaskReminders: true # standalone: send a completion reminder when a turn exceeds the threshold
    longTaskMinutes: 30     # long-task threshold (1–1440 minutes)
    failureReminders: true  # standalone: report a failed or externally aborted turn immediately
    agentTools: true        # register model tools (send messages/images/files, recall, read/write cloud docs)
    docBaseUrl: ''          # prefix for generated doc links, e.g. https://x.feishu.cn; empty falls back to the file list
    docFolderToken: ''      # app folder for new documents; empty uses the app root
```

Items editable in the panel are written to `$DSH_HOME/.dsh-im-lark/config.json` and survive a reinstall. Credentials live in `credentials.json` (directory 0700, file 0600); logs and errors only ever show the last six characters of the App ID. The panel shows the full App ID and binding time; the Secret is never echoed.

## Model tools

Six cloud-document tools, three DM send tools, one group-send tool, one chat-member tool and one recall tool are available to agents in both Web and IM sessions (registration depends on the app scopes; see the permission notes below):

| Tool | Effect |
| --- | --- |
| `lark_send_message` | Render Markdown as a Feishu card and send it to the owner's DM, with an optional title; `![caption](/absolute/path)` in the body is uploaded and embedded in the same card (png/jpg/jpeg/webp/gif, ≤10 MB each, up to 4) |
| `lark_send_image` | Send a local image to the owner's DM (png/jpg/jpeg/webp/gif, ≤10 MB) |
| `lark_send_file` | Send a local file to the owner's DM (≤30 MB, type inferred from the extension) |
| `lark_send_group_message` | Render Markdown as a card and send it to a group; verifies that the bot and the owner are both in the group first, and `mentions` only accepts member `open_id`s (other bots can be mentioned) |
| `lark_recall_message` | Recall messages the bot sent to Feishu (cards, images, files); without `messageId` it only lists recent ones (up to 10); only messages from this plugin process recorded in `sent-messages.json` are accepted, and the recall window is set by the administrator (24 hours by default) |
| `lark_chat_members` | Without `chatId` it lists the groups the bot is in; with `chatId` it returns the group's users and bots (bots include `app_id` and `open_id`) |
| `lark_doc_read` | Read an authorized cloud document's title and plain text by document link or token (including new-generation online documents in a knowledge base); `include_blocks` also returns blocks and `block_id`s |
| `lark_doc_download_image` | Download one embedded image (image block) from a cloud document into the workspace under `doc-images/<document_id>/` and return its local path; get the image block's `block_id` via `lark_doc_read` with `include_blocks` (shown as `[图片]` in the block list); png/jpg/webp/gif up to 10 MB |
| `lark_doc_create` | Create a Feishu / Lark cloud document with Markdown, then try to add the owner as a collaborator |
| `lark_doc_append` | Append Markdown to an existing cloud document |
| `lark_doc_update` | Replace the text of one text block in a cloud document (get `block_id` via `lark_doc_read` first) |
| `lark_doc_delete` | Delete a cloud document **created by this plugin**; only IDs recorded in `documents.json` are accepted |

The DM send tools have no `to` parameter: the recipient is always the owner. `lark_send_group_message` is the
only group-send entry: it only sends to groups where the owner is also a member, re-checks members before
sending, and rejects a missing owner or non-member mentions. `mentions` takes member `open_id`s and prefixes
the body with @ tags — other bots can be mentioned, but whether they respond depends on their own setup.
`lark_send_message` and group send use cards rather than plain text, so headings, lists, code blocks, quotes
and tables render as Markdown. Local images in the body are uploaded by `lark_send_message` and replaced with
`image_key`s, so text and images appear in the same card at their original positions; missing, unsupported or
oversized images fail loudly instead of being dropped. Use `lark_send_image` for a standalone image, and
`lark_send_file` for files.

Here, "cloud documents" refers only to Feishu / Lark's **new-generation online documents**. In the API, `docx` is their type identifier, **not a Word `.docx` file**; this plugin does not provide Word file import or export. Document links can use `/docx/`, or `/wiki/` when pointing to a new-generation online document.

Doc tools use the app identity only, so new documents live in the app's cloud space. For the owner to see one in the web UI, the app must
add them as a collaborator (`docs:permission.member:create`); creation attempts this automatically and only
warns on failure. To read an existing owner document, the owner must add the app via "… → More → Add document app".
Reading a `/wiki/` link also needs `wiki:node:read` (or `wiki:wiki:readonly`), and the node must point to a new-generation online document; reading its content does not provide wiki space or node management.
`lark_doc_read` truncates plain text at 20,000 characters and returns at most 500 blocks. Image blocks appear as `[图片]` without a media token; use `lark_doc_download_image` with the image block's `block_id` to resolve the token and download the image to `<workspace>/doc-images/<document_id>/<block_id>.<ext>` (re-downloading overwrites the same file). Downloading needs one of `docs:document.media:download`, `docs:doc`, `docs:doc:readonly`, `drive:drive` or `drive:drive:readonly`, plus document-level access that allows the app to download (the document's share setting "who can copy, print and download"); if the document forbids downloads, the image cannot be fetched even with every scope.

Tools are not always registered as a full set: after binding, the plugin reads the app permissions and
registers only tools whose scopes are satisfied (only scopes usable by a tenant token count — user-only
scopes are not treated as granted); if reading fails it keeps the full set as a fallback.
The "Bot permissions" card is collapsed by default, shows the permission count in its title once bound,
and expands to the enabled tools plus only **chat and cloud-document** scopes (grouped as "Chat" and
"Cloud documents"). Use "Refresh permissions" after changing scopes to re-read immediately. Other scope
categories are not shown in this card.

> All twelve tools are registered and unit-tested. On 2026-12-02 the Markdown card, image and file send
> paths were verified against a real tenant; create, read, append, update-block and delete were verified
> on a scratch document, which was then cleaned up. On 2026-12-10 an image was sent and then recalled
> (the API confirmed deletion), group members were read with users/bots split, and card @ mentions were
> verified to render. On 2026-12-16 image download from a cloud document was verified on a real tenant:
> reading blocks of a `/wiki/` document (image blocks appear as `[图片]`) and downloading the block with
> `lark_doc_download_image` to the workspace as a 622,265-byte PNG; the app scopes satisfy the tool's
> registration requirements. If reading permissions fails, the full tool set is still used as a fallback.

### Natural-language examples

Describe the task directly in a Web or IM session — no need to memorize tool names. Existing documents must be authorized for the app first, and sharing a newly created document with the owner still requires the sharing scope:

| Goal | Try saying |
| --- | --- |
| Read and summarize | "Read this authorized document `<Feishu document link or document link in a knowledge base>` and summarize the conclusions and action items." |
| Create a report | "Turn our analysis into a Feishu document titled 'Investigation report', write the Markdown content and try to share it with me." |
| Append a record | "Append this progress update as Markdown to the end of `<Feishu document link>`, keeping the existing content." |
| Update one block | "Read the blocks of `<Feishu document link>` first, then replace the text block containing 'Pending confirmation' with 'Confirmed'. Leave other blocks unchanged." |
| Fetch document images | "Read the block list of `<Feishu document link>` and download its images to the workspace, then tell me the local paths." |
| Clean up a test document | "Delete the test document `<Feishu document link>` just created and registered by this plugin. Do not delete other documents." |
| Send a summary | "Send this summary to my Feishu DM as a Markdown card titled 'Investigation findings'." |
| Send local outputs | "Send the local image `<absolute image path>` and file `<absolute file path>` to my Feishu DM." |

This phase covers chat sending, inbound images/files and cloud-document operations. Group management,
message management, sheets/bitable, wiki space and node management, calendar and similar capabilities are out of scope; see
[`docs/design/一期范围与后续能力.md`](docs/design/一期范围与后续能力.md) for the follow-up plan.

## Standalone commands

| Command | Effect |
| --- | --- |
| `/help` | List commands |
| `/new` | Start a new session |
| `/sessions [page]` | List recent sessions and their numbers (excluding the front session), 10 per page |
| `/switch <index, 0, front, or session id>` | Switch the current session; `0` and `front` return to the front session |
| `/status` | Current session and runtime state |
| `/stop` | Abort the running turn |
| `/models` | List available models with numbers, marking the current one |
| `/model [index, provider/model-id]` | Show or switch the current session's model |
| `/trace` | Model and elapsed time of the last answer |
| `/send <index, 0, or session id> <text>` | Send to that session; its answer comes back here. `0` is the front session. Images allowed; mid-turn behavior follows the steer setting |
| `/queue <index, 0, or session id> <text>` | Same as `/send`, but always queues until the target's current turn ends |

Numbers from `/models` are a snapshot of that listing and stay valid for 15 minutes; re-list after it expires or the catalog changes. `/model 2` switches by number, or pass `provider/model-id` directly. The switch takes effect for the current session immediately and **also becomes the default model for new sessions** (the host saves the default alongside the session choice); send a message first if there is no session yet. The current reasoning effort is preserved; if the target model does not accept it the plugin retries without any effort and says it fell back to that model's default. When none was ever chosen the host default applies. A host rejection returns only the error code and a fixed suggestion, with the raw error kept in the plugin log. The reply footer reads the model from each answer's declared `source`, so it shows the real model even when a fresh session never picked one explicitly; `/new` and `/switch` forget the previous session's model and last duration.

`/send` behaves like a normal message: while the target session is running a turn, the panel's steer setting decides whether it joins that turn or queues. `/queue` takes the same arguments but always queues until the current turn ends, regardless of the setting. A `/switch` binding and its prefix survive restarts and are cleared by `/new`; after switching to a non-front session, replies are prefixed with `**session name>**`, and returning to the front session (index `0`) drops it. The front session is always index `0` and is omitted from `/sessions`, so returning to it does not produce a self-referential list. Switching is refused while a delivery is still waiting for its answer. If an older `direct.json` has no front-session record, `/switch 0` asks you to start a new session with `/new`.

The `/` command panel in the Feishu input box is aligned automatically once the plugin connects, **choosing its list by mode**:

- standalone mode uses the 11 commands above, ordered by frequency (session actions first, status and help last);
- with the core attached it switches to the core's own command table (`help` last), because the core only accepts its own commands; if that table is unavailable the plugin leaves the panel alone instead of deleting anything;
- switching mode also removes commands that only belonged to the other list (`/switch`, `/queue`, `/models`, `/model` under the core; `/pair`, `/quiet`, `/weekly` and friends under standalone), so no dead entries are left behind;
- commands left over from the older `dsh-im` bridge that this list does not implement are removed (including core-only ones such as `/compact` and `/clear`), so clicking them cannot send plain text to the model or hit an unknown command. Removal is by name, so **a hand-made command with the same name is taken over too**; hand-made commands outside the list are kept.

The panel is app-level server-side state and Feishu clients cache it for a few minutes. The sync reads before writing, writes nothing when already aligned, creates one command per second, and on partial failure only logs and retries at the next trigger (startup, enabling the connection, switching mode). Without the app slash-command scopes it likewise only logs and messaging is unaffected.

## CLI and slash command

- **`/lark`** (Web input box): `/lark <text>` sends a piece of text to your own Feishu; `/lark status` shows whether credentials and the recipient are ready. No model involved.
- **`dsh-lark-send`** (terminal / scripts): `dsh-lark-send text <text>`, `status`, `help`. The recipient is always the owner and there is no `--to`; exit codes `0` success, `1` send failure, `2` bad arguments.

The recipient is always the "owner": in standalone mode the first person who DMs the bot in Feishu, in core mode the user bound by the core. With no owner yet it reports an explicit error.

## Scope notes

- Standalone: while a question or tool approval is waiting for the owner, the plugin sends a Feishu reminder (delay configurable): single questions with options are answered by tapping the card; multi-question, approval and free-form input still use text (reply with a number or the option text). Long-task completion reminders remain the core's job.
- Standalone: images are attached as input; both images and files are first saved to the plugin workspace and their absolute paths are included in the message. File contents are not forwarded as input directly, but the model can read them by path.
- Core mode saves images/files to the plugin workspace and includes their paths too; images are also passed to the core through the protocol. In core mode the **session directory is decided by the core**: the plugin only guarantees the attachments live in its own workspace and reports absolute paths — whether the session can read them depends on the host's file-access policy.
- Inbound attachments live in `<workspace>/inbox/<messageId>/` and are kept for 7 days or 50 message folders, whichever comes first; only plugin-created folders in that directory are cleaned.
- In core mode `DONE` first translates the inbound `messageId` from the core into a platform message id; that table keeps only the latest 500 entries (bounded to avoid unbounded memory): after a plugin restart, or when a message is reported complete more than 500 inbound messages later, the id cannot be resolved and no `DONE` is added — this only affects the completion reaction, never answer delivery.
- IM cards carry a whole group of questions (protocol limit: 10) in one submission, so a prompt never splits into several cards and never leaves a card that looks clickable but can never be completed. Approvals still go back to the Web UI; beyond 200 components or 28 KB the delivery degrades to a plain-text card that still lists the questions and options.

## Security boundaries

- Proactive sending (the three send tools, reminders, `/lark`, `dsh-lark-send`) only targets the owner's **direct chat**: an @ in a group affects replies only and never changes the recipient.
- `lark_send_file` / `lark_send_image` accept any absolute local path the model supplies except the plugin state directory (credentials such as `credentials.json` are rejected by real path, so symlinks do not get around it) — that is both the capability and an exfiltration surface. Turn `agentTools` off when the model should not be able to send local files at all.
- Inbound attachments are stored only for the **owner**: when the owner is known, only that person; when unknown, only direct chats — group attachments are never written to disk. Failed writes are reported in the message instead of being dropped silently.

## Limits (platform-determined, not implementation choices)

- Event handling must return within **3 seconds**; heavy work is always done asynchronously
- Text message body ≤ 150 KB, card ≤ 30 KB; the platform rejects anything larger
- 5 QPS for sending (per user / per group); the plugin rate-limits and backs off internally
- A card can be PATCHed for 14 days at 5 QPS per card; after that a new message is sent
- Images ≤ 10 MB, files ≤ 30 MB; checked locally before upload
- Message editing has a count limit, and the recall window is set by the admin (commonly 24 hours)
- No official "typing" API, so reactions are the only weak hint

## Development

```bash
npm run typecheck   # type check (test files included)
npm test            # unit tests
npm run build       # tsc for the host + esbuild bundle for the client
npm run verify      # verify artifacts, dependency allowlist, insert-only patch
npm run check       # all four above
```

Layout:

```
index.ts             entry, re-exports src/host/index.ts
src/host/            host side: connection, inbound, outbound, cards, bridge, standalone sessions, panel RPC
src/client/          Web panel (React, bundled into lib/client.js)
src/shared/          constants and version shared by both sides
locale/              panel copy
docs/design/         design document
docs/protocol/       Feishu open-platform facts (with source links)
docs/adr/            architecture decision records
```

Read `AGENTS.md` before changing code (file size, log redaction, no new dependencies, and other hard rules).

### Gate and release

`npm run check` is the full local gate and the tests are self-contained: they do not depend on the private `dsh-my-superagent` core, and public CI runs the same set.

Releases are handled by `.github/workflows/release.yml` on main ([ADR-0007](docs/adr/0007-发布流程与版本通道.md)): the version is kept in sync in three places (`package.json`, the lock file, `src/shared/version.ts`), stable release notes live in `docs/releases/v<version>.md`, prereleases skip `docs/releases/` and get their notes generated by the workflow. A push to main tags, publishes to npm and creates the Release automatically: prereleases only go to npm channel tags (`stage` / `rc`), `latest` is reserved for stable releases.

## License

MIT
