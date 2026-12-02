# Switchboard

Switchboard is a local dashboard for running projects across the AI subscriptions you already use. Give its Project Manager a task and it can split the work across Claude, ChatGPT, Grok or Gemini, review the results, and collect the files in one workspace.

## Try it on a Mac

Download the source with GitHub’s **Code → Download ZIP**, extract it, and follow the [macOS installation guide](docs/INSTALL.md). If you already have Node.js 20 or newer, you can run the dashboard from the checkout:

```sh
node bin/switchboard.js hub --open
```

## Contribute

A good first contribution is to [try the installer on a fresh Mac](https://github.com/opethlike/switchboard-community/issues/1). If you find a confusing instruction or an install failure, comment on that issue with the step you reached or send a pull request with a fix. Include your macOS version and chip type. Keep tokens, account details, dashboard access links and personal paths out of reports.

To change the code, fork this repository, make a branch, and run `npm test` before opening your pull request. The suite runs offline, uses scripted providers and needs no paid account. Switchboard uses the MIT license. The bundled Barlow fonts have their own [SIL Open Font License](web/fonts/OFL.txt).

## Providers

Model access uses each vendor's official command-line tool, signed in with your
subscription. Optional OpenAI Decisions checks use separately billed API access;
planning and worker model execution stay on subscriptions. Services used by a
project, such as a voice or upload API, can have their own keys and charges.

| Subscription | Driven through | Sign in once with |
| --- | --- | --- |
| Claude | Claude Code (`claude -p`) | `claude auth login` |
| ChatGPT | Codex CLI (`codex exec`) | `codex login` |
| Grok | Grok Build (`grok`) | `grok login` |
| Gemini | Antigravity CLI (`agy`, 1.5.9+) | run `agy` once and choose Google sign-in |
| Muse Code (optional) | Muse Code (`muse exec`) | run `muse` once |

Two more lanes are optional:

- **Local model.** A model served by [Ollama](https://ollama.com) on the computer
  that runs tasks. Free and private, but no tools and no web, so it only takes
  tool-free tasks the Project Manager rates easy, never in Max quality, and a failed local
  attempt moves to a subscription. A timeout counts as a failed attempt; pressing
  Stop cancels the task without starting a replacement.
- **Apps you run yourself.** Switchboard can prepare a single step for the
  Muse app, ChatGPT app, Google Flow or Gemini web app, then wait for a report or a pasted reply. These are
  assisted [Hand-offs](#hand-offs), with setup and project selection managed in
  [Connections](#shared-connections).

The application uses Node 20 or newer with no runtime dependencies. Nothing to
`npm install`. The guided macOS installer reuses a supported Node 22/24/26 or
offers a private Node 24 download.

## Google subscription and media tools

Install the official [Antigravity CLI](https://antigravity.google/download),
then run `agy` and sign in with your Google account. The desktop app alone is
not sufficient. Switchboard requires CLI 1.5.9 or newer and uses its native
[headless mode](https://antigravity.google/docs/cli/headless/).
The earlier Gemini CLI personal-account route is not this provider.

In **Models & tools → Gemini**, **Recheck** reads the signed-in model catalog;
**Test** sends one short prompt through the subscription. Discovery does not
prove generation access or identify a paid plan. Available Gemini model slugs
and their advertised reasoning levels populate the existing Project Manager,
worker, retry and routing choices. Existing PM selections stay unchanged.
Flash models fill the fast lane; low/medium, high and xhigh/max reasoning
variants fill the balanced, deep and frontier lanes. These are routing defaults,
not measured quality rankings. Only explicitly advertised Gemini variants with
a reasoning level are selected; other vendors and orchestration models in
Antigravity's catalog are not silently substituted.

| Capability | Switchboard workflow | What still needs checking |
| --- | --- | --- |
| Gemini planning, writing, analysis and code | Automatic PM/worker tasks through signed-in `agy` | Current model access and plan quota |
| Nano Banana images | Ask a Gemini worker to use Antigravity's native image generator and return the saved image path; Switchboard imports it into the project | Image quota, actual saved file, output format and permission to create it |
| Veo video | Assisted **Google Flow** web-app connection | Correct Google account, chosen model, quota/credit estimate and final downloaded video |
| Lyria music and Gemini web images | Assisted **Gemini web app** connection | Feature availability, account, quota and final downloaded file |

Nano Banana and Google web-app suggestions start disabled and unselected. Review and enable a
connection in **Settings → Connections**, then select it for the project.
For native images, use the **Nano Banana images** tool connection through Gemini
and confirm its intended account/setup. Native tools follow the same project
selection rules as provider plugins; plain Gemini planning/writing needs no
service connection.
For a web-app handoff,
Switchboard prepares the brief, opens the official site when you request it,
and waits for your report or pasted reply. You review and submit generation in
Google's app, save the media in the project folder, and return its path. Opening
a site does not verify sign-in or generate media. These handoffs run on the main
Mac; they are not unattended browser automation.

Native image delivery imports up to eight PNG, JPEG or WebP files of at most
20 MB each from the current Antigravity conversation's output folder. It checks
the image signature, rejects symbolic links and preserves existing project
files. It reads the inspected file through a bounded handle and rejects a file
that is replaced or changes size during import. Google can choose the output
format; a requested format is not guaranteed.
Read-only jobs never import images. A returned artifact path by itself is not
proof that the image reached the project.

Gemini file tools follow the project access level. Read-only tasks deny writes
and commands; Edit files permits workspace edits and web reads, while shell
commands require explicit System access for that project. Personal MCP use is
blocked for routine lean tasks; native customizations can still load. Native
Google permission rules also apply. Project connection selection does not
isolate application logins or native plugins.

Switchboard clears inherited Gemini API/Google Cloud authentication variables,
selects native account access and turns off automatic AI-credit fallback for
its Google calls. It does not add a model API key, buy credits, or change global
Google settings. Subscription, native-image and web-app allowances are separate;
the account and generation checks above must not be treated as interchangeable.

## Optional decision checks

In **Settings → App defaults → Decision checks**, enable OpenAI Decisions and
choose a protected key name, a per-run call cap, a timeout and up to two automatic
corrections. It is off by default. **Project settings → Decision checks** can
inherit the default or explicitly choose on/off. Each new run captures its choice
and limits; later settings edits apply to future runs.

Store the dedicated credential under `DECISIONS_API_KEY` in **Connections →
Protected service keys**, or provide that named variable to the hub's environment.
Secure key setup can instead save `OPENAI_API_KEY` in the application's ignored
`.env.local`. With the default dedicated key name, Decisions can read that private
file directly, so no second secret copy is needed. The file is never loaded into
worker environments. Protected storage and the dedicated environment variable
take precedence; custom key names do not fall back to this file.
Do not use `OPENAI_API_KEY` as a stored key name: that could change a CLI's billing.
The Decisions key is withheld from worker environments and cannot be supplied as
a project service connection. API calls use only OpenAI's fixed Decisions endpoint.
Relevant project text, task briefs, worker replies and bounded verification logs
are sent to OpenAI when enabled. A configured key alone does not prove service
access. An unavailable key/API, refusal or uncertain answer retains the existing
workflow and appears in the run history.

Checks can omit clearly unrelated older assistant context while preserving user
turns and recent messages, suggest reuse of earlier work, and conservatively
adjust eligible worker difficulty. Explicit model/effort choices, quality settings,
permissions, connection requirements and the existing router remain authoritative.
Code and research tasks are never downgraded below the manager's difficulty.

When you request an exact format such as JSON, the Project Manager puts that
answer inside Switchboard's internal response format; the app displays the answer
itself. If the manager returns the wrong outer format, Switchboard explains what
needs correcting and retries once. This also works with Decision checks off.

For a direct PM answer, the optional review assesses the answer delivered to
you rather than its internal planning object. It receives bounded chronological
conversation excerpts, with user statements distinguished from PM suggestions
and any omissions or shortening identified. Later messages do not change that
captured source context. Model claims remain separate from verification evidence;
review confidence does not prove correctness.

The manager supplies success criteria. On completion, including direct manager
and answer-only replies, Decisions assesses the
supplied evidence against those criteria. It cannot inspect files, execute tests,
verify accounts or prove an external action by itself. A bounded selection of
verification results, failures and file changes is retained across each task,
including command names and exit status when the provider supplies them. Claude
and Grok tool results include their reported error status. Shortened output and
omitted events are identified; these excerpts are not a complete activity log.
A successful worker response and
a favorable model assessment remain distinct from actual outcome verification.
Unsupported or uncertain requirements are shown as follow-up needed beside the
answer, preserving the deliverable's original format, including exact JSON.

An eligible finished local worker can perform a bounded, focused correction using
the earlier output/session. Automatic corrections exclude connected services, app
handoffs, system access, Full auto projects and manager-only apply tasks. They
cannot grant permissions. Limits and unchanged repair replies stop repeated loops;
stopping/deleting a run cancels pending decisions and prevents new follow-ups.
Default confidence cutoffs are conservative pilot settings, not a calibrated
guarantee of correctness for every project.

Each run shows calls, assessment, corrections, reported tokens and estimated
standard API cost separately from subscription work. Cached input is counted once.
Cost estimates use documented short-context rates and exclude account-specific
premiums. Failed requests can have unknown billable usage, which is labeled.
See [Decisions](https://developers.openai.com/api/docs/guides/decisions) and
[pricing](https://developers.openai.com/api/docs/pricing).

## Start it

On macOS 13.5 or newer, extract the installer folder and double-click
**Install Switchboard.command**, or run `./install.sh` in Terminal. It asks about
providers, sign-in, project storage, Project Manager/defaults, network sharing and optional
start at login, then offers to open the dashboard. See the
[installation guide](docs/INSTALL.md) for the exact steps, paths and limits.

To return to setup while the hub is stopped, run
`~/.local/bin/switchboard setup`. For routine changes while it runs, use Settings.
Installation copies the application to a stable folder; the downloaded folder
can be removed afterward.

The dashboard is at http://localhost:7717. `switchboard doctor` shows which
subscriptions are installed and signed in on this computer; the **Test** button on
each subscription in the dashboard sends it a one-line prompt to prove the lane
works end to end.

```bash
switchboard service install hub   # start at login and keep running
switchboard restart               # after an update (or Settings → Main computer → Restart)
```

## Multiple computers, one view

One computer is the **hub**. It holds every project and, by default, runs every task.
Choose a computer that stays on when you want scheduled work to run. It stores
shared history, settings and protected service keys and coordinates the workers.
**Preferred Computer** chooses where tasks run; it does not move this saved data.
Transferring the main-computer role is not part of this update.

```bash
switchboard hub --lan          # share on your network
switchboard link               # prints the link for other computers and your phone
```

Open that link in a browser on any other device: it is the hub's own page, so
you get the identical live view, including the files. With Tailscale on both
devices the same link works away from home with the computer's Tailscale name.

To also let another computer run agents with its own sign-ins, install on that computer
and choose **no** for start at login and starting the dashboard. Then run
`~/.local/bin/switchboard join "<the link>"` and
`~/.local/bin/switchboard service install node` to keep the worker running.
An existing worker continues to use `join` and `service`; the setup wizard is
for a standalone hub. Tasks still run on the
default computer; another computer can be used when a subscription is unavailable there,
when a project picks a computer explicitly, or when a task's selected connection
requires that computer.

A brief connection error keeps a node's existing workers running in the same
session. With this version on both computers, jobs and stop commands stay queued
until the node acknowledges them; repeated delivery does not start a job twice.
Failed result deliveries stay queued for retry. If the hub has forgotten
the session, the node stops its old workers before registering again. Jobs that
the hub already failed are removed from the queue, and returning nodes receive
cancellation commands for those attempts.

## How the Project Manager runs a project

Choose **New project** (or ⌘K/Ctrl+K) to create an empty project and open
**Project settings** before any agent starts. Set its name, working folder, Project Manager
and connections, or keep the app defaults. You can return to these settings at
any time; cancelling setup keeps the empty project available.

Each project keeps its own conversation. The **Project** tab keeps:

- **Goal**: one sentence, with how success is measured.
- **Blockers & reminders**: a checklist of what only you can provide (an account, a
  key, a decision). The Project Manager lists these up front; workers add to it. Tick an
  item when it is done, then use **Continue with the Project Manager** or **Run again** on
  the blocked task to resume. Checking an item only updates its status.
  Standalone “Needs you” replies such as “Nothing,” “None,” or “No action
  needed” in worker results and final summaries do not add checklist items;
  existing manual reminders are kept.
- **The Project Manager's notes**: what was decided, what exists and where, what comes
  next. The Project Manager reads them before every plan, so correct them if they are wrong.
- **Schedules** for this project.

The Project Manager is told to prove the whole path with one thin slice before making
batches, to verify what it builds, and to say plainly when an approach is off.
Its answers end with a **next step** you can send with one tap, and when it
asks a question it offers the answers as buttons.

**Settings → Shared context** is what the Project Manager should know in every project: your
channels and projects, your accounts and tools, how you like things done.
Agents cannot see your chats in the ChatGPT, Claude, Grok or Muse apps, so
anything those know about you belongs here. The Project Manager adds a line when it learns
something lasting.

## One workspace, three layers

- **Projects** keep conversations, folders, goals and selected tools together.
  Search or filter the project list by active work, attention needed, or archive.
  Archiving hides a project from the everyday list without deleting files,
  stopping work or disabling schedules. Restore it from the Archived filter.
- **Work** explains each request as a run, with current status, worker steps,
  dependencies and saved results. **All activity** shows runs across projects.
  Expand **Project Manager planning & summary** for the complete planning and synthesis
  history, including raw responses when a plan cannot be parsed.
- **Models & tools** is the resource directory: subscription CLIs, shared tools
  and accounts, and connected computers. Review shared setup there, then choose
  the connections a project may request in **Project setup**. Local setup checks do not prove service access. Supported ElevenLabs
  key connections can separately test account access.

The project status strip comes from the hub's current records, not old chat
text. It distinguishes running, waiting, approval, connection setup, handoff,
finished steps and summary failure. A finished model response does **not**
prove that an artifact works, was published or meets the project's goal. Read
its verification evidence. Token totals are reported usage, not remaining
subscription allowance; Switchboard does not know that allowance.

Before sending, the composer shows the effective **Project Manager**, **Workers** quality
and **Tools** selection. Quality presets tune workers, not an exact chosen
Project Manager model. The folder, access level and computer remain visible in the header.
Project overrides remain separate from app defaults; saved settings affect new
work, not the permissions or model of already running attempts.

## Settings and recovery

**Settings → App defaults** controls the Project Manager, everyday quality, access,
preferred computer and notifications. **Advanced** holds concurrency, time limits,
model names and routing preferences. Each section can restore recommended defaults into the
draft; nothing is applied until **Save changes**. Keys are the exception: their
**Save service key now** and **Remove service key** actions save immediately.

The **Save changes** bar stays at the bottom of the dialog however far a tab
scrolls, and **⌘S** (Ctrl+S) saves from the keyboard. A dot on a Settings tab
marks the tab that holds an unsaved change. **⌘,** opens Settings.

In **Project settings**, **Save changes** closes the dialog after a successful
save, or immediately if nothing changed. Errors keep the dialog and draft open
so you can correct them. The sidebar's **Connections** section shows the agent
providers, including local models, and connected computers.

Only edited fields are submitted. Unsaved edits stay available if you open a
different dialog; closing the editing form asks before discarding them. If
another dashboard saved first, **Review latest settings** brings in its changes
and keeps your draft for review. A failed provider recheck is reported separately
from a successful save. Missing computers and models stay visible as unavailable,
instead of silently changing the saved choice.

Under a project's title, one tag each shows its folder, access, computer and quality.
A dot on a tag marks a choice made for that project; the others follow Settings.
Clicking a tag opens the place to change it; on a phone, the sliders icon opens
**Project settings**. The quality buttons under the message box always light the
quality in effect: outlined when it comes from Settings, filled when the project
chose it, with **Use default** to follow Settings again. In Project settings,
**Use app default** does the same for each choice. Project Manager and quality changes affect the next run;
permissions, routing preferences and time limits are used as later tasks start. Existing
agents keep their launch permissions and timeout. The Advanced model-name
controls configure the hub; other computers advertise their own models. An explicit
Project Manager model must be available on the computer selected to run it.

Settings are checked before they are saved. Invalid values produce an error;
they do not partly change the running hub. The hub keeps a protected
`~/.switchboard/config.json.bak` containing the previous valid configuration.
Reading the existing access link or restarting without changing settings leaves
that backup intact. If the main file is missing but a backup exists, Switchboard
asks you to restore it instead of creating fresh settings over your backup.
An unreadable or invalid configuration is left intact, with an explanation of
what needs repairing, instead of silently resetting your settings or access link.

To recover, stop the hub first, then run:

```bash
switchboard config restore
```

The current file is preserved beside the backup before restoration. The backup
includes its saved access token and connection settings, so restoring can also
restore an older access link. Start the hub again and use `switchboard link` to
see the active link. Keep configuration backups private.

When the hub is running, `switchboard link --new` asks that hub to replace its
link immediately. A later settings save keeps the new link. The CLI refuses to
write over a running or unrecognized hub's settings. For an older running
version, use its dashboard to rotate the link, or stop it before using the CLI.
Stop the hub before manually editing `config.json`; an external edit detected
during a later save is reported as a conflict instead of being overwritten.

The hub records its process identity so two starters cannot both own the same
settings and history. A rare interruption during registration or a settings write can leave an empty
`hub-runtime.json.claim` folder. If its error persists, stop all Switchboard hub
processes, remove only that empty folder with
`rmdir ~/.switchboard/hub-runtime.json.claim`, then start the hub again. Do not
remove it while a hub is starting or stopping.

Second-computer deliveries are split by encoded size so large activity batches
cannot block later results. A single oversized activity event is shortened with
a notice. An oversized final result is returned as a clearly failed attempt
with a shortened copy, rather than marking incomplete text as successful. Update
Switchboard on the computer sending the results to receive this fix.

## Choosing the Project Manager

Open **Settings → App defaults → Project Manager** and choose **Auto**, **Claude**,
**ChatGPT**, or **Grok**. Auto uses the Project Manager routing scores and normal fallback.
Choosing a provider keeps planning and the final summary with that provider.
An optional **Project Manager model** selects an exact model; leaving it at **Provider
default** uses the provider's normal model selection for the Project Manager.

For one project, use **Project settings → Project Manager**. **Use app default** follows the
app's provider, model and reasoning effort together. Choosing **Auto** explicitly uses automatic
routing for that project even when the app has a fixed Project Manager. The project can
also choose its own provider and model. Clearing a model uses that provider's
default; choosing Use app default removes the entire Project Manager override for that project.

An explicit choice is not a routing score: it does not silently switch to another
provider or exact model. If the choice is unavailable, disabled, signed out or at
its usage limit, Switchboard explains the problem. Fix the choice or select Auto
before trying again. Saved models that are no longer detected remain visible.
Model lists describe what the connected computers advertise, not a guarantee that a
subscription will accept a job.

When Claude is selected, **PM advisor (optional)** can use a compatible native
Claude advisor, including Fable alongside an Opus PM. The PM keeps its selected
model and reasoning effort. **Use Claude Code default** preserves the advisor
setting on the executing computer; **Off for this PM** overrides that setting
only for PM jobs. App and project choices cover planning, manager apply/verify
steps and final summaries in new runs. Workers keep their own provider settings.
Saved unavailable choices stay visible and fail clearly rather than changing the
PM or advisor silently. An explicit choice requires current Switchboard on the
executing computer and Claude Code 2.1.321 or later for model selection.

Claude decides when to consult the advisor. Selecting one does not prove that
it was consulted or that the result is correct. Consultations add usage; Fable
may use paid credits on some plans. Model lists describe compatible configured
models, not verified account access. Other providers currently have no supported
native advisor selector. No global Claude setting or model API key is changed.
See [Claude's advisor documentation](https://code.claude.com/docs/en/advisor).

The effective Project Manager choice is captured when a run starts and is used for both
planning and its final summary. Changes apply to the next run. Worker routing
and permissions remain separate. **Manager reasoning** lists the selected
model's reported effort choices. Automatic follows the task; an explicit
effort is strict and does not silently clamp to another level. With Auto, it
limits routing to models that advertise that effort. Missing capability data
leaves Automatic available and preserves saved unavailable choices for review.

## How routing works

The Project Manager rates every task with a **kind** (code, research, writing, analysis,
review, data, creative, quick), a **difficulty** from 1 to 5, and what it
**needs** to touch (nothing, files, a shell, or the system outside the folder).

| Difficulty | Model level | Effort |
| --- | --- | --- |
| 1 | fast | low |
| 2 | balanced | low |
| 3 | balanced | medium |
| 4 | deep | high |
| 5 | deep | xhigh |

- **Who is able:** only subscriptions whose agent can do what the task needs at
  the project's access level (see below).
- **Which subscription:** the highest score for that kind in Settings → Advanced
  → Default routing preferences, among those signed in and under their usage limit. Your thumbs up
  and down on answers move a score by up to 3 points. Ties lean toward the plan
  you have used least today.
- **Connections:** each task names the shared connections it needs. They must
  be selected for the project and ready for use. Their computer and provider settings
  constrain routing; unavailable setup is explained instead of silently switching
  accounts. Earlier tool use supplies discovery suggestions, not permission to
  use that tool in every project.
- **Quality dial:** Economy moves worker tasks one row up the table, Max quality
  one row down (and difficulty 5 goes to the frontier model at max effort). The
  Project Manager keeps its selected model and separate reasoning choice.
- **Reviews** go to a different subscription than the one that did the work.
  Follow-up fixes prefer the earlier worker; connected work starts a fresh
  session to avoid carrying over an earlier account or resource context.
- **Failover:** a usage limit rests that subscription until the time its own
  message says it resets (30 minutes when it does not say), and the task moves
  to the next best with the notes and files the first attempt left behind. An
  explicitly selected Project Manager stays with the chosen provider and exact model.

Every card shows why its agent was chosen. Open a card to watch the agent work,
stop it, or run it again on a subscription and effort you pick. You can choose
an effort while leaving Subscription at **Best fit**.

### Optional routing weights for each project

Open **Project settings → Routing preferences for this
project** to override its 0–10 preference scores for individual task types and
subscriptions. Blank cells inherit the current app default. Clear one cell to
reset it, or choose **Use app routing defaults for all tasks** to remove all of
that project's overrides, then save.

If another window changes this project's scores first, saving asks you to review
the latest project settings. Your edited cells are kept while unrelated changes
are brought in; review the result and save again.

For example, a coding project can prefer ChatGPT for code and Claude for reviews
while a research project continues following the app defaults. Zero means the
weakest preference, not disabled. Scores still respect availability, permissions,
usage limits and the existing feedback adjustments. Muse is never the Project Manager; eligible
easy, tool-free work still prefers the local model. Project preferences apply
to workers, and to planning and final summaries when the Project Manager is set to Auto.
An explicit Project Manager selection takes precedence over the Project Manager preference scores.

### Connection checks and restarts

Subscription details distinguish installation, detected sign-in, the latest
test result and the last successful test, including its computer, model and time.
**Test on [computer name]** sends one small prompt and uses a little subscription allowance.
Recheck only refreshes discovery. A historical successful test is not a promise
that a changed model or expired sign-in will still work. Duplicate checks on the
same subscription/computer are refused while one is running.

**Settings → Main computer → Review restart** lists running agents and waiting plans
that would be interrupted. The confirmation is tied to the displayed work; if
that work changes, review the updated impact before continuing. App hand-offs
remain available, and saved history/results are retained.

`switchboard restart` also previews the impact. When it lists affected work,
`switchboard restart hub --confirm` permits interrupting that work. If the hub
is damaged or unresponsive, `switchboard restart hub --force` is an explicit
recovery path that skips the work checks. Node-service restarts retain their
existing behavior and can interrupt that node's workers.

**Run again** also reruns every later task that depends on that result, including
reviews. Independent results are kept. If an affected worker or app hand-off is
still in progress, finish or stop it before retrying. Old report and session
references are cleared from the retried tasks; files already written stay on disk.

When a run ends with steps that failed, its answer shows **Run it again** (or
**Run them again**) right in the conversation, and the project's lamp in the
sidebar turns red until it is retried or a new run starts. Each attempt produces
one final answer, even if several tasks fail together. After a re-run the
Project Manager writes a fresh answer: the earlier one folds into a single line you can
reopen, and the new one is labelled as the update.

A failed worker opens on its error/result rather than an empty activity feed.
**Run again** can choose a subscription, exact model and effort. An exact retry
model is not silently substituted if unavailable. Historical permission cards
are read-only after their run or approval expires.

## Agent access

- **Read only**: agents read the folder and search the web.
- **Edit files** (the default): agents write inside the project's folder, and
  Claude and ChatGPT run commands there in their own sandboxes (no writes
  outside the folder, no network for commands).
- **Full auto**: agents run commands anywhere on this computer and on the network.
  It is granted separately to each project, never as the app default: under Folder
  and access, or with one tap when a task needs it. ChatGPT always stays inside
  the folder, so system-level work goes to Claude or Grok.

When a plan needs more than the project allows, the run stops and asks once
(Allow in this project / Try without it / Cancel). When commands were refused
part-way, the answer offers "Allow and run those again". This also refreshes
dependent reviews and results, using the same reset rules as **Run again**;
unrelated completed or skipped tasks are left alone.

Each project gets its own folder under `~/switchboard-workspaces/` unless you
point it at a project folder.

**Who can edit files** is separate from access. App defaults apply unless the
project overrides the choice, and each run captures its policy:

- **One editing agent at a time** is recommended. Other agents can still read
  and research. Switchboard serializes write-capable jobs for the same resolved
  folder, including path aliases and other projects on that execution computer.
- **All agents may edit at once** allows parallel writers and can cause
  conflicting changes or overwrite work. A stricter active project sharing the
  folder still makes new writes wait.
- **Only the Project Manager edits** makes modifying worker tasks read-only
  proposals, then runs an actual Project Manager apply-and-verify step before
  dependent work. This adds calls and can use more allowance or take longer.
  A failed apply step blocks dependents; retries invalidate affected results.
  Ask mode never creates apply steps. Modifying manual app handoffs are refused
  in this mode because they cannot be enforced by the runner.

Each project’s setting controls its own agents; other projects sharing the folder
retain their roles and share the editor reservation. Editor coordination covers
jobs in each Switchboard execution process. It does
not coordinate unrelated apps, separately launched executors, shared network
mounts across computers, or arbitrary writes outside the folder permitted by
Full auto. Update connected computers before using the new editing policies;
older nodes are refused for jobs they cannot enforce.

## While work is running

Choose a **Message mode** before sending:

- **Let the Project Manager decide** preserves the usual automatic behavior.
- **Ask about current work** is answer-only. The plan cannot launch workers,
  change project memory, propose setup, create schedules or stop existing work.
- **Add to the queue** waits to plan until earlier runs in this project
  finish. With no earlier work, it starts immediately.
- **Replace current work** stops earlier runs in this project, including queued
  plans, then starts the new request. Other projects are unaffected.
- **Run alongside current work** preserves earlier work, but still respects
  folder locks and the global limit on agents running at once.

The chosen mode stays with the draft even if another run finishes meanwhile.
It resets to automatic after a successful send. Writers follow the selected
editing policy and run ordering; later strict writers wait their turn. A hub restart marks unfinished and
queued runs interrupted rather than automatically replaying them.

One submission is sent at a time. You can keep typing the next message while
Send finishes; that new draft is kept. Unsent drafts and attachments stay with
their project when you switch projects during this browser session. They are not a durable offline queue. A disconnected dashboard labels its state stale and refuses new changes until it reconnects.

**Settings → Advanced → Agents at once** limits planning, workers and final
summaries together. Jobs wait for a free slot; a subscription test needs a free
slot too. Stopping work or restarting the hub prevents queued jobs from starting.

**Unlimited** removes the app's concurrency or duration limit; provider quotas
and computer capacity still apply, and writer reservations remain independent.
Unlimited concurrency can exhaust resources or use subscription allowance
quickly; unlimited duration can leave stuck work running until stopped. The
recommended defaults remain four agents and 45 minutes. Changing duration
affects new attempts, not existing deadlines. Diagnostic, transport and node
liveness timeouts are separate; older nodes cannot run Unlimited-duration jobs.

When a Project Manager finishes planning or writing its answer, queued workers in other
projects can use the freed slot, even if that Project Manager's plan is waiting for your
permission. Deleting a project discards its later output, so callbacks from a
stopped agent cannot bring the conversation or its internal records back.

## Files

Long results are never shortened: anything over about 3,000 characters is also
saved whole under `.switchboard/reports/` in the project's folder, and later
workers are pointed at the file. The **Files** tab starts with **Deliverables**:
likely outputs and saved reports, ahead of code and intermediate logs. This is
a filename-based convenience, not verification of the output. **Recent files**
keeps the complete recent list (capped at 120 entries); **Folders** browses the
workspace directly. Markdown, text, images, audio, video and PDFs open in the
dashboard from any computer. Paths in an answer are links. Drop files
onto a project, or paste them, to attach them to a message.

## Schedules

Ask for something "every morning" and the Project Manager proposes a schedule; turn it on
with one tap, or add one under Project. The hub runs it in that project whether
or not the page is open, and never stacks a run on top of its own unfinished
one. When a run finishes or needs you, the main computer shows a banner; set a topic
under Settings → App defaults → Notifications to get the same on your phone through the free
[ntfy](https://ntfy.sh) app. This is a separate iPhone/Android app, not a
Switchboard phone client. The project name and a short task preview/status are
sent to ntfy.sh. Follow the [phone setup instructions](https://docs.ntfy.sh/subscribe/phone/)
and subscribe to the same topic name entered in Settings. Anyone who knows an
unprotected topic can subscribe; choose an unguessable name. Uncheck phone
notifications to turn them off.

A one-time schedule must have a future date and time before it can be enabled.
An invalid change leaves the saved schedule intact and explains what to correct.

## Shared connections

Open **Settings → Connections** to keep one catalog of the services and tools
used across your projects. A connection stores its name, intended account,
connection type, computer and setup instructions. Give different accounts separate
names, such as “GitHub — Work” and “GitHub — Personal”. Credentials are kept
outside this catalog.

1. Choose **Add connection**, or add a suggestion found from saved keys,
   installed handoff apps, or earlier provider tool use.
2. Choose its **service**, access method and computer, then enter its name,
   account and any required command/provider/app details. AI provider/model
   setup stays separate under **AI providers**. A service is not a plugin;
   a plugin is one way to access it. Enter the relevant key reference, command, provider or
   app, and save. Incomplete connections can be saved while setup is pending.
3. Complete setup in the service's own login flow, or add a service key through
   **Update service key** on the named connection on the main computer. New
   key connections receive their own saved-key name automatically; Advanced
   key reference can reuse an existing key. Shared replacements identify all
   affected connections. Key updates save immediately, separately from Save
   changes, and key values are never displayed again. Never put a secret in the account label,
   setup instructions, project resources or chat.
4. For an ElevenLabs API-key connection, choose **Test service access**. This
   uses the protected key in a read-only account request to the fixed official
   ElevenLabs endpoint. It checks account/workspace access, generates no audio,
   and does not prove every voice or operation is permitted. Other connection
   types use **Check local setup**. Progress and the specific result appear beside that
   connection. Unsaved entries explain that **Save changes** is needed first.
   For a plugin or generic command, the same flow asks you to confirm setup
   in its own provider when local prerequisites pass. There is no separate
   confirmation button. Your confirmation does not prove live service access.
   Checks for another computer use its last reported setup while its provider
   update arrives; after changing sign-in there, wait and check again.
5. Open **Project settings → Connections for this project**, select the
   connections that project may request, and save. Optionally add project
   resource instructions, such as a workspace, channel or repository.

The same saved connection can be selected by multiple projects. Projects store
connection IDs and their own resource instructions; they do not copy the key.
**Available for projects to select** makes it selectable by existing and future
projects. It does not automatically select it in any project. Disabling it
keeps project selections but prevents tasks from using the connection.
If another window changes a project's connection selection or resources first,
review the latest project settings before saving your draft again.

The setup guide links saving the connection, finishing its login/key setup and
selecting it for a project. If another window changes a saved connection,
an untouched form updates to the latest version; edited forms keep the draft
and offer **Review latest settings**. Account and setup differences are shown
as labeled fields.

Account labels and resource instructions guide the agent. They do not switch an
application's signed-in account or change the permissions granted by the service.
The worker must verify the intended account and resource before acting.

| Type | Setup and what Ready means |
| --- | --- |
| Service key | A named key is saved on the main computer. Setup readiness alone does not test service access; supported ElevenLabs connections can separately verify account access. |
| Command-line tool | The command is found on the hub and its account/setup is manually confirmed. Known provider CLIs can use their existing sign-in status and may run on another computer. |
| Plugin or MCP tool | The selected provider CLI is installed and signed in on the selected computer; you confirmed that this tool is configured there for the intended account. The tool itself has not been tested. |
| Desktop app | Muse or ChatGPT is installed on the hub for an assisted handoff. Sign-in and task completion still need supervision. |

Statuses explain **Needs API key**, **Needs sign-in**, **Needs setup**,
**Needs confirmation**, **Needs attention**, or **Setup ready**. Readiness and
live verification are separate evidence. Supported ElevenLabs key connections
can explicitly test service access; other setup checks use local inspection
and existing provider status. Subscription **Test** remains a
separate action that sends a small prompt. Editing a connection revokes its
previous manual confirmation and service verification. Replacing a key revokes
verification for all connections sharing it; a changed connection or key cannot
receive a stale in-flight result. Removed or unavailable connections remain visible
in project settings so you can review and fix the selection.

A discovered tool is only a suggestion. A plugin connected in a desktop chat
also needs to be available to the selected provider's CLI on the chosen computer.
Connections do not install plugins, copy browser sessions, or perform logins.
Shared service keys, generic command checks and app handoffs currently use the
main computer. Plugin connections can target another online computer with the required
provider sign-in.

The Project Manager can propose a missing connection through its plan. Switchboard saves
that proposal as disabled metadata and lists the setup under **Waiting on you**.
You review the record, enable it, complete setup, and select it for the project.
A proposal never installs a tool, signs in, supplies a secret or selects itself
for a project.

**Existing projects need an explicit selection.** Previously saved keys remain
in place, but no connection is automatically selected. Each task must request
the selected connection IDs it needs; older tasks without IDs receive no saved
service keys. App handoff tasks also require the matching selected app connection.
Switchboard rechecks selections and readiness when starting or retrying work.
An agent already running keeps its launch environment until it finishes or is
stopped.

Connection selection controls Switchboard's routing and the credentials it
supplies. It is not an operating-system sandbox: provider plugins, native
logins, environment variables not registered as shared keys, and permissions
inside other apps retain their own access rules.

## Keys

**Settings → Connections → Update service key** on a named connection stores keys
for services your agents use, such as a voice service or upload API. Enter or
replace the key on the main computer itself; **Save service key now** and
**Remove service key** save immediately. Select the connection in each project
that needs it. Other saved keys remain listed under an Advanced section.

A worker that can run commands receives only the saved keys explicitly requested
by its task and selected for its project. Planning and summary jobs receive key names and setup status, not stored values.
A Project Manager apply step follows the same scoped-key rules as other
command-capable jobs. Saved key names are removed from the inherited
worker environment before the selected values are supplied. Keys are not copied
to other computers.

Values stay in the protected `~/.switchboard/keys.json` file, outside
`config.json`. Files are written atomically with owner-only file permissions. A malformed or
unreadable key file is reported and left intact; adding a key cannot silently
replace a damaged store. Names that would change how the model agents sign in or
run (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `PATH`, …) are refused.

## Hand-offs

Some steps need an app that is signed in as you: adding a calendar entry or
working through a website, for example. Save an App connection for Muse,
ChatGPT, Google Flow or the Gemini web app in **Settings → Connections**, then select it in **Project settings**.
The Project Manager includes that connection when planning an app step.

The Project Manager writes the step as a brief. The dashboard shows **Copy the brief and
open Muse**: paste, send, and supervise the work in the app. The brief asks it to
save a short report in the project's folder; when the report appears, dependent
tasks continue. You can also paste the reply or skip the step. A handoff survives
a hub restart and gives up after two days.

Each retry gets a new report destination, so an earlier app attempt cannot
complete its replacement. Switchboard validates the current account and project
resource before copying or opening a brief. If that scope changed, prepare a new
handoff before continuing.

Switchboard does not include an unattended desktop-control runner. Computer
control available in a separate desktop chat is not automatically inherited by
Switchboard's spawned CLI workers. Its existing brief-and-report workflow is the
boundary for supervised GUI work; any login or approval required by the app
still needs the user.

Muse Code is something else: Meta's command-line agent, with its own install
(`curl -fsSL https://dev.meta.ai/install.sh | sh`), sign-in and plan at
dev.meta.ai. Once it is installed and signed in, switch it on under
AI providers → Muse and it takes worker tasks like the other subscription agents.

## Good to know

- **Security.** The hub listens only on this computer unless you start it with
  `--lan`. Over the network every request needs the hub token, which is inside
  the link, so treat the link like a password; `switchboard link --new` (or Add
  a computer → Make a new link) replaces it. The link is never written to the log.
  Traffic on your network is plain HTTP, so use `--lan` on networks you trust.
  Files an agent wrote are shown as documents and never run as part of the
  dashboard.
- **State** lives in `~/.switchboard` on the hub: `state.json` (small records),
  `threads/` (messages), `tasks/` (each task's prompt, result and activity
  log), `profile.md` (Shared context), `keys.json`, and `config.json`. An older
  single-file history is carried over on first start and kept as `state.v1.json`.
- **Usage numbers** are tokens reported by each CLI. Fresh Claude calls use its
  per-model totals, including native advisors and helpers. Resumed Claude work
  retains the main-loop counters to avoid counting earlier session tokens twice;
  those counters can omit helper usage. Resumed Gemini work uses current-step
  counters instead of cumulative session usage, which can also omit helper usage.
  Dollar figures are CLI estimates, not subscription charges or remaining credits.
  Switchboard reacts when a limit is hit; it does not display remaining plan
  allowances. Antigravity's own `agy -p /usage` can show its available quota windows.
- **Models.** ChatGPT, Grok and Gemini models are read from their CLIs. Claude models
  per level are set in Settings → AI providers.
- **Why local helps.** Every subscription call carries roughly 10-25k tokens of
  fixed overhead (the agent's own instructions and tools), even for a
  two-sentence answer. The local model has none, so small jobs cost nothing.
- **Tests.** `npm test` runs the router, parser and whole-run checks with
  scripted stand-ins for the subscriptions. It uses no subscription.
