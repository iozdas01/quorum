import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import OpenAI from 'openai';
import type { ChatCompletionTool, ChatCompletionMessageParam } from 'openai/resources/chat/completions.js';
import { requireEnv, jsonSafeParse, logger, narrate } from './utils.js';

// Pull session/agent labels out of logContext for narration meta. We pass the
// whole context through so /debug/pair routes events to the right column.
function narrationMeta(logContext?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!logContext) return undefined;
  return logContext;
}

function agentLabel(logContext?: Record<string, unknown>): string {
  const agent = logContext?.['agent'];
  return typeof agent === 'string' ? agent : 'llm';
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

const PROMPTS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../prompts',
);

function isPlainRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

// ---------------------------------------------------------------------------
// LLM client singleton
// ---------------------------------------------------------------------------

let _llmClient: OpenAI | null = null;

export function createLlmClient(): OpenAI {
  if (_llmClient) return _llmClient;
  _llmClient = new OpenAI({
    apiKey: requireEnv('OPENROUTER_API_KEY'),
    baseURL: requireEnv('OPENROUTER_BASE_URL'),
  });
  return _llmClient;
}

// Exposed for tests that want to reset state between vi.resetModules() calls.
// Not exported in the public API — internal only.
export function _resetLlmClient(): void {
  _llmClient = null;
}

// ---------------------------------------------------------------------------
// Prompt loader + cache
// ---------------------------------------------------------------------------

type PromptName = '1-context-processor' | '2-final-synthesis';

const promptCache = new Map<string, string>();

export function loadPrompt(name: PromptName): string {
  const cached = promptCache.get(name);
  if (cached !== undefined) return cached;

  const result = _readFile(join(PROMPTS_DIR, `${name}.md`));
  promptCache.set(name, result);
  return result;
}

function _readFile(path: string): string {
  return readFileSync(path, 'utf-8');
}

// ---------------------------------------------------------------------------
// callJsonLlm — single LLM round-trip, JSON parse + validate, never throws
// ---------------------------------------------------------------------------

export type Validator<T = unknown> = (x: unknown) => { ok: boolean; errors?: string };

export type LlmJsonResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string; raw?: string };

export async function callJsonLlm<T>(args: {
  prompt: string;
  user: string;
  model: string;
  validator: Validator<T>;
  /**
   * Optional pre-validation transform. Runs after JSON parse, before schema
   * validation. Use to normalise common LLM output drift (e.g. string → array,
   * key aliases) without softening the schema itself.
   */
  coerce?: (raw: unknown) => unknown;
  logContext?: Record<string, unknown>;
}): Promise<LlmJsonResult<T>> {
  const { prompt, user, model, validator, coerce, logContext } = args;

  const t0 = Date.now();
  narrate('event', `${agentLabel(logContext)} → LLM call firing (${model})`, narrationMeta(logContext));

  try {
    const client = createLlmClient();
    const response = await client.chat.completions.create({
      model,
      messages: [
        { role: 'system', content: prompt },
        { role: 'user', content: user },
      ],
    });

    const content = response.choices[0]?.message?.content ?? '';
    const parsed = jsonSafeParse<unknown>(content);

    if (!parsed.ok) {
      logger.warn('callJsonLlm: JSON parse failed', { error: parsed.error, raw: content.slice(0, 800), ...logContext });
      narrate('error', `${agentLabel(logContext)} ← LLM JSON parse failed`, narrationMeta(logContext));
      return { ok: false, error: `JSON parse failed: ${parsed.error}`, raw: content };
    }

    const candidate = coerce ? coerce(parsed.value) : parsed.value;

    const validation = validator(candidate);
    if (!validation.ok) {
      logger.warn('callJsonLlm: validation failed', {
        errors: validation.errors,
        raw_keys: isPlainRecord(parsed.value) ? Object.keys(parsed.value) : typeof parsed.value,
        raw_preview: JSON.stringify(parsed.value).slice(0, 800),
        ...logContext,
      });
      narrate('error', `${agentLabel(logContext)} ← LLM response failed schema validation`, narrationMeta(logContext));
      return { ok: false, error: `Validation failed: ${validation.errors ?? 'unknown'}`, raw: content };
    }

    narrate('info', `${agentLabel(logContext)} ← LLM returned in ${Date.now() - t0}ms`, narrationMeta(logContext));
    return { ok: true, value: candidate as T };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn('callJsonLlm: API error', { error: msg, ...logContext });
    narrate('error', `${agentLabel(logContext)} ← LLM API error: ${msg.slice(0, 120)}`, narrationMeta(logContext));
    return { ok: false, error: `API error: ${msg}` };
  }
}

// ---------------------------------------------------------------------------
// callLlmWithTools — tool-call loop (max 3 rounds), then JSON parse + validate
// ---------------------------------------------------------------------------

