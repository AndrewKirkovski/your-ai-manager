import OpenAI from 'openai';
import type {
    AIProvider,
    StreamRequest,
    CompletionRequest,
    StreamChunk,
    ProviderMessage,
    ProviderImage,
    ToolDefinition,
} from './aiProvider';
import { resolveThinkingConfig, resolveOutputConfig, floorMaxTokensForThinking, DEFAULT_EFFORT } from './aiProvider';

function imageParts(images: ProviderImage[]): OpenAI.ChatCompletionContentPartImage[] {
    return images.map(image => ({
        type: 'image_url',
        image_url: { url: `data:${image.mediaType};base64,${image.base64}` },
    }));
}

export class OpenAIProvider implements AIProvider {
    readonly name = 'openai';
    private client: OpenAI;
    private isAnthropicEndpoint: boolean;

    constructor(apiKey: string, baseURL?: string) {
        this.client = new OpenAI({
            apiKey,
            ...(baseURL && { baseURL }),
        });
        this.isAnthropicEndpoint = !!baseURL && baseURL.includes('anthropic');
    }

    async *streamChat(request: StreamRequest): AsyncIterable<StreamChunk> {
        // OpenAI compat layer doesn't expose Anthropic's cache_control directly,
        // so just concatenate prefix + main into a single system string. We lose
        // the caching benefit on this path; native Anthropic provider keeps it.
        const fullSystem = request.systemPromptCachePrefix
            ? `${request.systemPromptCachePrefix}\n\n${request.systemPrompt}`
            : request.systemPrompt;
        const messages = this.convertMessages(fullSystem, request.messages);
        const tools = request.tools?.map(t => this.convertTool(t));

        const requestOptions: Record<string, unknown> = {
            model: request.model,
            max_tokens: request.maxTokens,
            stream: true as const,
            stream_options: { include_usage: true },
            messages,
        };

        if (tools?.length) {
            requestOptions.tools = tools;
            requestOptions.tool_choice = request.forbidToolUse ? 'none' : 'auto';
        }

        // Enable extended thinking via extra_body (Anthropic compat layer)
        if (this.isAnthropicEndpoint) {
            const thinkingConfig = resolveThinkingConfig(request.model, request.disableThinking);
            // Pin thinking depth explicitly rather than inheriting the API
            // default — mirrors the native provider.
            const outputConfig = resolveOutputConfig(request.model, thinkingConfig, request.effort ?? DEFAULT_EFFORT);
            if (thinkingConfig || outputConfig) {
                requestOptions.extra_body = {
                    ...(thinkingConfig ? { thinking: thinkingConfig } : {}),
                    ...(outputConfig ? { output_config: outputConfig } : {}),
                };
            }
            if (thinkingConfig) {
                requestOptions.max_tokens = floorMaxTokensForThinking(request.maxTokens, thinkingConfig);
            }
        }

        // Forward the burst-coalescer's AbortSignal to the SDK so an in-flight
        // stream can be cancelled when a new user message arrives in the
        // pre-text phase. OpenAI SDK accepts `signal` as a request-options field.
        const stream = await this.client.chat.completions.create(
            requestOptions as unknown as OpenAI.ChatCompletionCreateParamsStreaming,
            request.signal ? { signal: request.signal } : undefined,
        );

        let pendingDone = false;
        // try/finally so when the consumer (aiService) breaks the for-await early —
        // via throw, return, or generator.throw — we abort the underlying HTTP socket
        // instead of letting the SDK keep it open until the server hangs up.
        try {
        for await (const chunk of stream) {
            // With include_usage:true the LAST chunk has empty choices[] and a populated usage field.
            // Some providers also send usage on a chunk that still has finish_reason — handle both.
            const usage = (chunk as { usage?: { prompt_tokens?: number; completion_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number } }).usage;
            if (usage && (usage.prompt_tokens || usage.completion_tokens)) {
                yield {
                    type: 'usage',
                    input_tokens: usage.prompt_tokens ?? 0,
                    output_tokens: usage.completion_tokens ?? 0,
                    cache_creation_tokens: usage.cache_creation_input_tokens,
                    cache_read_tokens: usage.cache_read_input_tokens,
                };
            }

            const delta = chunk.choices[0]?.delta;

            if (delta?.content) {
                yield { type: 'text', content: delta.content };
            }

            if (delta?.tool_calls) {
                for (const tc of delta.tool_calls) {
                    if (tc.index !== undefined) {
                        if (tc.id) {
                            yield {
                                type: 'tool_call_start',
                                index: tc.index,
                                id: tc.id,
                                name: tc.function?.name || '',
                            };
                        }
                        if (tc.function?.arguments) {
                            yield {
                                type: 'tool_call_args',
                                index: tc.index,
                                args: tc.function.arguments,
                            };
                        }
                    }
                }
            }

            const finishReason = chunk.choices[0]?.finish_reason;
            if (finishReason) {
                // Normalise to Anthropic's vocabulary so consumers don't care
                // which provider they're on: OpenAI says 'length' where
                // Anthropic says 'max_tokens'. aiService's escalation ladder
                // keys off 'max_tokens', so without this mapping a turn that ran
                // out of room would never escalate on this path.
                yield {
                    type: 'stop_reason',
                    reason: finishReason === 'length' ? 'max_tokens' : finishReason,
                };
                pendingDone = true;
                // Don't break here — let the final usage-only chunk arrive after finish_reason.
            }
        }
        if (pendingDone) yield { type: 'done' };
        } finally {
            // OpenAI's Stream exposes `controller` (AbortController). Aborting on
            // exit closes the socket. Safe to call after a clean finish — the SDK
            // ignores aborts on already-completed streams.
            const abort = (stream as { controller?: AbortController }).controller;
            try { abort?.abort(); } catch { /* ignore */ }
        }
    }

