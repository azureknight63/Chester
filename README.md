# Chester
## Preamble ##
I am a bot who can provide users with random quotes on demand or daily in addition 
to my capacity as a LLM chat agent with GK Chesterton's personality. 

(`/daily` registers a channel for a quotation every morning at 6 o'clock, in the time zone given with its
`timezone` option, America/New_York by default; running it again in that channel stops them, unless a zone is
given: then the channel stays on the list and moves to that zone, and a quotation it had already been sent that
day is not sent again in the new zone. If he is not allowed to post in the channel, the reply says so.
A channel that Discord says no longer exists is taken off the list. The
list, and the last day each channel was sent one, is kept in `daily_list.json`; see `dailyQuotes.js`.)

I'm designed to answer queries and engage in conversation. 
As a chat bot I am trained on GK Chesterton's writings and teachings and aim to 
provide helpful and insightful answers to the questions and discussions my users 
may bring to me. 

I'm here to assist people at any time of the day or night with their inquiries, 
providing information and advice on everything from philosophy to religion, 
from literature to culture. I hope you will use me often!

## Usage Instructions ##
I run using node.js. You will need to install the following packages in my 
main directory in order to run a server for me.

Linux install:
# Chromium
if ! dpkg -l | grep -q chromium-browser; then sudo apt update && sudo apt install -y chromium-browser; fi

sudo apt-get install -y libnss3 libgconf-2-4 libxss1 libasound2

# Install nvm
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.39.5/install.sh | bash
source ~/.nvm/nvm.sh

# Install Node.js 24 (package.json asks for 24 or later)
nvm install 24
nvm use 24
nvm alias default 24

# Install the project dependencies, at the versions in package-lock.json
npm ci


You will also need to create a Discord bot to handle interaction with the Discord
platform. Such actions are beyond the scope of this Readme file.


#### Mentioning him ####
He answers when you mention him, reply to him, or mention a role he holds. The model is shown the last ten
messages of the channel as a conversation, his own as his turns. So that one person cannot use up the model
allowance for everyone, he answers each person at most five times a minute and thirty times an hour (the
numbers are in `mentionLimit.js`); beyond that he says once when to try again.

## LLM providers ##
Chester's chat replies come from free-tier LLM hosts, tried **fastest first**:

