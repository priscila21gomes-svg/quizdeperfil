// Vercel Serverless Function — /api/responses
// Guarda e lista as respostas do quiz em um banco Redis (Upstash) conectado pela Vercel.
//
// Variáveis de ambiente usadas (a integração da Vercel cria as do banco sozinha):
//   KV_REST_API_URL + KV_REST_API_TOKEN            (ou UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN)
//   KV_URL ou REDIS_URL                            (plano B: dela se tira o endereço e a chave do banco)
//   ADMIN_PASSWORD                                 (a senha do painel de administrador)

// Monta a lista de formas de falar com o banco, da mais provável para a menos provável.
function buildCandidates() {
  const env = process.env;
  const list = [];

  function normalize(u) {
    u = String(u || "").trim();
    if (!u) return "";
    if (/^https?:\/\//i.test(u)) return u;
    return "https://" + u.replace(/^[a-z]+:\/\//i, "");
  }
  function hostOf(u) {
    try { return new globalThis.URL(u).host; } catch (e) { return "endereço inválido"; }
  }

  const pairs = [
    ["UPSTASH_REDIS_REST_URL", env.UPSTASH_REDIS_REST_URL, env.UPSTASH_REDIS_REST_TOKEN],
    ["KV_REST_API_URL", env.KV_REST_API_URL, env.KV_REST_API_TOKEN],
  ];
  pairs.forEach(function (p) {
    const url = normalize(p[1]);
    const token = String(p[2] || "").trim();
    if (url && token) list.push({ label: p[0], url: url, token: token, host: hostOf(url) });
  });

  // Plano B: a chave de acesso do Upstash é a mesma senha que vem dentro do endereço do Redis.
  ["KV_URL", "REDIS_URL"].forEach(function (name) {
    const conn = env[name];
    if (!conn) return;
    try {
      const u = new globalThis.URL(conn);
      const token = decodeURIComponent(u.password || "");
      if (u.hostname && token) {
        const url = "https://" + u.hostname;
        list.push({ label: name + " (derivado)", url: url, token: token, host: u.hostname });
      }
    } catch (e) { /* ignora endereço que não dá para ler */ }
  });

  // remove duplicados (mesmo endereço e mesma chave)
  const seen = {};
  return list.filter(function (c) {
    const k = c.url + "|" + c.token;
    if (seen[k]) return false;
    seen[k] = true;
    return true;
  });
}

module.exports = async (req, res) => {
  const ADMIN = process.env.ADMIN_PASSWORD;
  const CANDIDATES = buildCandidates();

  if (!CANDIDATES.length) {
    res.status(500).json({ error: "missing_env", message: "Não encontrei as variáveis do banco de dados na Vercel." });
    return;
  }

  async function redisVia(c, cmd) {
    const r = await fetch(c.url, {
      method: "POST",
      headers: { Authorization: "Bearer " + c.token, "Content-Type": "application/json" },
      body: JSON.stringify(cmd),
    });
    let j = null;
    try { j = await r.json(); } catch (e) { /* resposta sem JSON */ }
    if (!r.ok || !j) {
      const why = j && j.error ? j.error : "HTTP " + r.status;
      throw new Error(why);
    }
    if (j.error) throw new Error(j.error);
    return j.result;
  }

  // Tenta cada forma de conexão até uma funcionar. Se todas falharem, junta os motivos.
  async function redis(cmd) {
    const problems = [];
    for (const c of CANDIDATES) {
      try {
        return await redisVia(c, cmd);
      } catch (e) {
        const cause = e && e.cause ? (e.cause.code || e.cause.message || "") : "";
        problems.push(c.label + " [" + c.host + "]: " + (e && e.message ? e.message : "erro") + (cause ? " (" + cause + ")" : ""));
      }
    }
    throw new Error(problems.join(" | "));
  }

  function isAdmin() {
    if (!ADMIN) return false;
    const auth = req.headers.authorization || "";
    // trim() evita falha por espaço sobrando ao colar a senha na Vercel ou no site
    const token = auth.replace(/^Bearer\s+/i, "").trim();
    return !!token && token === String(ADMIN).trim();
  }

  try {
    if (req.method === "GET") {
      if (!isAdmin()) { res.status(401).json({ error: "unauthorized" }); return; }
      const raw = (await redis(["HGETALL", "respostas"])) || [];
      const items = [];
      for (let i = 0; i < raw.length; i += 2) {
        try { items.push(JSON.parse(raw[i + 1])); } catch (e) {}
      }
      res.status(200).json({ items: items });
      return;
    }

    if (req.method === "POST") {
      const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
      const required = ["id", "nome", "turno", "lider", "respostas", "pl", "pa", "perfil"];
      for (const k of required) {
        if (body[k] === undefined || body[k] === null || body[k] === "") {
          res.status(400).json({ error: "bad_request", field: k });
          return;
        }
      }
      const TURNOS = ["T1", "T2", "T3"];
      const LIDERES = ["Gabriela Duarte", "Edson Sousa", "André Marins", "Márcio Costa"];
      if (TURNOS.indexOf(body.turno) === -1 || LIDERES.indexOf(body.lider) === -1) {
        res.status(400).json({ error: "bad_request", field: "turno_lider" });
        return;
      }
      const rec = {
        id: String(body.id).slice(0, 100),
        nome: String(body.nome).slice(0, 80),
        turno: body.turno,
        lider: body.lider,
        respostas: String(body.respostas).slice(0, 10),
        pl: Math.max(0, Math.min(100, Number(body.pl) || 0)),
        pa: Math.max(0, Math.min(100, Number(body.pa) || 0)),
        perfil: body.perfil,
        ts: Date.now(),
      };
      await redis(["HSET", "respostas", rec.id, JSON.stringify(rec)]);
      res.status(200).json({ ok: true });
      return;
    }

    if (req.method === "DELETE") {
      if (!isAdmin()) { res.status(401).json({ error: "unauthorized" }); return; }
      const id = (req.query && req.query.id) || "";
      if (!id) { res.status(400).json({ error: "bad_request" }); return; }
      await redis(["HDEL", "respostas", id]);
      res.status(200).json({ ok: true });
      return;
    }

    res.status(405).json({ error: "method_not_allowed" });
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    console.error("responses_api_error", req.method, msg);
    // O detalhe do erro só é devolvido para quem já provou ser administrador.
    res.status(500).json({ error: "server_error", detail: isAdmin() ? msg : undefined });
  }
};
