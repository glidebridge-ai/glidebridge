// MODIFIED BY GLIDEBRIDGE. Local modifications under the included SIWC Noncommercial License v1.
// Adds inline PNG and JPEG inputs, namespaced function tools, call records (also from output_item.done when the completed output is empty) and measured usage for desktop tasks.
// Also sends reasoning:{effort} only for an allowlisted options.reasoning and maps a refused level to reasoning_unsupported.
// Also forwards tool-call progress (start, argument pieces, end) to an optional options.onToolDelta; the returned calls stay the only authority.
import OpenAI from "openai";
import { apiError, ChatGPTError, isObject } from "./errors.js";
const SEARCH_MODELS = new Set(["gpt-6.3-astra", "gpt-6.2-sol"]);
const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"];
// A 400/422 about the reasoning parameter (or a clear reasoning error code) before any stream event.
function reasoningError(error) {
    if (([400, 422].includes(error.status) && typeof error.param === "string" && /^reasoning(?:[.\[]|$)/.test(error.param)) ||
        (typeof error.code === "string" && /reasoning/.test(error.code)))
        return new ChatGPTError("reasoning_unsupported", "ChatGPT did not accept this thinking level for the model.", false, error.status);
    return error;
}
function searchError(error) {
    if (["context_length_exceeded", "max_context_length_exceeded", "input_too_large", "request_too_large"].includes(error.code) || error.status === 413)
        return new ChatGPTError("web_search_context_limit",
            "This request is too large for hosted web search. Search in a shorter or new chat, or turn off Web search to continue here.",
            false, error.status);
    if (["unsupported_tool", "subscription_sharing_unsupported_capability", "subscription_sharing_v2_unsupported_capability",
         "subscription_sharing_route_not_supported", "subscription_sharing_v2_route_not_supported",
         "chatpass_v2_scope_not_authorized"].includes(error.code) ||
        (error.status === 403 && error.code === "api_error") ||
        ([400, 422].includes(error.status) && typeof error.param === "string" && /^(?:tools|tool_choice)(?:[.\[]|$)/.test(error.param)))
        return new ChatGPTError("web_search_unavailable",
            "ChatGPT did not allow hosted web search for this model or account. Choose a supported model or turn off Web search and try again.",
            false, error.status);
    return error;
}
export function responseCitations(output, text) {
    const citations = [], seen = new Set();
    const parts = (Array.isArray(output) ? output.slice(0, 80) : []).flatMap(item =>
        item?.type === "message" && item.role === "assistant" && Array.isArray(item.content)
            ? item.content.slice(0, 80).filter(part => part?.type === "output_text" && typeof part.text === "string")
            : []);
    let offset = 0;
    for (const part of parts) {
        // Only attach offsets to parts matching the completed streamed text.
        if (part.text.length > text.length - offset || !text.startsWith(part.text, offset)) break;
        for (const a of Array.isArray(part.annotations) ? part.annotations.slice(0, 200) : []) {
            if (a?.type !== "url_citation" || typeof a.url !== "string" || a.url.length > 2048 ||
                !/^https:\/\//i.test(a.url) || /[\\\s\u0000-\u001f\u007f-\u009f]/u.test(a.url) ||
                !Number.isInteger(a.start_index) || !Number.isInteger(a.end_index) ||
                a.start_index < 0 || a.end_index <= a.start_index || a.end_index > part.text.length) continue;
            let url;
            try {
                const parsed = new URL(a.url);
                if (parsed.protocol !== "https:" || !parsed.hostname || parsed.username || parsed.password) continue;
                url = parsed.href;
                if (url.length > 2048) continue;
            } catch { continue; }
            const start = offset + a.start_index, end = offset + a.end_index;
            const key = JSON.stringify([url, start, end]);
            if (seen.has(key)) continue;
            seen.add(key);
            const title = (typeof a.title === "string" ? a.title.slice(0, 500)
                .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, "")
                .trim().slice(0, 240) : "") || new URL(url).hostname;
            citations.push({url,title,start,end});
            if (citations.length >= 32) return citations;
        }
        offset += part.text.length;
    }
    return citations;
}
export async function streamResponse(accessToken, options, signal) {
    const webSearch = options.webSearch === true;
    const reasoning = EFFORTS.includes(options.reasoning) ? options.reasoning : undefined;
    const mapError = error => { const mapped = reasoning ? reasoningError(error) : error; return mapped !== error ? mapped : webSearch ? searchError(error) : error; };
    if (webSearch && !SEARCH_MODELS.has(options.model.replace(/-\d{4}-\d{2}-\d{2}$/, "")))
        throw new ChatGPTError("web_search_unavailable", "Choose GPT-6.3 Astra or GPT-6.2 Sol for hosted web search.");
    const input = typeof options.input === "string" ? [{ role: "user", content: options.input }] : options.input;
    const validItem = item => {
        if (!isObject(item)) return false;
        if (item.type === "function_call") return item.namespace === "glidebridge" &&
            [item.call_id, item.name, item.arguments].every(v => typeof v === "string");
        if (item.type === "function_call_output") return typeof item.call_id === "string" && typeof item.output === "string";
        if (!["user", "assistant", "developer"].includes(item.role)) return false;
        if (typeof item.content === "string") return true;
        const parts = item.content;
        return item.role === "user" && Array.isArray(parts) && parts.length === 2 &&
            parts[0]?.type === "input_text" && typeof parts[0].text === "string" &&
            parts[1]?.type === "input_image" && typeof parts[1].image_url === "string" &&
            /^data:image\/(?:png|jpeg);base64,/.test(parts[1].image_url);
    };
    if (!Array.isArray(input) || !input.every(validItem))
        throw new ChatGPTError("invalid_request", "Unsupported response input.");
    if (options.tools?.some(t => t.type !== "namespace" || t.name !== "glidebridge" || !t.tools.every(fn => fn.type === "function")))
        throw new ChatGPTError("invalid_request", "Unsupported tool definition.");
    const tools = [...(options.tools ?? []), ...(webSearch ? [{type:"web_search"}] : [])];
    // The DevKit supplies the selected ChatGPT account's refreshed OAuth token.
    // Leave org/project unset; they are not placeholders for a Platform API account.
    const client = new OpenAI({
        apiKey: accessToken,
        baseURL: "https://api.openai.com/v1",
        organization: null,
        project: null,
        // Keep the SDK's default without inheriting OPENAI_LOG=debug, which can log clipboard text.
        logLevel: "warn",
        // Report ChatGPT sharing-limit errors immediately instead of retrying HTTP 429s.
        maxRetries: 0,
        // A redirect can forward the clipboard body to another origin.
        fetchOptions: { redirect: "error" },
        // Also prevent OPENAI_CUSTOM_HEADERS from replacing this account's credentials or tenant.
        defaultHeaders: {
            authorization: `Bearer ${accessToken}`,
            "openai-organization": null,
            "openai-project": null,
        },
    });
    // The SDK's timeout ends at headers; keep the existing deadline on the body too.
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(180_000)]);
    let response, traceFinish;
    try {
        const payload = {
            model: options.model,
            input,
            ...(tools.length ? {tools} : {}),
            ...(options.instructions !== undefined ? { instructions: options.instructions } : {}),
            ...(reasoning ? { reasoning: { effort: reasoning } } : {}),
            // Glidebridge: optional per-chat/per-worker cache route; an opaque hash, never chat text.
            ...(typeof options.promptCacheKey === "string" && /^[\w:-]{1,64}$/.test(options.promptCacheKey) ? { prompt_cache_key: options.promptCacheKey } : {}),
            ...(["in_memory", "24h"].includes(options.promptCacheRetention) ? { prompt_cache_retention: options.promptCacheRetention } : {}),
            store: false,
            stream: true,
        };
        try { traceFinish = options.onTraceRequest?.(payload); } catch {}
        const result = await client.responses.create(payload, { signal: requestSignal, headers: { accept: "text/event-stream" } }).withResponse();
        response = result.response;
        const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
        // The direct route can return valid SSE without Content-Type. In that case,
        // validate the events below and still require response.completed for success.
        if (!response.body || (contentType && contentType !== "text/event-stream")) {
            await response.body?.cancel();
            throw new ChatGPTError("invalid_stream", "ChatGPT did not return the expected response stream.", true, response.status);
        }
        let completed = false;
        let usage;
        let calls = [];
        let citations = [];
        let text = "";
        // Glidebridge: some models stream finished items but send response.completed with an empty output list.
        const doneItems = [];
        // Glidebridge: tool-call progress for the caller ({kind:start|args|end, index, callId, name, delta}). A listener error never breaks the stream.
        const itemIndex = new Map();
        const indexOf = event => Number.isSafeInteger(event.output_index) ? event.output_index : itemIndex.get(event.item_id) ?? -1;
        const toolEvent = detail => { try { options.onToolDelta?.(detail); } catch {} };
        const ownCall = item => isObject(item) && item.type === "function_call" && (item.namespace === undefined || item.namespace === "glidebridge");
        for await (const event of result.data) {
            requestSignal.throwIfAborted();
            if (!isObject(event))
                continue;
            if (event.type === "response.output_item.done" && isObject(event.item) && doneItems.length < 256)
                doneItems.push(event.item);
            if (event.type === "response.output_item.added" && ownCall(event.item)) {
                if (typeof event.item.id === "string" && itemIndex.size < 256) itemIndex.set(event.item.id, indexOf(event));
                toolEvent({ kind: "start", index: indexOf(event), callId: event.item.call_id, name: event.item.name });
            }
            else if (event.type === "response.function_call_arguments.delta" && typeof event.delta === "string" && event.delta)
                toolEvent({ kind: "args", index: indexOf(event), delta: event.delta });
            else if (event.type === "response.output_item.done" && ownCall(event.item))
                toolEvent({ kind: "end", index: indexOf(event), callId: event.item.call_id, name: event.item.name });
            if (event.type === "response.output_text.delta" && typeof event.delta === "string") {
                text += event.delta;
                if (text.length > 16 * 1024 * 1024)
                    throw new ChatGPTError("response_too_large", "The response was too large. Try a smaller request.");
                options.onDelta?.(event.delta);
            }
            else if (event.type === "response.failed" || event.type === "error") {
                const detail = event.type === "response.failed" ? event.response : event;
                throw apiError(detail, response.status, result.request_id);
            }
            else if (event.type === "response.incomplete") {
                throw new ChatGPTError("response_incomplete", "ChatGPT stopped before completing the response. You can keep the partial text or try again.", true);
            }
            else if (event.type === "response.completed") {
                usage = event.response?.usage;
                const output = Array.isArray(event.response?.output) && event.response.output.length ? event.response.output : doneItems;
                calls = output.filter(x => x?.type === "function_call");
                if (calls.some(c => (c.status && c.status !== "completed") || c.namespace !== "glidebridge" ||
                    ![c.name, c.call_id, c.arguments].every(v => typeof v === "string")))
                    throw new ChatGPTError("invalid_stream", "An incomplete or unexpected function call was discarded.");
                if (webSearch) citations = responseCitations(output, text);
                completed = true;
                break;
            }
        }
        // The SDK may finish iteration on an aborted connection without throwing.
        requestSignal.throwIfAborted();
        if (!completed)
            throw new ChatGPTError("stream_interrupted", "The response ended before completion. You can keep the partial text or try again.", true);
        try { traceFinish?.(usage); } catch {}
        return { text, usage, calls, ...(webSearch ? {citations} : {}) };
    }
    catch (error) {
        try { traceFinish?.(undefined,false); } catch {}
        if (signal.aborted)
            throw new ChatGPTError("cancelled", "The response was cancelled.");
        if (error instanceof ChatGPTError)
            throw mapError(error);
        // SDK errors can contain submitted text. Only expose our sanitized diagnostics,
        // including errors the SDK raises while decoding an SSE 'error' event.
        if (error instanceof OpenAI.APIError && !(error instanceof OpenAI.APIConnectionError) && !(error instanceof OpenAI.APIUserAbortError)) {
            // The SDK also unwraps the string in an OAuth { error: "code" } response.
            const detail = typeof error.error === "string" ? { error: error.error } : error.error;
            const sanitized = apiError(detail, error.status ?? response?.status, error.requestID ?? response?.headers.get("x-request-id"));
            throw mapError(sanitized);
        }
        if (!response)
            throw new ChatGPTError("network_error", "Could not reach ChatGPT. Check your connection and try again.", true);
        if (error instanceof SyntaxError)
            throw new ChatGPTError("invalid_stream", "The response stream contained an invalid event. Try again.", true);
        throw new ChatGPTError("stream_interrupted", "The connection was interrupted. You can keep the partial text or try again.", true);
    }
}
