// DeepSeek chat completions (OpenAI shape).
export type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };

export type Part = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };

export type Message =
  | { role: "system"; content: string }
  | { role: "user"; content: string | Part[] }
  | { role: "assistant"; content: string; tool_calls?: ToolCall[] }
  | { role: "tool"; content: string; tool_call_id: string };

export type ToolSpec = { type: "function"; function: { name: string; description: string; parameters: object } };

export type Reply = { content: string; toolCalls: ToolCall[] };

/** `json`: the answer is one JSON object, for background work. */
export type Llm = (messages: Message[], tools?: ToolSpec[], json?: boolean) => Promise<Reply>;

export const deepseek =
  (env: Cloudflare.Env): Llm =>
  async (messages, tools, json) => {
    const res = await fetch("https://api.deepseek.com/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.SOLMS_V2_DEEPSEEK_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: env.DEEPSEEK_MODEL, messages, tools, max_tokens: 4000, // A JSON answer is background work (sleeping on a chat): nobody waits, so it may think first.
      thinking: { type: json ? "enabled" : "disabled" }, ...(json ? { response_format: { type: "json_object" } } : {}) }),
      signal: AbortSignal.timeout(90_000),
    });
    // The status only: an error body can repeat what the user wrote.
    if (!res.ok) throw new Error(`DeepSeek answered ${res.status}`);
    const data = (await res.json()) as {
      choices?: { message?: { content?: string | null; tool_calls?: ToolCall[] } }[];
      usage?: { prompt_tokens?: number; prompt_cache_hit_tokens?: number; completion_tokens?: number };
    };
    // Token counts only, to follow the cost.
    console.log("usage", JSON.stringify({ in: data.usage?.prompt_tokens, cached: data.usage?.prompt_cache_hit_tokens, out: data.usage?.completion_tokens }));
    const message = data.choices?.[0]?.message;
    if (!message) throw new Error("DeepSeek sent no message");
    return { content: message.content ?? "", toolCalls: message.tool_calls ?? [] };
  };
