// DeepSeek chat completions (OpenAI shape).
export type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };

export type Message =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string; tool_calls?: ToolCall[] }
  | { role: "tool"; content: string; tool_call_id: string };

export type ToolSpec = { type: "function"; function: { name: string; description: string; parameters: object } };

export type Reply = { content: string; toolCalls: ToolCall[] };

export type Llm = (messages: Message[], tools?: ToolSpec[]) => Promise<Reply>;

export const deepseek =
  (env: Cloudflare.Env): Llm =>
  async (messages, tools) => {
    const res = await fetch("https://api.deepseek.com/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.SOLMS_V2_DEEPSEEK_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: env.DEEPSEEK_MODEL, messages, tools, max_tokens: 1500, thinking: { type: "disabled" } }),
      signal: AbortSignal.timeout(60_000),
    });
    // The status only: an error body can repeat what the user wrote.
    if (!res.ok) throw new Error(`DeepSeek answered ${res.status}`);
    const data = (await res.json()) as { choices?: { message?: { content?: string | null; tool_calls?: ToolCall[] } }[] };
    const message = data.choices?.[0]?.message;
    if (!message) throw new Error("DeepSeek sent no message");
    return { content: message.content ?? "", toolCalls: message.tool_calls ?? [] };
  };