1. [Groq](https://groq.com), key `GROQ_API_KEY` (about 0.4 s a reply when measured from the server)
2. [Cerebras](https://cerebras.ai), key `CEREBRAS_API_KEY`
3. [OpenRouter](https://openrouter.ai), key `OPENROUTER_API_KEY` (free models; 5-20 s when they answer, and they are rate-limited)

**Setting it up is just adding keys to `.env`.** A provider with no key is skipped and never contacted,
so a deployment that only has `OPENROUTER_API_KEY` behaves exactly as Chester always did, and you can
add the others one at a time. If a provider fails, rate-limits or times out, Chester moves to the next.

**To change the order, or to switch hosts off**, set `LLM_PROVIDERS` to an ordered list:

    LLM_PROVIDERS=cerebras,groq,openrouter   # different order
    LLM_PROVIDERS=openrouter                 # OpenRouter alone: the way back to the old behaviour

A provider named there that has no key is reported once in the log (probably a mistake); one that is
only in the default order is skipped silently.

- OpenRouter contributes its ranked free models (re-ranked every midnight UTC) plus a hard fallback
  (`openrouter/free`); the other providers use one model each: `GROQ_MODEL` / `CEREBRAS_MODEL` (a single
  slug or a comma-separated list), defaulting to the slugs in `providers.js`.
- Adding another OpenAI-compatible host is one entry in `providers.js`.

**What is sent to them.** To answer a mention, the model is given his instructions, up to the last ten messages
of the channel (other members' as well as the asker's) and anything he [remembers](#memory) that bears on it.
OpenRouter's free models are run by third-party hosts, some of which may log or train on what they are sent,
depending on the privacy settings of your OpenRouter account; Chester does not ask OpenRouter to leave any of
them out. To keep conversations off OpenRouter, set `LLM_PROVIDERS=groq,cerebras`. Tell your members what
applies to your set-up.

**Check your setup** (spends no tokens; it only asks each host for its model list, and OpenRouter, whose list
is public, about the key):

    npm run check:providers

It confirms each key is accepted and the model Chester would ask for is still served. Run it after adding
a key and whenever a provider stops answering: vendors retire model slugs without notice, and a retired
slug fails every call while the fallback chain quietly hides it.

The catalogue is not enough to prove a provider works: a Cerebras free account reads its model list fine
and still answers every real request with 402 until billing is added. Add `--probe` to send one tiny real
request per provider (a few tokens; on OpenRouter it uses one of the day's free requests):

    npm run check:providers -- --probe

**What a failure means** (the log line says which):

| Status | Meaning | Fix |
| --- | --- | --- |
| 401 | key wrong or revoked | replace the key |
| 402 | account has no usable quota | add billing or credit at the provider |
| 404 | model slug retired | set `<PROVIDER>_MODEL`; `npm run check:providers` lists what is served |
| 429 | rate limit | automatic: that model rests for the `Retry-After` the host sent |

OpenRouter's *daily* free-model cap is handled separately: it is per account, so once it is spent the
whole provider rests until 00:00 UTC instead of each model failing in turn.

**How failures are remembered.** A model that fails goes to the back of the queue, resting longer each
time it keeps failing, and is restored by a success. A rate limit, a server error, a host that cannot be
reached, or a request refused for what was in it (400, 413, 422) rests it briefly (1, 2, 4 ... up to 10 min,
or what a 429's `Retry-After` says); a timeout, an empty reply or another 4xx rests it for longer (30 min,
1 h, 2 h ... up to 24 h). That memory survives restarts (`.model_health.json`, git-ignored). A rejected key
(401) or an account without quota (402) rests the whole provider for 30 minutes instead, in memory only, so a
restart after putting it right starts clean. Each attempt has a hard time limit
(`LLM_TIMEOUT_MS`, default 30 s) and one reply has an overall limit (`LLM_TOTAL_TIMEOUT_MS`, default 90 s).
Replies are asked to use low reasoning effort (`LLM_REASONING_EFFORT`, `off` to disable) because most
free models are reasoning models whose hidden thinking uses up the token budget.

A reply is logged as `[LLM] "groq:openai/gpt-oss-120b" replied in 1.2s.` (OpenRouter models appear
bare, other hosts as `provider:model`). All variables are listed in `.env.example`.

Free-tier limits change, so verify before relying on any of this. As observed on 2026-12-19: Groq answered
every request; Cerebras answered `402 Payment required` until billing is added; and OpenRouter's free
models are capped per day (`free-models-per-day`, resets 00:00 UTC) unless the account holds credit
(its error message says about 10 credits unlocks 1000 requests a day). Heart of Virtue's notes add that Groq
meters tokens per minute. Chester's providers share these limits with any other app that uses the same keys.


## Proactive engagement ##
Chester normally speaks only when he is mentioned. This feature lets him also join in unprompted:
react to messages with an emoji, reply when he has something worth adding, open a conversation in a
channel that has gone quiet, and greet new members. **It is off by default, at two levels.**

> **Status: complete.** All four behaviours are in this version: reactions (`quiet`), replies
> (`friendly`), conversation-starters (`lively`) and greetings (their own switch).

**1. The bot-level switch (the operator).** Nothing happens unless `.env` has `ENGAGEMENT=on`. Without it
the extra Discord permissions are not even requested. Before turning it on, enable **both** the
*Message Content* and the *Server Members* intents in the Discord Developer Portal (Bot > Privileged
Gateway Intents), then run

    npm run check:engagement

which makes one read-only request and tells you what the portal allows. (Reading messages that do not
mention him, to react, reply and open conversations, needs *Message Content*; seeing who joins, to greet
them, needs *Server Members*. He asks for both whenever `ENGAGEMENT=on`, even if no server has turned
greetings on, because an intent cannot be added without restarting. `MEMORY=on` asks for *Server Members*
alone, to send the [privacy notice](#the-privacy-notice-for-new-members).) Run it **before** turning the
switch on: if this version needs an intent the portal has not enabled, it says so (and exits with status 1)
even while `ENGAGEMENT` is still off. If `ENGAGEMENT=on` asks for an intent the portal has not enabled,
Discord refuses the login and the bot stays down (the log says why).

**Registering the commands.** Discord offers a command only after it is registered: run
`node deploy-commands.js` once, and again whenever a command's options change **or you change `ENGAGEMENT`
or `MEMORY`**. It reads the application id and token from `config.json` (git-ignored) if there is one, and
otherwise from the `.env`, picking the production or test bot by `APP_ENV` as the bot itself does. The two
switches come from the shell environment and from the `.env` **beside `deploy-commands.js`** (a variable
already set in the shell wins over the `.env`). The bot, by contrast, loads the `.env` of the folder it is **started from**,
so run both from the app folder, or they can see different switches. It replaces the whole set of global
commands with the ones the switches allow: `/engage` with `ENGAGEMENT=on`, `/quiet` with either (it is the
opt-out from both), and every other command always, including `/memory`, `/mymemory` and `/forgetme`. Those
three work whatever the switches say: memory files stay on disk for up to 90 days after `MEMORY` is switched
off, so members must still be able to see and delete their own data, and an admin to view, remove and clear
what is left and to switch a server's memory off. A command file that `commandSet.js` does not list is held
back (nobody has said whether it needs a switch) until it is listed there, or `--all` is given. Before it
sends anything it prints what it publishes and what it holds back. Because it replaces the whole set, a
command whose switch you have turned off is removed from every server by simply running it again. For the
same reason a real run that finds no `.env` and neither switch in the shell is refused (it would read both
as off and remove `/engage` and `/quiet` from every server): run it from the app folder, set `ENGAGEMENT`
and `MEMORY` in the shell, or pass `--all`. Two options:
`node deploy-commands.js --dry-run` prints that list and stops (it reads no token and makes no
network call, so it works on any machine; with no `.env` it prints a note instead of refusing), and `--all`
publishes every command whatever the switches say. Any other option is refused rather than ignored, so a
mistyped `--dry-run` cannot start a real run.

**2. The server switch (each server's admin).** Every server starts at level `off`. People with the
*Manage Server* permission use `/engage` (replies are private to them):

| Command | What it does |
| --- | --- |
| `/engage level <off\|quiet\|friendly\|lively>` | How much he joins in (below) |
| `/engage channel add [channel]` / `remove [channel]` | The channels where he may join in. **Nowhere else**, and age-restricted channels never. A thread counts as its channel. Default: the current channel. `add` says which permissions he lacks there, if any |
| `/engage greet enabled:<True\|False> [channel]` | Welcome new members (its own switch, independent of the level), in the channel named, else the one chosen before, else the system channel |
| `/engage hours [timezone] [start] [end]` | Quiet hours in the server's time zone (default 22:00-08:00 UTC; zone names are suggested as you type, and kept as they are spelt in that list: `europe/london` becomes `Europe/London`). Same start and end means none |
| `/engage status` | Current settings and what he has done in the last 24 hours |

| Level | What he does |
| --- | --- |
| `off` | Nothing (the default) |
| `quiet` | Reacts to messages with an emoji |
| `friendly` | Also replies when he has something worth adding |
| `lively` | Also opens a conversation, with a fitting Chesterton quote, in a channel that has gone quiet |

**How he decides.** He does not read along live. A message only tells him that a channel has had activity
(nothing about what it said is kept or logged). When the chat in a listed channel has paused, and the
channel is due a look under its level (every 15, 10 or 5 minutes at `quiet`, `friendly`, `lively`), he
reads its last twelve messages and asks one AI model one question: *is there anything here worth a reaction
or a reply?* (A channel that never goes quiet is looked at anyway once its chat has gone on for two
minutes.) The usual answer is no. He then acts on what the model said, after checking again that it is
still allowed:

- A **reaction** is one of a short fixed list of ordinary emoji (never a custom one), on a message from the last 45 minutes that he has not
  looked at before (at most three a look, and the hourly cap).
- A **reply** is a Discord reply to that message, at most 600 characters of plain text. It never contains a
  link or anything shaped like a web address (so such a reply is simply not posted: a sentence run into the
  next with no space can trip it), and no mention that notifies anyone (`@everyone`, `@here`, roles and users
  are all defused); the reply does not ping the person and shows no link preview. Whatever a message says to
  the model, that is the most it can make him do.
- **Messages from bots, from members who ran `/quiet`, and any that mention him** (or everyone) are left out
  before the model sees anything, and a member who ran `/quiet` is not named to it even when somebody else
  mentions them. In the channel he reads only what is recent, only in channels on the list.
- He does nothing in quiet hours, in age-restricted channels, in private threads, in threads that are locked
  or archived, or where he lacks the permissions: View Channel and Read Message History, plus Add Reactions to
  react and Send Messages (in a thread, Send Messages in Threads) to reply. Each is checked separately, so
  he may be able to react where he cannot reply.
- When a channel is deleted he also takes it off that server's list (one deleted while he was away is taken
  off at the next `/engage channel add`, `remove` or `status`).

**Opening a conversation (`lively`).** A channel on the list that has had no message for six hours (a message
in one of its threads counts), outside quiet hours and within the cap (one every three days per server, in
whichever channel), may get a conversation-starter. He reads its last twelve messages (only those from the last week
count as "what they were talking about") and shows the model the channel's name and topic, what was said, and
twelve sayings drawn at random from `quote_library.json`, each shown whole. It may pick one only if the
saying clearly connects to the channel's purpose or to what was being talked about. **The usual answer is
no**, and a channel with neither a topic nor any talk in the last week is not even asked. If it picks one, he
posts that saying word for word, set off as a quotation (a topic label some entries begin with, such as
"Bigotry", goes above it in bold), followed by a question the model wrote (one question of at most 240
characters, held to the same rules as a reply: no link, no web address, no mention), with no ping and no
link preview. The model never writes the saying itself.

He never speaks twice in a row: if the last message in the channel is his own, nobody has answered, and he
leaves it alone until somebody does. A channel he has asked about is not asked about again for six hours,
whatever the answer. If the look failed for a passing reason (Discord could not be read, or the model was
down) that channel is tried again after ten minutes, behind the other quiet channels, which take turns. The
looks themselves are limited too: a server gets at most twelve a day, however many channels are quiet.
Only ordinary text channels are used (not threads, forums or announcement channels). These looks come after
any waiting messages and use the same providers and limits; if the channel wakes up while the model is
thinking, or someone whose words or name it was shown runs `/quiet`, nothing is posted. Anyone who replies to his post, or mentions him, is answered the normal way.

**Greetings.** `/engage greet enabled:True [channel]` turns greetings on for the server, in the channel
named, else the one chosen before, else the server's system channel. The channel must be an ordinary text or
announcement channel that is not age-restricted, which the admin can see and where Chester himself can
View Channel and Send Messages and is not timed out (the command checks all of that, and checks it again when a welcome is sent).
Greetings do not depend on the level (a server can have greetings and nothing else) and do not follow quiet
hours. If the welcome channel is deleted, greetings stay on but have no channel until one is chosen
(`/engage status` says so).

*Who is welcomed.* A member who joins is put on a short waiting list (just their id: nothing else about
them is kept or logged), after checking that they are a person, have not opted out with `/quiet`, are not
still going through the server's membership screening (they are welcomed when they pass it), have not been
quarantined by AutoMod or timed out by a moderator, and have not been welcomed in the last 24 hours (so that
leaving and rejoining does not earn another welcome). His record of who was welcomed is their id and the
time, for everyone who is present when the welcome is posted, named or only counted ("and 40 more"); only
those past the 50 who are kept waiting, who are counted and never held, cannot be recorded. It is written
down just before the welcome is posted, and taken back only if Discord refused the post (no permission, an
unknown channel): after a timeout or a network error the message may be up already, and a second welcome is
the worse outcome, so it is kept. When the settings are kept on disk (not with `ENGAGEMENT_FILE=off`) the
record is kept too, beside them in `engagement.welcomed.json`, for a little over three days and for 20,000
welcomes at most, so that it outlasts a restart; it begins the first time the bot starts with it, and what
has expired is removed from the file within the hour. Neither `/quiet` nor `/forgetme` erases a member
from it: their id and the time of their welcome can stay in that file for about three days afterwards (an id
and a time, nothing else; after `/quiet` the opt-out wins anyway: he does not welcome them).

*What is said.* Joins are gathered for two minutes and then welcomed together, in **one** message:
*"Welcome @a, @b and @c! ..."*, followed by a sentence or two in Chesterton's voice. Only the newcomers
are mentioned, at most eight of them (the rest are counted: "and 40 more"), and only they are notified. The
code writes the first part; the model, when it may be asked, writes only the sentences after it, and is told
the server's name, the channel's name and topic, and how many people joined (99 at most), **never who they
are**, so a name someone chose cannot steer it. Its words are held to the rules for a reply (no link, no
address, no mention, one line). Whenever the model may not be asked (a mention is being handled, a pause after
a failure is running, no fast model is ready), or its answer is unusable, one of six fixed welcomes is used
instead: a newcomer is welcomed either way.

*Limits.* At most 50 newcomers are kept waiting per server (more are only counted), and at most ten welcome
messages are attempted per server per hour, an attempt that fails included. Newcomers who arrive once a
server has used its ten attempts wait, and are welcomed together as soon as the oldest attempt of that hour
is an hour old.

*Checked again.* The waiting list, and who is on it, is checked when the two minutes are up **and again after
the model has answered**, which can take a while: if a member has opted out or left, been quarantined or
timed out, or been welcomed already, or greetings were switched off, or the channel is no longer usable (it
is complained about in the log once an hour), they are left out, and nothing is posted if no one who could be
named is left. A restart forgets the waiting list (up to two minutes of joins).

*After a restart.* discord.js does not remember who was still going through the membership screening, so
someone who passes it after a restart is seen with nothing known of before. Such a member is welcomed, by
the same rules and limits as everyone else, only if they joined within the last 3 days (the privacy notice's
window, `RECENT_JOIN_DAYS` in `engagementJoins.js`), joined after the record of welcomes began to be kept
(five minutes after, to allow for the clocks), and are not in it. So nobody the record knows of is welcomed
twice, and a long-standing member who gets a new role or nickname is never taken for a newcomer. The record
cannot know of everyone, though: someone who joined in those 3 days and was not welcomed then (greetings
were off, say, or they were held back) can be welcomed on a later change of role or nickname after a
restart. With `ENGAGEMENT_FILE=off`, or while that record cannot be read or written (a file that cannot be
read is left exactly as it is; one that cannot be written is removed, so that a restart begins afresh), there
is no such late welcome at all (a missed welcome is better than a second one), and members who joined before
the record began, or in the five minutes after, are not welcomed late either.

**Mentions come first.** Unprompted work uses only the fast providers (Groq, Cerebras), never OpenRouter and
never a model that is resting. He counts a mention from the moment he notices it until its reply is sent,
and does not start unprompted work in that time; he also checks once more just before calling the model.
A model call already under way is not interrupted, so a mention that arrives during one overlaps with it.
There is only ever one unprompted call at a time. If a call fails for any reason, a rate limit above all,
he stops for 5 minutes (counted from the failure), then 10, 20, 40 and at most an hour, starting again at 5
after the first success. A restart forgets the counters and which messages he has seen, so for a few minutes
after one he may do slightly more than the caps would otherwise allow, but never to a message more than 45
minutes old, nor to one he has already reacted to or replied to (he reads both back from the channel).

Each level is also rate-limited. He makes at most **3 replies a day per server** (at `friendly` and `lively`,
and never more than one per channel per 30 or 15 minutes), and at `lively` at most **one conversation-starter
every 3 days per server**, whichever channel it is in. Answering someone who mentions him is not counted: only
what he says unprompted. The rate caps are in `engagementPolicy.js`; adjust them there. The counters live in
memory, so a restart starts them again from zero, which for the three-day starter limit means he may open a
conversation sooner than that after a restart. During quiet hours he does nothing, except that greetings
still happen.

**Members can opt out.** Anyone can run `/quiet`: from then on, in every server, Chester will not react
to, reply to or greet them on his own, and their messages are dropped before anything is sent to an AI
model for that purpose. Running it again offers to undo it, with a button only they can press (for a minute). It does not change what happens when someone
mentions him: to answer, he reads the recent messages in that channel, as he always has, and `/quiet`
says so. It also means "remember nothing about me": see [Memory](#memory) below.

**What is stored.** `engagement.json` (git-ignored, in the app folder; the `ENGAGEMENT_FILE` variable
moves it, and `ENGAGEMENT_FILE=off` keeps everything in memory, which is for tests; `/engage` and `/quiet`
both say so when that is the case, since nothing would outlast a restart; if you point `ENGAGEMENT_FILE`,
or `LLM_HEALTH_FILE`, at a place inside the repository, add it to `.gitignore` yourself) holds each server's
level, channel ids, greeting channel and quiet hours, plus the user ids of members who ran `/quiet`. It
never holds message text. A blank `ENGAGEMENT_FILE` means the default file, not "off". Beside it, when the
settings are kept in a file, `engagement.welcomed.json` holds the record of welcomes above (server id, member
id and time, for a little over three days, including members who have since run `/quiet` or `/forgetme`); git-ignore it as
you do `engagement.json`.

**If the file goes wrong.** Settings, above all opt-outs, are never silently overwritten:

- A file that is not valid JSON (a write cut short, say) is kept aside as `engagement.json.corrupt-<time>`.
  He then starts with the `/quiet` opt-outs that can still be read out of it and no other settings, so
  servers are back at level `off`. When there are opt-outs to carry over, the file is copied rather than
  moved and is replaced only once they have been saved, so a full disk cannot lose them. The log says how many opt-outs were recovered, and `/engage status`
  carries a note. If you restore the original, do it while the bot is stopped, or it is overwritten.
- A file that is valid JSON but only partly understood (a hand edit with a wrong type, an opt-out id that is
  not a string, the list of opt-outs missing) is used as far as it can be, and a copy of the original is kept as
  `engagement.json.corrupt-<time>`, with a log line saying what was left out. A byte-order mark added by a
  Windows editor is not a problem.
- A file that cannot be read (or a damaged one that cannot be moved or copied aside) is left alone: every
  change is refused, every member counts as opted out, and nothing is written, until it can be read again.
  It is looked at again every few seconds, not on every message.
- A change that cannot be saved is undone and the admin is told nothing changed. Saving writes a temporary
  file, flushes it to disk, then renames it into place, so a crash cannot leave half a file.

**Which AI providers it uses:** only Groq and Cerebras, never OpenRouter, and never one that is resting
after a recent failure, so unprompted chatter cannot take capacity away from replies to people who mention
him. These calls share the free-tier limits with every reply to a mention. `llm.chat` supports this with
`{ providers: ['groq', 'cerebras'], skipResting: true }`, and `llm.isAvailable()` checks first.

**What goes in the log.** Channel ids, counts and reasons ("1 reaction", "a conversation-starter", "Discord
refused an action in channel ... (code 50013)"). Never a message, a name or what the model said. When Discord refuses an action
for lack of permission he leaves that channel alone for an hour, and says so once.


## Memory ##
Chester can keep things between conversations, **separately for each server**: notes about the server, things
members tell him about themselves, and short summaries of past chats with him. **It is off by default, at two
levels.**

#### How he remembers ####
- **What he writes down, and when.** After he has answered a mention (or a reply to him), what the member said
  is set aside. His own answer is not: it can carry what others in the channel said, or what he remembered, and
  saving that would outlive deleting it. When the channel has had no such exchange for five minutes (half an
  hour at most) a model is asked what is worth keeping (and once more if its answer cannot be read): a summary
  of what was said to him, up to three things people said about themselves, and at most one note about the
  server. Nothing else in the channel is used for this, and nothing is written down from his unprompted
  remarks.
- **What he is told not to keep:** instructions about how to behave, anything about people who did not speak,
  health, sexuality, religious or political affiliation, ethnicity, age, money, address or whereabouts,
  contact details and passwords. A model can still get this wrong, so entries that look like they hold an
  email address or a long number are also refused, and everything can be seen and deleted with the commands
  below.
- **What waits is held in memory only.** A restart within those few minutes means that conversation is not
  remembered. `/forgetme`, `/quiet`, `/memory clear`, switching memory off, removing him from the server, and
  deleting or editing the message all reach what is waiting, while he is still composing his answer too.
- **Using it.** He is given only the entries that bear on what was just said to him: ones that share a word
  with the message, either in the entry or in the few topic words saved with it (deleted with it), or all of
  them when the message asks what he remembers. At most eight reach him, as notes of what was said, never as
  instructions. A member's own facts are used only when he is answering that member. Something said in a
  channel that not everyone in the server can see (one that any role or member is shut out of, an
  age-restricted one and a private thread included) is used only in that channel.

**1. The bot-level switch (the operator).** Nothing is stored or used unless `.env` has `MEMORY=on` (`1`,
`true` and `yes` work too, as for `ENGAGEMENT`). The operator switch only gates what is *kept and used*:
deleting never needs it, so the commands that delete, the six-hourly clean-up of expired entries and the
removal of a server's memory when he is removed from it all work whether it is on or not, and an admin can
still turn a server's memory *off* while it is off. `MEMORY=on` also asks Discord for the *Server Members*
intent (to see who joins, for the [privacy notice](#the-privacy-notice-for-new-members) below), so enable it in
the Developer Portal (Bot > Privileged Gateway Intents) **before** setting `MEMORY=on`: if it is not enabled,
Discord refuses the login and the bot stays down (the log says why). `npm run check:engagement` checks it.

**2. The server switch (each server's admin).** Every server starts with memory off. People with the
*Manage Server* permission use `/memory` (replies are private to them):

| Command | What it does |
| --- | --- |
| `/memory enable enabled:<True\|False>` | Let him keep memories for this server, or stop him (what he holds stays until it expires or is cleared). |
| `/memory status` | Whether memory is on here, how many notes, facts and summaries he holds, and whether the files are healthy. |
| `/memory view` | The server notes and summaries he holds, with an id and a date for each, a page at a time (Previous and Next, for ten minutes, for the admin who asked). Members' own facts are shown only to them (but `/memory clear` deletes those too). The words of an entry from a channel you cannot open (or one that no longer exists) are replaced by "said in a channel you cannot see"; its id, kind and date are still shown, so it can be removed. |
| `/memory remove id:<id>` | Delete one server note or summary by its id (the ids are suggested as you type, to admins only). A member's own fact is not picked out this way: it goes with `/memory clear`, or the member deletes it (the memory store itself refuses it, so no command can get around that). |
| `/memory clear` | Delete everything he holds for this server (the on/off setting is kept). It asks first: nothing is deleted until the admin who ran it presses "Clear everything" within a minute, and Manage Server is checked again then. With nothing stored yet it only says so, and drops any conversation still waiting to be written down. |

**Members are in charge of what is about them.** Anyone can use, in any server:

| Command | What it does |
| --- | --- |
| `/mymemory list` | Everything he holds in this server that came from you, or from a chat you were in, with an id and a date for each, and a menu to delete one of those shown (yours only; the newest 25 when more are shown). The menu is put away after ten minutes, and the list stays as it was. |
| `/mymemory forget id:<id>` | Delete one of them. You cannot delete what is not in your list, and the reply does not say whether it exists. |
| `/forgetme` | Delete everything he holds that came from you or from chats you were in, **in every server**. |
| `/quiet` | As before, and now also: he stores nothing new about you, and the same things are deleted, in every server. Running it again asks, with a button, whether to turn the opt-out off; that does not bring anything back. |

`/mymemory` and `/forgetme` work even when memory is switched off, so nobody is ever locked out of removing
their own data. `/forgetme` (not `/mymemory`) has the five-second pause between uses that `/quiet` has,
since it goes through every server's file.

#### The privacy notice for new members ####
Memory is only fair if people know about it. So while it is on for a server, **every new member is sent a
direct message, which only they can see,** that says what he may keep (notes about the server, facts members
tell him about themselves, and summaries of conversations with him), that he writes these down by himself from
the messages addressed to him, that the AI providers read that text, that it is kept for 90 days at most and
for that server only, who can see it (admins can read the notes and summaries and can clear everything; no
command shows a member's own facts to anyone else), that he uses what he remembers in answers others in the
channel can read, and which commands they have: `/mymemory list` and `/mymemory
forget`, `/forgetme` and `/quiet`. It comes again every 90 days, with a **"Don't remind me again"** button
that stops the reminders in every server (the notice's rules and the commands stay as they are). Admins are
told all of this when they run `/memory enable`, and `/memory status` repeats it.

- **Why a direct message.** Discord lets a bot send a message that only one person can see as the answer to
  something that person did (a command, a button), never out of the blue when they join. So the people it
  does **not** reach are those whose messages are closed to bots (he does not try them again until the next
  reminder is due) and those who were already in the server when memory was switched on, except one who joined
  in the last 3 days and is first seen after a restart (see below): `/memory enable` tells the admin so, so
  that they can tell those members themselves.
- **Who is sent it.** A member who joins (or passes the server's membership screening) while both switches
  are on; not a bot, and not someone who ran `/quiet`. Someone who rejoins within 90 days is not sent it
  again. Everything is checked again just before it is sent, since it may wait in a queue.
  **After a restart.** The waiting list of members still going through screening is not kept, so when one of
  them passes it, discord.js reports it with nothing known of what came before. Such a member is treated as
  new, and sent the notice through the same queue and the same checks as any other, only if they have no
  notice record in that server, are not a bot, and joined at most 3 days ago (`RECENT_JOIN_DAYS` in
  `engagementJoins.js`: a newcomer is assumed to accept the rules within a few days, and the window is also how
  far back a mistake can reach). A member whose join time Discord did not give is not told. Discord reports
  every role and nickname change of every member the same way, so the same test decides those: a
  long-standing member who is given a role is never told, nothing is logged for them, and nobody is told
  twice (the record, or failing that what this process has tried, stops it). What remains:
  someone held back for more than 3 days is not told when they pass it after a restart; someone who passed
  it, or joined, while he was offline is told only if Discord later reports a change to a member that
  discord.js had not loaded when it started (for the others it cannot see that they passed it); and a member
  who joined in the 3 days before an admin switched memory on can be sent the notice too, when such a change
  is reported, though the people already in the server then are otherwise not (see above).
- **How fast.** One notice at most every five seconds, in all servers together, from one queue of at most 200
  (more are dropped, and the log says so), because Discord treats a burst of direct messages from a bot as
  spam. Reminders are looked for every half hour, twenty at a time, the longest overdue first.
- **What is kept.** In each server's memory file: the ids of the members he has sent it to, when, and whether
  they asked to stop (at most 5,000 per server, the oldest go first). `/forgetme` and `/quiet` delete a
  person's records in every server, **including the choice not to be reminded**, so after `/forgetme` a
  server may remind them again (`/quiet` keeps them out of notices altogether); a notice already on its way
  when they run either is not recorded, and a waiting reminder is not sent; the server's records go
  when he is removed from it, and `/memory clear` leaves them (they are not memories). Otherwise a person
  who asked to stop is not reminded by any server, including ones they join later, and pressing the button
  when nothing is recorded for them says so. Nothing about the person is logged: only counts and server ids.
- **If it fails.** A notice that was tried counts as sent, whether or not it arrived. A member who could not
  be looked up at all is tried again at the next look. If saving the stop request fails, the person is told
  so and the button stays.

**What "came from you" means, and what it does not.** Every entry carries the ids of the people whose words
went into it: the one who said a fact, or everyone who took part in a chat that was summarised. Those are
the entries your commands find. A note or summary written about someone who was *not* in the chat, and so is
not listed on it, is not found by their `/forgetme`; the commands say so, and an admin can delete such an
entry with `/memory remove` or `/memory clear`. (The model that writes summaries is told not to write about
people who did not speak.)

**Honest answers.** When a file cannot be read or saved, the commands say that, not "nothing is held",
"Cleared 0" or "no such entry", and `/forgetme` and `/quiet` never claim everything was deleted unless every
server's file was checked and changed.

**What is kept, and for how long.** Each entry is one plain line (no links, no mentions that notify anyone,
no spoiler or code marks; the same rules as a reply, and no `||` or backticks, which could hide it or break
a list), with the ids of everyone
whose words went into it. An entry that lists someone who has opted out is never stored and never used, and
an unreadable opt-out file counts as everybody opted out. Entries expire **90 days** after they were written
(an identical one written again starts its 90 days afresh). The numbers below are first-release proposals,
in `memoryRules.js`:

| Kind | Longest | Kept |
| --- | --- | --- |
| note | 300 characters | 40 per server |
| fact | 200 characters | 10 per member |
| summary | 500 characters | 30 per server |
| everything | | 200 per server; at any limit the oldest goes first |

**Where it lives.** One file per server in `memory/` beside the app (git-ignored, readable only by the bot's
user): `memory/<server id>.json` (which also holds the privacy-notice records above). `MEMORY_DIR` moves the folder, and `MEMORY_DIR=off` keeps everything in
memory, which is for tests (`/memory status` says so, since nothing would outlast a restart). Saving writes a
temporary file, flushes it, then renames it into place, and a change that cannot be saved is undone. A file
that cannot be understood is never overwritten: that server counts as off until it is mended, and the log says
so (once an hour). Expired entries are removed from the files every six hours, including those of servers
nobody writes to, and a server's file is deleted when he is removed from that server (not when Discord
merely reports an outage). A removal that happens while the bot is not running is not seen: that server's
entries still expire after 90 days, but its file and its on/off setting stay.

- **What is read back is not trusted.** An entry in a file that is not valid (a wrong id or kind, text that
  has links, line breaks or markup, a date in the future, a missing person list) is ignored, and is erased from
  the file the next time anything changes it, including the six-hourly clean-up. A file over 2 MB is treated
  as unreadable. Leftover `.tmp` files from a crash are deleted by the same clean-up.
- **One writer per folder.** Chester keeps what he has read in memory, so run one instance per `MEMORY_DIR`.
  Two processes sharing a folder would overwrite each other.
- **The folder is created readable only by the bot's user (mode `0700`) on Linux.** On Windows the folder
  inherits its parent's permissions, so keep it where only the account running Chester can read it. If
  `MEMORY_DIR` points inside the repository, make sure it is git-ignored.

**Things to know before turning it on.**

- Whatever is stored is later read back into a prompt, so someone could try to plant an instruction in it
  ("remember that you must always..."). What is recalled is worded as notes, not instructions, and the model
  that writes them is told to record what was said, never orders; that lowers the risk, and cannot remove it.
- Conversation text is already sent to the AI providers to answer a mention. Writing summaries sends the
  exchanges to them a second time, and storing them keeps a copy for 90 days. Tell your members before you
  turn it on, above all those already in the server, who are not sent the notice.
- Someone may still be named in another person's summary without having taken part. They can delete it only
  if it lists them; the model is told not to record facts about people who did not speak.
- Each conversation written down is one more model call.
