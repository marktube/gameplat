// Worker 入口：/api/* 走 API 与 WebSocket，其余走静态资源（public/）
import { RoomDO } from "./room.ts";

export { RoomDO };

interface Env {
  ROOM: DurableObjectNamespace;
  ASSETS: Fetcher;
}

const CODE_ALPHABET = "3456789ABCDEFGHJKMNPQRSTUVWXYZ";

function newCode(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  let c = "";
  for (let i = 0; i < 4; i++) {
    c += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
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
        games: [{ key: "kawuxing", name: "卡五星", minPlayers: 3, maxPlayers: 4 }],
      });
    }

    if (url.pathname === "/api/ws") {
      // 防跨站 WebSocket 劫持：浏览器连接的 Origin 必须与本站一致
      const origin = req.headers.get("Origin");
      if (origin) {
        try {
          if (new URL(origin).host !== url.host) {
            return new Response("bad origin", { status: 403 });
          }
        } catch {
          return new Response("bad origin", { status: 403 });
        }
      }
      const code = (url.searchParams.get("room") ?? "").toUpperCase().trim();
      if (!/^[3456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/.test(code)) {
        return new Response("bad room code", { status: 400 });
      }
      const id = env.ROOM.idFromName(`room:${code}`);
      const stub = env.ROOM.get(id);
      return stub.fetch(req);
    }

    return env.ASSETS.fetch(req);
  },
};
