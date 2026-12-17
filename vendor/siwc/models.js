// MODIFIED BY GLIDEBRIDGE. Local modifications under the included SIWC Noncommercial License v1.
// Adds inline PNG inputs, namespaced function tools, call records and measured usage for desktop tasks.
// Also keeps the listing's default and supported reasoning levels (effort names only, allowlisted, at most 8).
import { apiError, ChatGPTError, fetchRemote, isObject, jsonResponse } from "./errors.js";
const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"];
export async function listModels(accessToken, signal) {
    const response = await fetchRemote("https://api.openai.com/v1/models", {
        headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
        signal,
    });
    const body = await jsonResponse(response);
    if (!response.ok)
        throw apiError(body, response.status, response.headers.get("x-request-id"));
    if (!isObject(body) || !Array.isArray(body.models)) {
        throw new ChatGPTError("invalid_model_catalog", "ChatGPT returned an unexpected model catalog. Try again.", true, response.status);
    }
    const result = [];
    for (const model of body.models) {
        if (!isObject(model) || model.visibility !== "list")
            continue;
        if (typeof model.slug !== "string" || !model.slug.trim() || model.slug.length > 200 ||
            typeof model.display_name !== "string" || !model.display_name.trim() || model.display_name.length > 200) {
            throw new ChatGPTError("invalid_model_catalog", "ChatGPT returned an incomplete model listing. Try again.", true, response.status);
        }
        const supported = Array.isArray(model.supported_reasoning_levels)
            ? model.supported_reasoning_levels.slice(0, 8).map(l => isObject(l) ? l.effort : l).filter(e => EFFORTS.includes(e)) : [];
        result.push({ slug: model.slug, displayName: model.display_name,
            context: model.context_window, modalities: model.input_modalities,
            ...(supported.length ? { supportedReasoningLevels: [...new Set(supported)] } : {}),
            ...(EFFORTS.includes(model.default_reasoning_level) ? { defaultReasoningLevel: model.default_reasoning_level } : {}) });
    }
    return result;
}
