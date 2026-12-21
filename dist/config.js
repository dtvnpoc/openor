import { Integration, Provider } from "@opencode/plugin";
export const PROVIDER_ID = "omniroute";
export const PROVIDER_NAME = "OmniRoute";
export const RUNTIME_PACKAGE = "@opencode/ai/providers/openai-compatible";
export const REFRESH_INTERVAL = 300_000;
export const providerID = Provider.ID.make(PROVIDER_ID);
export const integrationID = Integration.ID.make(PROVIDER_ID);
export const trimUrl = (url) => url.replace(/\/+$/, "");
export const warn = (message, error) => {
    const detail = error instanceof Error ? error.message : error;
    console.warn(`${PROVIDER_ID}: ${message}${detail === undefined ? "" : ` (${detail})`}`);
};
export async function resolveEndpoint(ctx) {
    const baseURL = process.env.OMNIROUTE_BASE_URL?.trim();
    const connection = await ctx.integration.connection.active(PROVIDER_ID);
    if (connection) {
        const credential = await ctx.integration.connection.resolve(connection);
        if (credential?.type !== "key") {
            warn("active connection is not an API key connection");
            return undefined;
        }
        // Older builds stored login-form answers in configuration.
        const legacy = credential.configuration;
        const saved = String(credential.metadata?.baseURL ?? legacy?.baseURL ?? "").trim();
        const url = saved || baseURL;
        if (!url || !credential.key)
            return undefined;
        return { baseURL: trimUrl(url), apiKey: credential.key, connection };
    }
    const apiKey = process.env.OMNIROUTE_API_KEY;
    if (!baseURL || !apiKey)
        return undefined;
    return { baseURL: trimUrl(baseURL), apiKey, connection: undefined };
}
