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
Chester's chat replies come from free-tier LLM hosts. By default he uses
[OpenRouter](https://openrouter.ai) alone, picking from its free models (re-ranked every
midnight UTC). He can also use other OpenAI-compatible hosts as additional or
preferred sources; every one of them is opt-in.

**Turn it on** with an ordered list in `.env`:

    LLM_PROVIDERS=groq,cerebras,openrouter
    GROQ_API_KEY=...
    CEREBRAS_API_KEY=...
    OPENROUTER_API_KEY=...

- **Unset means OpenRouter only**, exactly as before.
- A key sitting in `.env` does **not** enable a provider; it has to be listed in `LLM_PROVIDERS`.
- A listed provider **with no key is skipped** (logged once) and never contacted, so you can add keys one at a time.
- The first listed provider is tried first. If it fails, rate-limits or times out, Chester moves to the next.
  OpenRouter contributes its ranked free models plus a hard fallback (`openrouter/free`); the other
  providers use one model each: `GROQ_MODEL` / `CEREBRAS_MODEL` (a single slug or a comma-separated
  list), defaulting to the slugs in `providers.js`.
- Adding another OpenAI-compatible host is one entry in `providers.js`.

**Check your setup** (spends no tokens; it only asks each host for its model list):

    npm run check:providers

It confirms each key is accepted, the account has usable quota, and the model Chester would ask for is
still served. Run it after adding a key and whenever a provider stops answering: vendors retire model
slugs without notice, and a retired slug fails every call while the fallback chain quietly hides it.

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

Free-tier limits change. Heart of Virtue's notes (Aug 2026) record that Groq meters tokens per minute,
that a bare Cerebras free account may return 402 until billing is set up, and that OpenRouter caps free
models at about 50 requests a day unless the account holds credit. Verify before relying on any of it.
