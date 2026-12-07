import assert from "node:assert/strict";
import test from "node:test";

const { parseReasonFromErrorMessage, parseStatusFromErrorMessage } = await import("../lib/error-status.ts");

test("parseStatusFromErrorMessage extracts anchored HTTP statuses", () => {
  assert.equal(parseStatusFromErrorMessage("HTTP 429 Too Many Requests"), 429);
  assert.equal(parseStatusFromErrorMessage("Provider returned status: 503"), 503);
  assert.equal(parseStatusFromErrorMessage("HTTP/1.1 502 Bad Gateway"), 502);
  assert.equal(parseStatusFromErrorMessage("rate limit exceeded with status 429"), 429);
  assert.equal(parseStatusFromErrorMessage("error 500 from upstream"), 500);
});

test("parseStatusFromErrorMessage extracts leading bare status codes", () => {
  assert.equal(
    parseStatusFromErrorMessage('401: {"type":"CreditsError","message":"Insufficient balance."}'),
    401,
  );
  assert.equal(
    parseStatusFromErrorMessage('429: {"message":"Provider returned error","code":429}'),
    429,
  );
  assert.equal(parseStatusFromErrorMessage("503: service unavailable"), 503);
  // An explicit status relayed alongside an empty-response phrase must win over
  // the synthesized 502.
  assert.equal(parseStatusFromErrorMessage("429: stream closed before a terminal event"), 429);
  assert.equal(parseStatusFromErrorMessage("upstream error 503: stream ended without a terminal event"), 503);
});

test("parseStatusFromErrorMessage extracts statuses behind an Error prefix", () => {
  assert.equal(
    parseStatusFromErrorMessage('Error: 401: {"type":"CreditsError","message":"Insufficient balance. Manage your billing here."}'),
    401,
  );
  assert.equal(parseStatusFromErrorMessage("error: 429 too many requests"), 429);
  assert.equal(parseStatusFromErrorMessage("ERROR 500: internal server error"), 500);
});

test("parseStatusFromErrorMessage extracts a status behind an Error prefix without a trailing colon", () => {
  // GitHub Copilot surfaces quota exhaustion exactly like this. It fell between
  // two patterns: the leading-bare-status one needs a colon AFTER the number,
  // and the "error <status>" one needs whitespace directly after "error".
  assert.equal(parseStatusFromErrorMessage("Error: 429 quota exceeded"), 429);
  assert.equal(parseStatusFromErrorMessage("error: 503 upstream unavailable"), 503);
  assert.equal(parseStatusFromErrorMessage("Error 429 quota exceeded"), 429);
  assert.equal(parseStatusFromErrorMessage("ERROR: 500 something broke"), 500);
});

test("parseStatusFromErrorMessage extracts a bare status followed by a quota noun", () => {
  assert.equal(parseStatusFromErrorMessage("429 quota exceeded"), 429);
  assert.equal(parseStatusFromErrorMessage("403 quota exhausted for this month"), 403);
});

