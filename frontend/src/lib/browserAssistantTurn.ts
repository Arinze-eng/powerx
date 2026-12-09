// A browser-mode assistant can have an asynchronous tool already executing.
// Do not replace its workspace until that turn has fully settled.
let turns = 0;
export function beginBrowserAssistantTurn(): void { turns++; }
export function endBrowserAssistantTurn(): void { turns = Math.max(0, turns - 1); }
export function hasBrowserAssistantTurn(): boolean { return turns > 0; }
