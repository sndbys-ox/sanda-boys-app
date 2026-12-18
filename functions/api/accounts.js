
const SUPABASE_URL = "https://puvcdbknkmhsgpvegoez.supabase.co";

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "authorization, apikey, content-type",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
    }
  });

async function api(path, key, options = {}) {
  const response = await fetch(`${SUPABASE_URL}${path}`, {
    ...options,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });

  const body = await response.text();
  let data = null;
  try { data = body ? JSON.parse(body) : null; } catch {}
  if (!response.ok) {
    throw new Error(data?.message || data?.msg || body || "Supabase error");
  }
  return data;
}

export async function onRequest(context) {
  const { request, env } = context;

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }

  const secret = env.SUPABASE_SECRET_KEY;
  if (!secret) return json({ error: "サーバー設定が不足しています" }, 500);

  try {
    const body = request.method === "POST"
      ? await request.json()
      : {};

    const action = body.action;

    // ログインIDから内部メールアドレスを解決
    if (action === "resolve") {
      const loginId = String(body.loginId || "").trim().toLowerCase();
      if (!/^sanda\.\d{1,3}$/.test(loginId)) {
        return json({ error: "ログインIDを確認してください" }, 400);
      }

      const users = await api(
        "/auth/v1/admin/users?page=1&per_page=1000",
        secret
      );

      const user = (users.users || []).find(u =>
        (u.user_metadata?.login_ids || []).includes(loginId)
        && !u.banned_until
      );

      if (!user) return json({ error: "アカウントが見つかりません" }, 404);
      return json({ email: user.email });
    }

    // ここから先は管理者のみ
    const authHeader = request.headers.get("Authorization") || "";
    const token = authHeader.replace(/^Bearer\s+/i, "");
    if (!token) return json({ error: "ログインが必要です" }, 401);

    const currentUser = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: {
        apikey: env.SUPABASE_PUBLISHABLE_KEY || "",
        Authorization: `Bearer ${token}`
      }
    });

    if (!currentUser.ok) return json({ error: "ログインを確認できません" }, 401);
    const current = await currentUser.json();

    const profiles = await api(
      `/rest/v1/profiles?user_id=eq.${encodeURIComponent(current.id)}&select=is_admin`,
      secret
    );

    if (!profiles?.[0]?.is_admin) {
      return json({ error: "管理者権限がありません" }, 403);
    }

    // アカウント一覧
    if (action === "list") {
      const users = await api(
        "/auth/v1/admin/users?page=1&per_page=1000",
        secret
      );

      const accounts = (users.users || [])
        .filter(u => (u.user_metadata?.login_ids || []).length)
        .map(u => ({
          login_ids: u.user_metadata.login_ids,
          active: !u.banned_until,
          user_id: u.id
        }));

      return json({ accounts });
    }

    // アカウント作成
    if (action === "create") {
      const jersey = String(body.jersey || "").trim();
      const password = String(body.password || "");

      if (!/^\d{1,3}$/.test(jersey) || password.length < 8) {
        return json({ error: "背番号または共通パスワードを確認してください（8文字以上）" }, 400);
      }

      const players = await api(
        `/rest/v1/players?jersey_number=eq.${encodeURIComponent(jersey)}&is_active=eq.true&select=id,jersey_number`,
        secret
      );

      if (!players.length) return json({ error: "選手が見つかりません" }, 404);

      const links = await api(
        `/rest/v1/player_households?player_id=eq.${players[0].id}&select=household_id`,
        secret
      );

      if (!links.length) return json({ error: "世帯情報がありません" }, 404);
      const householdId = links[0].household_id;

      const siblings = await api(
        `/rest/v1/player_households?household_id=eq.${householdId}&select=player_id`,
        secret
      );

      const siblingIds = siblings.map(x => x.player_id);
      const allPlayers = await api(
        `/rest/v1/players?id=in.(${siblingIds.join(",")})&select=jersey_number`,
        secret
      );

      const loginIds = allPlayers.map(p =>
        `sanda.${String(p.jersey_number).padStart(2, "0")}`
      );

      const email = `household-${householdId}@example.com`;

      const created = await api("/auth/v1/admin/users", secret, {
        method: "POST",
        body: JSON.stringify({
          email,
          password,
          email_confirm: true,
          user_metadata: { login_ids: loginIds }
        })
      });

      try {
        await api("/rest/v1/profiles", secret, {
          method: "POST",
          headers: { Prefer: "return=minimal" },
          body: JSON.stringify({
            user_id: created.id,
            household_id: householdId,
            is_admin: false
          })
        });
      } catch (e) {
        await api(`/auth/v1/admin/users/${created.id}`, secret, {
          method: "DELETE"
        });
        throw e;
      }

      return json({ success: true, login_ids: loginIds });
    }

    // アカウント停止
    if (action === "disable") {
      const userId = String(body.userId || "");
      if (!/^[0-9a-f-]{36}$/i.test(userId)) {
        return json({ error: "アカウント情報が不正です" }, 400);
      }

      await api(`/auth/v1/admin/users/${userId}`, secret, {
        method: "PUT",
        body: JSON.stringify({ ban_duration: "876000h" })
      });

      return json({ success: true });
    }

    return json({ error: "操作が指定されていません" }, 400);

  } catch (error) {
    return json({ error: error.message || "処理に失敗しました" }, 500);
  }
}