test("parseStatusFromErrorMessage synthesizes 429 for ChatGPT subscription usage limits", () => {
  // Sign in with ChatGPT reports the shared subscription limit as a stream error
  // event, so no response hook exposes an HTTP status and the numeric parsers
  // never see a 429. Without this the turn fails instead of falling back.
  const chatGPTLimit = "The ChatGPT user has reached their Subscription Sharing usage limit.\nAsk the user to try again after their usage limit resets or use an API key instead.";
  assert.equal(parseStatusFromErrorMessage(chatGPTLimit), 429);
  assert.equal(parseStatusFromErrorMessage(`Error: ${chatGPTLimit}`), 429);
  // Raw provider codes and the SDK's friendly replacement for the same limit.
  assert.equal(parseStatusFromErrorMessage("subscription_sharing_usage_limit_exceeded"), 429);
  assert.equal(parseStatusFromErrorMessage("subscription_sharing_workplace_individual_usage_limit_exceeded"), 429);
  assert.equal(parseStatusFromErrorMessage("You have hit your ChatGPT usage limit (plus plan). Try again in ~60 min."), 429);
  assert.equal(parseStatusFromErrorMessage("You've hit your ChatGPT usage limit."), 429);
  assert.equal(parseStatusFromErrorMessage("You've reached your ChatGPT workspace's usage limit. Ask your workspace admin to increase it."), 429);
  // Explicit HTTP statuses keep precedence over the inferred 429.
  assert.equal(parseStatusFromErrorMessage("503: The ChatGPT user has reached their Subscription Sharing usage limit."), 503);
  assert.equal(parseStatusFromErrorMessage("HTTP 500: You have hit your ChatGPT usage limit"), 500);
  // An observed HTTP status is authoritative over the inferred quota 429, but
  // still loses to a status written explicitly in the message.
  assert.equal(parseStatusFromErrorMessage(chatGPTLimit, 500), 500);
  assert.equal(parseStatusFromErrorMessage("subscription_sharing_usage_limit_exceeded", 503), 503);
  assert.equal(parseStatusFromErrorMessage("503: The ChatGPT user has reached their Subscription Sharing usage limit.", 500), 503);
  // Qualified ChatGPT wording only; ordinary usage-limit prose, cancellation,
  // and authentication failures must stay unmatched.
  assert.equal(parseStatusFromErrorMessage("The workspace usage limit is 100 requests per day."), undefined);
  assert.equal(parseStatusFromErrorMessage("ChatGPT usage limits can be raised by the workspace admin."), undefined);
  assert.equal(parseStatusFromErrorMessage("Authentication failed: ChatGPT usage limit not reached"), undefined);
  assert.equal(parseStatusFromErrorMessage("Request was aborted"), undefined);
  assert.equal(parseStatusFromErrorMessage("Authentication failed"), undefined);
});

test("parseStatusFromErrorMessage synthesizes 502 for empty-provider responses", () => {
  // Providers can complete the HTTP request with 200 but deliver nothing —
  // empty stream, empty body, or a truncated SSE stream. The harness surfaces
  // these with distinct literal texts and no numeric status. Without the
  // synthesis the agent retries the same dead model.
  assert.equal(parseStatusFromErrorMessage("Provider returned an empty response"), 502);
  assert.equal(parseStatusFromErrorMessage("provider returned an empty response after 30s"), 502);
  assert.equal(parseStatusFromErrorMessage("Stream ended without finish_reason"), 502);
  assert.equal(parseStatusFromErrorMessage("openrouter response has no body"), 502);
  assert.equal(parseStatusFromErrorMessage("Attempted to iterate over an Anthropic response with no body"), 502);
  assert.equal(parseStatusFromErrorMessage("Mistral response has no body"), 502);
  assert.equal(parseStatusFromErrorMessage("openrouter stream ended without a terminal event"), 502);
  // Router-relayed SSE death uses different wording (CLIProxyAPI/upstream routers):
  // "closed before" instead of "ended without". Without this the turn just fails.
  assert.equal(parseStatusFromErrorMessage("upstream stream closed before a terminal event (last event: response.output_item.done)"), 502);
  assert.equal(parseStatusFromErrorMessage("upstream stream closed before the terminal event"), 502);
  assert.equal(parseStatusFromErrorMessage("stream was closed before a terminal response event"), 502);
  assert.equal(parseStatusFromErrorMessage("provider stream ended before a terminal event"), 502);
  // The clause needs the terminal-event object; a bare "closed before" is not enough.
  assert.equal(parseStatusFromErrorMessage("stream closed before the response body arrived"), undefined);
  assert.equal(parseStatusFromErrorMessage("connection closed before headers"), undefined);
  // Explicit statuses still win when both match; the synthetic 502 is only a
  // fallback for messages that carry no status at all.
  assert.equal(parseStatusFromErrorMessage("429: stream closed before a terminal event"), 429);
  assert.equal(parseStatusFromErrorMessage("502: Provider returned an empty response"), 502);
  assert.equal(parseStatusFromErrorMessage("429: Provider returned an empty response"), 429);
  // Refusals and user-initiated aborts must NOT trigger fallback.
  assert.equal(parseStatusFromErrorMessage("Provider finish_reason: content_filter"), undefined);
  assert.equal(parseStatusFromErrorMessage("Request was aborted"), undefined);
  // Prose containing neither the phrase nor a status stays unmatched.
  assert.equal(parseStatusFromErrorMessage("429 tokens remaining in context window"), undefined);
});

