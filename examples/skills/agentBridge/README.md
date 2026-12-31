# Connect one AI agent to two chat platforms

**Telegram + Viber, one message handler, one agent.** Keep your agent and its tools; let
Umbot handle messaging, conversation scope and platform-specific delivery.

This example targets the Umbot **3.2** API. Until that version is published to npm,
use a 3.2 repository checkout rather than installing the current npm release.

## Try it without accounts or API keys

Use Node.js 24 and run these three commands from the root of the Umbot repository:

```bash
npm install && npm run build
cd examples && npm install && npm run build
npm run agent-bridge
```

The smoke test exits automatically. Among other lines, you should see:

```text
telegram / 42: service status -> Demo status: {"service":"checkout","status":"operational"}
viber / 42: service status -> Demo status: {"service":"checkout","status":"operational"}
telegram / 42: what did I ask you to remember? -> You asked me to remember: blue.
viber / 42: what did I ask you to remember? -> You have not asked me to remember anything in this conversation.
telegram / 42: Hello -> Connected agent: Hello
viber / 42: Hello -> Connected agent: Hello
PASS: two adapters, read-only tool, isolated history, existing agent, serial turns and timeout.
```

These are **simulated conversations**, not live messages or a model evaluation.
The demo replays native webhook payloads through both adapters using fictional IDs and
credentials, verifies the generated API requests, and uses a deterministic provider
instead of a real model. The `service_status` tool reads fictional data; it changes nothing.
No bot accounts, network calls or API keys are needed to run it after installation.

## Connect your own agent

`app.ts` registers one handler and configures Umbot's
`createMessageHistory` and `createLlmConnector`. `agent.ts` has the integration
boundary; choose the one relevant to your existing application:

- If you already have a **complete agent function** that manages its own tools,
  replace the contents of `serve.ts` with the following adapter. The hypothetical
  `./my-agent` module is your existing code, not an Umbot SDK or a file in this example.

    ```ts
    import { connectAgent } from './agent';
    import { serveAgentBot } from './app';
    import { runAgent } from './my-agent';

    // Adapt your existing function to receive messages and cancellation,
    // and return a Promise<string> containing the final answer.
    serveAgentBot(
        connectAgent(({ messages, signal, maxOutputTokens }) =>
            runAgent({ messages, signal, maxOutputTokens }),
        ),
    );
    ```

    Do not pass an additional tool list here: the existing agent owns its tool execution.
    `connectAgent` adapts its function to the real Umbot `ILlmProvider.complete` contract.

- If you work directly with a **tool-calling model**, implement
  `ILlmProvider.complete(request)` and pass your provider and the approved
  `ILlmTool[]` to `serveAgentBot`. Umbot performs the tool-call loop.
  `demoProvider` and `serviceStatus` show this path without requiring an AI account.

Both paths receive history as `request.messages` and an `AbortSignal` for the
overall reply. Forward the signal to the agent's HTTP/SDK calls, and do not use
a single global model session for all users. By default Umbot keeps history separate
by platform and conversation (user/chat/thread); platform user IDs are **not**
a cross-platform account-linking mechanism. A pre-existing stateful agent needs
its own correctly namespaced sessions if you choose to use server-side state. The
`connectAgent` wrapper is stateless and does not receive a conversation ID: adapt
the application handler to pass its verified scope explicitly if your existing
agent requires a persistent session.

## Connect real Telegram and Viber bots

You can try the same deterministic assistant on live chat accounts first or
substitute your own provider as above:

1. Create your own Telegram bot and Viber bot account. Set `TELEGRAM_TOKEN`,
   `TELEGRAM_WEBHOOK_SECRET` (a separate secret for verifying Telegram callbacks),
   and `VIBER_TOKEN` in your process environment. Keep real secrets out of Git and logs.
2. In `examples`, run `npm run build && npm run agent-bridge:serve`. The app
   listens on `127.0.0.1:3000`. Use a reverse proxy with a publicly reachable HTTPS
   URL and a valid certificate; forward the webhook POST bodies and headers unchanged.
3. Register that same HTTPS URL using Telegram's
   [setWebhook](https://core.telegram.org/bots/api#setwebhook) with
   `secret_token` equal to `TELEGRAM_WEBHOOK_SECRET`, and Viber's
   [set_webhook](https://developers.viber.com/docs/api/rest-bot-api/) with the bot
   token and `message` and `conversation_started` callbacks. Once each platform's bot
   is available to your test account, send `service status` in both chats.
   With the deterministic provider, both answer with the same fictional status.
   Viber has its own bot-account/subscription requirements; no actual accounts
   are created or webhook URLs registered by this example.

The default assistant still does not call an AI model. The live path only swaps
the platform transport from the replay fixture to real messaging APIs.

## What this example does (and doesn't do)

- One shared handler without Telegram- or Viber-specific business logic.
- Memory-only history, bounded by message count, age and conversation capacity;
  it disappears on restart. The serial turn queue protects conversation order
  within one process.
- A 4-second reply deadline, limited model/tool calls and a short error reply
  for provider failures. Existing-agent mode does not blindly retry agent actions.
- Before a production deployment, add persistent storage if needed, privacy
  and retention policy, user authentication/authorization for sensitive tools,
  quotas, monitoring, and real-platform delivery tests. Verify the 3.2 candidate's
  behavior with native Viber numeric message IDs on your test account.

See the Umbot guides on [LLM connectors](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/llm)
and [message history](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/message-history).
