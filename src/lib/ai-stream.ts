/**
 * Workers AI streams Llama 3.3 output in two formats at once: the native fields
 * (`response`, `tool_calls`) and the OpenAI-style `choices[0].delta`.
 * workers-ai-provider 4.0.1 reads both, which doubles every token and corrupts
 * tool arguments. This drops the native copy when the OpenAI-style one is present.
 */
export function dedupeEvent(line: string): string {
  if (!line.startsWith("data:")) return line;
  try {
    const chunk = JSON.parse(line.slice(5));
    const delta = chunk?.choices?.[0]?.delta;
    if (!delta) return line;
    if (delta.content) delete chunk.response;
    if (Array.isArray(delta.tool_calls)) delete chunk.tool_calls;
    return `data: ${JSON.stringify(chunk)}`;
  } catch {
    return line; // "[DONE]" or anything that is not JSON
  }
}

export function dedupeStream(stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let rest = "";
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(bytes, controller) {
        const lines = (rest + decoder.decode(bytes, { stream: true })).split("\n");
        rest = lines.pop() ?? "";
        for (const line of lines) controller.enqueue(encoder.encode(`${dedupeEvent(line)}\n`));
      },
      flush(controller) {
        rest += decoder.decode();
        if (rest) controller.enqueue(encoder.encode(dedupeEvent(rest)));
      }
    })
  );
}

/** The Workers AI binding with the duplicate stream fields removed. */
export function dedupedAI(ai: Ai): Ai {
  const run = async (...args: unknown[]) => {
    const result = await (ai.run as (...a: unknown[]) => Promise<unknown>).apply(ai, args);
    return result instanceof ReadableStream ? dedupeStream(result) : result;
  };
  return { run } as unknown as Ai;
}
