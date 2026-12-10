import { config } from "./server/config.mjs";
import { createServer } from "./server/http.mjs";

const server = createServer();
server.listen(config.port, config.host, () => console.log(`ImpactLens: ${config.appUrl} — OpenAI ${config.openaiApiKey ? "configured" : "needs OPENAI_API_KEY"}. Local-only application.`));
server.on("error", (error) => { console.error(error.code === "EADDRINUSE" ? "Port in use. Stop the existing server or configure PORT and APP_URL." : error.message); process.exitCode = 1; });
