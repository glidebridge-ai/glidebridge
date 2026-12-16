// MODIFIED BY GLIDEBRIDGE. Local modifications under the included SIWC Noncommercial License v1.
// Adds inline PNG inputs, namespaced function tools, call records and measured usage for desktop tasks.
import type { StreamResponseOptions } from "./types.js";
export declare function streamResponse(accessToken: string, options: StreamResponseOptions, signal: AbortSignal): Promise<{
    text: string; usage?: unknown; calls: unknown[];
}>;
