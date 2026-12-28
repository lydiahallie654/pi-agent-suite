import { homedir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { startDaemon } from "./daemon.ts";

const home = join(homedir(), ".pi-agent-suite");
const { harness } = await startDaemon({ home, models: builtinModels() });
const alive = setInterval(() => {}, 2 ** 30); // 空闲时没有别的东西留住进程
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => void harness.close(context));
console.log(`ready: ${home}`);

const end = await harness.closed;
clearInterval(alive);
if (end.kind === "failed") throw end.error; // 非零退出，由 systemd 重启
