import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chessMoveExecutor, chessReply } from "../chess.js";
import type { ToolContext } from "../types.js";

const context = {} as ToolContext;
let directory: string | undefined;

function fakeEngine(move: string) {
  directory = mkdtempSync(join(tmpdir(), "teleton-stockfish-test-"));
  const file = join(directory, "stockfish");
  writeFileSync(
    file,
    `#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    uci) printf '%s\\n' uciok ;;
    isready) printf '%s\\n' readyok ;;
    "go movetime "*) printf '%s\\n' 'bestmove ${move}' ;;
    quit) exit 0 ;;
  esac
done
`,
    { mode: 0o700 }
  );
  vi.stubEnv("TELETON_STOCKFISH_PATH", file);
}

afterEach(() => {
  vi.unstubAllEnvs();
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

describe("Stockfish chess moves", () => {
  it("verifies the engine's UCI move and shows just standard notation", async () => {
    fakeEngine("d8h4");
    const result = await chessMoveExecutor({ color: "black", moves: ["f3", "e5", "g4"] }, context);
    expect(result.data).toMatchObject({ status: "move", text: "Qh4#" });
    expect(chessReply(result, false)).toBe("Qh4#");
  });

  it("asks for the position or waits on the opponent's turn", async () => {
    const invalid = await chessMoveExecutor({ color: "white", moves: ["e5"] }, context);
    expect(invalid.data).toMatchObject({ status: "invalid_position" });
    const waiting = await chessMoveExecutor({ color: "black", moves: [] }, context);
    expect(chessReply(waiting, false)).toBe("Твой ход.");
    expect(chessReply(waiting, true)).toBe("NO_ACTION");
  });

  it("never publishes an illegal move returned by the engine", async () => {
    fakeEngine("e2e5");
    const result = await chessMoveExecutor({ color: "white", moves: [] }, context);
    expect(result.data).toMatchObject({ status: "engine_unavailable" });
    expect(chessReply(result, false)).not.toContain("e2e5");
  });
});