test("parseStatusFromErrorMessage keeps an observed HTTP failure for an empty response", () => {
  const message = "Mistral response has no body";
  assert.equal(parseStatusFromErrorMessage(message, 429), 429);
  assert.equal(parseStatusFromErrorMessage(message), 502);
  assert.equal(parseStatusFromErrorMessage(`503: ${message}`, 429), 503);
});

test("parseStatusFromErrorMessage synthesizes 502 for router-relayed stream death", () => {
  // CLIProxyAPI (openai-responses) reports the identical failure with the router's
  // wording. pi's own retry patterns cover "ended without" and "stream ended before
  // a terminal response event" but not "closed before", so neither Pi nor this
  // extension recognized the failure and the turn failed with no fallback.
  assert.equal(parseStatusFromErrorMessage("upstream stream closed before a terminal event (last event: response.output_item.done)"), 502);
  assert.equal(parseStatusFromErrorMessage("Upstream stream closed before a terminal event"), 502);
  assert.equal(parseStatusFromErrorMessage("stream closed before terminal event"), 502);
  // A user abort or an unrelated stream close must stay unmatched.
  assert.equal(parseStatusFromErrorMessage("stream closed before the user prompt was sent"), undefined);
  assert.equal(parseStatusFromErrorMessage("Request was aborted"), undefined);
});

test("parseStatusFromErrorMessage ignores unrelated 3-digit numbers", () => {
  assert.equal(parseStatusFromErrorMessage("429 tokens remaining in context window"), undefined);
  assert.equal(parseStatusFromErrorMessage("processed 404 items before retry"), undefined);
  assert.equal(parseStatusFromErrorMessage("model returned 200 words of output"), undefined);
  // The Error-prefix pattern is anchored and requires the word "error", so
  // prose that merely begins with a status-shaped number stays unmatched.
  assert.equal(parseStatusFromErrorMessage("429 tokens left before the quota resets"), undefined);
  assert.equal(parseStatusFromErrorMessage("the 500 most recent errors were summarised"), undefined);
});

test("parseStatusFromErrorMessage extracts a parenthesized status inside an error wrapper", () => {
  // Provider wrappers place the status between parentheses with the wrapper text
  // in between, so both the anchored leading-status pattern and the
  // "error <status>" pattern miss it and no rule ever sees a status.
  assert.equal(parseStatusFromErrorMessage("omni API error (503): overloaded"), 503);
  assert.equal(parseStatusFromErrorMessage("omni API error (503): service temporarily unavailable"), 503);
  assert.equal(parseStatusFromErrorMessage("omni API error (500): internal error"), 500);
  assert.equal(parseStatusFromErrorMessage("chat_completion_error (429): rate limited"), 429);
  assert.equal(parseStatusFromErrorMessage("upstream_failure (502)"), 502);
  assert.equal(parseStatusFromErrorMessage("omni API error (503):"), 503);
  // Parentheses without the error/failure wrapper must not be treated as a status.
  assert.equal(parseStatusFromErrorMessage("(503) items processed"), undefined);
  assert.equal(parseStatusFromErrorMessage("(5 o3) malformed"), undefined);
  assert.equal(parseStatusFromErrorMessage("(50300) processed"), undefined);
});

test("parseStatusFromErrorMessage recognizes Anthropic SDK status plus JSON", () => {
  assert.equal(parseStatusFromErrorMessage('429 {"type":"error","error":{"type":"rate_limit_error","message":"Rate limit exceeded"}}'), 429);
  assert.equal(parseStatusFromErrorMessage('529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'), 529);
  assert.equal(parseStatusFromErrorMessage('401 {"type":"error","error":{"type":"authentication_error","message":"Invalid credentials"}}'), 401);
  assert.equal(parseStatusFromErrorMessage("429 tokens remaining"), undefined);
});

