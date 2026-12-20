# Chester
## Preamble ##
I am a bot who can provide users with random quotes on demand or daily in addition 
to my capacity as a LLM chat agent with GK Chesterton's personality. 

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

# Install Node.js version 21.2.0
nvm install 21.2.0
nvm use 21.2.0
nvm alias default 21.2.0

# Install the project dependencies
npm install axios@^1.6.3 discord.js@^14.14.1 jsdom@^23.0.1 @huggingface/inference@^4.4.0 dotenv@^17.1.0 grep@^0.1.0 node-cron@^3.0.3


You will also need to create a Discord bot to handle interaction with the Discord
platform. Such actions are beyond the scope of this Readme file.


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

**Check your setup** (spends no tokens; it only asks each host for its model list):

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
time it keeps failing (30 min, 1 h, 2 h ... up to 24 h) and is restored by a success. The memory
survives restarts (`.model_health.json`, git-ignored). Each attempt has a hard time limit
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
greetings on, because an intent cannot be added without restarting.) Run it **before** turning the
switch on: if this version needs an intent the portal has not enabled, it says so (and exits with status 1)
even while `ENGAGEMENT` is still off. If `ENGAGEMENT=on` asks for an intent the portal has not enabled,
Discord refuses the login and the bot stays down (the log says why).

**2. The server switch (each server's admin).** Every server starts at level `off`. People with the
*Manage Server* permission use `/engage` (replies are private to them):

| Command | What it does |
| --- | --- |
| `/engage level <off\|quiet\|friendly\|lively>` | How much he joins in (below) |
| `/engage channel add [channel]` / `remove [channel]` | The channels where he may join in. **Nowhere else**, and age-restricted channels never. A thread counts as its channel. Default: the current channel |
| `/engage greet enabled:<True\|False> [channel]` | Welcome new members (its own switch, independent of the level), in the channel named, else the one chosen before, else the system channel |
| `/engage hours [timezone] [start] [end]` | Quiet hours in the server's time zone (default 22:00-08:00 UTC). Same start and end means none |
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
- When a channel is deleted he also takes it off that server's list.

**Opening a conversation (`lively`).** A channel on the list that has had no message for six hours (a message
in one of its threads counts), outside quiet hours and within the caps (one a day per channel, three a day per
server), may get a conversation-starter. He reads its last twelve messages (only those from the last week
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
thinking, nothing is posted. Anyone who replies to his post, or mentions him, is answered the normal way.

**Greetings.** `/engage greet enabled:True [channel]` turns greetings on for the server, in the channel
named, else the one chosen before, else the server's system channel. The channel must be an ordinary text or
announcement channel that is not age-restricted, which the admin can see and where Chester himself can
View Channel and Send Messages (the command checks all of that, and checks it again when a welcome is sent).
Greetings do not depend on the level (a server can have greetings and nothing else) and do not follow quiet
hours. If the welcome channel is deleted, greetings stay on but have no channel until one is chosen
(`/engage status` says so).

*Who is welcomed.* A member who joins is put on a short waiting list (just their id: nothing else about
them is kept or logged), after checking that they are a person, have not opted out with `/quiet`, are not
still going through the server's membership screening (they are welcomed when they pass it), have not been
quarantined by AutoMod or timed out by a moderator, and have not been welcomed in the last 24 hours (so that
leaving and rejoining does not earn another welcome; his memory of this is their id and the time, in memory
only, and it is forgotten on a restart).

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
server has used its ten wait, and are welcomed together as soon as the oldest attempt of that hour is an hour old.

*Checked again.* The waiting list, and who is on it, is checked when the two minutes are up **and again after
the model has answered**, which can take a while: if a member has opted out or left, been quarantined or
timed out, or been welcomed already, or greetings were switched off, or the channel is no longer usable (it
is complained about in the log once an hour), they are left out, and nothing is posted if no one who could be
named is left. A restart forgets the waiting list (up to two minutes of joins), and someone who passes
screening after a restart, before the bot has seen them again, is not welcomed.

**Mentions come first.** Unprompted work uses only the fast providers (Groq, Cerebras), never OpenRouter and
never a model that is resting. He counts a mention from the moment he notices it until its reply is sent,
and does not start unprompted work in that time; he also checks once more just before calling the model.
A model call already under way is not interrupted, so a mention that arrives during one overlaps with it.
There is only ever one unprompted call at a time. If a call fails for any reason, a rate limit above all,
he stops for 5 minutes (counted from the failure), then 10, 20, 40 and at most an hour, starting again at 5
after the first success. A restart forgets the counters and which messages he has seen, so for a few minutes
after one he may do slightly more than the caps would otherwise allow, but never to a message more than 45
minutes old, nor to one he has already reacted to or replied to (he reads both back from the channel).

Each level is also rate-limited (for example, at `friendly`: at most one reply per channel per 30 minutes
and 8 a day per server). The numbers are in `engagementPolicy.js`; they are first-release proposals, so
adjust them there. The counters live in memory, so a restart starts them again from zero. During quiet
hours he does nothing, except that greetings still happen.

**Members can opt out.** Anyone can run `/quiet`: from then on, in every server, Chester will not react
to, reply to or greet them on his own, and their messages are dropped before anything is sent to an AI
model for that purpose. Running it again undoes it. It does not change what happens when someone
mentions him: to answer, he reads the recent messages in that channel, as he always has, and `/quiet`
says so.

**What is stored.** `engagement.json` (git-ignored, in the app folder; the `ENGAGEMENT_FILE` variable
moves it, and `ENGAGEMENT_FILE=off` keeps everything in memory, which is for tests; `/engage` and `/quiet`
both say so when that is the case, since nothing would outlast a restart) holds each server's
level, channel ids, greeting channel and quiet hours, plus the user ids of members who ran `/quiet`. It
never holds message text. A blank `ENGAGEMENT_FILE` means the default file, not "off".

**If the file goes wrong.** Settings, above all opt-outs, are never silently overwritten:

- A file that is not valid JSON (a write cut short, say) is moved aside as `engagement.json.corrupt-<time>`.
  He then starts with the `/quiet` opt-outs that can still be read out of it and no other settings, so
  servers are back at level `off`. The log says how many opt-outs were recovered, and `/engage status`
  carries a note. If you restore the original, do it while the bot is stopped, or it is overwritten.
- A file that is valid JSON but only partly understood (a hand edit with a wrong type, an opt-out id that is
  not a string) is used as far as it can be, and a copy of the original is kept as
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
