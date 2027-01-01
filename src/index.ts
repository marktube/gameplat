// Worker 入口：/api/* 走 API 与 WebSocket，其余走静态资源（public/）
import { RoomDO } from "./room.ts";
import { GAMES } from "./engine/registry.ts";

export { RoomDO };

interface Env {
  ROOM: DurableObjectNamespace;
  ASSETS: Fetcher;
}

const CODE_ALPHABET = "3456789ABCDEFGHJKMNPQRSTUVWXYZ";

function newCode(): string {
  // 6 位房间码（约 7.3 亿空间），防枚举抢座；旧 4 位房间仍可加入
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let c = "";
  for (let i = 0; i < 6; i++) {
    c += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return c;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);

    if (url.pathname === "/api/newroom") {
      // 建房选游戏：game 仅回显校验，真正落 meta 在首位玩家 join 时（见 RoomDO.join）
      const game = url.searchParams.get("game") ?? "kawuxing";
      if (!GAMES[game]) return new Response("bad game", { status: 400 });
      return Response.json({ code: newCode(), game });
    }

    if (url.pathname === "/api/games") {
      return Response.json({
        games: Object.values(GAMES).map((g) => ({
          key: g.key, name: g.name, minPlayers: g.minPlayers, maxPlayers: g.maxPlayers,
        })),
      });
    }

    if (url.pathname === "/api/roominfo") {
      // 加入前查房间游戏（不占座）：大厅据此把玩家路由到对应牌桌
      const code = (url.searchParams.get("room") ?? "").toUpperCase().trim();
      if (!/^[3456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}([3456789ABCDEFGHJKMNPQRSTUVWXYZ]{2})?$/.test(code)) {
        return new Response("bad room code", { status: 400 });
      }
      const id = env.ROOM.idFromName(`room:${code}`);
      return env.ROOM.get(id).fetch(new Request(new URL("/api/info", url)));
    }

    if (url.pathname === "/api/records") {
      const code = (url.searchParams.get("room") ?? "").toUpperCase().trim();
      if (!/^[3456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}([3456789ABCDEFGHJKMNPQRSTUVWXYZ]{2})?$/.test(code)) {
        return new Response("bad room code", { status: 400 });
      }
      const id = env.ROOM.idFromName(`room:${code}`);
      return env.ROOM.get(id).fetch(req);
    }

    if (url.pathname === "/api/ws") {
      if ((req.headers.get("Upgrade") ?? "").toLowerCase() !== "websocket") {
        return new Response("websocket only", { status: 426 });
      }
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
      if (!/^[3456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}([3456789ABCDEFGHJKMNPQRSTUVWXYZ]{2})?$/.test(code)) {
        return new Response("bad room code", { status: 400 });
      }
      const id = env.ROOM.idFromName(`room:${code}`);
      const stub = env.ROOM.get(id);
      return stub.fetch(req);
    }

    return env.ASSETS.fetch(req);
  },
};
