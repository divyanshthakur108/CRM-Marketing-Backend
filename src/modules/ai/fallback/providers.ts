import { AppError } from '../../../utils/AppError.js';

/** Groq and OpenRouter both speak the OpenAI "chat completions" format */

/** Contact details are not needed to describe a photo, so they stay on this server */
export function redactContacts(text: string): string {
  return text
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[email]')
    .replace(/(?<![\w-])(?:\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}(?![\w-])/g, '[phone]');
}

export function parseModelJson(text: string): unknown {
  const clean = text.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/```json|```/g, '').trim();
  const body = clean.match(/\{[\s\S]*\}/)?.[0];
  if (!body) throw new AppError(502, 'AI_BAD_ANSWER', 'The AI answer could not be read.');
  try {
    return JSON.parse(body);
  } catch {
    throw new AppError(502, 'AI_BAD_ANSWER', 'The AI answer could not be read.');
  }
}

function httpError(status: number, message: string, retryAfter: string | null): AppError {
  const details = { providerMessage: message.slice(0, 300), retryAfterMs: Number(retryAfter) > 0 ? Number(retryAfter) * 1000 : undefined };
  const make = (code: string, text: string) => new AppError(503, code, text, details);
  if (status === 429) {
    return /per[\s_-]?day|daily|\(RPD\)|\(TPD\)/i.test(message)
      ? make('AI_DAILY_LIMIT', 'This service has used up its free requests for today.')
      : make('AI_RATE_LIMITED', 'This service is receiving requests too fast.');
  }
  if (status === 401 || status === 403) return make('AI_KEY_INVALID', 'This service rejected the API key.');
  if (status === 402) return make('AI_QUOTA_EXCEEDED', 'This service needs credit for this request.');
  if (status === 404) return make('AI_MODEL_UNAVAILABLE', 'The chosen model is not available.');
  if (status === 408 || status === 504) return make('AI_TIMEOUT', 'This service did not answer in time.');
  if (status === 502 || status === 503 || status === 529) return make('AI_BUSY', 'This service is busy.');
  if (status >= 500) return make('AI_SERVER_ERROR', 'This service has a problem.');
  return make('AI_FAILED', 'This service refused the request.');
}

export async function chatVision(o: {
  url: string;
  key: string;
  model: string;
  prompt: string;
  images: Array<{ data: Buffer; mimeType?: string }>;
  extra?: Record<string, unknown>;
  timeoutMs?: number;
  fetcher?: typeof fetch;
}): Promise<unknown> {
  const http = o.fetcher || fetch;
  const hide = (s: string) => s.split(o.key).join('[key]');
  const content = [
    { type: 'text', text: o.prompt },
    ...o.images.map((i) => ({ type: 'image_url', image_url: { url: `data:${i.mimeType || 'image/jpeg'};base64,${i.data.toString('base64')}` } })),
  ];
  let res: Response;
  try {
    res = await http(o.url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${o.key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: o.model,
        messages: [{ role: 'user', content }],
        response_format: { type: 'json_object' },
        max_tokens: 3000,
        ...o.extra,
      }),
      signal: AbortSignal.timeout(o.timeoutMs || 80 * 1000),
    });
  } catch (err) {
    if ((err as Error).name === 'TimeoutError') throw new AppError(504, 'AI_TIMEOUT', 'This service did not answer in time.');
    throw new AppError(503, 'AI_NETWORK', 'This computer could not reach the service.');
  }
  const body = (await res.json().catch(() => ({}))) as {
    error?: { code?: number; message?: string };
    choices?: Array<{ message?: { content?: string } }>;
  };
  // OpenRouter can report an upstream failure inside a 200 answer
  if (!res.ok || body.error) {
    const status = !res.ok ? res.status : Number(body.error?.code) || 502;
    throw httpError(status, hide(body.error?.message || ''), res.headers.get('retry-after'));
  }
  return parseModelJson(body.choices?.[0]?.message?.content || '');
}
