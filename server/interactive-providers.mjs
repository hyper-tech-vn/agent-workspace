import { codexTurn } from "./adapters/codex.mjs";
import { claudeTurn } from "./adapters/claude.mjs";
import { antigravityTurn } from "./adapters/antigravity.mjs";
export const interactiveProviders = {
  codex: codexTurn,
  claude: claudeTurn,
  antigravity: antigravityTurn,
};
export async function runInteractive(task, cwd, context) {
  const run = interactiveProviders[task.provider];
  if (!run) throw Error("Unsupported native provider");
  return run(task, cwd, context);
}