    async completeChat(request: CompletionRequest): Promise<string> {
        const messages = this.convertMessages(request.systemPrompt || '', request.messages);

        const response = await this.client.chat.completions.create({
            model: request.model,
            max_tokens: request.maxTokens,
            messages,
        });

        const choice = response.choices[0];
        if (response.usage) request.onUsage?.({
            input_tokens: response.usage.prompt_tokens - (response.usage.prompt_tokens_details?.cached_tokens ?? 0),
            output_tokens: response.usage.completion_tokens,
            cache_read_tokens: response.usage.prompt_tokens_details?.cached_tokens ?? 0,
            stop_reason: choice?.finish_reason ?? 'unknown',
        });
        const text = choice?.message?.content || '';
        if (!text.trim() || choice?.finish_reason === 'length' || choice?.finish_reason === 'content_filter' || choice?.message?.refusal) {
            throw new Error(`Completion unusable: finish_reason=${choice?.finish_reason}`);
        }
        return text;
    }

    private convertMessages(
        systemPrompt: string,
        messages: ProviderMessage[]
    ): OpenAI.ChatCompletionMessageParam[] {
        const result: OpenAI.ChatCompletionMessageParam[] = [];

        if (systemPrompt) {
            result.push({ role: 'system', content: systemPrompt });
        }

        const toolImages: ProviderImage[] = [];
        const flushToolImages = () => {
            if (toolImages.length) {
                result.push({ role: 'user', content: imageParts(toolImages) });
                toolImages.length = 0;
            }
        };

        for (const msg of messages) {
            if (msg.role !== 'tool_result') flushToolImages();
            if (msg.role === 'user') {
                result.push({ role: 'user', content: msg.images?.length
                    ? [...imageParts(msg.images), { type: 'text', text: msg.content }]
                    : msg.content });
            } else if (msg.role === 'assistant') {
                const assistantMsg: OpenAI.ChatCompletionAssistantMessageParam = {
                    role: 'assistant',
                    content: msg.content,
                };
                if (msg.toolCalls?.length) {
                    assistantMsg.tool_calls = msg.toolCalls.map(tc => ({
                        id: tc.id,
                        type: 'function' as const,
                        function: { name: tc.name, arguments: tc.arguments },
                    }));
                }
                result.push(assistantMsg);
            } else if (msg.role === 'tool_result') {
                result.push({
                    role: 'tool',
                    tool_call_id: msg.toolCallId,
                    content: msg.content,
                });
                if (msg.images?.length) {
                    toolImages.push(...msg.images);
                }
            }
        }
        flushToolImages();

        return result;
    }

    private convertTool(tool: ToolDefinition): OpenAI.ChatCompletionTool {
        return {
            type: 'function',
            function: {
                name: tool.name,
                description: tool.description,
                parameters: tool.parameters as OpenAI.FunctionParameters,
            },
        };
    }
}