test("parseStatusFromErrorMessage recognizes Anthropic streaming errors", () => {
  assert.equal(parseStatusFromErrorMessage('{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'), 529);
  assert.equal(parseStatusFromErrorMessage('{"type":"error","error":{"type":"rate_limit_error","message":"Rate limited"}}'), 429);
  assert.equal(parseStatusFromErrorMessage('{"type":"error","error":{"type":"api_error","message":"Internal error"}}'), 500);
  assert.equal(parseStatusFromErrorMessage("Anthropic stream ended before message_stop"), 502);
  assert.equal(parseStatusFromErrorMessage('{"type":"error","error":{"type":"authentication_error"}}'), undefined);
  assert.equal(parseStatusFromErrorMessage('{"type":"message","error":{"type":"overloaded_error"}}'), undefined);
  assert.equal(parseStatusFromErrorMessage('{"type":"error","error":"overloaded_error"}'), undefined);
  assert.equal(parseStatusFromErrorMessage('{"type":"error","error":null}'), undefined);
  assert.equal(parseStatusFromErrorMessage('{"type":"error","error":'), undefined);
});

test("parseStatusFromErrorMessage recognizes transport failures but not cancellation", () => {
  for (const message of ["Connection error.", "Request timed out.", "fetch failed", "connect ECONNRESET", "connect ECONNREFUSED", "lookup ENOTFOUND", "lookup EAI_AGAIN", "connect ETIMEDOUT"]) {
    assert.equal(parseStatusFromErrorMessage(message), 503, message);
  }
  assert.equal(parseStatusFromErrorMessage("Request was aborted"), undefined);
  assert.equal(parseStatusFromErrorMessage("Operation aborted"), undefined);
  assert.equal(parseStatusFromErrorMessage("401: Unauthorized"), 401);
  assert.equal(parseStatusFromErrorMessage("HTTP 429: connect ECONNRESET"), 429);
});

test("parseStatusFromErrorMessage recognizes idle timeout transport errors narrowly", () => {
  const headersTimeout = "Request timed out. Node.js fetch timed out waiting for response headers; configure a matching undici fetch and fetchOptions.dispatcher with an Agent whose headersTimeout is at least the SDK timeout.";
  for (const message of ["terminated", "Error: terminated", " TERMINATED. ", headersTimeout, `Error: ${headersTimeout}`]) {
    assert.equal(parseStatusFromErrorMessage(message), 503, message);
  }
  for (const message of ["process terminated by user", "terminated by user", "Request timed outlandish", "Request was aborted", "Operation aborted"]) {
    assert.equal(parseStatusFromErrorMessage(message), undefined, message);
  }
  assert.equal(parseStatusFromErrorMessage("Request timed out. HTTP 429: rate limit"), 429);
});

test("parseStatusFromErrorMessage keeps an observed HTTP failure for a transport message", () => {
  // The response hook can capture a real HTTP failure while the SDK relays
  // transport wording (a retry wrapper, a reset after the headers arrived).
  // Inferring 503 there replaced the known status and picked the wrong rule.
  assert.equal(parseStatusFromErrorMessage("Request timed out.", 429), 429);
  assert.equal(parseStatusFromErrorMessage("Error: Request timed out.", 429), 429);
  assert.equal(parseStatusFromErrorMessage("connect ECONNRESET", 429), 429);
  assert.equal(parseStatusFromErrorMessage("fetch failed", 429), 429);
  assert.equal(parseStatusFromErrorMessage("Connection error.", 500), 500);
  assert.equal(parseStatusFromErrorMessage("terminated", 429), 429);
  // Without a recorded HTTP failure the transport branch still infers 503.
  assert.equal(parseStatusFromErrorMessage("Request timed out."), 503);
  assert.equal(parseStatusFromErrorMessage("connect ECONNRESET"), 503);
  assert.equal(parseStatusFromErrorMessage("Request timed out.", undefined), 503);
  // A status written explicitly in the message still wins.
  assert.equal(parseStatusFromErrorMessage("Request timed out. HTTP 429: rate limit", 503), 429);
  assert.equal(parseStatusFromErrorMessage("503: connect ECONNRESET", 429), 503);
  // Cancellation-shaped messages stay outside transport inference.
  assert.equal(parseStatusFromErrorMessage("Request was aborted", 429), undefined);
  assert.equal(parseStatusFromErrorMessage("Operation aborted", 429), undefined);
  assert.equal(parseStatusFromErrorMessage("process terminated by user", 429), undefined);
});

