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
