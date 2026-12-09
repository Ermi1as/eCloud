// Secrets: ANTHROPIC_API_KEY, ALLOWED_ORIGIN (e.g. https://yourname.github.io)
const cors = {
  'Access-Control-Allow-Origin': Deno.env.get('ALLOWED_ORIGIN') ?? '',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type',
};
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'content-type': 'application/json' } });

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.headers.get('origin') !== Deno.env.get('ALLOWED_ORIGIN')) return reply({ error: 'Not allowed' }, 403);
  const raw = await req.text();
  if (raw.length > 4_000_000) return reply({ error: 'Document too large' }, 413);
  const { messages } = JSON.parse(raw);
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': Deno.env.get('ANTHROPIC_API_KEY')!, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'claude-haiku-5-5', max_tokens: 2000, messages: messages.slice(-12),
      system: 'You are the assistant inside SmartScan Pro, a document scanner. Answer in the user\'s language. Be concise, use plain text, and say when part of a document is unreadable.',
    }),
  });
  const data = await r.json();
  if (!r.ok) return reply({ error: 'AI service error' }, 502);
  return reply({ text: data.content.filter((b: { type: string }) => b.type === 'text').map((b: { text: string }) => b.text).join('') });
});
