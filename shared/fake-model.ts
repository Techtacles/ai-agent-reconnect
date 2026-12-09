// A deterministic stand-in for an LLM. It ignores the prompt and streams the
// same reply, token by token, on every run, so the demo costs nothing and every
// failure can be reproduced at the same point in the response.

const REPLY = `Here is a long answer, streamed one word at a time so you have time to break things.
Step one: refresh the page while this text is still arriving. The reply should pick up where it was, without a second model call.
Step two: open your browser's developer tools, set the network to offline for about 30 seconds, then go back online. The words you missed should arrive in order, and the stream should carry on.
Step three: press the button that sends the tab to the background. It closes the connection the way a mobile app might when the operating system suspends it. Bring it back and the client runs its recovery steps: reload the stored conversation, rewind the channel to the last stored serial, and subscribe again.
Step four: crash the agent. The process exits without saying goodbye, so no end event is published. Watch the agent's presence disappear after about 15 seconds. When the supervisor restarts the agent, it picks up the open turn from its last checkpoint and appends the rest of this reply to the same message.
That is the end of the scripted reply. Every run produces exactly these words, in exactly this order.`;

/** The reply split into tokens: each word with its trailing whitespace. */
export const TOKENS: readonly string[] = REPLY.match(/\S+\s*/g) ?? [];

/** The whole reply, as the client should show it once the stream ends. */
export const FULL_REPLY = TOKENS.join('');

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Stream the reply from a given token onward. Starting at a later index is what
 * lets a restarted agent continue a turn: the reply is replayable, like a
 * durable log of model output. A live model call is not.
 */
export async function* fakeModel(fromToken = 0, delayMs = 200) {
  for (let index = fromToken; index < TOKENS.length; index++) {
    await sleep(delayMs);
    yield { index, text: TOKENS[index] };
  }
}
