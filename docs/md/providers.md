# AI providers

co-maintainer asks an AI provider to write the guides in [`init`](init.md) and
[`sync`](sync.md) and to write every review. Five providers are supported.

| Provider | `--ai=` | Where you get a key |
| -------- | ------- | ------------------- |
| [OpenRouter](https://openrouter.ai/) | `openrouter` | openrouter.ai, under Keys |
| [OpenAI](https://platform.openai.com/) | `openai` | platform.openai.com, under API keys |
| [Anthropic](https://console.anthropic.com/) | `anthropic` | console.anthropic.com, under API keys |
| [OpenCode Zen](https://opencode.ai/docs/zen) | `opencode-zen` | opencode.ai, after adding credit |
| [OpenCode Go](https://opencode.ai/docs/go) | `opencode-go` | opencode.ai, with a Go subscription |
| Any OpenAI-compatible server: Azure OpenAI, Amazon Bedrock, Gemini, Ollama, vLLM, LM Studio | `openai-compatible` | Your service's console, or none for a local server |

`--ai=none` is the default setting until you choose a provider. It turns AI off,
which is enough for [`probe`](probe.md) because it needs no model. [`init`](init.md),
[`sync`](sync.md) and [`review`](review.md) all refuse it: the guides and the
reviews are written by the provider, so there is nothing to build without one.

## An OpenAI-compatible server

Azure OpenAI, Amazon Bedrock, Gemini and local servers all speak OpenAI Chat
Completions at their own address. Point co-maintainer at it with a preset or
the whole address:

```bash
co-maintainer set --ai-preset=azure --ai-resource=my-resource --ai-key=... --low-model=<deployment> --high-model=<deployment>
co-maintainer set --ai-preset=bedrock --ai-region=us-east-1 --ai-key=... --low-model=<model id> --high-model=<model id>
co-maintainer set --ai-preset=gemini --ai-key=... --low-model=<model> --high-model=<model>
co-maintainer set --ai-preset=ollama --low-model=<model> --high-model=<model>
co-maintainer set --ai-base-url=https://llm.example.com/v1 --ai-key=... --low-model=<model> --high-model=<model>
```

| Preset | Base URL it fills |
| ------ | ----------------- |
| `azure` | `https://<resource>.openai.azure.com/openai/v1` |
| `bedrock` | `https://bedrock-mantle.<region>.api.aws/v1` |
| `gemini` | `https://generativelanguage.googleapis.com/v1beta/openai` |
| `ollama` | `http://localhost:11434/v1` |

- **The address.** A trailing `/chat/completions` is fine and is cleaned off. A
  user name, a password or a query in it is refused. Plain http works for this
  machine only. For another machine pass `--ai-allow-http=true`, and then the key
  is never sent.
- **The key.** It may be empty for a local server. A new address drops the saved
  key unless you pass `--ai-key` with it, so a key never follows an address it
  was not given for. Redirects are refused for the same reason. `serve` uses
  only the saved key for this provider, never one from the environment, and a
  remote review client cannot send its own key to it.
- **The check.** `set` and the dashboard send one small request with a tool to
  the review model, and refuse a key or model the server refuses. When `set`
  finds a model that refuses tools, it saves that, and the model's reviews run
  without the codegraph tools and Review tools MCP. `--no-verify` skips the check.
- **Request fields.** co-maintainer sends `max_completion_tokens`, `temperature`
  and `reasoning_effort`. A field the server refuses is left out and the request
  sent again, once per field, and what each model refused is remembered.
- **On a server.** `serve` refuses an address that is, or resolves to, a private,
  loopback, link-local or cloud metadata address, checked on every request. The
  host who runs the server can allow it with `CM_AI_ALLOW_PRIVATE=1` in the
  environment. The dashboard cannot.
- **Cost.** The price is unknown, so estimates give tokens and time without
  dollars.
- **What was tried.** The client was tested against a stand-in server that
  speaks Chat Completions, in unit tests and in the `e2e:simulate`
  `openai-compatible` flow. It was also run against a real Ollama 0.40 with
  `qwen3:4b` on a CPU-only server: the knowledge sync called it and finished.
  A review of a small pull request did not finish, because the model took longer
  than the default 15 minutes a request may wait. On a CPU, raise the limit with
  `--ai-timeout-minutes` or use a smaller context and a faster model. Azure
  OpenAI and Amazon Bedrock were tried against recorded answers: a contract
  test checks the address, the key header, the body and how each answer is read,
  but no live account was used. Gemini has not been tried against a real
  endpoint. Their presets and addresses follow each service's documentation and
  are not confirmed. If one fails for you, run `set` with `--ai-base-url` and
  open an issue with the error.
- **Known limits.** Ollama's default context is small and cuts long input
  silently: raise it in the model file or with `OLLAMA_CONTEXT_LENGTH`. Answers
  are not streamed, so a gateway with a short timeout can cut a long review.
  Gemini 3's thought signatures are not sent back between tool rounds yet. On
  Bedrock pick a model that takes Chat Completions.

## Where each provider works

| Command | Which provider |
| ------- | -------------- |
| [`init`](init.md) and [`sync`](sync.md) | The one you saved or pass with `--ai=` |
| [Local review](local-review.md) and [PR review](local-pr-review.md) | The one you saved or pass with `--ai=` |
| [`serve`](serve.md) jobs and automatic reviews | The one saved on the server |
| [Remote review](remote-review.md) | The server's provider |

Every provider works everywhere. A review with no provider saved uses OpenRouter,
which is what every review used before other providers existed, and
`review --ai=none` is refused. For a remote review the provider is whichever
one the server is configured with, so the laptop never needs a key unless it
brings its own (see [your own key](remote-review.md#your-own-ai-key)).

## Pick a provider and save it once

```sh
co-maintainer set --ai=anthropic --token=YOUR_KEY \
  --low-model=YOUR_LOW_MODEL_ID --high-model=YOUR_HIGH_MODEL_ID
```

After that `init`, `sync` and `serve` need no flags. The dashboard does the same
under **Settings**, **Models and API key**.

## There is no default model

co-maintainer never picks a model for you. Models change quickly, and an
installed version cannot fetch a newer list, so a built-in default would one day
name a model the provider no longer serves. You choose both models once and save
them, or pass them on the command:

| Model | Used for |
| ----- | -------- |
| `--low-model` | History extraction and diff summaries, the high volume and cheaper work |
| `--high-model` | Synthesis of the guides and the review itself |

When one is missing, the command stops before it spends anything:

- In a terminal it asks for the value and suggests none.
- Without a terminal, or with `--json`, it exits with code 2 and says which one
  is missing: `Missing low model. Pass it as a CLI option when running without
  an interactive terminal`.
- A review that reaches a model it does not have reports `No low model is
  configured.` with the hint `Run co-maintainer set --low-model=..., or pass
  --low-model=... on the command that needs it.`

Use the model ids the provider lists, for example the ones on its models page.
The examples in these docs use an OpenRouter pair such as
`openai/gpt-oss-120b` and `openai/gpt-5.6-luna`. They are examples, so check your
provider's current list before you copy one.

## Keys

| Provider | Key from | Environment variable |
| -------- | -------- | -------------------- |
| OpenRouter | `--token=`, `--ai-key=`, `set` | `CO_MAINTAINER_TOKEN` or `OPENROUTER_API_KEY` |
| OpenAI | `--token=`, `--ai-key=`, `set` | `CO_MAINTAINER_TOKEN` |
| Anthropic | `--token=`, `--ai-key=`, `set` | `CO_MAINTAINER_TOKEN` |
| OpenCode Zen and Go | `--token=`, `--ai-key=`, `set` | `CO_MAINTAINER_TOKEN` or `OPENCODE_API_KEY` |

`OPENROUTER_API_KEY` is only read when the provider is OpenRouter and
`OPENCODE_API_KEY` only for OpenCode, so a key for one provider is never sent
to another. The saved key belongs to the saved provider, and every command,
review included, sends it there. `OPENROUTER_LOW_MODEL` and
`OPENROUTER_HIGH_MODEL` are likewise only read for OpenRouter.

[`serve`](serve.md) reads the same variables for its jobs, so a server can keep
its key in the environment instead of `config.json`. The Settings page then says
the key comes from the server's environment. A key is never stored per repository. The
order every setting is resolved in is on [Configuration](configuration.md#precedence).

## `set` checks the key and the model

Before it writes anything, `set` asks the provider whether the key works and, if
you gave a model, whether the provider has it:

| Provider | What is checked |
| -------- | --------------- |
| OpenRouter | The key against its key endpoint, the model against its model list |
| OpenAI | The key and the model against its model list |
| Anthropic | The key and the model against its model list |
| OpenCode Zen and Go | The model against the public model list. The list needs no key, so a wrong key shows up on the first real call |

A rejected key or an unknown model exits with code 2 and **nothing is saved**. A
network failure only warns, because that is not a typo. Pass `--no-verify` to
skip the check.

## What differs between providers

- **OpenRouter** reports the dollar cost of every call, so its reviews show a
  real cost.
- **OpenAI** is called through its Responses API. It does not report a cost, so
  the cost of a review is `unknown`. During a codegraph tool conversation the
  reasoning items of a reasoning model are not passed back between rounds, which
  can make a later round reason a little less well. The number of rounds is
  small, so little is at stake.
- **Anthropic** is called through its Messages API. It does not report a cost
  either. The guides are the same prefix in every review and are marked for
  prompt caching, so a review that follows soon after another reads them from
  Anthropic's cache at the cached rate. The call is not streamed, so a very long
  answer can run into Anthropic's request timeout.

- **OpenCode Zen and Go** route each model to its own API format, and the
  model list does not say which. co-maintainer calls every model over Chat
  Completions. A model that only answers in another format is refused with
  `OpenCode Zen does not know the model` and a hint that says so. Pick a model
  that supports Chat Completions. Gemini models on Zen use Google's format and
  do not work. Neither gateway reports a cost, so a review on it is `unknown`.
- **OpenCode Go** is a subscription meant for coding agents, and OpenCode
  watches its traffic for abuse. co-maintainer identifies itself with its own
  user agent and one session id per run, as Go asks every client to. `init`
  makes many short calls in a row, which is not the traffic Go is built for, so
  heavy use may hit its limits or its abuse checks. Zen has no such rule.

`unknown` is not zero. [Cost](cost.md#what-unknown-means) explains how the two
are kept apart. The [`probe`](probe.md) estimate says `estimate unavailable for
this provider` for OpenAI and Anthropic instead of printing a made-up dollar
range.

## Experimental: Sign in with ChatGPT

`review`, `init` and `sync` can run on a ChatGPT subscription instead of an API
key, through OpenAI's Sign in with ChatGPT. Add `--experimental-siwc` to the
command. `--ai` and `--token` are then unused, and neither can be combined with
it.

Sign in once, then check it:

```sh
co-maintainer oauth login --provider=sign-in-with-chatgpt
co-maintainer oauth list-models --provider=sign-in-with-chatgpt
```

`--provider=siwc` is accepted as a short alias. `oauth logout` removes the
saved credentials (useful before switching accounts), `oauth refresh` renews the
token, and `oauth ping` prints the account and its models. Credentials live in
`~/.config/co-maintainer/oauth/sign-in-with-chatgpt.json`, readable only by you.

At least a ChatGPT **Go**, **Plus** or **Pro** plan is required. A Free account
is not eligible, and buying credits or signing in again does not change that.
See the OpenAI help article
[Using your ChatGPT plan in other apps and sites](https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites).

Models still come from `--low-model` and `--high-model`. The account's own list
is printed when one is missing or unknown, and a leading `openai/` in a model id
is ignored, so an OpenRouter id like `openai/gpt-5.6-luna` also works here.

This is experimental. It is CLI-only for now, because the sign-in needs a
browser: `serve`, the dashboard and remote review do not use it. A ChatGPT call
reports no dollar cost, so a review on it shows `unknown`.

## Errors

| Message starts with | Code | What happened |
| ------------------- | ---- | ------------- |
| `OpenRouter rejected the API key`, `OpenAI rejected the API key`, `Anthropic rejected the API key`, `OpenCode Zen rejected the API key`, `OpenCode Go rejected the API key` | 2 | The provider refused the key. Replace it with `co-maintainer set --token=...` |
| `OpenAI does not know the model`, `Anthropic does not know the model`, `OpenCode Zen does not know the model`, `OpenCode Go does not know the model` | 2 | The model id is not one the provider serves. The hint links its model list |
| `OpenAI failed with`, `Anthropic failed with` | 3 | The provider returned an error that is not about the key or the model. The message carries its status |
| `OpenAI refused to answer`, `Anthropic refused to answer` | 3 | The model declined the request. The message says why when the provider did |

More in [Troubleshooting](troubleshooting.md).
