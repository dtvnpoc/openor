import { Plugin, Provider } from "@opencode/plugin";
import { PROVIDER_ID, PROVIDER_NAME, RUNTIME_PACKAGE, REFRESH_INTERVAL, providerID, integrationID, warn, resolveEndpoint } from "./config.js";
import { discoverModels } from "./models.js";
import { setupRoutes } from "./routes.js";
export default Plugin.define({
    id: PROVIDER_ID,
    async setup(ctx) {
        // Credentials and the base URL are collected through the integration editor,
        // which is what `/connect` and `opencode auth login` render.
        await ctx.integration.transform((editor) => {
            editor.update(PROVIDER_ID, (integration) => {
                integration.name = PROVIDER_NAME;
            });
            editor.method.update({
                integrationID: PROVIDER_ID,
                method: {
                    type: "key",
                    label: "OmniRoute API Key",
                    form: [
                        {
                            type: "string",
                            key: "baseURL",
                            title: "API base URL",
                            description: "OpenAI-compatible base URL used for discovery and requests",
                            placeholder: process.env.OMNIROUTE_BASE_URL || "https://gateway.example.com/v1",
                            format: "uri",
                            required: true,
                        },
                    ],
                },
            });
        });
        // Captured outside the transform callback: transforms are replayed on every read,
        // so they must stay synchronous and free of I/O.
        const state = {};
        await ctx.provider.transform((editor) => {
            if (!state.info || !state.models)
                return;
            editor.add({ info: state.info, models: state.models, sourceConnection: state.connection });
        });
        const load = async () => {
            const endpoint = await resolveEndpoint(ctx);
            if (!endpoint) {
                if (!state.info && !state.models)
                    return;
                delete state.info;
                delete state.models;
                delete state.connection;
                await ctx.provider.reload();
                return;
            }
            const models = await discoverModels(endpoint.baseURL, endpoint.apiKey);
            state.info = {
                ...Provider.Info.empty(providerID),
                name: PROVIDER_NAME,
                activation: "enabled",
                package: RUNTIME_PACKAGE,
                integrationID,
                settings: { baseURL: endpoint.baseURL, apiKey: endpoint.apiKey },
            };
            state.models = models;
            state.connection = endpoint.connection;
            await ctx.provider.reload();
        };
        const refresh = async () => {
            try {
                await load();
            }
            catch (err) {
                // Keep the last successful inventory, matching built-in discovery behavior.
                warn("model discovery failed, keeping the previous inventory", err);
            }
        };
        // Coalesce bursts of credential/config events into a single reload.
        let pending;
        const schedule = () => {
            pending ??= refresh().finally(() => {
                pending = undefined;
            });
            return pending;
        };
        const controller = new AbortController();
        void (async () => {
            for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
                if (event.type === "credential.updated" || event.type === "integration.updated") {
                    await schedule();
                    continue;
                }
                if (event.type === "credential.switched" && event.data.integrationID === PROVIDER_ID) {
                    await schedule();
                }
            }
        })().catch((err) => {
            if (!controller.signal.aborted)
                warn("event subscription stopped", err);
        });
        const timer = setInterval(() => void schedule(), REFRESH_INTERVAL);
        await refresh();
        const stopRoutes = await setupRoutes(ctx);
        return async () => {
            controller.abort();
            clearInterval(timer);
            await stopRoutes();
        };
    },
});