export type ToolImpl = (name: string, args: unknown) => Promise<unknown>;

export async function callLlmWithTools<T>(args: {
  prompt: string;
  user: string;
  model: string;
  tools: ChatCompletionTool[];
  toolImpl: ToolImpl;
  validator: Validator<T>;
  /**
   * If true, the first round forces tool_choice='required' so the model cannot
   * skip the tool and answer from training-data memory. Subsequent rounds use
   * 'auto' so the model can finalise once it has tool results.
   */
  requireFirstToolCall?: boolean;
  /** Optional normaliser applied before validation. Same contract as callJsonLlm. */
  coerce?: (raw: unknown) => unknown;
  logContext?: Record<string, unknown>;
}): Promise<LlmJsonResult<T>> {
  const { prompt, user, model, tools, toolImpl, validator, requireFirstToolCall, coerce, logContext } = args;
  const MAX_ROUNDS = 3;

  const messages: ChatCompletionMessageParam[] = [
    { role: 'system', content: prompt },
    { role: 'user', content: user },
  ];

  const t0 = Date.now();
  narrate('event', `${agentLabel(logContext)} → LLM tool-call session firing (${model}, ${tools.length} tool${tools.length === 1 ? '' : 's'})`, narrationMeta(logContext));

  try {
    const client = createLlmClient();

    for (let round = 0; round < MAX_ROUNDS; round++) {
      const toolChoice = round === 0 && requireFirstToolCall ? 'required' : 'auto';
      narrate('info', `${agentLabel(logContext)} · round ${round + 1}/${MAX_ROUNDS} (tool_choice=${toolChoice})`, narrationMeta(logContext));
      const response = await client.chat.completions.create({
        model,
        messages,
        tools,
        tool_choice: toolChoice,
      });

      const choice = response.choices[0];
      if (!choice) {
        return { ok: false, error: 'No choice returned from model' };
      }

      const msg = choice.message;

      if (choice.finish_reason === 'tool_calls' && msg.tool_calls && msg.tool_calls.length > 0) {
        // Append assistant message with tool calls
        messages.push({ role: 'assistant', content: msg.content ?? null, tool_calls: msg.tool_calls });

        // Execute each tool call and append results
        for (const tc of msg.tool_calls) {
          narrate('event', `${agentLabel(logContext)} · tool call: ${tc.function.name}`, narrationMeta(logContext));
          let toolResult: unknown;
          try {
            const parsedArgs = jsonSafeParse<unknown>(tc.function.arguments);
            const callArgs = parsedArgs.ok ? parsedArgs.value : tc.function.arguments;
            toolResult = await toolImpl(tc.function.name, callArgs);
          } catch (err) {
            const msg2 = err instanceof Error ? err.message : String(err);
            toolResult = { error: msg2 };
          }

          messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: typeof toolResult === 'string' ? toolResult : JSON.stringify(toolResult),
          });
        }
        // Continue loop for model to process tool results
        continue;
      }

      // Model gave a final answer — parse + validate
      const content = msg.content ?? '';
      const parsed = jsonSafeParse<T>(content);
      if (!parsed.ok) {
        logger.warn('callLlmWithTools: JSON parse failed', { error: parsed.error, raw: content.slice(0, 800), ...logContext });
        narrate('error', `${agentLabel(logContext)} ← LLM tool session JSON parse failed`, narrationMeta(logContext));
        return { ok: false, error: `JSON parse failed: ${parsed.error}`, raw: content };
      }

      const candidate = coerce ? coerce(parsed.value) : parsed.value;

      const validation = validator(candidate);
      if (!validation.ok) {
        logger.warn('callLlmWithTools: validation failed', {
          errors: validation.errors,
          raw_keys: isPlainRecord(candidate) ? Object.keys(candidate) : typeof candidate,
          raw_preview: JSON.stringify(candidate).slice(0, 800),
          ...logContext,
        });
        narrate('error', `${agentLabel(logContext)} ← LLM tool session failed schema validation`, narrationMeta(logContext));
        return { ok: false, error: `Validation failed: ${validation.errors ?? 'unknown'}`, raw: content };
      }

      narrate('info', `${agentLabel(logContext)} ← LLM tool session returned in ${Date.now() - t0}ms`, narrationMeta(logContext));
      return { ok: true, value: candidate as T };
    }

    narrate('warn', `${agentLabel(logContext)} ← tool-call loop exhausted after ${MAX_ROUNDS} rounds`, narrationMeta(logContext));
    return { ok: false, error: `Tool-call loop exhausted after ${MAX_ROUNDS} rounds` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn('callLlmWithTools: API error', { error: msg, ...logContext });
    narrate('error', `${agentLabel(logContext)} ← LLM API error: ${msg.slice(0, 120)}`, narrationMeta(logContext));
    return { ok: false, error: `API error: ${msg}` };
  }
}
