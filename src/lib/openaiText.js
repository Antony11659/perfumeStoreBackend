import OpenAI from "openai";
import { setTimeout as delay } from "node:timers/promises";

export class TextError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function providerError(error) {
  if (["insufficient_quota", "billing_hard_limit_reached"].includes(error.code ?? error.error?.code) || error.status === 402) {
    return new TextError("credits", "OpenAI credits or billing limit exhausted. Check billing or enter text manually.");
  }
  if (error.status === 429) return new TextError("rate", "OpenAI rate limit reached. Try again later.");
  if (error.name === "APIConnectionTimeoutError" || error.name === "TimeoutError" || error.status === 408) {
    return new TextError("timeout", "The generation request timed out. Try again or enter text manually.");
  }
  if ([401, 403].includes(error.status)) return new TextError("credentials", "OpenAI access is unavailable. Check backend configuration.");
  return new TextError("provider", "OpenAI is unavailable. Try again later or enter text manually.");
}

export function createTextService({ env = process.env, client, wait = delay } = {}) {
  const key = env.OPENAI_API_KEY?.trim();
  const model = env.OPENAI_TEXT_MODEL?.trim() || "gpt-5.4-mini";
  const ms = Number(env.OPENAI_TIMEOUT_MS);
  const timeout = Number.isInteger(ms) && ms > 0 && ms <= 60000 ? ms : 30000;
  return {
    configured: Boolean(key),
    async generate({ instructions, input, name, schema }) {
      if (!key) throw new TextError("credentials", "OpenAI credentials are missing on the backend.");
      client ??= new OpenAI({ apiKey: key, timeout, maxRetries: 0, logLevel: "off" });
      const signal = AbortSignal.timeout(timeout);
      let response;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          response = await client.responses.create({
            model, instructions, input: JSON.stringify(input), store: false, max_output_tokens: 1200,
            text: { format: { type: "json_schema", name, strict: true, schema } },
          }, { signal });
          break;
        } catch (error) {
          const safe = providerError(signal.aborted ? signal.reason : error);
          // Never retry quota, auth, refusal or ambiguous timeout outcomes.
          if (attempt || safe.code === "credits" || signal.aborted ||
              !(error.status >= 500 || error.name === "APIConnectionError")) throw safe;
          await wait(350);
        }
      }
      if (response?.status !== "completed" || response.output?.some(o => o.content?.some(c => c.type === "refusal"))) {
        throw new TextError("invalid", "The model did not return a complete description.");
      }
      let output;
      try { output = JSON.parse(response.output_text); }
      catch { throw new TextError("invalid", "The model returned invalid structured output."); }
      const usage = response.usage;
      return { output, model: response.model || model,
        usage: usage ? { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens, totalTokens: usage.total_tokens } : null };
    },
  };
}