test("parseReasonFromErrorMessage extracts quoted provider error codes", () => {
  assert.equal(
    parseReasonFromErrorMessage(
      'Error: 400: {"message":"Provider returned error","code":400,"metadata":{"raw":"{\\"error\\":{\\"message\\":\\"The request is 262237 tokens long and exceeds this model context length of 262144 tokens.\\",\\"code\\":\\"context_length_exceeded\\"}}","provider_name":"Nex AGI","is_byok":false,"provider_error_code":"context_length_exceeded"}}',
    ),
    "context_length_exceeded",
  );
  assert.equal(parseReasonFromErrorMessage('{"error":{"code":"insufficient_quota"}}'), "insufficient_quota");
  assert.equal(
    parseReasonFromErrorMessage('{"code":"429","provider_error_code":"context_length_exceeded"}'),
    "context_length_exceeded",
  );
});

test("parseReasonFromErrorMessage falls back to prose patterns", () => {
  assert.equal(
    parseReasonFromErrorMessage("The request is 262237 tokens long and exceeds this model's context length of 262144 tokens."),
    "context_length_exceeded",
  );
  assert.equal(parseReasonFromErrorMessage("request failed after 3 attempts"), undefined);
});

test("parseReasonFromErrorMessage ignores numeric status codes", () => {
  assert.equal(parseReasonFromErrorMessage('{"message":"Provider returned error","code":400}'), undefined);
  // Quoted numbers are statuses too, not reasons a `reasons` rule could list.
  assert.equal(parseReasonFromErrorMessage('{"code":"400"}'), undefined);
  assert.equal(parseReasonFromErrorMessage('{"code":"429"}'), undefined);
  assert.equal(parseReasonFromErrorMessage('{"code":"-400"}'), undefined);
  assert.equal(parseReasonFromErrorMessage('{"provider_error_code":"429"}'), undefined);
  // Digit-leading names that contain non-digits are real machine codes.
  assert.equal(parseReasonFromErrorMessage('{"code":"2fa_required"}'), "2fa_required");
  assert.equal(parseReasonFromErrorMessage('{"code":"500_error"}'), "500_error");
  // A numeric status relayed beside a real code must not hide that code.
  assert.equal(
    parseReasonFromErrorMessage('{"code":"400","provider_error_code":"insufficient_quota"}'),
    "insufficient_quota",
  );
});

test("parseStatusFromErrorMessage extracts a bare leading status followed by provider prose", () => {
  assert.equal(parseStatusFromErrorMessage("429 该模型当前访问量过大，请您稍后再试"), 429);
  assert.equal(parseStatusFromErrorMessage("429 The service may be temporarily overloaded, please try again later"), 429);
  assert.equal(parseStatusFromErrorMessage("429 Usage limit reached for 5 hour. Your limit will reset at 2026-11-12 23:00:00"), 429);
  assert.equal(parseStatusFromErrorMessage("503 service unavailable"), 503);
});

test("parseStatusFromErrorMessage keeps unrelated leading counts unmatched", () => {
  assert.equal(parseStatusFromErrorMessage("429 tokens remaining in context window"), undefined);
  assert.equal(parseStatusFromErrorMessage("200 files changed"), undefined);
});

test("parseStatusFromErrorMessage extracts further bare-status wordings", () => {
  assert.equal(parseStatusFromErrorMessage("429 requests per minute exceeded"), 429);
  assert.equal(parseStatusFromErrorMessage("429 daily quota exhausted"), 429);
  assert.equal(parseStatusFromErrorMessage("429 RATE_LIMIT_EXCEEDED"), 429);
});
