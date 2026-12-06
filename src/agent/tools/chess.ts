import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { Static } from "@sinclair/typebox";
import { Chess, KING } from "chess.js";
import type { Tool, ToolExecutor, ToolResult } from "./types.js";

const parameters = Type.Object(
  {
    color: Type.Union([Type.Literal("white"), Type.Literal("black")]),
    fen: Type.Optional(Type.String({ minLength: 10, maxLength: 120 })),
    moves: Type.Optional(
      Type.Array(Type.String({ minLength: 2, maxLength: 12 }), { maxItems: 256 })
    ),
  },
  { additionalProperties: false }
);
type ChessParams = Static<typeof parameters>;

export const chessMoveTool: Tool<typeof parameters> = {
  name: "chess_move",
  description:
    "Choose a strong legal move for your established chess color. Give a known FEN and any subsequent moves, or the complete chronological moves from the standard starting position. Use an empty moves array only for a confirmed initial position. If the board, side, or moves are uncertain, ask for a confirmed FEN or moves instead of guessing. The result is a single move or game status.",
  category: "data-bearing",
  parameters,
};

export function stockfishPath(): string | null {
  const file = process.env.TELETON_STOCKFISH_PATH;
  if (!file || !isAbsolute(file)) return null;
  try {
    accessSync(file, constants.X_OK);
    return file;
  } catch {
    return null;
  }
}

function runStockfish(file: string, fen: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, [], { stdio: ["pipe", "pipe", "ignore"] });
    const lines = createInterface({ input: child.stdout });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("Stockfish timed out"));
    }, 6_000);
    timer.unref();
    let bestMove: string | undefined;
    child.stdin.on("error", () => {});
    child.once("error", reject);
    child.once("close", () => {
      clearTimeout(timer);
      lines.close();
      if (bestMove) resolve(bestMove);
      else reject(new Error("Stockfish returned no move"));
    });
    lines.on("line", (line) => {
      if (line === "uciok") {
        child.stdin.write(
          "setoption name Threads value 1\nsetoption name Hash value 16\nisready\n"
        );
      } else if (line === "readyok") {
        child.stdin.write(`position fen ${fen}\ngo movetime 1100\n`);
      } else if (line.startsWith("bestmove ")) {
        bestMove = /^bestmove ([a-h][1-8][a-h][1-8][qrbn]?)(?:\s|$)/.exec(line)?.[1];
        child.stdin.end("quit\n");
      }
    });
    child.stdin.write("uci\n");
  });
}

let pendingSearch: Promise<unknown> = Promise.resolve();

function searchPosition(file: string, fen: string) {
  const next = pendingSearch.then(() => runStockfish(file, fen));
  pendingSearch = next.catch(() => {});
  return next;
}

type GameResult = {
  status: "move" | "opponent_turn" | "game_over" | "invalid_position" | "engine_unavailable";
  text: string;
};

function gameResult(status: GameResult["status"], text: string): ToolResult {
  return { success: true, data: { status, text } satisfies GameResult };
}

export const chessMoveExecutor: ToolExecutor<ChessParams> = async (args) => {
  if (!Value.Check(parameters, args) || (args.fen === undefined && args.moves === undefined)) {
    return gameResult("invalid_position", "Пришли FEN или ходы с начала партии.");
  }
  const color = args.color === "white" ? "w" : "b";
  let board: Chess;
  try {
    board = new Chess(args.fen);
    const nonMovingColor = board.turn() === "w" ? "b" : "w";
    const [nonMovingKing] = board.findPiece({ type: KING, color: nonMovingColor });
    if (!nonMovingKing || board.isAttacked(nonMovingKing, board.turn()))
      throw new Error("Unreachable position");
    for (const move of args.moves ?? []) board.move(move);
  } catch {
    return gameResult(
      "invalid_position",
      "Не могу восстановить позицию. Пришли FEN или уточни последний ход."
    );
  }
  if (board.isCheckmate()) return gameResult("game_over", "Мат.");
  if (board.isDraw()) return gameResult("game_over", "Ничья.");
  if (board.turn() !== color) return gameResult("opponent_turn", "Твой ход.");

  const file = stockfishPath();
  if (!file) return gameResult("engine_unavailable", "Шахматный движок недоступен.");
  try {
    const uci = await searchPosition(file, board.fen());
    const move = board.move(uci);
    return {
      success: true,
      data: { status: "move", text: move.san, fenAfterMove: board.fen() },
    };
  } catch {
    return gameResult("engine_unavailable", "Не удалось рассчитать ход. Повтори последний ход.");
  }
};

/** Present exactly the engine move or the short status to the current chat. */
export function chessReply(result: ToolResult, isGroup: boolean): string | undefined {
  if (!result.success || !result.data || typeof result.data !== "object") return undefined;
  const { status, text } = result.data as Partial<GameResult>;
  if (typeof text !== "string" || !text) return undefined;
  return status === "opponent_turn" && isGroup ? "NO_ACTION" : text;
}
