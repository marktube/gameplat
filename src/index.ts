// Worker 入口：/api/* 走 API 与 WebSocket，其余走静态资源（public/）
import { RoomDO } from "./room.ts";

export { RoomDO };

interface Env {
  ROOM: DurableObjectNamespace;
  ASSETS: Fetcher;
}

const CODE_ALPHABET = "3456789ABCDEFGHJKMNPQRSTUVWXYZ";

function newCode(): string {
  let c = "";
  for (let i = 0; i < 4; i++) {
    c += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  }
  return c;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);

    if (url.pathname === "/api/newroom") {
      return Response.json({ code: newCode() });
    }

    if (url.pathname === "/api/games") {
      return Response.json({
        games: [{ key: "kawuxing", name: "卡五星", minPlayers: 3, maxPlayers: 3 }],
      });
    }

    if (url.pathname === "/api/ws") {
      const code = (url.searchParams.get("room") ?? "").toUpperCase().trim();
      if (!/^[A-Z0-9]{4}$/.test(code)) {
        return new Response("bad room code", { status: 400 });
      }
      const id = env.ROOM.idFromName(`room:${code}`);
      const stub = env.ROOM.get(id);
      return stub.fetch(req);
    }

    return env.ASSETS.fetch(req);
  },
};
