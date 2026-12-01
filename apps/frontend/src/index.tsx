import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.resolve(here, "../../backend");
process.chdir(backendDir);
dotenv.config({ path: path.join(backendDir, ".env"), quiet: true });

const { startTerminalUi } = await import("./terminal.js");
await startTerminalUi();
